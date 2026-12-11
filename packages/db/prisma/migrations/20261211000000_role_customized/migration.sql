-- AlterTable
ALTER TABLE "Role" ADD COLUMN "customizedAt" TIMESTAMP(3),
ADD COLUMN "appliedDefaults" JSONB,
ADD COLUMN "pendingDefaults" JSONB NOT NULL DEFAULT '[]';
