import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { http, HttpResponse } from "msw";
import { action as changeResource } from "../../app/routes/app.google.calendars";
import { action as uninstall } from "../../app/routes/webhooks.app.uninstalled";
import { loader as setup } from "../../app/routes/app._index";
import {
  action as saveSettings,
  loader as settings,
} from "../../app/routes/app.settings";
import {
  action as changeService,
  loader as services,
} from "../../app/routes/app.services";
import {
  action as moveBooking,
  loader as bookings,
} from "../../app/routes/app.bookings";
import { loader as slots } from "../../app/routes/proxy.slots";
import { action as book } from "../../app/routes/proxy.book";
import { loader as callback } from "../../app/routes/google.callback";
import { defaultSlotRules } from "../../app/slot-rules";
import { fakeGoogle } from "../fakes/google";
import { fakeShopify } from "../fakes/shopify";
import { server } from "../setup";
import {
  adminRequest,
  callbackRequest,
  consentState,
  installShop,
  proxyRequest,
  routeArgs,
  SHOP,
  webhookRequest,
} from "../helpers";

const OTHER = "other.myshopify.com";
const calendar = (id: string, summary: string, timeZone = "UTC") => ({
  id,
  summary,
  timeZone,
  accessRole: "owner" as const,
});
const calendars = [
  calendar("ann", "Ann"),
  calendar("bob", "Bob", "America/New_York"),
  calendar("room", "Room"),
];

async function connect(shop = SHOP) {
  await installShop(shop);
  fakeGoogle.grant(`code-${shop}`, {
    refreshToken: `refresh-${shop}`,
    calendars,
  });
  await callback(callbackRequest(await consentState(shop), `code-${shop}`));
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-09T16:00:00Z"));
  await connect();
});
afterEach(() => vi.useRealTimers());

const post = (path: string, fields: Record<string, string>, shop = SHOP) =>
  routeArgs(
    adminRequest(
      path,
      { method: "POST", body: new URLSearchParams(fields) },
      shop,
    ),
  );
const resourceAction = (fields: Record<string, string>, shop = SHOP) =>
  changeResource(post("/app/google/calendars", fields, shop));
const add = async (calendarId: string, name = "", shop = SHOP) =>
  (await (await resourceAction({ calendarId, name }, shop)).json()).resource;
const listed = async (shop = SHOP) =>
  (await (await setup(routeArgs(adminRequest("/app", {}, shop)))).json())
    .resources;
const serviceAction = (fields: Record<string, string>, shop = SHOP) =>
  changeService(post("/app/services", fields, shop));
const createService = async (name: string, resource_id: string) =>
  (await (await serviceAction({ intent: "create", name, resource_id })).json())
    .metaobject;
const loadServices = async () =>
  (await services(routeArgs(adminRequest("/app/services")))).json();
const hours = [{ dayOfWeek: 1, start: "17:00", end: "18:00" }];
const saveHours = (resourceId: string, openingHours = hours) =>
  saveSettings(
    post("/app/settings", {
      settings: JSON.stringify({
        resourceId,
        openingHours,
        slotRules: defaultSlotRules,
      }),
    }),
  );

test("a merchant adds, renames, moves and removes Resources", async () => {
  const ann = await add("ann");
  const bob = await add("bob", " Bob the tech ");
  expect(await listed()).toEqual([
    expect.objectContaining({ id: ann.id, name: "Ann", calendarId: "ann" }),
    expect.objectContaining({
      id: bob.id,
      name: "Bob the tech",
      calendarId: "bob",
      timeZone: "America/New_York",
    }),
  ]);
  await saveHours(bob.id);
  // Keeping its own calendar while renaming is not a conflict.
  expect(
    (await resourceAction({ id: bob.id, calendarId: "bob", name: "Robert" }))
      .status,
  ).toBe(200);
  await resourceAction({ id: bob.id, calendarId: "room", name: "Robert" });
  expect((await listed())[1]).toMatchObject({
    id: bob.id,
    name: "Robert",
    calendarId: "room",
    timeZone: "UTC",
    openingHours: hours,
  });
  const removed = await resourceAction({ intent: "remove", id: ann.id });
  expect(removed.status).toBe(200);
  expect((await listed()).map((r: { id: string }) => r.id)).toEqual([bob.id]);
});

test("a calendar backs at most one Resource, including under concurrent requests", async () => {
  const statuses = (
    await Promise.all(
      ["A", "B", "C"].map((name) =>
        resourceAction({ calendarId: "ann", name }),
      ),
    )
  ).map((r) => r.status);
  expect(statuses.sort()).toEqual([200, 409, 409]);
  const [ann] = await listed();
  const bob = await add("bob");
  const conflict = await resourceAction({ id: bob.id, calendarId: "ann" });
  expect(conflict.status).toBe(409);
  expect((await conflict.json()).error).toContain(ann.name);
  const moves = await Promise.all(
    [ann, bob].map(({ id }) => resourceAction({ id, calendarId: "room" })),
  );
  expect(moves.map((r) => r.status).sort()).toEqual([200, 409]);
});

test("different Shops can use the same calendar", async () => {
  await connect(OTHER);
  await add("ann");
  await add("ann", "", OTHER);
  expect(await listed()).toHaveLength(1);
  expect(await listed(OTHER)).toHaveLength(1);
});

test("Opening hours are edited per Resource", async () => {
  const ann = await add("ann");
  const bob = await add("bob");
  await saveHours(bob.id);
  const load = async (query = "") =>
    (await settings(routeArgs(adminRequest(`/app/settings${query}`)))).json();
  expect(await load()).toMatchObject({
    resource: { id: ann.id, openingHours: [] },
    resources: [{ id: ann.id }, { id: bob.id }],
  });
  expect(await load(`?resource=${bob.id}`)).toMatchObject({
    resource: { id: bob.id, openingHours: hours },
  });
});

test("a Resource used by draft or published Services can't be removed, and they are named", async () => {
  const ann = await add("ann");
  const bob = await add("bob");
  const lesson = await createService("Lesson", ann.id);
  await createService("Drop-off", bob.id);
  const setupService = await createService("Setup", ann.id);
  await serviceAction({ intent: "publish", id: lesson.id });
  const blocked = await resourceAction({ intent: "remove", id: ann.id });
  expect(blocked.status).toBe(409);
  const { error } = await blocked.json();
  expect(error).toContain("Lesson");
  expect(error).toContain("Setup");
  expect(error).not.toContain("Drop-off");
  expect(await listed()).toHaveLength(2);
  for (const { id, name } of [
    { id: lesson.id, name: "Lesson" },
    { id: setupService.id, name: "Setup" },
  ])
    await serviceAction({ intent: "edit", id, name, resource_id: bob.id });
  expect((await resourceAction({ intent: "remove", id: ann.id })).status).toBe(
    200,
  );
});

test("a Resource can't be removed while a Service choosing it is being saved", async () => {
  const ann = await add("ann");
  await loadServices();
  let removal: Promise<Response> | undefined;
  server.use(
    http.post(
      "https://:shop/admin/api/:version/graphql.json",
      async ({ request }) => {
        const { query } = (await request.clone().json()) as { query: string };
        if (query.includes("mutation CreateService(") && !removal) {
          removal = resourceAction({ intent: "remove", id: ann.id });
          // Give an unserialised removal time to finish first.
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
      },
    ),
  );
  await createService("Lesson", ann.id);
  expect((await removal!).status).toBe(409);
  expect(await listed()).toHaveLength(1);
});

test("Resources can be removed while Google is disconnected", async () => {
  const ann = await add("ann");
  fakeGoogle.tokens.clear();
  fakeGoogle.refreshTokens.clear();
  expect((await resourceAction({ intent: "remove", id: ann.id })).status).toBe(
    200,
  );
  expect(await listed()).toEqual([]);
});

test("a Shopify failure while checking Services keeps the Resource", async () => {
  const ann = await add("ann");
  server.use(
    http.post("https://:shop/admin/api/:version/graphql.json", () =>
      HttpResponse.json({ data: null, errors: [{ message: "Down" }] }),
    ),
  );
  await expect(
    resourceAction({ intent: "remove", id: ann.id }),
  ).rejects.toThrow();
  server.resetHandlers();
  expect(await listed()).toHaveLength(1);
});

test("Services pointing to a missing Resource after a reinstall are flagged until one is chosen", async () => {
  const lesson = await createService("Lesson", (await add("ann")).id);
  const missing = async () =>
    (await loadServices()).services.map(
      (s: { resourceMissing: boolean }) => s.resourceMissing,
    );
  expect(await missing()).toEqual([false]);
  await uninstall(routeArgs(webhookRequest("app/uninstalled")));
  await connect();
  expect(await missing()).toEqual([true]);
  const ann = await add("ann");
  expect(await missing()).toEqual([true]);
  await serviceAction({
    intent: "edit",
    id: lesson.id,
    name: "Lesson",
    resource_id: ann.id,
  });
  expect(await missing()).toEqual([false]);
});

test("Booking one Resource leaves another's Slots open, and the list merges both in time order", async () => {
  const open: Record<string, string> = {};
  for (const [id, name] of [
    ["ann", "Lesson"],
    ["room", "Setup"],
  ]) {
    const resource = await add(id);
    await saveHours(resource.id);
    const service = await createService(name, resource.id);
    await serviceAction({ intent: "publish", id: service.id });
    open[id] = service.handle;
  }
  const openSlots = async (service: string) =>
    (
      await (
        await slots(
          routeArgs(
            proxyRequest("/proxy/slots", {
              service,
              from: "2026-11-09T17:00:00Z",
              to: "2026-11-09T17:30:00Z",
            }),
          ),
        )
      ).json()
    ).slots;
  const reserve = (service: string, slotStart: string, email: string) =>
    book(
      routeArgs(
        new Request(proxyRequest("/proxy/book"), {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Forwarded-For": "203.0.113.10",
          },
          body: JSON.stringify({
            service,
            slotStart,
            name: "Jane Doe",
            email,
            phone: "",
            notes: "",
          }),
        }),
      ),
    );
  await reserve(open.ann, "2026-11-09T17:00:00Z", "a@example.com");
  expect(await openSlots(open.ann)).toEqual([]);
  expect(await openSlots(open.room)).toHaveLength(1);
  await reserve(open.ann, "2026-11-09T17:30:00Z", "b@example.com");
  await reserve(open.room, "2026-11-09T17:15:00Z", "c@example.com");
  const list = await (
    await bookings(routeArgs(adminRequest("/app/bookings")))
  ).json();
  expect(
    list.bookings.map((b: { start: string; resource: string }) => [
      b.start,
      b.resource,
    ]),
  ).toEqual([
    ["2026-11-09T17:00:00.000Z", "Ann"],
    ["2026-11-09T17:15:00.000Z", "Room"],
    ["2026-11-09T17:30:00.000Z", "Ann"],
  ]);
});

test("every action rejects another Shop's Resource", async () => {
  const ann = await add("ann");
  await connect(OTHER);
  expect(
    (await resourceAction({ intent: "remove", id: ann.id }, OTHER)).status,
  ).toBe(404);
  expect(
    (await resourceAction({ id: ann.id, calendarId: "bob" }, OTHER)).status,
  ).toBe(404);
  await expect(
    settings(
      routeArgs(adminRequest(`/app/settings?resource=${ann.id}`, {}, OTHER)),
    ),
  ).rejects.toMatchObject({ status: 404 });
  await expect(
    serviceAction(
      { intent: "create", name: "Stolen", resource_id: ann.id },
      OTHER,
    ),
  ).rejects.toMatchObject({ status: 400 });
  expect(await listed()).toEqual([ann]);
  expect(await listed(OTHER)).toEqual([]);
});

const FREE_BUSY = "https://www.googleapis.com/calendar/v3/freeBusy";
const EVENT =
  "https://www.googleapis.com/calendar/v3/calendars/:calendarId/events/:eventId";
const soon = () => new Promise((resolve) => setTimeout(resolve, 200));
const reserve = (service: string, slotStart: string, email: string) =>
  book(
    routeArgs(
      new Request(proxyRequest("/proxy/book"), {
        method: "POST",
        body: JSON.stringify({ service, slotStart, name: "Jane Doe", email }),
      }),
    ),
  );
async function openService() {
  const ann = await add("ann");
  await saveHours(ann.id);
  const service = await createService("Lesson", ann.id);
  await serviceAction({ intent: "publish", id: service.id });
  return { ann, service };
}
/** Runs `during` once, while an operation holding the Resource is in Google. */
function whileInGoogle(during: () => Promise<void>) {
  let started = false;
  server.use(
    http.post(FREE_BUSY, async () => {
      if (started) return;
      started = true;
      await during();
    }),
  );
}
/** The Shop's Resource calendars each time a customer was emailed a time. */
function calendarsWhenConfirmed() {
  const seen: string[][] = [];
  server.use(
    http.patch(EVENT, async () => {
      seen.push(
        (await listed()).map((r: { calendarId: string }) => r.calendarId),
      );
      return undefined;
    }),
  );
  return seen;
}

test("a Resource changes calendar only between Bookings, and a Booking waiting behind the change is refused", async () => {
  const { ann, service } = await openService();
  const confirmed = calendarsWhenConfirmed();
  let change: Promise<Response> | undefined;
  let waiting: Promise<Response> | undefined;
  whileInGoogle(async () => {
    change = resourceAction({ id: ann.id, calendarId: "room" });
    await soon();
    waiting = reserve(service.handle, "2026-11-09T17:30:00Z", "b@example.com");
    await soon();
  });
  const first = await reserve(
    service.handle,
    "2026-11-09T17:00:00Z",
    "a@example.com",
  );
  expect(first.status).toBe(201);
  expect(confirmed).toEqual([["ann"]]);
  expect((await change!).status).toBe(200);
  expect((await waiting!).status).toBe(503);
  expect((await listed())[0].calendarId).toBe("room");
  expect(fakeGoogle.events.map((e) => e.calendarId)).toEqual(["ann"]);
});

test("a Resource is removed only between Bookings, and a Booking waiting behind the removal is refused", async () => {
  const { ann, service } = await openService();
  const bob = await add("bob");
  const confirmed = calendarsWhenConfirmed();
  let removal: Promise<Response> | undefined;
  let waiting: Promise<Response> | undefined;
  // The waiting Booking read its Service while that still used Ann.
  whileInGoogle(async () => {
    await serviceAction({
      intent: "edit",
      id: service.id,
      name: "Lesson",
      resource_id: bob.id,
    });
    removal = resourceAction({ intent: "remove", id: ann.id });
    await soon();
    fakeShopify.services
      .get(SHOP)![0]
      .fields.find((f) => f.key === "resource_id")!.value = ann.id;
    waiting = reserve(service.handle, "2026-11-09T17:30:00Z", "b@example.com");
    await soon();
  });
  expect(
    (await reserve(service.handle, "2026-11-09T17:00:00Z", "a@example.com"))
      .status,
  ).toBe(201);
  expect(confirmed).toEqual([["ann", "bob"]]);
  expect((await removal!).status).toBe(200);
  expect((await waiting!).status).toBe(503);
  expect(fakeGoogle.events).toHaveLength(1);
});

test("a Resource changes calendar only between reschedules, and one waiting behind the change is refused", async () => {
  const { ann, service } = await openService();
  await reserve(service.handle, "2026-11-09T17:00:00Z", "a@example.com");
  const [event] = fakeGoogle.events;
  const move = (slotStart: string) =>
    moveBooking(
      post("/app/bookings", {
        intent: "reschedule",
        calendarId: "ann",
        eventId: event.id!,
        slotStart,
      }),
    );
  const confirmed = calendarsWhenConfirmed();
  let change: Promise<Response> | undefined;
  let waiting: Promise<Response> | undefined;
  whileInGoogle(async () => {
    change = resourceAction({ id: ann.id, calendarId: "room" });
    await soon();
    waiting = move("2026-11-16T17:30:00Z");
    await soon();
  });
  expect((await move("2026-11-16T17:00:00Z")).status).toBe(200);
  expect(confirmed).toEqual([["ann"]]);
  expect((await change!).status).toBe(200);
  expect((await waiting!).status).toBe(503);
  expect(event.start).toBe("2026-11-16T17:00:00.000Z");
});
