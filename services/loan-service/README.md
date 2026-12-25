# GrowthSpring loan service

Replace the contents of `services/loan-service/` with this folder on a staging branch. Keep the existing parent folder and router mount at `/loans`. This is a backend component for the ES module application, not a standalone server. Integration baseline [8e734b1](https://github.com/ASPhilemon/api-growthspring/tree/8e734b1e159e2f40d1bb2d42d45870d8def24e46).

## External changes before deployment

The ZIP contains only this folder. The snippets below are **manual additions outside the folder**. The two balance writers intentionally fail closed when unavailable. Install them before enabling writes. No historical balances are changed on installation.

| Priority | Host file | Action |
|---|---|---|
| Required | services/user-service/models.js | Add the signed bonus and concurrency counter below. Keep signed Number points. |
| Required | services/user-service/service.js | Add applyLoanBenefits below. Keep getUserById and updateTemporaryInvestment. |
| Required for excess and savings | services/deposit-service/models.js | Remove min 0 from pointsBefore. Preserve the minimum of 1 UGX for deposits. Add the reward version field below. |
| Required for excess and savings | services/deposit-service/service.js | Add replaceLoanExcess and update the ordinary savings path as explained below. |
| Required | cron.js | Register the loan schedule once in the existing worker. |
| Required | db.js, utils/db-util.js | Keep the current transaction helper, default Mongoose connection and transactionAsyncLocalStorage enabled. Run on a replica set or sharded cluster. |
| Required for reliable retries | Client that submits payments | Generate one reference per receipt, reuse it on retries. Handle approval HTTP 409. |
| Later | User dashboard, points history, profits | See the reporting and compatibility notes below. |
| Unchanged | General routes, middleware, cash-location service, email service | Existing exports and admin guards are reused. |

### 1. Member model and balances

Add these fields to the user schema before model compilation.

```js
paymentBehaviorBonus: { type: Number, default: 0 },
loanPolicyRevision: { type: Number, default: 0 },
```

Append this writer to the user service. It uses its existing User and Errors imports. A revision write even when the delta is zero prevents concurrent approvals of different loans using the same member capacity. Read and write through the shared transaction. Permit negative balances for corrections and penalties. Normal transfers and voluntary redemptions must still enforce available points. Positive awards must be accepted even when the new balance remains negative.

<!-- user-writer -->
```js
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
```

Keep this internal to trusted service code. Never register a public balance-write route. Initialize explicitly null revision fields to zero before cutover. Existing members with absent bonus fields start at zero. No bonus is inferred. Later the user writer can delegate to your new points service. That service must not redeem points already subtracted here.

### 2. Deposit integration

In depositSchema add `rewardVersion: Number` with no default. Remove only the nonnegative restriction on pointsBefore. For newly recorded permanent savings use version 2. When editing, keep the original reward version and apply only the difference between old and new awards. For unversioned legacy deposits verify the original award before adjustment. The supplied version 1 formula is the existing floored formula and version 2 awards four points per 10,000 UGX to three places. Do not change old version definitions.

Place the following inside the deposit service using its existing imports. It handles only loan excess. It bypasses the inactive point service, sends no email inside a transaction and owns the deposit share of cash. It also updates savings, money-days and yearly totals. Allow only the loan service to change linked excess deposits. Use a unique year index on YearlyDeposit after verifying one row per year. Set the app timezone to Africa/Nairobi for consistent calendar reporting.

<!-- deposit-writer -->
```js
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
```

For ordinary permanent deposits update _calculatePoints, _awardPoints, _updatePointTransaction, deletion and email previews together. Save rewardVersion on insert. Apply the award once via applyLoanBenefits inside the existing deposit transaction, skip zero awards, and reverse the exact original award on deletion. Do not run the old point service in addition. If preserving an old point-transaction history, reconcile its reference separately. Existing deposit and user validation that forbids negative points must allow signed balances on these internal paths. Temporary savings retain their separate unit logic.

### 3. Scheduled assessments

Add these lines to the root cron.js alongside the existing imports and schedule calls. Keep the worker connected to the same database. Run only one active scheduler. The job is idempotent.

```js
import * as LoanCron from "./services/loan-service/cron.js";

LoanCron.schedule();
```

Run `await LoansServiceManager.assessOverdueLoans()` on worker startup if immediate catch-up is needed. The daily job runs at 00:05 Africa/Nairobi, logs individual failures and can be rerun. Quotes project outstanding assessments. Approvals post them before committing terms. Payment posting reassesses the affected contract.

### 4. Approval and payments

All route names are relative to `/loans` and require the existing signed-in administrator middleware. User JWT must carry _id and fullName. The HTTP response wrapper remains {error, data}. Success for payment now returns the applied payment in data. Single-record queries return plain objects. Configure JSON bodies for PATCH and DELETE.

| Method and path | Contract |
|---|---|
| GET /standard/position/:borrowerId | Member balances, rate, full and available limits |
| GET /standard/quote/:borrowerId?amount=1000000&duration=12 | Indicative quote. Omitting both inputs returns the position |
| POST /initiate | amount, duration in months, earliestDate, optional latestDate, borrowerId, loanType and optional comment |
| POST /approve/:id | sources array of {id, amount}, optional confirmationToken |
| POST /payment/:id | paymentAmount is the **entire cash receipt**, cashLocationId, paymentDate, reference |
| PATCH /:id/payments/:paymentId | reason and at least one of paymentAmount, paymentDate or cashLocationId |
| DELETE /:id/payments/:paymentId | reason in JSON body |
| GET /:id/activities | Before and after allocation history, administrator and reason |
| GET /:id/summary | Current debt and classification |
| GET /:id/statement and /:id/interest | Flat loan statement and monthly breakdown, optional asOf |
| GET /reports/portfolio and /reports/performance | Ongoing balances and member totals. Optional asOf, userId, type |
| GET /reports/payments | Actual receipts, allocations and excess. Optional periodStart, periodEnd, userId |
| GET /reports/interest | New Standard earnings, collection, eligibility and unpaid balance. Optional periodStart, periodEnd, asOf, userId |
| GET /reports/projections | New Standard outstanding amounts by contractual due date. Optional asOf, periodStart, periodEnd, userId |

The original helper routes remain for compatibility, including both spellings of the interest-free principal preview. Use the new quote for flat pricing. The old calculator routes that accept amounts and dates alone retain legacy semantics. Use ISO dates with an explicit offset or YYYY-MM-DD. Use POST /cancel/:id only for pending requests. Loan date always comes from server approval time. Request dates describe the requested window, not the interest start.

If approval returns HTTP 409 with data.requiresConfirmation, show data.quote to the member. Only after confirmation should the admin resubmit the same sources with data.confirmationToken. A further rate or rule change generates another 409. No funds or approval discount are posted until successful approval. Declining leaves the request pending. Insufficient funds, invalid sources and insufficient capacity reject the operation. Approval requires all the money at once.

For each receipt generate a unique UUID on the client before sending. Supply it in reference or the Idempotency-Key header. Repeat the exact reference, date, amount and cash location on retry. The key is scoped to the loan. Identical retries return the existing payment without further credit or email. Conflicting or reversed keys are rejected. Without a key the old interface still works, but a repeated submission is a separate receipt. Protect keys on the client across network failures. Cross-loan duplicate detection is outside this contract.

### 5. Compatibility and deployment checks

- **Existing loans.** Keep the existing loans collection. Missing loanSystem means historical Standard or Interest-Free according to type. This applies to existing pending requests too. New Standard requests receive loanSystem = flat. Do not set a schema default or mass-tag old documents. Unknown tags, including any pilot variable-rate-v1 records, need explicit reconciliation before deployment. Do not reuse prototype approvals without verifying balances and terms.
- **Legacy terms.** The component carries forward the prior bundle's compound calculation, cash and eligible points windows and capitalisation. Untagged loans without monthlyRate use the general MONTHLY_LENDING_RATE (0.02 in the reviewed source). Verify your deployed historical rates and capitalised balances. Do not change the global rate to the new 2.5%. Existing principal and historical payments are preserved. An old payment without an ID stays in its list and cannot be individually addressed by ID. Reversal and replay are available only for new Standard loans whose full allocations are known. No historical audit or automatic balance corrections are performed.
- **Interest-free loans.** Temporary savings use a separate money-day reservation. The existing dashboard eligibility call takes a period in days. Initiation takes a term in months. New approvals record reservedUnits. Verify and restore the original reservation from source records before accepting a payment on an old ongoing Interest-Free loan missing reservedUnits. Do not infer the debit. No ongoing Interest-Free contracts were expected at design time.
- **General constants.** Keep the existing src/config/constants.js file. Legacy and temporary loan calculations import it. No new loan rates need copying there. constants.js in this folder holds immutable versions. Add a new version and advance CURRENT_VERSION for future contracts. Never overwrite a historical version. A change to the math itself needs a versioned implementation and regression tests. Keep pointValue consistent across services. New approvals use the current version and request confirmation on a changed version. The former MIN_EXCESS_DEPOSIT_THRESHOLD is ignored for loan payments.
- **Dashboard.** Existing getLoans, calculateCashInterestDueAmount, calculateStandardLoanLimit and calculateFreeLoanEligibility calls remain. Read projections supply installmentAmount, interestAmount, lastPaymentDate and other legacy display fields without persisting redundant values for new loans. loanLimit is available credit. loanMultiplier is the effective full limit divided by savings, null at zero savings. Unverifiable annual interest returns null and historyComplete = false. The dashboard must eventually handle these values, replace the obsolete rate label with monthlyRate and fix the existing Permanent versus Interest-Free debt filter. No dashboard files are supplied.
- **Reports and profits.** The existing profits service still needs to consume getLoanInterestReport. Do not multiply outstanding principal by a global rate for new loans. Pass the earning period and a collection cutoff asOf. Track previous distributions in the profits service and pay only differences, including later corrections. Prior payouts are never rewritten here. The detailed report lists excluded historical or Interest-Free loans. Account for those separately. The older aggregated-interest endpoint requires verified historical allocations and rejects incomplete records rather than estimating. Portfolio paidPrincipal is the net reduction in principal for legacy loans, which can be negative after capitalisation. Historical portfolio queries reject missing earlier balance breakdowns. Never interpret a missing split as a zero payment.
- **Database.** Use MongoDB 5+ for the date and lookup operators. Build Loan and LoanActivity indexes before introducing concurrent traffic. Confirm the current host DB helper shares the ambient session for all nested operations. Financial methods must be called as top-level transactions. The notification wrapper runs after these calls commit. No external email, webhook or other non-transactional action belongs inside a writer which may be retried. The Express router was tested on Express 5. An older Express 4 application needs promise rejection forwarding.
- **Release.** Test on a disposable database and then a staging copy. Confirm real JWT fields, dates, opening principal, eligible points, cash totals, annual deposit totals and signed benefits. Back up the application and database together before cutover. Stop the old cron worker. Restore the matching code and database together if rolling back after new contracts exist. Never allow the old service to process flat loans.

## Contract conventions

1. Reserve capacity only at approval. Full limit equals 120% of permanent savings plus the positive part of the signed bonus. Subtract outstanding Standard principal and interest across generations for available credit. Temporary loans remain independent. Price against full limit over the 24-month horizon. Charge the monthly rate rounded upward to four percentage decimals, bounded at 1.25% and 2.5%. A decimal 0.0175 displays as 1.7500%. Discount equals gross less contracted whole UGX interest. At 1,000 UGX per point, one thousandth of a point equals one UGX. Deduct only the actual term discount.
2. Flat contractual interest is fixed for the entire term. Cumulative rounding allocates every shilling once. At approval the first month is charged. Day 30 closes month one, day 31 enters month two. Payments clear elapsed interest oldest first, principal, future interest, then deposit all excess. Only the portion applied to debt is payment.amount. Suggested installments do not cause penalties. Settlement requires zero principal and interest.
3. EAT civil days determine aging. Each 30-day loan month earns pro rata interest by elapsed day. Full settlement recognizes any remaining interest immediately. Earned, charged and collected cash are distinct. A payment is attributed to its allocated loan month and then to the oldest earned days of that month. Distributable means collected interest attributable to the selected earning period as of the collection cutoff, before deducting prior payouts. Period endpoints are inclusive civil dates. Projections assume repayment at maturity and exclude unknown future behaviour.
4. The first penalty uses the unpaid contractual balance after seven complete grace days and is dated at maturity. Further assessments use end-of-day balances at each successive 30-day boundary and post the next day. No cash fee. Deduct 10% of unpaid contractual principal plus interest from the signed bonus. Only the actual fall in the protected full limit removes proportional discount-backing points, rounded to 0.001. Preserve surplus points above the rate floor. At month max(24, duration + 6) classification becomes Bad and deductions stop. No assessment at the cutoff. Overdue and Bad filters are disjoint, both remain Ongoing in storage.
5. Ordinary settlement reward is 120% of contracted interest when paid within grace. The additional reward is 120% of interest corresponding to unused principal-days, even if final interest was paid late. Restoration of points is set to zero. Future rewards first offset negative balances. A late payment can forfeit the ordinary reward and still earn the early reward.
6. Corrections replay receipts in EAT date order, breaking ties by recording time and ID. An effective date before approval or a future timestamp is invalid. Recalculate affected splits, linked savings, penalties, settlement and cash together. A correction can reopen a loan. Later contracts remain intact. Changed activity is audited in LoanActivity. A penalty stores only the assessment basis needed to reproduce its point deduction after savings change. A missed assessment with no earlier snapshot uses balances at catch-up time. Existing assessments on other loans are not repriced. Historical reports use the corrected economic timeline. The audit collection preserves prior versions.

## File map

| File | Responsibility |
|---|---|
| constants.js | Versioned new rules and time units |
| models.js | Loan and LoanActivity schemas, indexes and filtered reads |
| schemas.js | Input validation and authenticated actor identities |
| calculations.js | Pure flat pricing, allocation, penalty and reward functions |
| legacy.js | Compound calculations and legacy helper exports |
| interest-free.js | Temporary savings reservations and settlement |
| service.js | Public operations, approvals, corrections and compatibility |
| integrations.js | Database, cash, user, deposit and notification adapters |
| reports.js | On-demand statements, monthly rows and portfolio queries |
| controller.js and routes.js | Express requests, existing admin guards and responses |
| cron.js | Scheduled overdue assessments |
| email-templates/ | Five notification templates. Reminder and overdue templates do not automatically send |
| tests/ | Arithmetic tests and isolated integration fixture |

## Testing

From the repository root with application dependencies installed, use Node 22 or newer. For the isolated integration suite install the dev dependency mongodb-memory-server-core 10.1.4. Node tests need no production credentials. The suite never reads a production database URI. It needs a disposable local mongod binary. The memory-server package can download 7.0.14 or you can set MONGOMS_SYSTEM_BINARY to an installed compatible executable.

```sh
node --test services/loan-service/tests/*.test.js
npm install --save-dev mongodb-memory-server-core@10.1.4
node --test services/loan-service/tests/service.integration.mjs
```

The integration fixture copies selected repository sources to a temporary directory inside the project. It exercises the two example writers above, host validation and transaction utilities, cash service, selected user operations, deposit and user models and EJS rendering. It uses a disposable one-node replica set, bypasses authentication with a test administrator and never delivers email. Keep the snippet markers in this guide for fixture extraction. The fixture targets the reviewed repository layout. Re-run against your actual installed writers and login flow in staging before rollout.
