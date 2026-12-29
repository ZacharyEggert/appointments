ALTER TABLE "ShopSettings" ADD COLUMN "remindersEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "reminderLeadHours" INTEGER NOT NULL DEFAULT 24,
ADD COLUMN "reminderReplyTo" TEXT NOT NULL DEFAULT '';

CREATE TABLE "ReminderDelivery" (
    "shop" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "startsAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ReminderDelivery_pkey" PRIMARY KEY ("shop", "eventId", "startsAt")
);

CREATE INDEX "ReminderDelivery_startsAt_idx" ON "ReminderDelivery"("startsAt");
