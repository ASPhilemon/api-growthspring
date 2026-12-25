import path from "path"
import { Appearance, User } from "./models.js"
import fs from "fs"
import mongoose from "mongoose"
import { fileURLToPath } from "url"
import * as EJS from "../../utils/ejs-util.js"

const fileURL = import.meta.url
const filePath = fileURLToPath(fileURL)
const moduleDirectory = path.dirname(filePath)
const publicDirectory = path.join(moduleDirectory, "..", "..", "public")

//utils
import * as DB from "../../utils/db-util.js"
import * as Errors from "../../utils/error-util.js"
import * as DateUtil from "../../utils/date-util.js"
import * as Validator from "../../utils/validator-util.js"


//collaborator services
import * as AuthServiceManager from "../auth-service/service.js"
import * as PointServiceManager from "../point-service/service.js"
import * as EmailServiceManager from "../email-service/service.js"

import * as Schemas from "./schemas.js"

// Preserve imports used by other services.
export { getUserDashboard, getAdminDashboard } from "./dashboard.js"

export async function getUsers(filter={}){
  const users = await DB.query(User.find(filter))
  return users
}

export async function getUserById(userId){
  Validator.schema(Schemas.getUserById, userId)
  const user = await DB.query(User.findById(userId))
  if (!user) throw new Errors.NotFoundError("Failed to find user")
  return user
}

export async function getUserByEmail(email){
  Validator.schema(Schemas.getUserByEmail, email)
  const user = await DB.query(User.findOne({email}))
  if (!user) throw new Errors.NotFoundError("Failed to find user")
  return user
}

export async function getUserDashboardAppearance(userId){
  return DB.query(Appearance.findOne({ userId }))
}

export async function changeUserDashboardAppearance(userId, layOut, color) {
  await DB.query(Appearance.findOneAndUpdate(
    { userId }, { $set: { layout: layOut, color } }, { upsert: true, runValidators: true }
  ))
}


export async function createUser(user){
  Validator.schema(Schemas.createUser, user)
  user = _buildUser(user)
  const appearance = {
    userId: user._id,
    layout: "Layout 1",
    color: "gold"
  }
  await DB.transaction(async () => {
    await User.create(user)
    await Appearance.create(appearance)
    await AuthServiceManager.createPassword(user._id, user.fullName, user.email)
  })
  await sendUserCreatedEmail(user)
}

export async function updateUser(userId, update){
  Validator.schema(Schemas.updateUser, {userId, update})
  await DB.transaction(async()=>{
    const user = await getUserById(userId)
    user.set(update)
    await user.save()
  })
}

export async function updateUserRestricted(userId, update){
  Validator.schema(Schemas.updateUserRestricted, {userId, update})
  await updateUser(userId, update)
}

export async function updateUserPhoto(userId, tempPhotoPath){
  Validator.schema(Schemas.updateUserPhoto, {userId, tempPhotoPath})
  let user
  try{
    user = await getUserById(userId)
  }
  catch(err){
    //remove uploaded photo if user was not found
    if (err instanceof Errors.NotFoundError){
      fs.unlink(tempPhotoPath, (err)=>{
        if(err) throw new Errors.InternalServerError("An error occured deleting uploaded photo", err);
      })
    }

    throw err
  }

  const currentTime = DateUtil.getToday().getTime()
  const fileName = `img/profile-photos/${user.fullName}-${currentTime}.jpg`;
  const permPhotoPath = path.join(publicDirectory, fileName);

  //move photo to the public directory
  try{
    fs.mkdirSync(path.dirname(permPhotoPath), { recursive: true });
    fs.renameSync(tempPhotoPath, permPhotoPath)
  }
  catch(err){
    throw new Errors.InternalServerError("An error occured saving photo",  err)
  }

  //save photo reference to database
  user.photoURL = fileName
  await user.save()
}

export async function deleteUserPhoto(userId){
  Validator.schema(Schemas.deleteUserPhoto, userId)
  const user = await getUserById(userId)
  if (!user.photoURL){
    throw new Errors.BadRequestError("Failed to delete photo, photo not found")
  }
  const fileName = user.photoURL
  const filePath = path.join(publicDirectory, fileName);
  try{
    fs.unlinkSync(filePath)
  }
  catch(err){
    throw new Errors.InternalServerError("An error occured deleting photo", err)
  }

  //update user
  user.photoURL = ""
  await user.save()
}

export async function addPoints(userId, points){
  Validator.schema(Schemas.addPoints, {userId, points})
  await DB.transaction(async()=>{
    const user = await getUserById(userId)
    if (user.points + points < 0) {
      throw new Errors.BadRequestError("Insufficient points balance")
    }

    await User.updateOne({_id: userId}, {$inc: {points}})
    })
}

// Internal writer used inside loan-service transactions.
export async function applyLoanBenefits(userId, { points = 0, paymentBehaviorBonus = 0 }) {
  if (!Number.isFinite(points) || !Number.isSafeInteger(paymentBehaviorBonus)) {
    throw new Errors.BadRequestError("Invalid loan balance adjustment");
  }
  const user = await getUserById(userId);
  const next = Math.round((user.points + points) * 1000) / 1000;
  const bonus = (user.paymentBehaviorBonus ?? 0) + paymentBehaviorBonus;
  if (!Number.isFinite(next) || !Number.isSafeInteger(bonus)) {
    throw new Errors.BadRequestError("Invalid member balance");
  }
  const result = await User.updateOne({ _id: userId }, {
    $set: { points: next, paymentBehaviorBonus: bonus },
    $inc: { loanPolicyRevision: 1 }
  });
  if (result.matchedCount !== 1) throw new Errors.BadRequestError("Missing member");
}

export async function transferPoints(senderId, recipientId, points, reason){
  Validator.schema(Schemas.transferPoints, {senderId, recipientId, points, reason})
  await PointServiceManager.transferPoints(senderId, recipientId, points, reason)
}

export async function updatePermanentInvestment(userId, {deltaAmount, deltaUnits, newUnitsDate}){
  Validator.schema(Schemas.updatePermanentInvestment, {userId, update: {
    deltaAmount,
    deltaUnits,
    newUnitsDate,
  }})

  let update = {$set: {}, $inc: {}}
  if (newUnitsDate) update.$set["permanentInvestment.unitsDate"] = newUnitsDate
  if (deltaAmount) update.$inc["permanentInvestment.amount"] = deltaAmount
  if (deltaUnits) update.$inc["permanentInvestment.units"] = deltaUnits
  await DB.query(User.updateOne({_id: userId}, update))
}

export async function updateTemporaryInvestment(userId, {deltaAmount, deltaUnits, newUnitsDate}){
  Validator.schema(Schemas.updateTemporaryInvestment, {userId, update: {
    deltaAmount,
    deltaUnits,
    newUnitsDate
  }})

  let update = {$set: {}, $inc: {}}
  if (newUnitsDate) update.$set["temporaryInvestment.unitsDate"] = newUnitsDate
  if (deltaAmount) update.$inc["temporaryInvestment.amount"] = deltaAmount
  if (deltaUnits) update.$inc["temporaryInvestment.units"] = deltaUnits

  await DB.query(User.updateOne({_id: userId}, update))
}

export async function deleteUser(userId){
  Validator.schema(Schemas.deleteUser, userId)
  await DB.query(User.updateOne({_id: userId}, {
    $set: {
      isActive: false
    }
  }))
}

export async function sendUserCreatedEmail(user){
  await EmailServiceManager.sendEmail(
    "accounts", user.email, "Your GrowthSpring account is ready",
    'Visit <a href="https://auth.growthspringers.com">GrowthSpring</a> to sign in with your registered Google account or use the password reset option to set your password.'
  )
}

export async function sendBirthdayReminder(){
  let birthdayUsers, adminUsers;
  const today = new Date()
  const targetMonth = today.getMonth() + 1
  const targetDay = today.getDate() + 1
  birthdayUsers = await getUsers({"dob.month": targetMonth, "dob.day": targetDay})

  if (birthdayUsers.length == 0) return;
  adminUsers = await getUsers({isAdmin:true})

  const emailTemplate = path.join(moduleDirectory, "email-templates/birthday-reminder.ejs")
  const message = await EJS.renderTemplate(emailTemplate, {users: birthdayUsers.map((user)=>user.fullName)})
  await EmailServiceManager.sendEmail(
    'Growthspring',
    adminUsers.map((user)=>user.email),
    "Tomorrow's Birthdays",
    message
  )
}

export async function sendBirthdayCelebration(){
  let birthdayUsers;
  const today = new Date()
  const targetMonth = today.getMonth() + 1
  const targetDay = today.getDate()
  birthdayUsers = await getUsers({"dob.month": targetMonth, "dob.day": targetDay})

  if (birthdayUsers.length == 0) return;

  const emailTemplate = path.join(moduleDirectory, "email-templates/birthday-celebration.ejs")

  for (let user of birthdayUsers){
    const message = await EJS.renderTemplate(emailTemplate, {user: user.fullName})
    await EmailServiceManager.sendEmail(
      'Growthspring',
      user.email,
      "Happy Birthday",
      message
    )
  }
}

//helpers
function _buildUser(user){
  user = {
    ...user,
    _id: new mongoose.Types.ObjectId().toHexString(),
    membershipDate: DateUtil.getToday(),
    permanentInvestment: {
      amount: 0,
      units: 0,
      unitsDate: DateUtil.getToday()
    },
    temporaryInvestment: {
      amount: 0,
      units: 0,
      unitsDate: DateUtil.getToday()
    },
    points: 500,
    isActive: true,
  }

  return user
}
