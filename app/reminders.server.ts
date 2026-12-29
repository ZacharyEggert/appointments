import prisma from "./db.server";
import { parseBookingDescription } from "./booking-description.server";
import { emailHash } from "./customer-email.server";
import {
  getGoogleEvent,
  isOwnEvent,
  upcomingAppEvents,
  type GoogleEvent,
} from "./google-calendar.server";
import { escapeHtml } from "./html.server";
import { manageLink } from "./manage-link.server";
import { graphql } from "./services.server";
import { unauthenticated } from "./shopify.server";

const HOUR = 3_600_000;

interface EmailConfig {
  apiKey: string;
  from: string;
}

interface Email {
  to: string;
  replyTo: string;
  subject: string;
  html: string;
}

interface ShopInfo {
  name: string;
  ianaTimezone: string;
}

export async function sweepReminders() {
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.REMINDER_FROM_EMAIL;
  if (!apiKey || !from)
    throw new Error("Missing RESEND_API_KEY or REMINDER_FROM_EMAIL");
  // Records only matter until the Booking starts; a day covers slow sweeps.
  await prisma.reminderDelivery.deleteMany({
    where: { startsAt: { lt: new Date(Date.now() - 24 * HOUR) } },
  });
  const connected = await prisma.googleConnection.findMany({
    where: { status: "connected" },
    select: { shop: true },
  });
  const shops = await prisma.shopSettings.findMany({
    where: {
      remindersEnabled: true,
      shop: { in: connected.map(({ shop }) => shop) },
    },
  });
  const total = { sent: 0, failed: 0 };
  // ponytail: one Shop at a time; run a few in parallel if sweeps outlast the cron interval.
  for (const { shop, reminderLeadHours, reminderReplyTo } of shops) {
    const resources = await prisma.resource.findMany({ where: { shop } });
    let info: ShopInfo | undefined;
    for (const calendarId of new Set(resources.map((r) => r.calendarId))) {
      try {
        for (const { event, start } of await dueBookings(
          shop,
          calendarId,
          reminderLeadHours * HOUR,
        )) {
          const shopInfo = (info ??= await loadShopInfo(shop));
          const outcome = await remind(
            shop,
            calendarId,
            event.id,
            start,
            { apiKey, from },
            (fresh, to) => ({
              to,
              replyTo: reminderReplyTo,
              ...reminder(shop, shopInfo, calendarId, fresh, start),
            }),
          );
          if (outcome === "sent") total.sent++;
          if (outcome === "failed") total.failed++;
        }
      } catch {
        // Upstream errors can quote customer details, so none are logged here.
        console.warn({ event: "reminder-sweep-failed", shop });
        total.failed++;
      }
    }
  }
  return total;
}

async function dueBookings(shop: string, calendarId: string, lead: number) {
  const now = Date.now();
  const events = await upcomingAppEvents(
    shop,
    calendarId,
    new Date(now),
    new Date(now + lead),
  );
  return events.flatMap((event) => {
    const start = new Date(event.start.dateTime ?? NaN);
    const due =
      // Google ORs private property filters, so ownership is checked here.
      isOwnEvent(event, shop) &&
      event.status !== "cancelled" &&
      start.getTime() > now &&
      start.getTime() <= now + lead &&
      Date.parse(event.created) <= start.getTime() - lead;
    return due && customerEmail(event) ? [{ event, start }] : [];
  });
}

function customerEmail(event: GoogleEvent) {
  const hash = event.extendedProperties?.private?.emailHash;
  // The merchant may have added other guests in Google.
  return event.attendees?.find(
    (attendee) => attendee.email && emailHash(attendee.email) === hash,
  )?.email;
}

async function loadShopInfo(shop: string) {
  const { admin } = await unauthenticated.admin(shop);
  const result = await graphql<{ shop: ShopInfo }>(
    admin,
    "query ReminderShop { shop { name ianaTimezone } }",
  );
  return result.shop;
}

function displayTime(start: Date, timeZone: string) {
  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "long",
    month: "long",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(start);
}

function reminder(
  shop: string,
  info: ShopInfo,
  calendarId: string,
  event: GoogleEvent,
  start: Date,
) {
  const properties = event.extendedProperties?.private;
  const service =
    parseBookingDescription(event.description).service || "Booking";
  let time;
  try {
    // Only remote Bookings have a customer timezone.
    time = displayTime(
      start,
      properties?.customerTimeZone || info.ianaTimezone,
    );
  } catch {
    time = displayTime(start, info.ianaTimezone);
  }
  const manage = manageLink(
    shop,
    calendarId,
    event.id,
    properties?.proxyPath || "/apps/appointments",
  );
  const meet = event.hangoutLink;
  return {
    subject: `Reminder: ${service} at ${info.name}`,
    html: `<p>This is a reminder of your upcoming Booking at ${escapeHtml(info.name)}.</p>
<p><strong>${escapeHtml(service)}</strong><br>${escapeHtml(time)}</p>
${meet ? `<p><a href="${escapeHtml(meet)}">Join with Google Meet</a></p>\n` : ""}<p><a href="${escapeHtml(manage)}">Manage Booking</a></p>`,
  };
}

async function remind(
  shop: string,
  calendarId: string,
  eventId: string,
  startsAt: Date,
  config: EmailConfig,
  compose: (event: GoogleEvent, to: string) => Email,
) {
  const key = { shop, eventId, startsAt };
  const { count } = await prisma.reminderDelivery.createMany({
    data: key,
    skipDuplicates: true,
  });
  if (!count) return "already-claimed";
  const release = () => prisma.reminderDelivery.deleteMany({ where: key });
  // The Booking may have changed since the sweep listed it.
  let event;
  try {
    event = await getGoogleEvent(shop, calendarId, eventId);
  } catch {
    await release();
    console.warn({ event: "reminder-lookup-failed", shop, eventId });
    return "failed";
  }
  const to = event && customerEmail(event);
  if (
    !event ||
    !to ||
    !isOwnEvent(event, shop) ||
    Date.parse(event.start.dateTime ?? "") !== startsAt.getTime()
  ) {
    await release();
    return "skipped";
  }
  const result = await sendEmail(config, compose(event, to));
  if (result.outcome === "sent") return "sent";
  console.warn({
    event: "reminder-send-failed",
    shop,
    eventId,
    outcome: result.outcome,
    status: result.status,
    error: result.error,
  });
  // An unknown outcome keeps its claim: a missed reminder beats a duplicate.
  if (result.outcome === "rejected") await release();
  return "failed";
}

async function sendEmail({ apiKey, from }: EmailConfig, email: Email) {
  let response;
  try {
    response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from,
        to: [email.to],
        reply_to: email.replyTo,
        subject: email.subject,
        html: email.html,
      }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return { outcome: "unknown" } as const;
  }
  if (response.ok) return { outcome: "sent" } as const;
  // Resend's error name is a fixed code; its message can quote the recipient.
  const name = await response.json().then(
    (body: { name?: unknown } | null) => body?.name,
    () => undefined,
  );
  return {
    // Resend refuses with 4xx; on 5xx or 408 it may have accepted the email.
    outcome:
      response.status >= 400 && response.status < 500 && response.status !== 408
        ? "rejected"
        : "unknown",
    status: response.status,
    error:
      typeof name === "string" && /^[a-z_]{1,50}$/.test(name)
        ? name
        : undefined,
  } as const;
}
