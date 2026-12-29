import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { http, HttpResponse } from "msw";
import { action, loader } from "../../app/routes/app.bookings";
import { action as changeService } from "../../app/routes/app.services";
import { fakeGoogle } from "../fakes/google";
import {
  adminRequest,
  installShop,
  routeArgs,
  serviceForShop,
  SHOP,
} from "../helpers";
import { server } from "../setup";

// Monday 08:00 in the Shop (PST). Opening hours: Mondays 09:00–12:00.
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-09T16:00:00Z"));
  await installShop();
});
afterEach(() => vi.useRealTimers());

const eventUrl =
  "https://www.googleapis.com/calendar/v3/calendars/:calendarId/events/:eventId";
const NEW_SLOT = "2026-11-16T18:00:00.000Z";

async function setup() {
  const service = await serviceForShop({}, [
    { dayOfWeek: 1, start: "09:00", end: "12:00" },
  ]);
  const event = {
    id: "a",
    calendarId: service.resource.calendarId as string,
    start: "2026-11-09T17:00:00.000Z",
    end: "2026-11-09T17:30:00.000Z",
    description: "Service: Lesson\nCustomer: Jane Doe",
    attendees: [{ email: "jane@example.com", displayName: "Jane Doe" }],
    extendedProperties: {
      private: {
        app: "appointments",
        shop: SHOP,
        serviceId: service.id as string,
      } as Record<string, string>,
    },
  };
  fakeGoogle.events.push(event);
  return { service, event, original: structuredClone(event) };
}

const post = (
  intent: string,
  fields: Record<string, string> = {},
  calendarId = "merchant@example.com",
) =>
  action(
    routeArgs(
      adminRequest("/app/bookings", {
        method: "POST",
        body: new URLSearchParams({
          intent,
          calendarId,
          eventId: "a",
          ...fields,
        }),
      }),
    ),
  );
const move = (slotStart = NEW_SLOT) => post("reschedule", { slotStart });
const emails = () => fakeGoogle.writes.filter((w) => w.sendUpdates !== "none");
const starts = (body: { slots: { start: string }[] }) =>
  body.slots.map((slot) => slot.start);

test("offers available Slots on a date with the shop timezone, starting from the Booking's own date", async () => {
  const { event } = await setup();
  // The merchant sees shop time even when the customer is elsewhere.
  event.extendedProperties.private.customerTimeZone = "Asia/Tokyo";
  const first = await (await post("slots")).json();
  expect(first).toMatchObject({
    date: "2026-11-09",
    timeZone: "America/Los_Angeles",
  });
  expect(starts(first)).toContain("2026-11-09T18:00:00.000Z");
  expect(starts(first)).not.toContain(event.start);

  const chosen = await (await post("slots", { date: "2026-11-16" })).json();
  expect(chosen.date).toBe("2026-11-16");
  expect(starts(chosen)).toContain(NEW_SLOT);
  expect(
    starts(await (await post("slots", { date: "2026-11-17" })).json()),
  ).toEqual([]);
  expect(fakeGoogle.writes).toEqual([]);
});

test("moving a Booking updates the list and Google notifies the customer once", async () => {
  await setup();
  const response = await move();
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ moved: true });
  expect(emails()).toEqual([
    expect.objectContaining({ method: "PATCH", sendUpdates: "all" }),
  ]);
  const { bookings } = await (
    await loader(routeArgs(adminRequest("/app/bookings")))
  ).json();
  expect(bookings).toEqual([
    expect.objectContaining({ id: "a", start: NEW_SLOT }),
  ]);
});

test("a taken Slot keeps the original time and offers that day's other Slots", async () => {
  const { event, original } = await setup();
  fakeGoogle.events.push({
    id: "external",
    calendarId: event.calendarId,
    start: NEW_SLOT,
    end: "2026-11-16T18:30:00.000Z",
  });
  const response = await move();
  expect(response.status).toBe(409);
  const body = await response.json();
  expect(body).toMatchObject({
    error: expect.stringContaining("just taken"),
    date: "2026-11-16",
    timeZone: "America/Los_Angeles",
  });
  expect(starts(body)).toContain("2026-11-16T17:00:00.000Z");
  expect(starts(body)).not.toContain(NEW_SLOT);
  expect(event).toEqual(original);
  expect(fakeGoogle.writes).toEqual([]);
});

test.each(["unpublish", "delete"])(
  "after a Service %s, the merchant is told why the Booking can't be moved here",
  async (intent) => {
    const { service, event, original } = await setup();
    await changeService(
      routeArgs(
        adminRequest("/app/services", {
          method: "POST",
          body: new URLSearchParams({ intent, id: service.id }),
        }),
      ),
    );
    for (const response of [await post("slots"), await move()]) {
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({
        error: expect.stringMatching(/deleted or unpublished.*Google Calendar/),
      });
    }
    expect(event).toEqual(original);
    expect(fakeGoogle.writes).toEqual([]);
  },
);

test("foreign events and calendars are rejected", async () => {
  const { event } = await setup();
  expect((await post("slots", {}, "personal@example.com")).status).toBe(403);
  expect(
    (await post("reschedule", { slotStart: NEW_SLOT }, "personal@example.com"))
      .status,
  ).toBe(403);
  event.extendedProperties.private.shop = "x.myshopify.com";
  expect((await post("slots")).status).toBe(403);
  expect((await move()).status).toBe(403);
  expect(fakeGoogle.writes).toEqual([]);
});

test.each([
  ["lookup", http.get],
  ["move", http.patch],
])(
  "a Google %s failure shows an error and keeps the original time",
  async (_, method) => {
    const { event, original } = await setup();
    server.use(method(eventUrl, () => new HttpResponse(null, { status: 500 })));
    const response = await move();
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: expect.stringContaining("try again"),
    });
    expect(fakeGoogle.events).toEqual([event]);
    expect(event).toEqual(original);
    expect(emails()).toEqual([]);
  },
);

test("disconnected Google asks the merchant to reconnect", async () => {
  await setup();
  fakeGoogle.tokens.clear();
  fakeGoogle.refreshTokens.clear();
  const response = await move();
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({
    error: expect.stringContaining("Reconnect Google"),
  });
});

test("a Booking already cancelled in Google can't be moved", async () => {
  await setup();
  fakeGoogle.events = [];
  const response = await move();
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({
    error: expect.stringContaining("already cancelled"),
  });
});

test("an invalid date or time is refused", async () => {
  await setup();
  for (const response of [
    await post("slots", { date: "soon" }),
    await post("reschedule"),
    await move("tomorrow"),
  ])
    expect(response.status).toBe(400);
  expect(fakeGoogle.writes).toEqual([]);
});
