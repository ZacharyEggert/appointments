import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { useState } from "react";
import { useFetcher, useLoaderData } from "react-router";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { listResources } from "../resources.server";
import { cancelBooking } from "../booking.server";
import {
  GoogleDisconnectedError,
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
  const { session } = await authenticate.admin(request);
  const headers = { "Cache-Control": "no-store" };
  const resources = await listResources(session.shop);
  const now = new Date();
  try {
    const events = await Promise.all(
      resources.map(async (resource) =>
        (await upcomingAppEvents(session.shop, resource.calendarId, now)).map(
          (event) => ({ resource, event }),
        ),
      ),
    );
    const bookings: BookingRow[] = events
      .flat()
      .filter(
        ({ event }) =>
          event.status !== "cancelled" && isOwnEvent(event, session.shop),
      )
      .map(({ resource, event: e }) => ({
        id: e.id,
        calendarId: resource.calendarId,
        start: e.start.dateTime ?? e.start.date ?? "",
        resource: resource.name,
        service: /^Service: (.*)$/m.exec(e.description ?? "")?.[1] ?? "",
        customer:
          e.attendees?.[0]?.displayName ??
          /^Customer: (.*)$/m.exec(e.description ?? "")?.[1] ??
          "",
        // Subject product title lives in the description (see booking.server.ts)
        product: /^Product: (.*)$/m.exec(e.description ?? "")?.[1] ?? null,
      }))
      // Parse: Google's offsets can differ between calendars.
      .sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
    return Response.json({ disconnected: false, bookings }, { headers });
  } catch (error) {
    if (!(error instanceof GoogleDisconnectedError)) throw error;
    return Response.json({ disconnected: true, bookings: [] }, { headers });
  }
}

export async function action({ request }: ActionFunctionArgs) {
  const { session } = await authenticate.admin(request);
  const form = await request.formData();
  const calendarId = String(form.get("calendarId") ?? "");
  const eventId = String(form.get("eventId") ?? "");
  const fail = (error: string, status: number) =>
    Response.json({ error }, { status });
  if (form.get("intent") !== "cancel" || !eventId)
    return fail("Unknown Booking action", 400);
  const resource = await prisma.resource.findFirst({
    where: { shop: session.shop, calendarId },
  });
  if (!resource)
    return fail("This Booking isn't on one of your Resources.", 403);
  try {
    if (!(await cancelBooking(session.shop, calendarId, eventId)))
      return fail("This event isn't a Booking made by this app.", 403);
  } catch (error) {
    return fail(
      error instanceof GoogleDisconnectedError
        ? "Google is disconnected. Reconnect Google, then try again."
        : "Google Calendar couldn't cancel this Booking. Please try again.",
      503,
    );
  }
  return Response.json({ cancelled: true });
}

const formatStart = (start: string) =>
  new Date(start).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });

export default function Bookings() {
  const { disconnected, bookings } = useLoaderData<{
    disconnected: boolean;
    bookings: BookingRow[];
  }>();
  const cancel = useFetcher<{ cancelled?: true; error?: string }>();
  const [selected, setSelected] = useState<BookingRow>();
  const busy = cancel.state !== "idle";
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
      <s-section padding={bookings.length ? "none" : "base"}>
        {bookings.length === 0 ? (
          <s-paragraph color="subdued">
            No upcoming Bookings. New Bookings appear here and in Google
            Calendar.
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
                  <s-table-cell>{formatStart(b.start)}</s-table-cell>
                  <s-table-cell>{b.service}</s-table-cell>
                  <s-table-cell>{b.resource}</s-table-cell>
                  <s-table-cell>{b.customer || "—"}</s-table-cell>
                  <s-table-cell>{b.product ?? "—"}</s-table-cell>
                  <s-table-cell>
                    <s-button
                      tone="critical"
                      variant="tertiary"
                      accessibilityLabel={`Cancel ${b.service} for ${b.customer || "customer"}, ${formatStart(b.start)}`}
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
            {formatStart(selected.start)}. Google will email the customer, and
            the time becomes available again.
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
    </s-page>
  );
}
