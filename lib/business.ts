import { prisma } from "@/lib/prisma";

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
