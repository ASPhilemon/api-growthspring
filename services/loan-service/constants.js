// Add versions. Never edit a version already used by an approved contract.
export const CURRENT_VERSION = 1;
export const SYSTEM = "flat";
export const RULES = Object.freeze({
  1: Object.freeze({
    upperRate: 0.025,
    lowerRate: 0.0125,
    referenceMonths: 24,
    pointValue: 1000,
    baselineMultiplier: 1.2,
    onTimeBonusMultiplier: 1.2,
    earlyPaymentBonusMultiplier: 1.2,
    lateReduction: 0.1,
    bonusPointsRestorationRate: 0,
    monthDays: 30,
    graceDays: 7,
    minimumClassificationMonth: 24,
    extraMonths: 6,
  }),
});
export function rules(version = CURRENT_VERSION) {
  if (!Object.hasOwn(RULES, version)) throw new RangeError("Unknown rule version");
  return RULES[version];
}
export const ZONE = "Africa/Nairobi";
export const DAY = 86400000;
export const RATE_SCALE = 1000000; // Four percentage decimal places
