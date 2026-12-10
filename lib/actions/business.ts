"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { requireUser } from "@/lib/auth";
import { checkBusinessCreationAllowed, countBusinesses, countAllBusinesses, getAccountEntitlements } from "@/lib/billing/entitlements";
import { canArchiveBusiness, canRestoreBusiness, canDeleteBusiness, pickReplacementCompanyId } from "@/lib/business";

export type BusinessActionState = { error?: string; success?: string } | undefined;

/**
 * Creates a new business (Company) under the caller's account and makes
 * it their active business, then sends them through the existing
 * onboarding flow (completeOnboardingAction, lib/actions/onboarding.ts)
 * to collect its Offer profile — reused entirely unmodified, since that
 * action already keys off `user.companyId` (the active business) with no
 * awareness of accounts at all.
 */
export async function createBusinessAction(_prev: BusinessActionState, formData: FormData): Promise<BusinessActionState> {
  const user = await requireUser();
  if (!user.accountId) return { error: "No account on this login." };

  const name = String(formData.get("name") || "").trim();
  if (!name) return { error: "Name your business." };

  // Server-authoritative limit check — never trust a frontend "you can add
  // another business" state. Re-verified here regardless of what the
  // business-switcher UI already showed. countBusinesses only counts
  // ACTIVE businesses (lib/billing/entitlements.ts), so an archived
  // business never blocks creating a new one.
  const entitlement = await checkBusinessCreationAllowed(user.accountId);
  if (!entitlement.allowed) return { error: entitlement.reason };

  const company = await prisma.company.create({ data: { name, accountId: user.accountId } });
  await prisma.user.update({ where: { id: user.id }, data: { companyId: company.id } });

  redirect("/onboarding");
}

/** Renames the caller's currently ACTIVE business only — never another business, even one the same account owns. */
export async function renameBusinessAction(formData: FormData): Promise<void> {
  const user = await requireUser();
  const name = String(formData.get("name") || "").trim();
  if (!user.companyId || !name) return;

  await prisma.company.update({ where: { id: user.companyId }, data: { name } });
  revalidatePath("/", "layout");
}

/**
 * Renames ANY business the account owns (not just the currently active
 * one) — used by the Business Management page, where every business in
 * the account is listed and editable regardless of which one is active.
 * Ownership re-verified server-side via the same accountId check every
 * other business action here uses; never trusts a client-supplied
 * companyId on its own.
 */
export async function renameAnyBusinessAction(_prev: BusinessActionState, formData: FormData): Promise<BusinessActionState> {
  const user = await requireUser();
  const companyId = String(formData.get("companyId") || "");
  const name = String(formData.get("name") || "").trim();
  if (!user.accountId || !companyId) return { error: "Invalid request." };
  if (!name) return { error: "Business name can't be empty." };

  const owned = await prisma.company.findFirst({ where: { id: companyId, accountId: user.accountId }, select: { id: true } });
  if (!owned) return { error: "Business not found." };

  await prisma.company.update({ where: { id: companyId }, data: { name } });
  revalidatePath("/", "layout");
  revalidatePath("/settings/business");
  return { success: "Renamed." };
}

/**
 * Switches the caller's active business. The target company id always
 * comes from client input (a form field / link) and is NEVER trusted on
 * its own — this re-verifies server-side that it actually belongs to the
 * caller's own account before switching anything, so a manipulated
 * companyId can't attach another account's business as "active." Also
 * requires the target not be archived — an archived business can never
 * become anyone's active workspace, the same silent-ignore treatment as a
 * companyId that doesn't belong to this account at all.
 */
export async function switchBusinessAction(formData: FormData): Promise<void> {
  const user = await requireUser();
  const companyId = String(formData.get("companyId") || "");
  if (!user.accountId || !companyId) return;

  const owned = await prisma.company.findFirst({
    where: { id: companyId, accountId: user.accountId, archivedAt: null },
    select: { id: true },
  });
  if (!owned) return; // silently ignore — not a business this account owns, or it's archived

  await prisma.user.update({ where: { id: user.id }, data: { companyId: owned.id } });
  revalidatePath("/", "layout");
  redirect("/dashboard");
}

/**
 * Archives a business: excludes it from the Business Switcher and from
 * all scanning (lib/dailyScan.ts, lib/billing/entitlements.ts's
 * isCompanyEligibleForScanning, lib/actions/conversations.ts's
 * runScanAction), while preserving every historical row underneath it
 * untouched. Blocked if this is the account's only active business
 * (canArchiveBusiness) — see lib/business.ts's doc comment on how that
 * single check is what makes "last business protection" hold for both
 * archiving and permanent deletion.
 *
 * Reassigns EVERY user on the account currently pointed at this business
 * (not just the caller — an account can have teammates) to the account's
 * oldest remaining active business, inside the same transaction as the
 * archive write, so no one is ever left with an archived business as
 * their active workspace.
 */
export async function archiveBusinessAction(_prev: BusinessActionState, formData: FormData): Promise<BusinessActionState> {
  const user = await requireUser();
  const companyId = String(formData.get("companyId") || "");
  if (!user.accountId || !companyId) return { error: "Invalid request." };

  const company = await prisma.company.findFirst({ where: { id: companyId, accountId: user.accountId } });
  if (!company) return { error: "Business not found." };
  if (company.archivedAt) return { error: "This business is already archived." };

  const activeCount = await countBusinesses(user.accountId);
  const check = canArchiveBusiness(activeCount);
  if (!check.allowed) return { error: check.reason };

  await prisma.$transaction(async (tx) => {
    const siblings = await tx.company.findMany({
      where: { accountId: user.accountId!, id: { not: companyId } },
      orderBy: { createdAt: "asc" },
      select: { id: true, archivedAt: true },
    });
    const replacementId = pickReplacementCompanyId(siblings, companyId);

    await tx.company.update({ where: { id: companyId }, data: { archivedAt: new Date() } });

    if (replacementId) {
      await tx.user.updateMany({
        where: { accountId: user.accountId!, companyId },
        data: { companyId: replacementId },
      });
    }
  });

  revalidatePath("/", "layout");
  revalidatePath("/settings/business");
  return { success: `${company.name} archived. It no longer counts toward your plan's business limit.` };
}

/**
 * Restores an archived business to active. Blocked if the account is
 * already at its plan's business limit (canRestoreBusiness) — restoring
 * re-occupies a slot exactly like creating a new business would, so it's
 * gated by the same limit, re-checked server-side.
 */
export async function restoreBusinessAction(_prev: BusinessActionState, formData: FormData): Promise<BusinessActionState> {
  const user = await requireUser();
  const companyId = String(formData.get("companyId") || "");
  if (!user.accountId || !companyId) return { error: "Invalid request." };

  const company = await prisma.company.findFirst({ where: { id: companyId, accountId: user.accountId } });
  if (!company) return { error: "Business not found." };
  if (!company.archivedAt) return { error: "This business isn't archived." };

  const [activeCount, entitlements] = await Promise.all([
    countBusinesses(user.accountId),
    getAccountEntitlements(user.accountId),
  ]);
  const check = canRestoreBusiness(activeCount, entitlements.limits.maxBusinesses);
  if (!check.allowed) return { error: check.reason };

  await prisma.company.update({ where: { id: companyId }, data: { archivedAt: null } });
  revalidatePath("/", "layout");
  revalidatePath("/settings/business");
  return { success: `${company.name} restored.` };
}

/**
 * Permanently deletes a business and everything under it. Requires, in
 * order (canDeleteBusiness, lib/business.ts): the business already
 * archived, the account having at least one other business, and an
 * exact, case-sensitive match between `confirmName` and the business's
 * real current name — never trusts a client-side "names match" check on
 * its own, since this is irreversible.
 *
 * Deletes bottom-up inside one transaction. Most of a campaign's children
 * (Keyword, SearchSurface, DiscoveryTerm, XDiscoveryPhrase,
 * CommunityCandidate, ScanRun and ScanRun's own children) already cascade
 * from Campaign via onDelete: Cascade in the schema — only Conversation
 * and everything hanging off it (Opportunity, EngagementRecommendation,
 * CommentDraft/DMDraft, Activity) does NOT cascade (by design — see
 * prisma/schema.prisma), so those are deleted explicitly before the
 * Campaign rows themselves. No blind cascading delete at the Company
 * level: this never touches Account, StripeWebhookEvent, or any other
 * account's data, and the account's own Stripe customer/subscription
 * fields live on Account, never on Company, so a business deletion can
 * never cancel or orphan the account's billing.
 *
 * Any User still pointing at this company (shouldn't normally happen —
 * archiving already reassigns everyone off it — but checked again here
 * defensively) is moved to the account's oldest remaining active business
 * before the Company row itself is removed, so no User.companyId is ever
 * left dangling.
 */
export async function deleteBusinessAction(_prev: BusinessActionState, formData: FormData): Promise<BusinessActionState> {
  const user = await requireUser();
  const companyId = String(formData.get("companyId") || "");
  const confirmName = String(formData.get("confirmName") || "").trim();
  if (!user.accountId || !companyId) return { error: "Invalid request." };

  const company = await prisma.company.findFirst({ where: { id: companyId, accountId: user.accountId } });
  if (!company) return { error: "Business not found." };

  const totalCount = await countAllBusinesses(user.accountId);
  const check = canDeleteBusiness({
    archivedAt: company.archivedAt,
    totalBusinessCount: totalCount,
    confirmName,
    actualName: company.name,
  });
  if (!check.allowed) return { error: check.reason };

  const businessName = company.name;

  await prisma.$transaction(async (tx) => {
    const siblings = await tx.company.findMany({
      where: { accountId: user.accountId!, id: { not: companyId } },
      orderBy: { createdAt: "asc" },
      select: { id: true, archivedAt: true },
    });
    const replacementId = pickReplacementCompanyId(siblings, companyId) ?? siblings[0]?.id ?? null;

    const campaigns = await tx.campaign.findMany({ where: { companyId }, select: { id: true } });
    const campaignIds = campaigns.map((c) => c.id);

    if (campaignIds.length > 0) {
      await tx.activity.deleteMany({ where: { opportunity: { conversation: { campaignId: { in: campaignIds } } } } });
      await tx.commentDraft.deleteMany({
        where: { engagementRecommendation: { opportunity: { conversation: { campaignId: { in: campaignIds } } } } },
      });
      await tx.dMDraft.deleteMany({
        where: { engagementRecommendation: { opportunity: { conversation: { campaignId: { in: campaignIds } } } } },
      });
      await tx.engagementRecommendation.deleteMany({
        where: { opportunity: { conversation: { campaignId: { in: campaignIds } } } },
      });
      await tx.opportunity.deleteMany({ where: { conversation: { campaignId: { in: campaignIds } } } });
      await tx.conversation.deleteMany({ where: { campaignId: { in: campaignIds } } });
      // Cascades Keyword / SearchSurface / DiscoveryTerm / XDiscoveryPhrase
      // / CommunityCandidate / ScanRun (and ScanRun's own DiscoveryTermRun
      // / SearchSurfaceRun children) automatically — see schema.prisma.
      await tx.campaign.deleteMany({ where: { id: { in: campaignIds } } });
    }

    if (replacementId) {
      await tx.user.updateMany({
        where: { accountId: user.accountId!, companyId },
        data: { companyId: replacementId },
      });
    }

    await tx.offer.deleteMany({ where: { companyId } });
    await tx.company.delete({ where: { id: companyId } });
  });

  revalidatePath("/", "layout");
  revalidatePath("/settings/business");
  return { success: `${businessName} and all of its data have been permanently deleted.` };
}
