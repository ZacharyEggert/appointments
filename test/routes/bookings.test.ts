import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { http, HttpResponse } from "msw";
import { action, loader } from "../../app/routes/app.bookings";
import { loader as slots } from "../../app/routes/proxy.slots";
import { action as changeResource } from "../../app/routes/app.google.calendars";
import { fakeGoogle } from "../fakes/google";
import { fakeShopify } from "../fakes/shopify";
import {
  adminRequest,
  installShop,
  proxyRequest,
  routeArgs,
  serviceForShop,
  SHOP,
} from "../helpers";
import { server } from "../setup";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-09T16:00:00Z"));
  await installShop();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const load = async () =>
  (await loader(routeArgs(adminRequest("/app/bookings")))).json();

function addEvent(calendarId: string, id: string, start: string, extra = {}) {
  fakeGoogle.events.push({
    id,
    calendarId,
    start,
    end: new Date(Date.parse(start) + 30 * 60_000).toISOString(),
    summary: "Lesson – Jane Doe",
    description: "Service: Lesson\nCustomer: Jane Doe\nProduct: PRS Custom 24",
    attendees: [{ email: "jane@example.com", displayName: "Jane Doe" }],
    extendedProperties: {
      private: {
        app: "appointments",
        shop: SHOP,
        subjectProductId: "7890",
      },
    },
    ...extra,
  });
}

test("lists upcoming Bookings by start with Service, customer and Subject product, excluding non-app and past events", async () => {
  const { resource } = await serviceForShop();
  const cal = resource.calendarId;
  addEvent(cal, "later", "2026-11-11T17:00:00Z");
  addEvent(cal, "sooner", "2026-11-10T17:00:00Z");
  addEvent(cal, "past", "2026-11-01T17:00:00Z");
  addEvent(cal, "dentist", "2026-11-10T20:00:00Z", {
    extendedProperties: undefined,
  });
  addEvent(cal, "other-shop", "2026-11-10T21:00:00Z", {
    extendedProperties: {
      private: { app: "appointments", shop: "x.myshopify.com" },
    },
  });
  expect(await load()).toEqual({
    disconnected: false,
    timeZone: "America/Los_Angeles",
    unavailable: [],
    bookings: [
      {
        id: "sooner",
        calendarId: cal,
        start: "2026-11-10T17:00:00Z",
        resource: "Bookings",
        service: "Lesson",
        customer: "Jane Doe",
        product: "PRS Custom 24",
      },
      {
        id: "later",
        calendarId: cal,
        start: "2026-11-11T17:00:00Z",
        resource: "Bookings",
        service: "Lesson",
        customer: "Jane Doe",
        product: "PRS Custom 24",
      },
    ],
  });
});

test.each([
  "Service: Lesson\nCustomer: Jane Doe\nPhone: 1\nNotes: a\nb\nProduct: PRS Custom 24\n\nManage Booking: https://x",
  "Service: Lesson<br>Customer: Jane Doe<br>Phone: 1<br>Notes: a<br/>Product: PRS Custom 24<br><br>Manage Booking: https://x",
])("reads Bookings written earlier or edited in Google: %j", async (text) => {
  const { resource } = await serviceForShop();
  addEvent(resource.calendarId, "a", "2026-11-10T17:00:00Z", {
    description: text,
    attendees: [],
  });
  expect((await load()).bookings).toEqual([
    expect.objectContaining({
      service: "Lesson",
      customer: "Jane Doe",
      product: "PRS Custom 24",
    }),
  ]);
});

test("edits and deletes made directly in Google show up", async () => {
  const { resource } = await serviceForShop();
  addEvent(resource.calendarId, "a", "2026-11-10T17:00:00Z");
  addEvent(resource.calendarId, "b", "2026-11-11T17:00:00Z");
  fakeGoogle.events.find((e) => e.id === "a")!.start = "2026-11-12T17:00:00Z";
  fakeGoogle.events.find((e) => e.id === "a")!.end = "2026-11-12T17:30:00Z";
  fakeGoogle.events.splice(
    fakeGoogle.events.findIndex((e) => e.id === "b"),
    1,
  );
  const { bookings } = await load();
  expect(
    bookings.map((b: { id: string; start: string }) => [b.id, b.start]),
  ).toEqual([["a", "2026-11-12T17:00:00Z"]]);
});

test("revoked Google returns a reconnect state, not a crash", async () => {
  await serviceForShop();
  fakeGoogle.tokens.clear();
  fakeGoogle.refreshTokens.clear();
  expect(await load()).toEqual({ disconnected: true, bookings: [] });
});

test("a Shop with no Resource has no Bookings", async () => {
  expect(await load()).toMatchObject({
    disconnected: false,
    unavailable: [],
    bookings: [],
  });
});

test("one Resource's calendar failing still lists the others and names it", async () => {
  const { resource } = await serviceForShop();
  fakeGoogle.tokens.forEach((grant) =>
    grant.calendars.push({
      ...grant.calendars[0],
      id: "room",
      summary: "Room",
    }),
  );
  await changeResource(
    routeArgs(
      adminRequest("/app/google/calendars", {
        method: "POST",
        body: new URLSearchParams({ calendarId: "room" }),
      }),
    ),
  );
  addEvent(resource.calendarId, "a", "2026-11-10T17:00:00Z");
  addEvent("room", "b", "2026-11-10T18:00:00Z");
  vi.spyOn(console, "error").mockImplementation(() => {});
  server.use(
    http.get(
      "https://www.googleapis.com/calendar/v3/calendars/room/events",
      () => new HttpResponse(null, { status: 500 }),
    ),
  );
  const list = await load();
  expect(list.bookings.map((b: { id: string }) => b.id)).toEqual(["a"]);
  expect(list).toMatchObject({ disconnected: false, unavailable: ["Room"] });

  fakeGoogle.tokens.clear();
  fakeGoogle.refreshTokens.clear();
  expect(await load()).toEqual({ disconnected: true, bookings: [] });
});

test("the list comes with the shop timezone its times are shown in", async () => {
  fakeShopify.shop.ianaTimezone = "America/New_York";
  await serviceForShop();
  expect((await load()).timeZone).toBe("America/New_York");
});

const cancel = (calendarId: string, eventId: string) =>
  action(
    routeArgs(
      adminRequest("/app/bookings", {
        method: "POST",
        body: new URLSearchParams({ intent: "cancel", calendarId, eventId }),
      }),
    ),
  );
const deletes = () => fakeGoogle.writes.filter((w) => w.method === "DELETE");

test("cancelling a Booking notifies the customer, removes it from the list and reopens the Slot", async () => {
  const service = await serviceForShop();
  const cal = service.resource.calendarId;
  addEvent(cal, "a", "2026-11-09T17:00:00Z");
  const openSlots = async () =>
    (
      await (
        await slots(
          routeArgs(
            proxyRequest("/proxy/slots", {
              service: service.handle,
              from: "2026-11-09T17:00:00Z",
              to: "2026-11-09T17:30:00Z",
            }),
          ),
        )
      ).json()
    ).slots;
  expect(await openSlots()).toEqual([]);

  const response = await cancel(cal, "a");

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ cancelled: true });
  expect(deletes()).toEqual([expect.objectContaining({ sendUpdates: "all" })]);
  expect((await load()).bookings).toEqual([]);
  expect(await openSlots()).toEqual([
    { start: "2026-11-09T17:00:00.000Z", end: "2026-11-09T17:30:00.000Z" },
  ]);
});

test("repeating a cancel, or cancelling a Booking deleted in Google, succeeds without another notification", async () => {
  const { resource } = await serviceForShop();
  addEvent(resource.calendarId, "a", "2026-11-10T17:00:00Z");
  await cancel(resource.calendarId, "a");
  for (const id of ["a", "deleted-in-google"]) {
    const response = await cancel(resource.calendarId, id);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ cancelled: true });
  }
  expect(deletes()).toHaveLength(1);
});

test.each([
  undefined,
  { private: { app: "appointments", shop: "x.myshopify.com" } },
  { private: { app: "another-app", shop: SHOP } },
])(
  "an event this app didn't create for this Shop is not cancelled: %j",
  async (extendedProperties) => {
    const { resource } = await serviceForShop();
    addEvent(resource.calendarId, "a", "2026-11-10T17:00:00Z", {
      extendedProperties,
    });
    const response = await cancel(resource.calendarId, "a");
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: expect.any(String) });
    expect(fakeGoogle.events).toHaveLength(1);
    expect(deletes()).toEqual([]);
  },
);

test("a calendar that isn't one of the Shop's Resources is rejected", async () => {
  await serviceForShop();
  const other = "personal@example.com";
  fakeGoogle.tokens.forEach((grant) =>
    grant.calendars.push({ ...grant.calendars[0], id: other }),
  );
  addEvent(other, "a", "2026-11-10T17:00:00Z");
  expect((await cancel(other, "a")).status).toBe(403);
  expect(fakeGoogle.events).toHaveLength(1);
  expect(deletes()).toEqual([]);
});

const eventUrl =
  "https://www.googleapis.com/calendar/v3/calendars/:calendarId/events/:eventId";

test.each([
  ["lookup", http.get],
  ["delete", http.delete],
])(
  "a Google %s failure shows an error and keeps the Booking",
  async (_, method) => {
    const { resource } = await serviceForShop();
    addEvent(resource.calendarId, "a", "2026-11-10T17:00:00Z");
    server.use(method(eventUrl, () => new HttpResponse(null, { status: 500 })));
    const response = await cancel(resource.calendarId, "a");
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: expect.stringContaining("try again"),
    });
    expect((await load()).bookings).toHaveLength(1);
  },
);

test("disconnected Google shows a reconnect error, not success", async () => {
  const { resource } = await serviceForShop();
  addEvent(resource.calendarId, "a", "2026-11-10T17:00:00Z");
  fakeGoogle.tokens.clear();
  fakeGoogle.refreshTokens.clear();
  const response = await cancel(resource.calendarId, "a");
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({
    error: expect.stringContaining("Reconnect Google"),
  });
  expect(fakeGoogle.events).toHaveLength(1);
});

test("a calendar the connected Google account can't reach is an error, not a cancelled Booking", async () => {
  const { resource } = await serviceForShop();
  // Google answers 404 for both a missing event and an inaccessible calendar.
  const notFound = () => new HttpResponse(null, { status: 404 });
  server.use(
    http.get(eventUrl, notFound),
    http.get(eventUrl.replace("/:eventId", ""), notFound),
  );
  const response = await cancel(resource.calendarId, "a");
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ error: expect.any(String) });
});
