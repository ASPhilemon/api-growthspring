import Joi from "joi";
import mongoose from "mongoose";
import { check } from "./calculations.js";
const id = Joi.string().hex().length(24);
const amount = Joi.number().integer().positive().max(Number.MAX_SAFE_INTEGER);
const date = Joi.date().iso();
export const request = Joi.object({
  amount: amount.required(),
  duration: amount.required(),
  borrowerId: id.required(),
  earliestDate: date.required(),
  latestDate: date.min(Joi.ref("earliestDate")),
  loanType: Joi.string().valid("Standard", "Interest-Free").required(),
  comment: Joi.string().allow(""),
});
export const funding = Joi.array()
  .items(Joi.object({ id: id.required(), amount: amount.required() }))
  .min(1);
export const payment = Joi.object({
  paymentAmount: amount.required(),
  cashLocationId: id.required(),
  paymentDate: date.required(),
  reference: Joi.string().trim().min(1).max(150),
});
export const correction = Joi.object({
  paymentAmount: amount,
  cashLocationId: id,
  paymentDate: date,
  reason: Joi.string().trim().required(),
}).or("paymentAmount", "cashLocationId", "paymentDate");
export function validate(schema, input) {
  const { error, value } = schema.required().validate(input);
  check(!error, error?.message);
  return value;
}
export function objectId(value) {
  check(mongoose.isObjectIdOrHexString(value), "Invalid identifier");
  return new mongoose.Types.ObjectId(value);
}
export function actor(user) {
  check(user?.fullName, "An authenticated user is required");
  return { id: objectId(user._id ?? user.id), name: user.fullName };
}
