/**
 * Deterministic, pure-logic checks for the Business/Workspace Management
 * lifecycle (lib/business.ts's canArchiveBusiness, canRestoreBusiness,
 * canDeleteBusiness, pickReplacementCompanyId). No network, no database,
 * no API key needed.
 *
 * What this deliberately does NOT cover (needs a live database): the
 * actual server actions in lib/actions/business.ts end-to-end — ownership
 * re-verification against another account's business, the archive/delete
 * transactions' real multi-row effects (reassigning OTHER users on the
 * account, cascading deletes across Campaign/Conversation/Opportunity/
 * EngagementRecommendation/CommentDraft/DMDraft/Activity, the
 * $transaction's atomicity itself), lib/dailyScan.ts's candidate query
 * actually excluding an archived company's campaigns, and
 * isCompanyEligibleForScanning's archived-company short-circuit against a
 * real row. Those need live sandbox verification against the actual
 * Supabase project, the same way prior phases of this codebase verified
 * DB-dependent behavior.
 *
 * Run with: npx tsx scripts/testBusinessManagement.ts
 */
import { canArchiveBusiness, canRestoreBusiness, canDeleteBusiness, pickReplacementCompanyId } from "@/lib/business";

let pass = 0;
let fail = 0;
const failures: string[] = [];

function check(id: string, condition: boolean, detail: string) {
  process.stdout.write(`  ${id.padEnd(80)} `);
  if (condition) {
    pass += 1;
    console.log("PASS");
  } else {
    fail += 1;
    failures.push(`${id}: ${detail}`);
    console.log(`FAIL  ${detail}`);
  }
}

function main() {
  console.log("Running business-management pure-logic checks...\n");

  // --- canArchiveBusiness: last-business protection ---
  check(
    "canArchiveBusiness: blocked when it's the account's only active business",
    canArchiveBusiness(1).allowed === false,
    "expected false — archiving the only active business would strand the account with no usable workspace",
  );
  check(
    "canArchiveBusiness: blocked for a somehow-zero active count too (defensive)",
    canArchiveBusiness(0).allowed === false,
    "expected false",
  );
  check(
    "canArchiveBusiness: allowed with 2 active businesses",
    canArchiveBusiness(2).allowed === true,
    "expected true",
  );
  check(
    "canArchiveBusiness: allowed with many active businesses",
    canArchiveBusiness(10).allowed === true,
    "expected true",
  );

  // --- canRestoreBusiness: plan-limit protection ---
  check(
    "canRestoreBusiness: blocked when already at the plan's business limit",
    canRestoreBusiness(3, 3).allowed === false,
    "expected false — restoring would push the account over its plan's 3-business limit",
  );
  check(
    "canRestoreBusiness: blocked when somehow already over the limit",
    canRestoreBusiness(4, 3).allowed === false,
    "expected false",
  );
  check(
    "canRestoreBusiness: allowed with room under the limit",
    canRestoreBusiness(1, 3).allowed === true,
    "expected true",
  );

  // --- canDeleteBusiness: archive-first, last-business, and typed-name confirmation ---
  check(
    "canDeleteBusiness: blocked if not archived yet",
    canDeleteBusiness({ archivedAt: null, totalBusinessCount: 2, confirmName: "Acme", actualName: "Acme" }).allowed === false,
    "expected false — deletion must always go through archive first",
  );
  check(
    "canDeleteBusiness: blocked if it's the account's only business, even though archived",
    canDeleteBusiness({ archivedAt: new Date(), totalBusinessCount: 1, confirmName: "Acme", actualName: "Acme" }).allowed === false,
    "expected false — last-business protection",
  );
  check(
    "canDeleteBusiness: blocked on a confirmation-name mismatch",
    canDeleteBusiness({ archivedAt: new Date(), totalBusinessCount: 2, confirmName: "acme", actualName: "Acme" }).allowed === false,
    "expected false — exact, case-sensitive match required",
  );
  check(
    "canDeleteBusiness: blocked on an empty confirmation",
    canDeleteBusiness({ archivedAt: new Date(), totalBusinessCount: 2, confirmName: "", actualName: "Acme" }).allowed === false,
    "expected false",
  );
  check(
    "canDeleteBusiness: allowed once archived, not the last business, and the name matches exactly",
    canDeleteBusiness({ archivedAt: new Date(), totalBusinessCount: 2, confirmName: "Acme", actualName: "Acme" }).allowed === true,
    "expected true",
  );

  // --- pickReplacementCompanyId: deterministic reassignment target ---
  const siblings = [
    { id: "b1", archivedAt: new Date("2026-01-01") },
    { id: "b2", archivedAt: null },
    { id: "b3", archivedAt: null },
  ];
  check(
    "pickReplacementCompanyId: skips archived siblings, picks the first active one",
    pickReplacementCompanyId(siblings, "target") === "b2",
    `expected b2, got ${pickReplacementCompanyId(siblings, "target")}`,
  );
  check(
    "pickReplacementCompanyId: never picks the excluded id itself even if it's active",
    pickReplacementCompanyId([{ id: "self", archivedAt: null }, { id: "other", archivedAt: null }], "self") === "other",
    "expected other",
  );
  check(
    "pickReplacementCompanyId: returns null when every sibling is archived",
    pickReplacementCompanyId([{ id: "b1", archivedAt: new Date() }], "target") === null,
    "expected null",
  );
  check(
    "pickReplacementCompanyId: returns null with no siblings at all",
    pickReplacementCompanyId([], "target") === null,
    "expected null",
  );

  console.log(`\n${pass} passed, ${fail} failed.`);
  if (failures.length > 0) {
    console.log("\nFailures:");
    for (const f of failures) console.log(`  - ${f}`);
  }
  process.exit(fail > 0 ? 1 : 0);
}

main();
