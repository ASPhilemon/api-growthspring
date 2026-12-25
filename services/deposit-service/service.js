import path from 'path';
import { fileURLToPath } from 'url';

//models
import { Deposit, YearlyDeposit } from "./models.js"

//util
import * as DB from "../../utils/db-util.js"
import * as Errors from "../../utils/error-util.js"
import * as Validator from "../../utils/validator-util.js"
import * as DateUtil from "../../utils/date-util.js"
import * as EJSUtil from "../../utils/ejs-util.js"

//validation Schemas
import * as Schemas from "./schemas.js"

//collaborator services
import * as UserServiceManager from "../user-service/service.js"
import * as CashLocationServiceManager from "../cash-location-service/service.js"
import * as PointServiceManager from "../point-service/service.js"
import * as EmailServiceManager from "../email-service/service.js"

const modulePath = fileURLToPath(import.meta.url)
const moduleDirectory = path.dirname(modulePath)

export async function getDeposits(filter, sort, pagination){
  Validator.schema(Schemas.getDeposits, {filter, sort, pagination})
  const deposits = await Deposit.getDeposits(filter, sort, pagination)
  return deposits
}

export async function getDepositById(depositId){
  Validator.schema(Schemas.getDepositById, depositId)
  const deposit = await DB.query(Deposit.findById(depositId))
  if (!deposit) throw new Errors.NotFoundError("Failed to find deposit")
  return deposit
}

export async function getYearlyDeposits(){
  return await DB.query(YearlyDeposit.find())
}

export async function recordDeposit(deposit){
  Validator.schema(Schemas.recordDeposit, deposit)
  let user
  await DB.transaction(async ()=> {
    const userId = deposit.depositor._id
    user = await UserServiceManager.getUserById(userId)
    deposit = _buildDeposit(deposit, user)

    await DB.query(Deposit.create(deposit))

    await CashLocationServiceManager.addToCashLocation(deposit.cashLocation._id, deposit.amount)

    let investmentAmount = deposit.type == "Permanent"? user.permanentInvestment.amount: user.temporaryInvestment.amount
    let unitsDate = deposit.type == "Permanent"? user.permanentInvestment.unitsDate: user.temporaryInvestment.unitsDate
    let newUnitsDate = DateUtil.getToday()
    let investmentUpdates = [
      {amount: investmentAmount, deltaAmount: 0, startDate: unitsDate, endDate: newUnitsDate},
      {amount: deposit.amount, deltaAmount: deposit.amount, startDate: deposit.date, endDate: newUnitsDate}
    ]
   
    if (deposit.type === "Permanent"){
      await _updatePermanentInvestment(userId, investmentUpdates)
      await _awardPoints(deposit)
      await _recordYearlyDeposit(deposit)
    }
    else{
      await _updateTemporaryInvestment(userId, investmentUpdates)
    }
    
  })

  await sendDepositRecordedEmail(deposit, user)
}

export async function updateDeposit(depositId, update){
  Validator.schema(Schemas.updateDeposit, {depositId, update} )
  let deposit, user

  await DB.transaction(async()=> {
    deposit = await getDepositById(depositId)
    if(!update.amount) update.amount = deposit.amount
    if(!update.date) update.date = deposit.date
    if(!update.cashLocationToAdd) update.cashLocationToAdd = deposit.cashLocation
    if(!update.cashLocationToDeduct) update.cashLocationToDeduct = deposit.cashLocation

    const { _id: userId } = deposit.depositor

    user = await UserServiceManager.getUserById(userId)

    await Deposit.updateOne({_id: depositId},
      {
        $set: {
          amount: update.amount,
          date: update.date,
          cashLocation: update.cashLocationToAdd
        }
      }
    )

    //skip cash location updates for legacy deposit with no cashLocation
    if (update.cashLocationToAdd && update.cashLocationToDeduct){
      await CashLocationServiceManager.addToCashLocation(update.cashLocationToAdd._id, update.amount)
      await CashLocationServiceManager.addToCashLocation(update.cashLocationToDeduct._id, -deposit.amount)
    }
    let investmentAmount = deposit.type == "Permanent"? user.permanentInvestment.amount: user.temporaryInvestment.amount
    let unitsDate = deposit.type == "Permanent"? user.permanentInvestment.unitsDate: user.temporaryInvestment.unitsDate
    let newUnitsDate = DateUtil.getToday()

    let investmentUpdates = [
      {amount: investmentAmount, deltaAmount: 0, startDate: unitsDate, endDate: newUnitsDate},
      {amount: -deposit.amount, deltaAmount: -deposit.amount, startDate: deposit.date, endDate: newUnitsDate},
      {amount: update.amount, deltaAmount: update.amount, startDate: update.date, endDate: newUnitsDate}
    ]

    if (deposit.type === "Permanent"){
      await _updatePermanentInvestment(userId, investmentUpdates)
      await _updateYearlyDeposit(deposit, update)
      //skip point transaction update for legacy deposit
      if(deposit.cashLocation) await _updatePointTransaction(deposit._id, update.amount);
    }
    else{
      await _updateTemporaryInvestment(userId, investmentUpdates)
    }
  })

  sendDepositUpdatedEmail(deposit, update, user)
  
}

export async function deleteDeposit(depositId, cashLocationToDeductId) {
  Validator.schema(Schemas.deleteDeposit, {depositId, cashLocationToDeductId})

  let deposit, user
  
  await DB.transaction(async ()=> {
    deposit = await getDepositById(depositId)
    if (!cashLocationToDeductId) cashLocationToDeductId = deposit.cashLocation._id

    const { _id: userId } = deposit.depositor
    user = await UserServiceManager.getUserById(userId)

    await Deposit.deleteOne({_id: depositId})

    await CashLocationServiceManager.addToCashLocation(cashLocationToDeductId, -deposit.amount)

    let newUnitsDate = DateUtil.getToday()
    let investmentAmount = deposit.type == "Permanent"? user.permanentInvestment.amount: user.temporaryInvestment.amount
    let unitsDate = deposit.type == "Permanent"? user.permanentInvestment.unitsDate: user.temporaryInvestment.unitsDate
    let investmentUpdates = [
      {amount: investmentAmount, deltaAmount: 0, startDate: unitsDate, endDate: newUnitsDate},
      {amount: -deposit.amount, deltaAmount: -deposit.amount, startDate: deposit.date, endDate: newUnitsDate},
    ]

    if (deposit.type == "Permanent"){
      await _updatePermanentInvestment(userId, investmentUpdates)
      await _deleteYearlyDeposit(deposit, "delete")
      await PointServiceManager.deleteTransactionByRefId(deposit._id)
    }
    else{
      await _updateTemporaryInvestment(userId, investmentUpdates)
    }
  })

  sendDepositDeletedEmail(deposit, user)
}

async function sendDepositRecordedEmail(deposit, user){
  deposit = {
    ...deposit,
    pointsAwarded: deposit.type == "Permanent"? _calculatePoints(deposit.amount) : 0,
    date: DateUtil.formatDateShortUS(deposit.date),
  }

  user.newWorth = deposit.amount + (deposit.type == "Permanent"? user.permanentInvestment.amount  : user.temporaryInvestment.amount),
  user.newPoints = deposit.pointsAwarded + user.points

  let emailTemplate = path.join(moduleDirectory, "email-templates/deposit-received.ejs")

  let message = await EJSUtil.renderTemplate(emailTemplate, {deposit, user})

  EmailServiceManager.sendEmail(
    "growthspring",
    user.email,
    "Deposit Recorded",
    message
  )
}

async function sendDepositUpdatedEmail(currentDeposit, depositUpdate, user){
  currentDeposit.pointsAwarded = currentDeposit.type == "Permanent"? _calculatePoints(currentDeposit.amount): 0
  depositUpdate.pointsAwarded = depositUpdate.type == "Permanent"? _calculatePoints(depositUpdate.amount): 0
  let emailTemplate = path.join(moduleDirectory, "email-templates/deposit-updated.ejs")
  let message = await EJSUtil.renderTemplate(emailTemplate, {currentDeposit, depositUpdate})

  EmailServiceManager.sendEmail(
    "growthspring",
    user.email,
    "Deposit Updated",
    message
  )
}

async function sendDepositDeletedEmail(deposit, user){
  deposit.pointsAwarded = deposit.type == "Permanent"? _calculatePoints(deposit.amount) : 0
  let emailTemplate = path.join(moduleDirectory, "email-templates/deposit-deleted.ejs")
  let message = await EJSUtil.renderTemplate(emailTemplate, deposit)

 EmailServiceManager.sendEmail(
    "growthspring",
    user.email,
    "Deposit Deleted",
    message
  )
}

//helper functions
export function _calculatePoints(depositAmount){
  return Math.floor((depositAmount / 10000) * 5)//Points increased from 3 to 5
}

async function _awardPoints(deposit){
  let points = _calculatePoints(deposit.amount)
  let userId = deposit.depositor._id
  let reason = "Deposit"
  let refId = deposit._id
  await PointServiceManager.awardPoints(userId, points, reason, refId)
}

function _buildDeposit(deposit, user){
  deposit.pointsBefore = user.points
  if (deposit.type == "Permanent"){
    deposit.balanceBefore = user.permanentInvestment.amount
  }
  else{
    deposit.balanceBefore = user.temporaryInvestment.amount
  }

  return deposit
}

async function _recordYearlyDeposit(deposit) {
  let depositDate = new Date(deposit.date);
  const year = depositDate.getFullYear();
  const month = depositDate.getMonth();

  let yearlyDeposit = await DB.query(YearlyDeposit.findOne({year}))

  if (yearlyDeposit){
    await DB.query(YearlyDeposit.updateOne({ year }, {
      $set: {
        total: yearlyDeposit.total + deposit.amount,
        [`monthTotals.${month}`]: yearlyDeposit.monthTotals[month] + deposit.amount
      }
    }))
  }
  else{
    let monthTotals = new Array(12).fill(0)
    monthTotals[month] = deposit.amount
    await DB.query(
      YearlyDeposit.create({
        year,
        total: deposit.amount,
        monthTotals
      })
    )
  }

}

async function _updateYearlyDeposit(currentDeposit, depositUpdate) {
  currentDeposit = {...currentDeposit.toObject(), amount: -currentDeposit.amount}
  await _recordYearlyDeposit(currentDeposit)
  await _recordYearlyDeposit(depositUpdate)
}

async function _deleteYearlyDeposit(deposit) {
  deposit = {...deposit.toObject(), amount: -deposit.amount}
  await _recordYearlyDeposit(deposit)
}

async function _updatePointTransaction(depositId, newDepositAmount){
  const newPoints =  _calculatePoints(newDepositAmount)
  await PointServiceManager.findByRefIdAndUpdatePoints(depositId, newPoints)
}

async function _updateTemporaryInvestment(userId, updates){
  let newUnitsDate = updates[0].endDate
  let {totalDeltaAmount, totalDeltaUnits} = _calculateInvestmentUpdate(updates)
  await UserServiceManager.updateTemporaryInvestment(userId, {
    deltaAmount: totalDeltaAmount,
    deltaUnits: totalDeltaUnits,
    newUnitsDate
  })
}

async function _updatePermanentInvestment(userId, updates){
  let newUnitsDate = updates[0].endDate
  let {totalDeltaAmount, totalDeltaUnits} = _calculateInvestmentUpdate(updates)
  await UserServiceManager.updatePermanentInvestment(userId, {
    deltaAmount: totalDeltaAmount,
    deltaUnits: totalDeltaUnits,
    newUnitsDate
  })
}

function _calculateInvestmentUpdate(updates){
  let totalDeltaUnits = 0
  let totalDeltaAmount = 0
  for(let update of updates){
    let {amount, deltaAmount, startDate, endDate} = update
    startDate = new Date(startDate)
    endDate = new Date(endDate)
    if (startDate > endDate) throw new Errors.InternalServerError("startDate can not be greater than endDate");
    let days = DateUtil.getDaysDifference(startDate, endDate)
    totalDeltaUnits +=  amount * days
    totalDeltaAmount += deltaAmount
  }

  return {totalDeltaAmount, totalDeltaUnits}
}

// This is the current reward version. If the reward calculation changes, increment this number and update the deposit records accordingly.
const CURRENT_REWARD = 2;
export function depositReward(amount, version) {
  if (version === 1) return Math.floor((amount / 10000) * 3);
  if (version === 2) return Math.round(amount * 4 * 1000 / 10000) / 1000;
  throw new Errors.BadRequestError("Unknown deposit reward version");
}

// Called only inside the loan transaction. Never open an independent session.
export async function replaceLoanExcess({ userId, previous, replacements }) {
  const user = await UserServiceManager.getUserById(userId);
  const investment = user.permanentInvestment;
  const now = new Date();
  const eatDay = date => Math.floor((+new Date(date) + 10800000) / 86400000);
  const today = eatDay(now);
  const original = new Map();
  const cash = new Map();
  const years = new Map();
  let balance = investment.amount, points = user.points;
  let units = investment.amount * (today - eatDay(investment.unitsDate));
  function apply(d, sign) {
    const day = eatDay(d.date);
    const date = new Date(day * 86400000);
    const year = date.getUTCFullYear();
    const months = years.get(year) ?? Array(12).fill(0);
    const id = String(d.cashLocation._id);
    const amount = sign * d.amount;
    months[date.getUTCMonth()] += amount;
    years.set(year, months);
    cash.set(id, (cash.get(id) ?? 0) + amount);
    balance += amount;
    units += amount * (today - day);
    points += sign * depositReward(d.amount, d.rewardVersion);
  }
  for (const prior of previous) {
    const d = await Deposit.findOne({
      _id: prior.id, source: "Excess Loan Payment", type: "Permanent",
      "depositor._id": userId, amount: prior.amount,
      date: prior.date, "cashLocation._id": prior.cashLocationId
    });
    if (!d || !d.rewardVersion) throw new Errors.BadRequestError("Verify linked deposit");
    original.set(d._id, d);
    apply(d, -1);
  }
  const additions = [];
  for (const d of replacements) {
    const old = original.get(d._id);
    const row = { ...d, balanceBefore: old?.balanceBefore ?? balance,
      pointsBefore: old?.pointsBefore ?? Math.round(points * 1000) / 1000,
      rewardVersion: old?.rewardVersion ?? CURRENT_REWARD };
    additions.push(row);
    apply(row, 1);
  }
  if (balance < 0 || investment.units + units < 0) {
    throw new Errors.BadRequestError("Insufficient savings or units for correction");
  }
  for (const d of original.values()) {
    if (!additions.some(a => a._id === d._id)) await Deposit.deleteOne({ _id: d._id });
  }
  for (const d of additions) {
    if (original.has(d._id)) await Deposit.replaceOne({ _id: d._id }, d, { runValidators: true });
    else await Deposit.create(d);
  }
  for (const [id, amount] of cash) {
    if (amount) await CashLocationServiceManager.addToCashLocation(id, amount);
  }
  for (const [year, deltas] of years) {
    const record = await YearlyDeposit.findOne({ year });
    const monthTotals = deltas.map((delta, i) => (record?.monthTotals[i] ?? 0) + delta);
    const total = (record?.total ?? 0) + deltas.reduce((a,b) => a+b, 0);
    if (total < 0 || monthTotals.some(n => n < 0)) throw new Errors.BadRequestError("Reconcile yearly deposits");
    await YearlyDeposit.updateOne({ year }, { $set: { total, monthTotals } }, { upsert: true });
  }
  await UserServiceManager.updatePermanentInvestment(userId, {
    deltaAmount: balance - investment.amount, deltaUnits: units, newUnitsDate: now
  });
  await UserServiceManager.applyLoanBenefits(userId, { points: points - user.points });
}
