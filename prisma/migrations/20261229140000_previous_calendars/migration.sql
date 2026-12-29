CREATE TABLE "PreviousCalendar" (
    "shop" TEXT NOT NULL,
    "calendarId" TEXT NOT NULL,

    CONSTRAINT "PreviousCalendar_pkey" PRIMARY KEY ("shop", "calendarId")
);
