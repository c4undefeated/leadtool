import { prisma } from "@/lib/prisma";
import type { Prisma } from "@prisma/client";
import { resolveEntitlements, type AccountBillingFields } from "@/lib/billing/entitlements";

export type BusinessSummary = { id: string; name: string };

/** Every ACTIVE (non-archived) business (Company) the account owns — used by the Business Switcher. Bounded implicitly by maxBusinesses (never more than 10 rows in practice). */
export async function listBusinessesForAccount(accountId: string): Promise<BusinessSummary[]> {
  return prisma.company.findMany({
    where: { accountId, archivedAt: null },
    orderBy: { createdAt: "asc" },
    select: { id: true, name: true },
  });
}

export type BusinessManagementRow = {
  id: string;
  name: string;
  createdAt: Date;
  archivedAt: Date | null;
};

/** Every business the account owns, active AND archived — used by the Business Management page. Unlike listBusinessesForAccount, this is never used to populate anything a user could switch INTO an archived workspace with. */
export async function listAllBusinessesForAccount(accountId: string): Promise<BusinessManagementRow[]> {
  return prisma.company.findMany({
    where: { accountId },
    orderBy: { createdAt: "asc" },
    select: { id: true, name: true, createdAt: true, archivedAt: true },
  });
}

export type LifecycleCheck = { allowed: true } | { allowed: false; reason: string };

/**
 * Pure — no I/O — so it's directly unit-testable without a live database,
 * matching this codebase's existing convention (lib/billing/entitlements.ts's
 * resolveEntitlements, lib/dailyScan.ts's isCampaignDue).
 *
 * Blocks archiving an account's LAST active business. This is the entire
 * mechanism behind "last business protection" for archiving: as long as
 * this check holds, an account can never end up with zero active
 * businesses via the archive action, which in turn guarantees
 * canDeleteBusiness below (which requires archivedAt to already be set)
 * can never be satisfied for literally every business an account has.
 */
export function canArchiveBusiness(activeBusinessCount: number): LifecycleCheck {
  if (activeBusinessCount <= 1) {
    return {
      allowed: false,
      reason: "You can't archive your only active business. Create another business first.",
    };
  }
  return { allowed: true };
}

/**
 * Pure. Restoring an archived business re-occupies an active-business slot
 * — blocked if the account is already at its plan's business limit, the
 * same limit enforced when creating a brand-new business
 * (checkBusinessCreationAllowed in lib/billing/entitlements.ts).
 */
export function canRestoreBusiness(activeBusinessCount: number, maxBusinesses: number): LifecycleCheck {
  if (activeBusinessCount >= maxBusinesses) {
    return {
      allowed: false,
      reason: `Restoring this business would put you over your plan's ${maxBusinesses}-business limit. Archive another business first, or upgrade your plan.`,
    };
  }
  return { allowed: true };
}

/**
 * Pure. Permanent deletion requires, in order: the business already
 * archived (deletion is never a one-step action straight from "active" —
 * archive first, confirm it's really the one you meant, then delete),
 * the account having at least one other business left (the second,
 * defense-in-depth half of "last business protection" — canArchiveBusiness
 * above is what actually guarantees this holds, but it's re-checked
 * independently here too), and an exact, case-sensitive match between what
 * the customer typed and the business's real current name.
 */
export function canDeleteBusiness(params: {
  archivedAt: Date | null;
  totalBusinessCount: number;
  confirmName: string;
  actualName: string;
}): LifecycleCheck {
  if (!params.archivedAt) {
    return { allowed: false, reason: "Archive this business before permanently deleting it." };
  }
  if (params.totalBusinessCount <= 1) {
    return { allowed: false, reason: "You can't delete your only business." };
  }
  if (params.confirmName !== params.actualName) {
    return { allowed: false, reason: "The name you typed doesn't match — nothing was deleted." };
  }
  return { allowed: true };
}

/**
 * Pure. Picks the active business a company's users get moved to when
 * their current active business is archived or permanently deleted —
 * always the account's oldest remaining ACTIVE business, so the choice is
 * deterministic rather than arbitrary. Returns null only if every other
 * business on the account is also archived, which canArchiveBusiness
 * guarantees never happens for the business currently being archived
 * (there's always at least one still-active sibling) — callers still
 * handle null defensively rather than assuming that invariant holds
 * forever.
 */
export function pickReplacementCompanyId(
  candidates: { id: string; archivedAt: Date | null }[],
  excludeId: string,
): string | null {
  const replacement = candidates.find((c) => c.id !== excludeId && !c.archivedAt);
  return replacement?.id ?? null;
}

// --- Account-level locking for create/archive/restore ----------------------
//
// canArchiveBusiness/canRestoreBusiness above are correct checks, but
// correct-in-isolation isn't the same as race-free: a plain "read the
// count, decide, then write" sequence (what the original implementation
// did, each step as its own separate query) has a window between the read
// and the write where a second, concurrent request can read the exact same
// stale count and reach the same decision. Two concurrent archive requests
// for two DIFFERENT businesses on an account with exactly 2 active ones can
// each see activeCount = 2, each conclude "fine to archive," and both
// commit — leaving zero active businesses, exactly the outcome
// canArchiveBusiness exists to prevent. The same shape of race applies to
// restoreBusinessCore and createBusinessCore against the plan's business
// limit.
//
// The fix: every operation that changes how many ACTIVE businesses an
// account has takes out a real Postgres lock on that account's own Account
// row (SELECT ... FOR UPDATE) before reading anything it's about to base a
// decision on, and holds that lock for the rest of the same transaction.
// A second concurrent call against the SAME account blocks on acquiring
// that lock until the first transaction commits (or rolls back) — it
// cannot even START reading "the current count" until the first
// transaction's write is already final. Once unblocked, its own read sees
// the first transaction's committed state (Postgres's default READ
// COMMITTED isolation re-reads fresh at each statement rather than
// snapshotting at transaction start), so the recheck after acquiring the
// lock is always based on up-to-date data. This is the same principle
// lib/dailyScan.ts's claimCampaignForScan already relies on (serialize via
// a real database lock, not a plain check-then-act) — a single
// conditional UPDATE there, because the invariant it protects lives on one
// Campaign row; a lock on Account here, because the invariant being
// protected (an account's active-business count) spans multiple Company
// rows that a single row-level conditional UPDATE can't express.
//
// archiveBusinessCore/restoreBusinessCore/createBusinessCore below contain
// the exact same logic lib/actions/business.ts's archiveBusinessAction/
// restoreBusinessAction/createBusinessAction had before this fix — moved
// here, unchanged in behavior, so they can run inside this lock AND be
// exercised directly by a concurrency test without going through Next.js's
// server-action plumbing (revalidatePath/redirect need a real request
// context and can't run inside a plain script or inside this transaction).
// deleteBusinessAction is deliberately NOT part of this lock: permanent
// deletion only ever acts on an already-archived business and checks the
// account's TOTAL business count, not its active count, so it can never
// race its way into zero active businesses — the invariant this lock
// protects is maintained entirely by archive/restore/create.

async function withAccountLock<T>(
  accountId: string,
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT id FROM "Account" WHERE id = ${accountId} FOR UPDATE`;
    return fn(tx);
  });
}

async function lockedAccountBillingFields(
  tx: Prisma.TransactionClient,
  accountId: string,
): Promise<AccountBillingFields | null> {
  return tx.account.findUnique({
    where: { id: accountId },
    select: {
      id: true,
      plan: true,
      subscriptionStatus: true,
      trialEndsAt: true,
      currentPeriodEnd: true,
      cancelAtPeriodEnd: true,
      stripeCustomerId: true,
      stripeSubscriptionId: true,
    },
  });
}

export type LifecycleActionResult = { error?: string; success?: string };

/** The locked core of archiving — see lib/actions/business.ts's archiveBusinessAction for the thin "use server" wrapper (ownership pre-check, revalidatePath on success). */
export async function archiveBusinessCore(accountId: string, companyId: string): Promise<LifecycleActionResult> {
  return withAccountLock(accountId, async (tx) => {
    const company = await tx.company.findFirst({ where: { id: companyId, accountId } });
    if (!company) return { error: "Business not found." };
    if (company.archivedAt) return { error: "This business is already archived." };

    const activeCount = await tx.company.count({ where: { accountId, archivedAt: null } });
    const check = canArchiveBusiness(activeCount);
    if (!check.allowed) return { error: check.reason };

    const siblings = await tx.company.findMany({
      where: { accountId, id: { not: companyId } },
      orderBy: { createdAt: "asc" },
      select: { id: true, archivedAt: true },
    });
    const replacementId = pickReplacementCompanyId(siblings, companyId);

    await tx.company.update({ where: { id: companyId }, data: { archivedAt: new Date() } });
    if (replacementId) {
      await tx.user.updateMany({ where: { accountId, companyId }, data: { companyId: replacementId } });
    }

    return { success: `${company.name} archived. It no longer counts toward your plan's business limit.` };
  });
}

/** The locked core of restoring — see lib/actions/business.ts's restoreBusinessAction for the thin wrapper. */
export async function restoreBusinessCore(accountId: string, companyId: string): Promise<LifecycleActionResult> {
  return withAccountLock(accountId, async (tx) => {
    const company = await tx.company.findFirst({ where: { id: companyId, accountId } });
    if (!company) return { error: "Business not found." };
    if (!company.archivedAt) return { error: "This business isn't archived." };

    const account = await lockedAccountBillingFields(tx, accountId);
    if (!account) return { error: "Account not found." };
    const entitlements = resolveEntitlements(account);

    const activeCount = await tx.company.count({ where: { accountId, archivedAt: null } });
    const check = canRestoreBusiness(activeCount, entitlements.limits.maxBusinesses);
    if (!check.allowed) return { error: check.reason };

    await tx.company.update({ where: { id: companyId }, data: { archivedAt: null } });
    return { success: `${company.name} restored.` };
  });
}

/**
 * The locked core of creating a new business — participates in the SAME
 * account lock as archive/restore, because creating also changes the
 * active-business count against the same plan limit restoreBusinessCore
 * checks. Mirrors checkBusinessCreationAllowed's two messages
 * (lib/billing/entitlements.ts) exactly, rather than calling it directly,
 * since that function reads through the plain (unlocked) prisma client —
 * calling it here would read outside this transaction's lock and defeat
 * the point of taking it. Keep these two messages in sync with
 * checkBusinessCreationAllowed if that function's wording ever changes.
 */
export async function createBusinessCore(accountId: string, userId: string, name: string): Promise<LifecycleActionResult> {
  return withAccountLock(accountId, async (tx) => {
    const account = await lockedAccountBillingFields(tx, accountId);
    if (!account) return { error: "No account on this login." };
    const entitlements = resolveEntitlements(account);
    if (!entitlements.isEntitled) {
      return { error: "Subscribe to a plan to add another business." };
    }

    const activeCount = await tx.company.count({ where: { accountId, archivedAt: null } });
    if (activeCount >= entitlements.limits.maxBusinesses) {
      return { error: `You've reached the ${entitlements.limits.maxBusinesses}-business limit on your current plan.` };
    }

    const company = await tx.company.create({ data: { name, accountId } });
    await tx.user.update({ where: { id: userId }, data: { companyId: company.id } });
    return { success: "created" };
  });
}
