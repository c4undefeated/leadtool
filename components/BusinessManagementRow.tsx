"use client";

import { useActionState, useState } from "react";
import { useFormStatus } from "react-dom";
import {
  renameAnyBusinessAction,
  archiveBusinessAction,
  restoreBusinessAction,
  deleteBusinessAction,
  type BusinessActionState,
} from "@/lib/actions/business";
import type { BusinessManagementRow as BusinessRow } from "@/lib/business";

function formatDate(d: Date): string {
  return new Date(d).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

function SmallSubmitButton({
  children,
  className,
  pendingLabel,
  disabled = false,
}: {
  children: React.ReactNode;
  className: string;
  pendingLabel?: string;
  disabled?: boolean;
}) {
  const { pending } = useFormStatus();
  return (
    <button type="submit" disabled={pending || disabled} className={`${className} disabled:opacity-60`}>
      {pending ? pendingLabel ?? "Working…" : children}
    </button>
  );
}

export function BusinessManagementRow({
  business,
  isActive,
  canArchive,
  canRestore,
  restoreBlockedReason,
}: {
  business: BusinessRow;
  isActive: boolean;
  canArchive: boolean;
  canRestore: boolean;
  restoreBlockedReason: string | null;
}) {
  const [renaming, setRenaming] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [confirmNameInput, setConfirmNameInput] = useState("");

  const [renameState, renameAction] = useActionState<BusinessActionState, FormData>(renameAnyBusinessAction, undefined);
  const [archiveState, archiveAction] = useActionState<BusinessActionState, FormData>(archiveBusinessAction, undefined);
  const [restoreState, restoreAction] = useActionState<BusinessActionState, FormData>(restoreBusinessAction, undefined);
  const [deleteState, deleteAction] = useActionState<BusinessActionState, FormData>(deleteBusinessAction, undefined);

  const archived = !!business.archivedAt;

  return (
    <div className="rounded-lg border border-line bg-surface p-4">
      <div className="flex items-start justify-between flex-wrap gap-3">
        <div className="min-w-0 flex-1">
          {renaming ? (
            <form
              action={renameAction}
              className="flex items-center gap-2"
              onSubmit={() => setRenaming(false)}
            >
              <input type="hidden" name="companyId" value={business.id} />
              <input
                name="name"
                defaultValue={business.name}
                autoFocus
                required
                className="rounded-md border border-line bg-paper px-2 py-1 text-sm font-display"
              />
              <SmallSubmitButton className="rounded-md bg-accent px-2.5 py-1 text-xs font-medium text-white hover:opacity-90">
                Save
              </SmallSubmitButton>
              <button
                type="button"
                onClick={() => setRenaming(false)}
                className="text-xs text-muted hover:text-ink"
              >
                Cancel
              </button>
            </form>
          ) : (
            <div className="flex items-center gap-2 flex-wrap">
              <p className="font-display text-lg truncate">{business.name}</p>
              {isActive && (
                <span className="shrink-0 rounded-full bg-accent/10 px-2.5 py-0.5 text-xs font-medium text-accent">
                  Active workspace
                </span>
              )}
              {archived && (
                <span className="shrink-0 rounded-full bg-muted/10 px-2.5 py-0.5 text-xs font-medium text-muted">
                  Archived
                </span>
              )}
              <button
                type="button"
                onClick={() => setRenaming(true)}
                className="text-xs text-muted hover:text-accent underline"
              >
                Rename
              </button>
            </div>
          )}
          <p className="text-xs text-muted font-mono mt-1">
            Created {formatDate(business.createdAt)}
            {archived && business.archivedAt ? ` · Archived ${formatDate(business.archivedAt)}` : ""}
          </p>
          {renameState?.error && <p className="text-xs text-risk mt-1">{renameState.error}</p>}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {!archived ? (
            <form action={archiveAction}>
              <input type="hidden" name="companyId" value={business.id} />
              <SmallSubmitButton
                disabled={!canArchive}
                className={`rounded-md border px-3 py-1.5 text-xs font-medium ${
                  canArchive
                    ? "border-line text-ink hover:bg-paper"
                    : "border-line text-muted cursor-not-allowed"
                }`}
                pendingLabel="Archiving…"
              >
                Archive
              </SmallSubmitButton>
            </form>
          ) : (
            <form action={restoreAction}>
              <input type="hidden" name="companyId" value={business.id} />
              <SmallSubmitButton
                disabled={!canRestore}
                className="rounded-md border border-line px-3 py-1.5 text-xs font-medium text-ink hover:bg-paper disabled:cursor-not-allowed"
                pendingLabel="Restoring…"
              >
                Restore
              </SmallSubmitButton>
            </form>
          )}

          {archived && !confirmingDelete && (
            <button
              type="button"
              onClick={() => setConfirmingDelete(true)}
              className="rounded-md border border-risk/40 px-3 py-1.5 text-xs font-medium text-risk hover:bg-risk/5"
            >
              Delete permanently
            </button>
          )}
        </div>
      </div>

      {!archived && !canArchive && (
        <p className="text-xs text-muted mt-2">
          This is your only active business — create another one before you can archive it.
        </p>
      )}
      {archived && !canRestore && restoreBlockedReason && (
        <p className="text-xs text-muted mt-2">{restoreBlockedReason}</p>
      )}
      {archiveState?.error && <p className="text-xs text-risk mt-2">{archiveState.error}</p>}
      {archiveState?.success && <p className="text-xs text-good mt-2">{archiveState.success}</p>}
      {restoreState?.error && <p className="text-xs text-risk mt-2">{restoreState.error}</p>}
      {restoreState?.success && <p className="text-xs text-good mt-2">{restoreState.success}</p>}

      {confirmingDelete && (
        <form
          action={deleteAction}
          className="mt-4 rounded-md border border-risk/40 bg-risk/5 p-4"
        >
          <input type="hidden" name="companyId" value={business.id} />
          <p className="text-sm text-ink font-medium mb-1">Permanently delete &ldquo;{business.name}&rdquo;?</p>
          <p className="text-xs text-muted mb-3">
            This permanently deletes every campaign, conversation, opportunity, and engagement draft under this
            business. This cannot be undone. Type the business&rsquo;s exact name to confirm.
          </p>
          <input
            name="confirmName"
            value={confirmNameInput}
            onChange={(e) => setConfirmNameInput(e.target.value)}
            placeholder={business.name}
            autoFocus
            className="w-full rounded-md border border-line bg-paper px-3 py-2 text-sm mb-3"
          />
          {deleteState?.error && <p className="text-xs text-risk mb-3">{deleteState.error}</p>}
          <div className="flex items-center gap-2">
            <SmallSubmitButton
              disabled={confirmNameInput !== business.name}
              className={`rounded-md px-3 py-1.5 text-xs font-medium text-white ${
                confirmNameInput === business.name ? "bg-risk hover:opacity-90" : "bg-risk/40 cursor-not-allowed"
              }`}
              pendingLabel="Deleting…"
            >
              Permanently delete
            </SmallSubmitButton>
            <button
              type="button"
              onClick={() => {
                setConfirmingDelete(false);
                setConfirmNameInput("");
              }}
              className="text-xs text-muted hover:text-ink"
            >
              Cancel
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
