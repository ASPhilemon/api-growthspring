// Calendar days in Uganda. Ignore the time of day once we have the local date.
const millisecondsPerDay = 86400000;
const eastAfricaOffset = 3 * 60 * 60 * 1000;

export function requireValue(condition, message, status = 400) {
  if (!condition) {
    const error = new Error(message);
    error.httpStatus = status;
    throw error;
  }
}

export function dateText(day) {
  return new Date(day * millisecondsPerDay).toISOString().slice(0, 10);
}

export function calendarDay(text) {
  requireValue(
    typeof text === "string" && /^\d{4}-\d{2}-\d{2}$/.test(text),
    "Use YYYY-MM-DD for reporting dates.",
  );
  const day = Date.parse(text) / millisecondsPerDay;
  requireValue(
    Number.isInteger(day) && dateText(day) === text,
    "Invalid date: " + text,
  );
  return day;
}

export function databaseDay(value) {
  if (typeof value === "string" && value.length === 10)
    return calendarDay(value);
  requireValue(
    value instanceof Date || typeof value === "string",
    "Missing savings date.",
    422,
  );
  const timestamp = new Date(value).getTime();
  requireValue(Number.isFinite(timestamp), "Invalid savings date.", 422);
  return Math.floor((timestamp + eastAfricaOffset) / millisecondsPerDay);
}

export function midnight(day) {
  return new Date(day * millisecondsPerDay - eastAfricaOffset);
}
