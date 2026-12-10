-- Business/Workspace Management: soft-delete (archive) support for Company.
-- Purely additive and backward-compatible — a nullable column with no
-- default-value backfill needed, since NULL already means "active," the
-- same meaning every existing Company row already has today.

-- AlterTable
ALTER TABLE "Company" ADD COLUMN "archivedAt" TIMESTAMP(3);
