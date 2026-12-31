-- Publish summary email: how far each member's summaries have got.
ALTER TABLE "Membership" ADD COLUMN "publishMailAt" TIMESTAMP(3);
