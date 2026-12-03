// Delete an application's copy of a sensitive problem report (§8.4.1 F).
// Requires an explicit project and receipt number. The default is a read-only preview.
import { loadFunctionsModule, operatorOf, parseArgs } from "./accounts-cli.ts";

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const project = args.project;
  const number = args.report;
  if (typeof project !== "string" || !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project) ||
      typeof number !== "string" || !/^R-\d{8}-\d{4}$/.test(number)) {
    throw new Error("Usage: node scripts/delete-problem-report.ts --project <project-id> --report <receipt-number> [--apply --operator <operator-email>]");
  }
  const { db } = loadFunctionsModule<typeof import("../functions/src/lib/firebase")>(project, "lib/firebase.js");
  const matches = db.collection("problemReports").where("reportNumber", "==", number).limit(2);
  if (args.apply !== true) {
    console.log(`Dry run: ${(await matches.get()).size} matching report(s).`);
    return;
  }
  const operator = operatorOf(args);
  const { writeAudit } = loadFunctionsModule<typeof import("../functions/src/lib/audit")>(project, "lib/audit.js");
  const deleted = await db.runTransaction(async (tx) => {
    const { docs } = await tx.get(matches);
    if (docs.length > 1) throw new Error("More than one report matched; no report was deleted.");
    const [report] = docs;
    if (!report) return false;
    tx.delete(report.ref);
    writeAudit(tx, { action: "problem_report.delete", actor: "operator", target: report.ref.path, details: { operator } });
    return true;
  });
  console.log(deleted ? "Deleted one application copy." : "No matching report remained.");
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "Unknown error";
  console.error(`Report deletion failed: ${message}`);
  process.exitCode = 1;
});
