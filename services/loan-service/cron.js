import cron from "node-cron";
import { ZONE } from "./constants.js";
import { assessOverdueLoans } from "./service.js";
let task;
export function schedule() {
  task ??= cron.schedule(
    "5 0 * * *",
    async () => {
      try {
        await assessOverdueLoans();
      } catch (error) {
        console.error("Loan assessments failed", error.errors ?? error);
      }
    },
    { timezone: ZONE },
  );
  return task;
}
