/**
 * Database-backed checks for Release 1's two required fixes:
 *
 *  Fix 1 (lib/actions/conversations.ts's importConversationCore): an
 *  archived business must never reach runAnalysisForConversation (no
 *  Gemini call, no AI spend) through the manual-import path, the same way
 *  runScanAction already guards the scan path. An active business must be
 *  completely unaffected.
 *
 *  Fix 2 (lib/business.ts's archiveBusinessCore/restoreBusinessCore/
 *  createBusinessCore): concurrent archive/restore/create operations on
 *  the same account must never let active-business-count invariants
 *  (last-business protection, plan-limit enforcement) be violated by a
 *  TOCTOU race, now that each operation takes a `SELECT ... FOR UPDATE`
 *  lock on the owning Account row for the duration of its transaction.
 *
 * REQUIRES a real, reachable Postgres database — this is NOT achievable
 * with mocks, because the whole point is to prove real transaction/locking
 * behavior under genuine concurrent connections. This script was run
 * against a local, throwaway PostgreSQL 16 instance in the sandbox
 * (`leadtool_test` role/database on localhost:5432), schema-synced via
 * `prisma db push` — NOT the production Supabase project. See the final
 * report for why that distinction matters and what it does and doesn't
 * prove.
 *
 * importConversationAction/archiveBusinessAction/restoreBusinessAction/
 * createBusinessAction themselves (the "use server" wrappers) cannot be
 * called from a plain script — requireUser() calls next/headers' cookies(),
 * which throws outside an actual Next.js request. That's why this script
 * calls the *Core functions directly (lib/business.ts's archiveBusinessCore
 * et al., lib/actions/conversations.ts's importConversationCore) — the real
 * production logic, minus only the cookie-based auth lookup and the
 * request-scoped redirect()/revalidatePath() calls, which the wrappers
 * still do and which are not part of what either fix changed.
 *
 * Run with:
 *   DATABASE_URL="postgresql://leadtool_test:leadtool_test@localhost:5432/leadtool_test" \
 *   DIRECT_URL="postgresql://leadtool_test:leadtool_test@localhost:5432/leadtool_test" \
 *   npx tsx scripts/testConcurrencyAndArchiveGuard.ts
 */
import { PrismaClient } from "@prisma/client";
import {
  archiveBusinessCore,
  restoreBusinessCore,
  createBusinessCore,
} from "@/lib/business";
import { importConversationCore } from "@/lib/actions/conversations";

const prisma = new PrismaClient();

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

async function makeAccount(opts: { plan: string; status: string }) {
  return prisma.account.create({
    data: { plan: opts.plan, subscriptionStatus: opts.status },
  });
}

async function makeCompany(accountId: string, name: string, archivedAt: Date | null = null) {
  return prisma.company.create({ data: { accountId, name, archivedAt } });
}

async function makeUser(accountId: string, companyId: string, email: string) {
  return prisma.user.create({
    data: { accountId, companyId, email, passwordHash: "x" },
  });
}

async function activeCount(accountId: string) {
  return prisma.company.count({ where: { accountId, archivedAt: null } });
}

// --- Fix 1: archived-business AI-import guard --------------------------

async function testImportGuard() {
  console.log("\n--- Fix 1: importConversationCore archived-business guard ---\n");

  const account = await makeAccount({ plan: "growth", status: "active" });
  const archivedCompany = await makeCompany(account.id, "Archived Co", new Date());
  const activeCompany = await makeCompany(account.id, "Active Co", null);
  const user = await makeUser(account.id, activeCompany.id, "import-guard@test.local");

  const archivedCampaign = await prisma.campaign.create({
    data: { companyId: archivedCompany.id, name: "c1", sourceType: "manual" },
  });
  const activeCampaign = await prisma.campaign.create({
    data: { companyId: activeCompany.id, name: "c2", sourceType: "manual" },
  });
  await prisma.offer.create({
    data: {
      companyId: archivedCompany.id,
      verticalTemplateKey: "x",
      businessType: "x",
      whatYouSell: "x",
      problemsSolved: "x",
      idealCustomer: "x",
    },
  });
  await prisma.offer.create({
    data: {
      companyId: activeCompany.id,
      verticalTemplateKey: "x",
      businessType: "x",
      whatYouSell: "x",
      problemsSolved: "x",
      idealCustomer: "x",
    },
  });

  // Point the user's active companyId at each company in turn so
  // ownedCampaign-equivalent lookups inside importConversationCore
  // (companyId must match the campaign's own companyId) resolve correctly
  // for each case, exactly like ownedCampaign does for the real action.

  // A fake, syntactically-valid GEMINI_API_KEY is required only to get
  // isAiConfigured() to return true so the code reaches the NEW archived
  // check at all — isAiConfigured() short-circuits before it otherwise.
  // No real key, nothing committed, process-local only.
  const previousKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "fake-test-key-not-a-real-credential";

  try {
    // --- Archived case: must be rejected BEFORE any Conversation row is
    // created and BEFORE runAnalysisForConversation is ever reached (which
    // is what would actually spend Gemini budget).
    await prisma.user.update({ where: { id: user.id }, data: { companyId: archivedCompany.id } });
    const beforeCount = await prisma.conversation.count({ where: { campaignId: archivedCampaign.id } });
    const archivedResult = await importConversationCore(user.id, archivedCampaign.id, {
      originalText: "I really need help with X, does anyone have a recommendation?",
      url: "https://example.com/post/1",
      title: "",
      community: "",
    });
    const afterCount = await prisma.conversation.count({ where: { campaignId: archivedCampaign.id } });

    check(
      "archived business import: returns the archived-specific error",
      archivedResult?.error === "This business is archived — restore it from Business Management to import conversations.",
      `got ${JSON.stringify(archivedResult)}`,
    );
    check(
      "archived business import: no Conversation row created (never reached runAnalysisForConversation)",
      beforeCount === 0 && afterCount === 0,
      `before=${beforeCount} after=${afterCount}`,
    );

    // --- Active case: must NOT be blocked by the archived check, and must
    // reach Conversation creation (proving the guard lets normal imports
    // through unchanged). This does make one real outbound call attempt to
    // Gemini's API with the fake key above — it fails fast on invalid
    // auth (no tokens processed, not a real/billed analysis), and
    // importConversationCore's existing try/catch (unchanged by this fix)
    // converts that into the generic "Analysis is temporarily unavailable"
    // error rather than crashing. That generic error — not the
    // archived-specific one — combined with the Conversation row actually
    // existing afterward, is exactly what proves this request passed the
    // new guard normally.
    await prisma.user.update({ where: { id: user.id }, data: { companyId: activeCompany.id } });
    const activeResult = await importConversationCore(user.id, activeCampaign.id, {
      originalText: "I really need help with X, does anyone have a recommendation?",
      url: "https://example.com/post/2",
      title: "",
      community: "",
    });
    const activeConversationCount = await prisma.conversation.count({ where: { campaignId: activeCampaign.id } });

    check(
      "active business import: not blocked by the archived-specific error",
      activeResult?.error !== "This business is archived — restore it from Business Management to import conversations.",
      `got ${JSON.stringify(activeResult)}`,
    );
    check(
      "active business import: Conversation row was created (guard let it through to the pipeline)",
      activeConversationCount === 1,
      `expected 1, got ${activeConversationCount}`,
    );
  } finally {
    if (previousKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = previousKey;
  }
}

// --- Fix 2: concurrency ---------------------------------------------------

async function testConcurrentArchive() {
  console.log("\n--- Fix 2: concurrent archiveBusinessCore (last-business protection under load) ---\n");

  const account = await makeAccount({ plan: "growth", status: "active" });
  const c1 = await makeCompany(account.id, "Biz A");
  const c2 = await makeCompany(account.id, "Biz B");

  // Two DIFFERENT businesses on the same account, archived concurrently.
  // Sequential calls can never expose the race (the audit's finding was
  // specifically that two concurrent requests can both read the
  // pre-transaction active count before either commits) — these two calls
  // are fired together with Promise.all so both callbacks are genuinely
  // in flight before either's transaction starts, not awaited one after
  // the other.
  const [r1, r2] = await Promise.all([
    archiveBusinessCore(account.id, c1.id),
    archiveBusinessCore(account.id, c2.id),
  ]);

  const succeeded = [r1, r2].filter((r) => r.success).length;
  const finalActive = await activeCount(account.id);

  check(
    "concurrent archive of both businesses: exactly one succeeds, not both",
    succeeded === 1,
    `expected exactly 1 success, got ${succeeded} (r1=${JSON.stringify(r1)}, r2=${JSON.stringify(r2)})`,
  );
  check(
    "concurrent archive of both businesses: account never reaches zero active businesses",
    finalActive === 1,
    `expected 1 active business left, got ${finalActive}`,
  );
}

async function testConcurrentRestore() {
  console.log("\n--- Fix 2: concurrent restoreBusinessCore (plan-limit enforcement under load) ---\n");

  // growth plan: maxBusinesses = 3. Two active + two archived means
  // exactly one more active slot is available — restoring both archived
  // businesses at once must not be allowed to both succeed.
  const account = await makeAccount({ plan: "growth", status: "active" });
  const active1 = await makeCompany(account.id, "Active 1");
  const active2 = await makeCompany(account.id, "Active 2");
  const archived1 = await makeCompany(account.id, "Archived 1", new Date());
  const archived2 = await makeCompany(account.id, "Archived 2", new Date());

  const [r1, r2] = await Promise.all([
    restoreBusinessCore(account.id, archived1.id),
    restoreBusinessCore(account.id, archived2.id),
  ]);

  const succeeded = [r1, r2].filter((r) => r.success).length;
  const finalActive = await activeCount(account.id);

  check(
    "concurrent restore of two archived businesses at the limit boundary: exactly one succeeds",
    succeeded === 1,
    `expected exactly 1 success, got ${succeeded} (r1=${JSON.stringify(r1)}, r2=${JSON.stringify(r2)})`,
  );
  check(
    "concurrent restore: final active count never exceeds the growth plan's 3-business limit",
    finalActive <= 3,
    `expected <= 3, got ${finalActive}`,
  );
  check(
    "concurrent restore: final active count is exactly 3 (2 pre-existing + exactly 1 restored)",
    finalActive === 3,
    `expected exactly 3, got ${finalActive}`,
  );
  void active1;
  void active2;
}

async function testConcurrentCreateAndRestore() {
  console.log("\n--- Fix 2: concurrent createBusinessCore + restoreBusinessCore (shared lock) ---\n");

  // growth plan: maxBusinesses = 3. Two active + one archived means
  // exactly one more active slot is available. Firing a create and a
  // restore at the same time must not let both succeed — this is the
  // user's explicit "all operations that change the active business count
  // must coordinate through the same lock" requirement, proven by mixing
  // the two action types against the same shared slot.
  const account = await makeAccount({ plan: "growth", status: "active" });
  const active1 = await makeCompany(account.id, "Active 1");
  const active2 = await makeCompany(account.id, "Active 2");
  const archived = await makeCompany(account.id, "Archived 1", new Date());
  const user = await makeUser(account.id, active1.id, "create-restore-race@test.local");

  const [createResult, restoreResult] = await Promise.all([
    createBusinessCore(account.id, user.id, "New Co"),
    restoreBusinessCore(account.id, archived.id),
  ]);

  const succeeded = [createResult, restoreResult].filter((r) => r.success).length;
  const finalActive = await activeCount(account.id);

  check(
    "concurrent create + restore at the limit boundary: exactly one succeeds",
    succeeded === 1,
    `expected exactly 1 success, got ${succeeded} (create=${JSON.stringify(createResult)}, restore=${JSON.stringify(restoreResult)})`,
  );
  check(
    "concurrent create + restore: final active count never exceeds the growth plan's 3-business limit",
    finalActive <= 3,
    `expected <= 3, got ${finalActive}`,
  );
  check(
    "concurrent create + restore: final active count is exactly 3 (2 pre-existing + exactly 1 of create/restore)",
    finalActive === 3,
    `expected exactly 3, got ${finalActive}`,
  );
  void active2;
}

// --- Sequential sanity: existing lifecycle behavior unchanged -----------

async function testSequentialSanity() {
  console.log("\n--- Sanity: sequential archive/restore/create/last-business behavior unchanged ---\n");

  const account = await makeAccount({ plan: "starter", status: "active" }); // maxBusinesses = 1
  const only = await makeCompany(account.id, "Only Co");

  const blocked = await archiveBusinessCore(account.id, only.id);
  check(
    "last-business protection still blocks archiving an account's only active business (sequential)",
    blocked.error === "You can't archive your only active business. Create another business first.",
    `got ${JSON.stringify(blocked)}`,
  );

  const otherAccount = await makeAccount({ plan: "growth", status: "active" });
  const crossAttempt = await archiveBusinessCore(otherAccount.id, only.id);
  check(
    "cross-account archive attempt still fails ownership check (sequential)",
    crossAttempt.error === "Business not found.",
    `got ${JSON.stringify(crossAttempt)}`,
  );

  const second = await makeCompany(account.id, "Second Co");
  const archived = await archiveBusinessCore(account.id, second.id);
  check(
    "archiving a second business on the same account succeeds once there are two active (sequential)",
    !!archived.success,
    `got ${JSON.stringify(archived)}`,
  );

  const restored = await restoreBusinessCore(account.id, second.id);
  check(
    "restoring on the starter plan (maxBusinesses=1), already at 1 active, is correctly blocked by the plan limit (sequential)",
    restored.error === "Restoring this business would put you over your plan's 1-business limit. Archive another business first, or upgrade your plan.",
    `got ${JSON.stringify(restored)}`,
  );
}

async function cleanup() {
  await prisma.conversation.deleteMany({});
  await prisma.offer.deleteMany({});
  await prisma.campaign.deleteMany({});
  await prisma.user.deleteMany({});
  await prisma.company.deleteMany({});
  await prisma.account.deleteMany({});
}

async function main() {
  console.log("Running Fix 1 + Fix 2 database-backed checks against a real Postgres instance...");
  await cleanup();
  try {
    await testImportGuard();
    await testConcurrentArchive();
    await testConcurrentRestore();
    await testConcurrentCreateAndRestore();
    await testSequentialSanity();
  } finally {
    await cleanup();
    await prisma.$disconnect();
  }

  console.log(`\n${pass} passed, ${fail} failed.`);
  if (failures.length > 0) {
    console.log("\nFailures:");
    for (const f of failures) console.log(`  - ${f}`);
  }
  process.exit(fail > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
