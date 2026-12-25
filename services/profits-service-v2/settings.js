// Set this to the first day of the first undistributed period.
// Subsequent dates are read from the last successful distribution.
export const firstStartDate = "2026-01-01";

// Mongoose model names, not collection names. Change only if your app differs.
export const userModelName = "user";
export const depositModelName = "deposit";

// Leave disabled until the updated models and indexes are installed.
export const distributionEnabled = false;

// Only enable after createDeposit uses the supplied Mongo session for every write.
export const reinvestmentEnabled = false;
