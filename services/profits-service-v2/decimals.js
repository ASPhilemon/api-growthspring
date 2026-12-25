import { requireValue } from "./dates.js";

// Use a common integer scale so even long fractional balances can be added
// without rounding each deposit. Only the final earnings use whole shillings.
const places = 18;
const scale = 10n ** BigInt(places);

export function scaled(value, label) {
  if (value?._bsontype === "Decimal128") value = value.toString();
  const message =
    "Invalid " +
    label +
    ". Expected a decimal number with at most 18 fractional digits.";
  requireValue(
    typeof value === "string" || typeof value === "number",
    message,
    422,
  );
  const text = String(value).trim();
  const parts = /^([+-]?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(text);
  requireValue(parts && text.length <= 100, message, 422);
  const [, sign, whole, fraction = "", exponent = "0"] = parts;
  const shift = places + Number(exponent) - fraction.length;
  requireValue(Math.abs(shift) <= 100, message, 422);
  let result = BigInt(whole + fraction);
  if (shift >= 0) {
    result *= 10n ** BigInt(shift);
  } else {
    const divisor = 10n ** BigInt(-shift);
    requireValue(result % divisor === 0n, message, 422);
    result /= divisor;
  }
  requireValue(result <= BigInt(Number.MAX_SAFE_INTEGER) * scale, message, 422);
  return sign === "-" ? -result : result;
}

// Convert back to the existing numeric API format only at the output boundary.
export function asNumber(value) {
  requireValue(
    value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER) * scale,
    "Unit or balance total out of range.",
    422,
  );
  const fraction = String(value % scale).padStart(places, "0");
  return Number(String(value / scale) + "." + fraction);
}
