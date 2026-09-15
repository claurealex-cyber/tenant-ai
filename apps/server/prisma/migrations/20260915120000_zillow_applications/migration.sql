-- CreateTable
CREATE TABLE "ZillowApplicationScrape" (
    "id" TEXT NOT NULL,
    "trigger" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'running',
    "baseline" BOOLEAN NOT NULL DEFAULT false,
    "baselineStamped" BOOLEAN NOT NULL DEFAULT false,
    "listings" INTEGER NOT NULL DEFAULT 0,
    "found" INTEGER NOT NULL DEFAULT 0,
    "newApps" INTEGER NOT NULL DEFAULT 0,
    "newCoApplicants" INTEGER NOT NULL DEFAULT 0,
    "statusChanges" INTEGER NOT NULL DEFAULT 0,
    "summariesFetched" INTEGER NOT NULL DEFAULT 0,
    "eventsCreated" INTEGER NOT NULL DEFAULT 0,
    "sent" INTEGER NOT NULL DEFAULT 0,
    "failed" INTEGER NOT NULL DEFAULT 0,
    "partial" BOOLEAN NOT NULL DEFAULT false,
    "error" TEXT,
    "rawJsonPath" TEXT,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "ZillowApplicationScrape_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ZillowApplication" (
    "id" TEXT NOT NULL,
    "zillowApplicationId" TEXT NOT NULL,
    "listingAlias" TEXT NOT NULL,
    "propertyText" TEXT NOT NULL,
    "propertyId" TEXT,
    "status" TEXT,
    "listStatus" TEXT,
    "submittedAt" TIMESTAMP(3),
    "isViewed" BOOLEAN,
    "applicants" JSONB NOT NULL DEFAULT '[]',
    "submittedApplicantIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "invitedCoapplicants" JSONB,
    "listSignature" TEXT,
    "statusFetchedAt" TIMESTAMP(3),
    "statusError" TEXT,
    "contactPhone" TEXT,
    "contactEmail" TEXT,
    "contactSource" TEXT,
    "contactLeadId" TEXT,
    "baseline" BOOLEAN NOT NULL DEFAULT false,
    "joeForwardStatus" TEXT NOT NULL DEFAULT 'pending',
    "joeForwardedAt" TIMESTAMP(3),
    "joeBroadcastId" INTEGER,
    "joeForwardError" TEXT,
    "firstScrapeId" TEXT,
    "lastScrapeId" TEXT,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ZillowApplication_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ZillowApplicationEvent" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "applicationId" TEXT NOT NULL,
    "applicantUserId" TEXT NOT NULL DEFAULT '',
    "phones" JSONB NOT NULL DEFAULT '[]',
    "message" TEXT,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "broadcastId" INTEGER,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,
    "scrapeId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sentAt" TIMESTAMP(3),
    "nextAttemptAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ZillowApplicationEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ZillowApplicationScrape_startedAt_idx" ON "ZillowApplicationScrape"("startedAt");

-- CreateIndex
CREATE UNIQUE INDEX "ZillowApplication_zillowApplicationId_key" ON "ZillowApplication"("zillowApplicationId");

-- CreateIndex
CREATE INDEX "ZillowApplication_listingAlias_idx" ON "ZillowApplication"("listingAlias");

-- CreateIndex
CREATE INDEX "ZillowApplication_firstSeenAt_idx" ON "ZillowApplication"("firstSeenAt");

-- CreateIndex
CREATE INDEX "ZillowApplication_joeForwardStatus_idx" ON "ZillowApplication"("joeForwardStatus");

-- CreateIndex
CREATE INDEX "ZillowApplication_firstScrapeId_idx" ON "ZillowApplication"("firstScrapeId");

-- CreateIndex
CREATE INDEX "ZillowApplicationEvent_status_idx" ON "ZillowApplicationEvent"("status");

-- CreateIndex
CREATE INDEX "ZillowApplicationEvent_applicationId_idx" ON "ZillowApplicationEvent"("applicationId");

-- CreateIndex
CREATE UNIQUE INDEX "ZillowApplicationEvent_kind_applicationId_applicantUserId_key" ON "ZillowApplicationEvent"("kind", "applicationId", "applicantUserId");

-- AddForeignKey
ALTER TABLE "ZillowApplicationEvent" ADD CONSTRAINT "ZillowApplicationEvent_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "ZillowApplication"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

