-- CreateTable
CREATE TABLE "SimilarityRule" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "contentTypeApiId" TEXT NOT NULL,
    "groupByField" TEXT NOT NULL DEFAULT '',
    "hubField" TEXT,
    "pathPrefix" TEXT,
    "maskFields" TEXT[],
    "excludeFields" TEXT[],
    "includeDrafts" BOOLEAN NOT NULL DEFAULT true,
    "bands" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SimilarityRule_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SimilarityReport" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "ruleKey" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "result" JSONB NOT NULL,

    CONSTRAINT "SimilarityReport_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SimilarityRule_workspaceId_key_key" ON "SimilarityRule"("workspaceId", "key");

-- CreateIndex
CREATE INDEX "SimilarityReport_workspaceId_ruleKey_createdAt_idx" ON "SimilarityReport"("workspaceId", "ruleKey", "createdAt");

-- AddForeignKey
ALTER TABLE "SimilarityRule" ADD CONSTRAINT "SimilarityRule_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SimilarityReport" ADD CONSTRAINT "SimilarityReport_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
