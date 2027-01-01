-- Safe to run again: a start cut off part way repeats it (see deploy/*entrypoint.sh).
-- CreateTable
CREATE TABLE IF NOT EXISTS "BulkImport" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "tokenId" TEXT NOT NULL,
    "contentTypeId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "approve" BOOLEAN NOT NULL DEFAULT false,
    "locale" TEXT NOT NULL DEFAULT 'en',
    "status" TEXT NOT NULL DEFAULT 'UPLOADING',
    "jobId" TEXT,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "BulkImport_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "BulkItem" (
    "seq" BIGSERIAL NOT NULL,
    "importId" TEXT NOT NULL,
    "ref" TEXT NOT NULL,
    "payload" JSONB,
    "outcome" TEXT,
    "error" TEXT,
    "entryId" TEXT,
    "slug" TEXT,
    "prevStatus" TEXT,
    "versionBefore" INTEGER,
    "versionAfter" INTEGER,
    "hash" TEXT,
    "announced" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "BulkItem_pkey" PRIMARY KEY ("seq")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "BulkImport_workspaceId_createdAt_idx" ON "BulkImport"("workspaceId", "createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "BulkItem_importId_outcome_seq_idx" ON "BulkItem"("importId", "outcome", "seq");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "BulkItem_importId_ref_key" ON "BulkItem"("importId", "ref");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "BulkItem_importId_seq_idx" ON "BulkItem"("importId", "seq");

-- AddForeignKey
ALTER TABLE "BulkItem" DROP CONSTRAINT IF EXISTS "BulkItem_importId_fkey";
ALTER TABLE "BulkItem" ADD CONSTRAINT "BulkItem_importId_fkey" FOREIGN KEY ("importId") REFERENCES "BulkImport"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AlterTable
ALTER TABLE "Notification" ADD COLUMN IF NOT EXISTS "viaToken" BOOLEAN NOT NULL DEFAULT false;
