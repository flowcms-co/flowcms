-- CreateTable
CREATE TABLE "BulkImport" (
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
CREATE TABLE "BulkItem" (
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

    CONSTRAINT "BulkItem_pkey" PRIMARY KEY ("seq")
);

-- CreateIndex
CREATE INDEX "BulkImport_workspaceId_createdAt_idx" ON "BulkImport"("workspaceId", "createdAt");

-- CreateIndex
CREATE INDEX "BulkItem_importId_outcome_seq_idx" ON "BulkItem"("importId", "outcome", "seq");

-- CreateIndex
CREATE UNIQUE INDEX "BulkItem_importId_ref_key" ON "BulkItem"("importId", "ref");

-- CreateIndex
CREATE INDEX "BulkItem_importId_seq_idx" ON "BulkItem"("importId", "seq");

-- AddForeignKey
ALTER TABLE "BulkItem" ADD CONSTRAINT "BulkItem_importId_fkey" FOREIGN KEY ("importId") REFERENCES "BulkImport"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- AlterTable
ALTER TABLE "Notification" ADD COLUMN "viaToken" BOOLEAN NOT NULL DEFAULT false;
