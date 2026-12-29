import { randomUUID } from "node:crypto";
import type { Resource } from "@prisma/client";
import { availableSlots, type Interval } from "./availability";
import type { OpeningHours } from "./slot-rules";
import prisma from "./db.server";
import type { Answers } from "./questions";
import type { Service } from "./services.server";
import {
  APP_MARKER,
  deleteGoogleEvent,
  getGoogleEvent,
  googleBusy,
  isOwnEvent,
  overlappingGoogleEvents,
  writeGoogleEvent,
  type GoogleEvent,
} from "./google-calendar.server";
import { emailHash, normalizeEmail } from "./customer-email.server";
import { manageLink } from "./manage-link.server";
import { lockResource } from "./resources.server";
import { localDate } from "./timestamp.server";

export interface Guest {
  name: string;
  email: string;
  phone: string;
  notes: string;
}

export interface SubjectProduct {
  id: string;
  title: string;
}

// Google's reported limit on an event description, in characters.
const MAX_DESCRIPTION = 8192;

function cut(text: string, max: number) {
  if (text.length <= max) return text;
  if (max < 1) return "";
  // Never end on half of a surrogate pair.
  return `${text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;
}

/** Shortens notes first, then everything else, so that `footer` always fits. */
function bookingDescription(
  service: Service,
  customer: Guest,
  answers: Answers,
  subject?: SubjectProduct,
  footer = "",
) {
  // The Bookings list reads "Service:", "Customer:" and "Product:" at the start
  // of a line, so each answer is one line starting with a bullet.
  const asked = answers
    .map(
      ({ label, answer }) =>
        `\n• ${label}${/[?:]$/.test(label) ? "" : ":"} ${answer}`,
    )
    .join("");
  const details = (notes: string) =>
    `Service: ${service.name}\nCustomer: ${customer.name}\nPhone: ${customer.phone}\nNotes: ${notes}${subject ? `\nProduct: ${subject.title}` : ""}${asked && `\n${asked}`}`;
  const room = MAX_DESCRIPTION - footer.length;
  const { notes } = customer;
  const excess = Math.max(0, details(notes).length - room);
  return cut(details(cut(notes, notes.length - excess)), room) + footer;
}

const LOCK_WAIT = { timeout: 30_000, maxWait: 30_000 };

/**
 * Runs `change` under the Resource's lock, with the Resource as it is there.
 * Unavailable if it was removed or moved to another calendar while waiting.
 */
async function withLockedResource<T>(
  { id, shop, calendarId }: Resource,
  change: (resource: Resource) => Promise<T>,
) {
  return prisma.$transaction(
    async (tx) => {
      await lockResource(tx, id);
      const resource = await tx.resource.findFirst({
        where: { id, shop, calendarId },
      });
      return resource ? change(resource) : ({ status: "unavailable" } as const);
    },
    LOCK_WAIT,
  );
}

async function blockedByOthers(
  shop: string,
  calendarId: string,
  from: Date,
  to: Date,
  ownIds: string[],
) {
  const overlaps = await overlappingGoogleEvents(shop, calendarId, from, to);
  return overlaps.some(
    (other) =>
      !ownIds.includes(other.id) &&
      other.transparency !== "transparent" &&
      other.status !== "cancelled",
  );
}

export async function book(
  shop: string,
  service: Service,
  slotStart: Date,
  customer: Guest,
  {
    proxyPath,
    customerId,
    customerTimeZone,
    subject,
    answers,
  }: {
    proxyPath: string;
    customerId?: string;
    customerTimeZone?: string;
    subject?: SubjectProduct;
    answers: Answers;
  },
) {
  const found = await prisma.resource.findFirst({
    where: { id: service.resourceId, shop },
  });
  if (!found) return { status: "unavailable" } as const;
  try {
    return await withLockedResource(found, async (resource) => {
      const end = new Date(
        slotStart.getTime() + service.slotRules.durationMinutes * 60_000,
      );
      const from = new Date(
        slotStart.getTime() - service.slotRules.bufferBeforeMinutes * 60_000,
      );
      const to = new Date(
        end.getTime() + service.slotRules.bufferAfterMinutes * 60_000,
      );
      const busy = await googleBusy(shop, resource.calendarId, from, to);
      if (
        !availableSlots({
          openingHours: resource.openingHours as unknown as OpeningHours[],
          timeZone: resource.timeZone,
          rules: service.slotRules,
          from: slotStart,
          to: end,
          busy,
          now: new Date(),
        }).some((slot) => slot.start === slotStart.toISOString())
      )
        return { status: "slot-taken" } as const;
      const withMeet = service.location === "remote" && service.meetEnabled;
      const event = await writeGoogleEvent(shop, resource.calendarId, {
        ...(withMeet
          ? {
              conferenceData: {
                createRequest: {
                  requestId: randomUUID(),
                  conferenceSolutionKey: { type: "hangoutsMeet" },
                },
              },
            }
          : {}),
        summary: `${service.name} – ${customer.name}`,
        transparency: service.blocking ? "opaque" : "transparent",
        description: bookingDescription(service, customer, answers, subject),
        start: {
          dateTime: slotStart.toISOString(),
          timeZone: resource.timeZone,
        },
        end: {
          dateTime: new Date(
            slotStart.getTime() + service.slotRules.durationMinutes * 60_000,
          ).toISOString(),
          timeZone: resource.timeZone,
        },
        extendedProperties: {
          private: {
            app: APP_MARKER,
            shop,
            serviceId: service.id,
            emailHash: emailHash(customer.email),
            proxyPath,
            ...(customerId && { customerId }),
            ...(service.location === "remote" &&
              customerTimeZone && { customerTimeZone }),
            ...(subject && { subjectProductId: subject.id }),
          },
        },
      });
      let confirmed = false;
      try {
        if (
          await blockedByOthers(shop, resource.calendarId, from, to, [event.id])
        )
          return { status: "slot-taken" } as const;
        await writeGoogleEvent(
          shop,
          resource.calendarId,
          {
            description: bookingDescription(
              service,
              customer,
              answers,
              subject,
              `\n\nManage Booking: ${manageLink(shop, resource.calendarId, event.id, proxyPath)}`,
            ),
            attendees: [
              {
                email: normalizeEmail(customer.email),
                displayName: customer.name,
              },
            ],
          },
          event.id,
          withMeet,
        );
        confirmed = true;
        return { status: "confirmed", eventId: event.id } as const;
      } finally {
        if (!confirmed)
          await deleteGoogleEvent(shop, resource.calendarId, event.id);
      }
    });
  } catch {
    return { status: "unavailable" } as const;
  }
}

// Slots a Booking can move to. It keeps its current length and Resource; the
// Service's other current Slot rules apply.
async function rescheduleSlots(
  shop: string,
  service: Service,
  resource: Resource,
  event: GoogleEvent,
  from: Date,
  to: Date,
): Promise<Interval[]> {
  const own = {
    start: Date.parse(event.start.dateTime ?? ""),
    end: Date.parse(event.end.dateTime ?? ""),
  };
  // All-day events (edited in Google) have no length to keep.
  if (!(own.end > own.start)) return [];
  const rules = {
    ...service.slotRules,
    durationMinutes: (own.end - own.start) / 60_000,
  };
  const busy = await googleBusy(
    shop,
    resource.calendarId,
    new Date(from.getTime() - rules.bufferBeforeMinutes * 60_000),
    new Date(to.getTime() + rules.bufferAfterMinutes * 60_000),
  );
  return availableSlots({
    openingHours: resource.openingHours as unknown as OpeningHours[],
    timeZone: resource.timeZone,
    rules,
    from,
    to,
    // ponytail: free/busy merges intervals, so an event overlapping this
    // Booking's own time is hidden here; reschedule() catches it by listing.
    busy:
      event.transparency === "transparent"
        ? busy
        : busy.flatMap((interval) => withoutOwnTime(interval, own)),
    now: new Date(),
  }).filter((slot) => Date.parse(slot.start) !== own.start);
}

const DAY = 86_400_000;

/** Reschedule Slots starting on one YYYY-MM-DD day in the display timezone. */
export async function rescheduleSlotsOn(
  shop: string,
  service: Service,
  calendarId: string,
  event: GoogleEvent,
  date: string,
  timeZone: string,
) {
  const resource = await prisma.resource.findFirst({
    where: { shop, calendarId },
  });
  if (!resource) return [];
  // Cover the local day in every IANA zone, plus the end of its last Slot.
  const day = Date.parse(`${date}T00:00:00Z`);
  const length =
    Date.parse(event.end.dateTime ?? "") -
    Date.parse(event.start.dateTime ?? "");
  const slots = await rescheduleSlots(
    shop,
    service,
    resource,
    event,
    new Date(day - DAY),
    new Date(day + 2 * DAY + length),
  );
  return slots.filter(
    (slot) => localDate(Date.parse(slot.start), timeZone) === date,
  );
}

function withoutOwnTime(
  busy: Interval,
  own: { start: number; end: number },
): Interval[] {
  const start = Date.parse(busy.start);
  const end = Date.parse(busy.end);
  return [
    { start, end: Math.min(end, own.start) },
    { start: Math.max(start, own.end), end },
  ]
    .filter((part) => part.start < part.end)
    .map((part) => ({
      start: new Date(part.start).toISOString(),
      end: new Date(part.end).toISOString(),
    }));
}

// ADR-0006 for an existing Booking: a hold guards the new time, so until the
// final write the original is untouched and nobody is emailed.
export async function reschedule(
  shop: string,
  service: Service,
  calendarId: string,
  eventId: string,
  slotStart: Date,
) {
  const found = await prisma.resource.findFirst({
    where: { shop, calendarId },
  });
  if (!found) return { status: "unavailable" } as const;
  try {
    return await withLockedResource(found, async (resource) => {
      // Read under the lock: it may have been moved or cancelled meanwhile.
      const event = await getGoogleEvent(shop, calendarId, eventId);
      if (!event) return { status: "cancelled" } as const;
      if (!isOwnEvent(event, shop)) return { status: "unavailable" } as const;
      const ownStart = Date.parse(event.start.dateTime ?? "");
      // A repeated submit must not email the customer again.
      if (ownStart === slotStart.getTime())
        return { status: "confirmed", event } as const;
      const slotEnd = new Date(
        slotStart.getTime() + Date.parse(event.end.dateTime ?? "") - ownStart,
      );
      const slots = await rescheduleSlots(
        shop,
        service,
        resource,
        event,
        slotStart,
        slotEnd,
      );
      if (!slots.some((slot) => slot.start === slotStart.toISOString()))
        return { status: "slot-taken" } as const;
      const time = {
        start: {
          dateTime: slotStart.toISOString(),
          timeZone: resource.timeZone,
        },
        end: {
          dateTime: slotEnd.toISOString(),
          timeZone: resource.timeZone,
        },
      };
      // No app marker: a hold is not a Booking and must never be listed.
      const hold = await writeGoogleEvent(shop, calendarId, {
        ...time,
        summary: "Temporary hold",
        transparency: event.transparency ?? "opaque",
      });
      try {
        const { bufferBeforeMinutes, bufferAfterMinutes } = service.slotRules;
        if (
          await blockedByOthers(
            shop,
            calendarId,
            new Date(slotStart.getTime() - bufferBeforeMinutes * 60_000),
            new Date(slotEnd.getTime() + bufferAfterMinutes * 60_000),
            [hold.id, eventId],
          )
        )
          return { status: "slot-taken" } as const;
        const moved = await writeGoogleEvent(shop, calendarId, time, eventId);
        // Someone may have cancelled it in Google since it was read.
        if (moved.status === "cancelled")
          return { status: "cancelled" } as const;
        return { status: "confirmed", event: moved } as const;
      } finally {
        // The outcome is already decided; a failed cleanup must not change it.
        await deleteGoogleEvent(shop, calendarId, hold.id).catch((error) =>
          console.error("[google] hold cleanup failed", { shop, error }),
        );
      }
    });
  } catch {
    return { status: "unavailable" } as const;
  }
}

/** Repeatable. Returns false for an event this app didn't create for this Shop. */
export async function cancelBooking(
  shop: string,
  calendarId: string,
  eventId: string,
) {
  const cancel = async () => {
    const event = await getGoogleEvent(shop, calendarId, eventId);
    if (!event) return true;
    if (!isOwnEvent(event, shop)) return false;
    await deleteGoogleEvent(shop, calendarId, eventId, "all");
    return true;
  };
  // Without a Resource nothing can move the Booking, so there is no lock.
  const resource = await prisma.resource.findFirst({
    where: { shop, calendarId },
  });
  if (!resource) return cancel();
  return prisma.$transaction(
    async (tx) => {
      await lockResource(tx, resource.id);
      return cancel();
    },
    LOCK_WAIT,
  );
}
