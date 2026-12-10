import Link from "next/link";
import { requireUser } from "@/lib/auth";
import { listAllBusinessesForAccount, canArchiveBusiness, canRestoreBusiness } from "@/lib/business";
import { getAccountEntitlements } from "@/lib/billing/entitlements";
import { BusinessManagementRow } from "@/components/BusinessManagementRow";

export default async function BusinessManagementPage() {
  const user = await requireUser();
  if (!user.accountId) {
    return (
      <div className="max-w-2xl">
        <h1 className="font-display text-2xl mb-1">Businesses</h1>
        <p className="text-sm text-muted">No account on this login.</p>
      </div>
    );
  }

  const [businesses, entitlements] = await Promise.all([
    listAllBusinessesForAccount(user.accountId),
    getAccountEntitlements(user.accountId),
  ]);

  const activeCount = businesses.filter((b) => !b.archivedAt).length;
  const archiveCheck = canArchiveBusiness(activeCount);
  const restoreCheck = canRestoreBusiness(activeCount, entitlements.limits.maxBusinesses);

  const active = businesses.filter((b) => !b.archivedAt);
  const archived = businesses.filter((b) => b.archivedAt);

  return (
    <div className="max-w-2xl flex flex-col gap-6">
      <div>
        <h1 className="font-display text-2xl mb-1">Businesses</h1>
        <p className="text-sm text-muted">
          {activeCount} / {entitlements.limits.maxBusinesses} active business
          {entitlements.limits.maxBusinesses === 1 ? "" : "es"} used on your plan. Archiving a business frees its
          slot without losing its history.
        </p>
      </div>

      <div className="flex flex-col gap-3">
        {active.map((business) => (
          <BusinessManagementRow
            key={business.id}
            business={business}
            isActive={business.id === user.companyId}
            canArchive={archiveCheck.allowed}
            canRestore
            restoreBlockedReason={null}
          />
        ))}
      </div>

      {active.length < entitlements.limits.maxBusinesses ? (
        <Link href="/business/new" className="text-accent text-sm font-medium">
          + Add a business →
        </Link>
      ) : (
        <p className="text-sm text-muted">
          You're at your plan's business limit.{" "}
          <Link href="/settings/billing#plans" className="text-accent font-medium">
            Upgrade for more →
          </Link>
        </p>
      )}

      {archived.length > 0 && (
        <div>
          <h2 className="font-display text-lg mb-3">Archived</h2>
          <div className="flex flex-col gap-3">
            {archived.map((business) => (
              <BusinessManagementRow
                key={business.id}
                business={business}
                isActive={false}
                canArchive={false}
                canRestore={restoreCheck.allowed}
                restoreBlockedReason={restoreCheck.allowed ? null : restoreCheck.reason}
              />
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
