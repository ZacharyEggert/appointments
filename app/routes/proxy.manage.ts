import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import {
  cancelBooking,
  reschedule,
  rescheduleSlotsOn,
} from "../booking.server";
import { getGoogleEvent, isOwnEvent } from "../google-calendar.server";
import { cancelledPage, managePage } from "../manage-page.server";
import { DEFAULT_PROXY_PATH, verifyManageToken } from "../manage-link.server";
import { bookedService } from "../services.server";
import { invalid, shopSlotRules } from "../settings.server";
import { isLocalDate, localDate, timestamp } from "../timestamp.server";

const noStore = { headers: { "Cache-Control": "no-store" } };

function unavailable(): never {
  throw new Response("Booking unavailable. Please try again later.", {
    status: 503,
  });
}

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
  if (date && !isLocalDate(date)) invalid("Choose a valid date");

  const canReschedule = service && event.start.dateTime;
  const slots =
    canReschedule && date
      ? await rescheduleSlotsOn(
          shop,
          service,
          calendarId,
          event,
          date,
          timeZone,
        ).catch(unavailable)
      : [];
  return liquid(
    managePage({
      path: `${query.get("path_prefix") ?? DEFAULT_PROXY_PATH}/manage`,
      token: token!,
      event,
      timeZone,
      message,
      choice: canReschedule ? { date, slots } : undefined,
    }),
    noStore,
  );
}
