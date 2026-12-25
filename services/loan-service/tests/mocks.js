// Integration harness builds only a temporary sibling application. It never connects to the host database.
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
export async function fixture() {
  const folder = fileURLToPath(new URL("../", import.meta.url));
  const root = path.resolve(folder, "../..");
  const dir = await fs.mkdtemp(path.join(root, ".loan-tests-"));
  const read = (file) => fs.readFile(path.join(root, file), "utf8");
  async function write(file, content) {
    const dest = path.join(dir, file);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.writeFile(dest, content);
  }
  const instructions = await read("services/loan-service/README.md");
  const writer = (name) =>
    instructions
      .split("<!-- " + name + " -->")[1]
      .split("```")[1]
      .slice(2);
  for (const file of [
    "utils/db-util.js",
    "utils/error-util.js",
    "utils/http-response-util.js",
    "utils/validator-util.js",
    "src/config/constants.js",
    "services/cash-location-service/service.js",
    "services/cash-location-service/models.js",
    "services/cash-location-service/schemas.js",
    "services/user-service/schemas.js",
  ]) {
    await write(file, await read(file));
  }
  await fs.cp(folder, path.join(dir, "services/loan-service"), { recursive: true });
  await write(
    "middleware.js",
    "export const requireUser=(req,res,next)=>next(), requireAdmin=requireUser;",
  );
  await write(
    "services/email-service/service.js",
    `
    import ejs from 'ejs';
    export const notices=[];
    export async function sendEmailWithTemplate({templatesPath,templateName,templateData}){
      notices.push(await ejs.renderFile(templatesPath+templateName,templateData));
    }`,
  );
  await write(
    "services/user-service/models.js",
    (await read("services/user-service/models.js")).replace(
      /const User\s*=\s*mongoose\.model\(/,
      "userSchema.add({paymentBehaviorBonus:Number,loanPolicyRevision:Number});const User  = mongoose.model(",
    ),
  );
  const user = await read("services/user-service/service.js");
  const section = (start, end) =>
    user.slice(
      user.indexOf("export async function " + start + "("),
      user.indexOf("export async function " + end + "("),
    );
  await write(
    "services/user-service/service.js",
    `
    import {User} from './models.js';
    import * as Schemas from './schemas.js';
    import * as Validator from '../../utils/validator-util.js';
    import * as DB from '../../utils/db-util.js';
    import * as Errors from '../../utils/error-util.js';
    ` +
      section("getUserById", "getUserByEmail") +
      section("updatePermanentInvestment", "deleteUser") +
      writer("user-writer"),
  );
  await write(
    "services/deposit-service/models.js",
    (await read("services/deposit-service/models.js")).replace(
      /pointsBefore:\s*\{\s*type: Number,\s*min: 0,/,
      "rewardVersion:Number,pointsBefore:{type:Number,",
    ),
  );
  await write(
    "services/deposit-service/service.js",
    `
    import {Deposit,YearlyDeposit} from './models.js';
    import * as Errors from '../../utils/error-util.js';
    import * as UserServiceManager from '../user-service/service.js';
    import * as CashLocationServiceManager from '../cash-location-service/service.js';
  ` + writer("deposit-writer"),
  );
  return dir;
}
