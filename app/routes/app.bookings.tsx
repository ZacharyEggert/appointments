import type {
  ActionFunctionArgs,
  LoaderFunctionArgs,
  ShouldRevalidateFunctionArgs,
} from "react-router";
import { useEffect, useRef, useState } from "react";
import { useFetcher, useLoaderData } from "react-router";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { listResources } from "../resources.server";
import {
  cancelBooking,
  reschedule,
  rescheduleSlotsOn,
} from "../booking.server";
import { loadShopInfo } from "../admin-graphql.server";
import { parseBookingDescription } from "../booking-description.server";
import { bookedService } from "../services.server";
import { shopSlotRules } from "../settings.server";
import { isLocalDate, localDate } from "../timestamp.server";
import {
  GoogleDisconnectedError,
  getGoogleEvent,
  isOwnEvent,
  upcomingAppEvents,
} from "../google-calendar.server";

interface BookingRow {
  id: string;
  calendarId: string;
  start: string;
  resource: string;
  service: string;
  customer: string;
  product: string | null;
}

export async function loader({ request }: LoaderFunctionArgs) {
  const { admin, session } = await authenticate.admin(request);
  const headers = { "Cache-Control": "no-store" };
  const resources = await listResources(session.shop);
  const now = new Date();
  const unavailable: string[] = [];
  try {
    const events = await Promise.all(
      resources.map(async (resource) => {
        try {
          return (
            await upcomingAppEvents(session.shop, resource.calendarId, now)
          ).map((event) => ({ resource, event }));
        } catch (error) {
          if (error instanceof GoogleDisconnectedError) throw error;
          unavailable.push(resource.name);
          return [];
        }
      }),
    );
    const { ianaTimezone: timeZone } = await loadShopInfo(admin);
    const bookings: BookingRow[] = events
      .flat()
      .filter(
        ({ event }) =>
          event.status !== "cancelled" && isOwnEvent(event, session.shop),
      )
      .map(({ resource, event: e }) => {
        const details = parseBookingDescription(e.description);
        return {
          id: e.id,
          calendarId: resource.calendarId,
          start: e.start.dateTime ?? e.start.date ?? "",
          resource: resource.name,
          service: details.service,
          customer: e.attendees?.[0]?.displayName ?? details.customer,
          product: details.product || null,
        };
      })
      // Parse: Google's offsets can differ between calendars.
      .sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
    return Response.json(
      { disconnected: false, timeZone, unavailable, bookings },
      { headers },
    );
  } catch (error) {
    if (!(error instanceof GoogleDisconnectedError)) throw error;
    return Response.json({ disconnected: true, bookings: [] }, { headers });
  }
}

const alreadyCancelled = "This Booking was already cancelled.";

export async function action({ request }: ActionFunctionArgs) {
  const { admin, session } = await authenticate.admin(request);
  const { shop } = session;
  const form = await request.formData();
  const calendarId = String(form.get("calendarId") ?? "");
  const eventId = String(form.get("eventId") ?? "");
  const fail = (error: string, status: number) =>
    Response.json({ error }, { status });
  const intent = String(form.get("intent"));
  if (!["cancel", "slots", "reschedule"].includes(intent) || !eventId)
    return fail("Unknown Booking action", 400);
  const chosenDate = String(form.get("date") ?? "");
  if (chosenDate && !isLocalDate(chosenDate))
    return fail("Choose a valid date.", 400);
  const slotStart = new Date(String(form.get("slotStart")));
  if (intent === "reschedule" && !Number.isFinite(slotStart.getTime()))
    return fail("Choose a time.", 400);
  const resource = await prisma.resource.findFirst({
    where: { shop, calendarId },
  });
  if (!resource)
    return fail("This Booking isn't on one of your Resources.", 403);
  const foreign = "This event isn't a Booking made by this app.";
  try {
    if (intent === "cancel")
      return (await cancelBooking(shop, calendarId, eventId))
        ? Response.json({ cancelled: true })
        : fail(foreign, 403);

    const event = await getGoogleEvent(shop, calendarId, eventId);
    if (!event) return fail(alreadyCancelled, 409);
    if (!isOwnEvent(event, shop)) return fail(foreign, 403);
    const { service, shopTimeZone: timeZone } = await bookedService(
      admin,
      event.extendedProperties?.private?.serviceId ?? "",
      await shopSlotRules(shop),
    );
    if (!service)
      return fail(
        "This Booking can't be moved here because its Service was deleted or unpublished. Move the event in Google Calendar instead.",
        409,
      );
    if (!event.start.dateTime)
      return fail(
        "This Booking can't be moved here because it is an all-day event. Move it in Google Calendar instead.",
        409,
      );
    const offer = async (date: string) => ({
      date,
      timeZone,
      slots: await rescheduleSlotsOn(
        shop,
        service,
        calendarId,
        event,
        date,
        timeZone,
      ),
    });
    if (intent === "slots")
      return Response.json(
        await offer(
          chosenDate || localDate(Date.parse(event.start.dateTime), timeZone),
        ),
      );
    const { status } = await reschedule(
      shop,
      service,
      calendarId,
      eventId,
      slotStart,
    );
    if (status === "confirmed") return Response.json({ moved: true });
    if (status === "cancelled") return fail(alreadyCancelled, 409);
    if (status === "slot-taken")
      return Response.json(
        {
          error:
            "That time was just taken. The Booking has not changed. Choose another time.",
          ...(await offer(localDate(slotStart.getTime(), timeZone))),
        },
        { status: 409 },
      );
    return fail("This Booking couldn't be moved. Please try again.", 503);
  } catch (error) {
    return fail(
      error instanceof GoogleDisconnectedError
        ? "Google is disconnected. Reconnect Google, then try again."
        : intent === "cancel"
          ? "Google Calendar couldn't cancel this Booking. Please try again."
          : "Available times couldn't be loaded. Please try again.",
      503,
    );
  }
}

// Looking up Slots changes nothing; a refused move may mean the list is stale.
export function shouldRevalidate({
  formData,
  defaultShouldRevalidate,
}: ShouldRevalidateFunctionArgs) {
  const intent = formData?.get("intent");
  if (intent === "slots") return false;
  return intent === "reschedule" || defaultShouldRevalidate;
}

const formatStart = (start: string, timeZone: string) =>
  new Date(start).toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    // An all-day event is a date only, the same in every timezone.
    ...(start.includes("T")
      ? {
          hour: "numeric",
          minute: "2-digit",
          timeZone,
          timeZoneName: "short",
        }
      : { timeZone: "UTC" }),
  });

const formatSlot = (start: string, timeZone: string) =>
  new Date(start).toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
    timeZone,
    timeZoneName: "short",
  });

interface MoveResult {
  moved?: true;
  error?: string;
  date?: string;
  timeZone?: string;
  slots?: { start: string }[];
}

export default function Bookings() {
  const {
    disconnected,
    timeZone = "UTC",
    unavailable = [],
    bookings,
  } = useLoaderData<{
    disconnected: boolean;
    // Missing while Google is disconnected, when nothing is listed.
    timeZone?: string;
    unavailable?: string[];
    bookings: BookingRow[];
  }>();
  const cancel = useFetcher<{ cancelled?: true; error?: string }>();
  const [selected, setSelected] = useState<BookingRow>();
  const move = useFetcher<MoveResult>();
  const moveModal = useRef<HTMLElementTagNameMap["s-modal"]>(null);
  const [slotStart, setSlotStart] = useState("");
  const moving = move.state !== "idle";
  const busy = cancel.state !== "idle" || moving;
  const offer = moving ? undefined : move.data;
  useEffect(() => {
    if (move.data?.moved) moveModal.current?.hideOverlay();
  }, [move.data]);
  const submitMove = (booking: BookingRow, fields: Record<string, string>) => {
    setSlotStart("");
    void move.submit(
      { calendarId: booking.calendarId, eventId: booking.id, ...fields },
      { method: "post" },
    );
  };
  if (disconnected)
    return (
      <s-page heading="Bookings">
        <s-banner tone="warning" heading="Reconnect Google">
          <s-link href="/app">Reconnect Google</s-link> to see Bookings.
        </s-banner>
      </s-page>
    );
  return (
    <s-page heading="Bookings">
      {!busy && cancel.data?.cancelled && (
        <s-banner tone="success" heading="Booking cancelled">
          Google notifies the customer.
        </s-banner>
      )}
      {!busy && cancel.data?.error && (
        <s-banner tone="critical" heading="Booking not cancelled">
          {cancel.data.error}
        </s-banner>
      )}
      {offer?.moved && (
        <s-banner tone="success" heading="Booking moved">
          Google notifies the customer.
        </s-banner>
      )}
      {unavailable.length > 0 && (
        <s-banner tone="warning" heading="Some Bookings couldn't be loaded">
          Google Calendar didn&apos;t return Bookings for:{" "}
          {unavailable.join(", ")}. Reload to try again.
        </s-banner>
      )}
      <s-section padding={bookings.length ? "none" : "base"}>
        {bookings.length === 0 ? (
          <s-paragraph color="subdued">
            {unavailable.length
              ? "No Bookings to show."
              : "No upcoming Bookings. New Bookings appear here and in Google Calendar."}
          </s-paragraph>
        ) : (
          <s-table>
            <s-table-header-row>
              <s-table-header>Time</s-table-header>
              <s-table-header>Service</s-table-header>
              <s-table-header>Resource</s-table-header>
              <s-table-header>Customer</s-table-header>
              <s-table-header>Product</s-table-header>
              <s-table-header>Actions</s-table-header>
            </s-table-header-row>
            <s-table-body>
              {bookings.map((b) => (
                <s-table-row key={`${b.calendarId} ${b.id}`}>
                  <s-table-cell>{formatStart(b.start, timeZone)}</s-table-cell>
                  <s-table-cell>{b.service}</s-table-cell>
                  <s-table-cell>{b.resource}</s-table-cell>
                  <s-table-cell>{b.customer || "—"}</s-table-cell>
                  <s-table-cell>{b.product ?? "—"}</s-table-cell>
                  <s-table-cell>
                    <s-button
                      variant="tertiary"
                      accessibilityLabel={`Reschedule ${b.service} for ${b.customer || "customer"}, ${formatStart(b.start, timeZone)}`}
                      disabled={busy}
                      commandFor="reschedule-booking"
                      command="--show"
                      onClick={() => {
                        setSelected(b);
                        submitMove(b, { intent: "slots" });
                      }}
                    >
                      Reschedule
                    </s-button>
                    <s-button
                      tone="critical"
                      variant="tertiary"
                      accessibilityLabel={`Cancel ${b.service} for ${b.customer || "customer"}, ${formatStart(b.start, timeZone)}`}
                      disabled={busy}
                      commandFor="cancel-booking"
                      command="--show"
                      onClick={() => setSelected(b)}
                    >
                      Cancel
                    </s-button>
                  </s-table-cell>
                </s-table-row>
              ))}
            </s-table-body>
          </s-table>
        )}
      </s-section>
      <s-modal id="cancel-booking" heading="Cancel this Booking?">
        {selected && (
          <s-paragraph>
            {selected.service} for {selected.customer || "customer"},{" "}
            {formatStart(selected.start, timeZone)}. Google will email the
            customer, and the time becomes available again.
          </s-paragraph>
        )}
        <s-button
          slot="primary-action"
          variant="primary"
          tone="critical"
          commandFor="cancel-booking"
          command="--hide"
          onClick={() => {
            if (selected)
              void cancel.submit(
                {
                  intent: "cancel",
                  calendarId: selected.calendarId,
                  eventId: selected.id,
                },
                { method: "post" },
              );
          }}
        >
          Cancel Booking
        </s-button>
        <s-button
          slot="secondary-actions"
          commandFor="cancel-booking"
          command="--hide"
        >
          Keep Booking
        </s-button>
      </s-modal>
      <s-modal
        id="reschedule-booking"
        ref={moveModal}
        heading="Reschedule this Booking"
      >
        <s-stack gap="base">
          {selected && (
            <s-paragraph>
              {selected.service} for {selected.customer || "customer"}, now{" "}
              {formatStart(selected.start, timeZone)}. Google will email the
              customer the new time.
            </s-paragraph>
          )}
          {moving && <s-spinner accessibilityLabel="Loading" />}
          {offer?.error && (
            <s-banner tone="critical" heading="Booking not moved">
              {offer.error}
            </s-banner>
          )}
          {selected && offer?.slots && offer.timeZone && (
            <>
              <s-date-field
                label="Date"
                value={offer.date}
                onChange={(event) => {
                  const date = event.currentTarget.value;
                  if (date && date !== offer.date)
                    submitMove(selected, { intent: "slots", date });
                }}
              />
              {offer.slots.length ? (
                <s-select
                  label="Available times"
                  details={`Times are in the shop timezone, ${offer.timeZone}.`}
                  value={slotStart}
                  onChange={(event) => setSlotStart(event.currentTarget.value)}
                >
                  <s-option value="">Choose a time</s-option>
                  {offer.slots.map(({ start }) => (
                    <s-option key={start} value={start}>
                      {formatSlot(start, offer.timeZone!)}
                    </s-option>
                  ))}
                </s-select>
              ) : (
                <s-paragraph>
                  No available times on this date ({offer.timeZone}). Try
                  another date. For times outside the Slot rules, move the event
                  in Google Calendar.
                </s-paragraph>
              )}
            </>
          )}
        </s-stack>
        <s-button
          slot="primary-action"
          variant="primary"
          disabled={moving || !slotStart}
          onClick={() => {
            if (selected && slotStart)
              submitMove(selected, { intent: "reschedule", slotStart });
          }}
        >
          Move Booking
        </s-button>
        <s-button
          slot="secondary-actions"
          commandFor="reschedule-booking"
          command="--hide"
        >
          Close
        </s-button>
      </s-modal>
    </s-page>
  );
}
