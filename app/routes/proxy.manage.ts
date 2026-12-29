import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import { cancelBooking, reschedule, rescheduleSlots } from "../booking.server";
import {
  getGoogleEvent,
  isOwnEvent,
  type GoogleEvent,
} from "../google-calendar.server";
import { verifyManageToken } from "../manage-link.server";
import { bookedService } from "../services.server";
import { invalid, shopSlotRules } from "../settings.server";
import { timestamp } from "../timestamp.server";

function escape(value: string) {
  // Liquid is evaluated by Shopify after this HTML leaves the app.
  return value.replace(
    /[&<>"'{}]/g,
    (character) => `&#${character.charCodeAt(0)};`,
  );
}

const DAY = 86_400_000;
const noStore = { headers: { "Cache-Control": "no-store" } };

function unavailable(): never {
  throw new Response("Booking unavailable. Please try again later.", {
    status: 503,
  });
}

function readableTime(time: GoogleEvent["start"], timeZone: string) {
  if (!time.dateTime) return time.date ?? "";
  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(new Date(time.dateTime));
}

// YYYY-MM-DD, as date inputs use.
function localDate(time: number, timeZone: string) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(time);
}

const cancelledPage =
  "<h1>Booking cancelled</h1><p>To reschedule, return to the Service and book again.</p>";

export async function loader({ request }: LoaderFunctionArgs) {
  return manage(request);
}

export async function action({ request }: ActionFunctionArgs) {
  if (request.method !== "POST")
    throw new Response("Method not allowed", { status: 405 });
  return manage(
    request,
    // In the signed URL, so an unreadable body can never mean "cancel".
    new URL(request.url).searchParams.get("intent") === "reschedule"
      ? "reschedule"
      : "cancel",
  );
}

async function manage(request: Request, operation?: "cancel" | "reschedule") {
  const { admin, session, liquid } =
    await authenticate.public.appProxy(request);
  if (!admin || !session)
    throw new Response("Booking unavailable", { status: 503 });
  const { shop } = session;
  const query = new URL(request.url).searchParams;
  const token = query.get("token");
  if (query.getAll("token").length !== 1)
    throw new Response("Invalid Manage link", { status: 403 });
  const { calendarId, eventId } = verifyManageToken(token, shop);
  if (operation === "cancel") {
    if (!(await cancelBooking(shop, calendarId, eventId).catch(unavailable)))
      throw new Response("Invalid Manage link", { status: 403 });
    return liquid(cancelledPage, noStore);
  }
  let event = await getGoogleEvent(shop, calendarId, eventId).catch(
    unavailable,
  );
  if (!event) return liquid(cancelledPage, noStore);
  if (!isOwnEvent(event, shop))
    throw new Response("Invalid Manage link", { status: 403 });

  const properties = event.extendedProperties?.private;
  const { service, shopTimeZone } = await bookedService(
    admin,
    properties?.serviceId ?? "",
    await shopSlotRules(shop),
  );
  // Only remote Bookings store the customer's timezone.
  const timeZone = properties?.customerTimeZone ?? shopTimeZone;
  let date = query.get("date");
  let message = "";
  if (operation === "reschedule") {
    const form = await request.formData().catch(() => invalid("Choose a time"));
    const slotStart = timestamp(String(form.get("slotStart") ?? ""));
    const result = service
      ? await reschedule(shop, service, calendarId, eventId, slotStart)
      : ({ status: "unavailable" } as const);
    if (result.status === "cancelled") return liquid(cancelledPage, noStore);
    if (result.status === "unavailable") unavailable();
    if (result.status === "confirmed") {
      message =
        "Your Booking was moved. Google Calendar will email the update.";
      event = result.event;
    } else {
      message =
        "That time was just taken. Your Booking has not changed. Choose another time.";
      date = localDate(slotStart.getTime(), timeZone);
    }
  }
  if (
    date &&
    (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)))
  )
    invalid("Choose a valid date");

  const prefix = query.get("path_prefix") ?? "/apps/appointments";
  const manageUrl = `${escape(prefix)}/manage`;
  let rescheduleForms = "";
  if (service && event.start.dateTime) {
    let times = "";
    if (date) {
      // Cover the local day in every IANA zone, plus the end of its last Slot.
      const day = Date.parse(`${date}T00:00:00Z`);
      const length =
        Date.parse(event.end.dateTime ?? "") - Date.parse(event.start.dateTime);
      const slots = (
        await rescheduleSlots(
          shop,
          service,
          calendarId,
          event,
          new Date(day - DAY),
          new Date(day + 2 * DAY + length),
        ).catch(unavailable)
      ).filter((slot) => localDate(Date.parse(slot.start), timeZone) === date);
      times = slots.length
        ? `<form method="post" action="${manageUrl}?token=${escape(token!)}&#38;intent=reschedule">
      <fieldset>
        <legend>Available times</legend>
        ${slots
          .map(
            (slot) =>
              `<label><input type="radio" name="slotStart" value="${slot.start}" required> ${escape(readableTime({ dateTime: slot.start }, timeZone))}</label><br>`,
          )
          .join("\n        ")}
      </fieldset>
      <button type="submit">Move Booking</button>
    </form>`
        : "<p>No available times on this date. Try another date.</p>";
    }
    rescheduleForms = `<h2>Reschedule</h2>
    <form method="get" action="${manageUrl}">
      <input type="hidden" name="token" value="${escape(token!)}">
      <label>Date <input type="date" name="date" value="${date ?? ""}" min="${localDate(Date.now(), timeZone)}" required></label>
      <button type="submit">Show times</button>
    </form>
    ${times}`;
  }
  return liquid(
    `<h1>Manage Booking</h1>
    ${message && `<p role="status">${message}</p>`}
    <h2>${escape(event.summary ?? "Booking")}</h2>
    <p>Starts: ${escape(readableTime(event.start, timeZone))}</p>
    <p>Ends: ${escape(readableTime(event.end, timeZone))}</p>
    ${rescheduleForms}
    <form method="post" action="${manageUrl}?token=${escape(token!)}">
      <button type="submit">Cancel Booking</button>
    </form>`,
    noStore,
  );
}
