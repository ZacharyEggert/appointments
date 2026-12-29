import { randomUUID } from "node:crypto";
import { availableSlots } from "./availability";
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
} from "./google-calendar.server";
import { emailHash, normalizeEmail } from "./customer-email.server";
import { manageLink } from "./manage-link.server";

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

export async function book(
  shop: string,
  service: Service,
  slotStart: Date,
  customer: Guest,
  {
    proxyPath,
    customerId,
    subject,
    answers,
  }: {
    proxyPath: string;
    customerId?: string;
    subject?: SubjectProduct;
    answers: Answers;
  },
) {
  const resource = await prisma.resource.findFirst({
    where: { id: service.resourceId, shop },
  });
  if (!resource) return { status: "unavailable" } as const;
  try {
    return await prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${resource.id}, 0))::text`;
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
              ...(customerId && { customerId }),

              ...(subject && { subjectProductId: subject.id }),
            },
          },
        });
        let confirmed = false;
        try {
          const overlaps = await overlappingGoogleEvents(
            shop,
            resource.calendarId,
            from,
            to,
          );
          if (
            overlaps.some(
              (other) =>
                other.id !== event.id &&
                other.transparency !== "transparent" &&
                other.status !== "cancelled",
            )
          ) {
            return { status: "slot-taken" } as const;
          }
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
      },
      { timeout: 30_000, maxWait: 30_000 },
    );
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
  const event = await getGoogleEvent(shop, calendarId, eventId);
  if (!event) return true;
  if (!isOwnEvent(event, shop)) return false;
  await deleteGoogleEvent(shop, calendarId, eventId, "all");
  return true;
}
