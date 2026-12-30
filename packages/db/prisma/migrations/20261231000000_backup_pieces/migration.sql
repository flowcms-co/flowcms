-- AlterTable
ALTER TABLE "WorkspaceBackup" ADD COLUMN     "fileHash" TEXT;

-- CreateTable
CREATE TABLE "WorkspaceBackupPiece" (
    "backupId" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "data" BYTEA NOT NULL,

    CONSTRAINT "WorkspaceBackupPiece_pkey" PRIMARY KEY ("backupId","seq")
);

-- The pieces are already compressed: store them as they are.
ALTER TABLE "WorkspaceBackupPiece" ALTER COLUMN "data" SET STORAGE EXTERNAL;

-- CreateIndex
CREATE INDEX "EntryRelation_toId_idx" ON "EntryRelation"("toId");

-- AddForeignKey
ALTER TABLE "WorkspaceBackupPiece" ADD CONSTRAINT "WorkspaceBackupPiece_backupId_fkey" FOREIGN KEY ("backupId") REFERENCES "WorkspaceBackup"("id") ON DELETE CASCADE ON UPDATE CASCADE;
