import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { http, HttpResponse } from "msw";
import { action as book } from "../../app/routes/proxy.book";
import { action, loader } from "../../app/routes/proxy.manage";
import { loader as bookings } from "../../app/routes/app.bookings";
import { action as changeResource } from "../../app/routes/app.google.calendars";
import { action as changeService } from "../../app/routes/app.services";
import { fakeGoogle } from "../fakes/google";
import { server } from "../setup";
import {
  adminRequest,
  installShop,
  proxyRequest,
  routeArgs,
  serviceForShop,
  SHOP,
} from "../helpers";

// Monday 08:00 in the Shop (PST). Opening hours: Mondays 09:00–12:00.
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-09T16:00:00Z"));
  await installShop();
});
afterEach(() => vi.useRealTimers());

const openMonday = [{ dayOfWeek: 1, start: "09:00", end: "12:00" }];
const service = (overrides: Record<string, string> = {}) =>
  serviceForShop(overrides, openMonday);

async function makeBooking(
  handle: string,
  slotStart = "2026-11-09T17:00:00Z",
  details: Record<string, unknown> = {},
) {
  const response = await book(
    routeArgs(
      new Request(proxyRequest("/proxy/book"), {
        method: "POST",
        body: JSON.stringify({
          service: handle,
          slotStart,
          name: "Jane Doe",
          email: "jane@example.com",
          ...details,
        }),
      }),
    ),
  );
  expect(response.status).toBe(201);
  const { eventId } = await response.json();
  const event = fakeGoogle.events.find((e) => e.id === eventId)!;
  const token = new URL(
    event.description!.split("Manage Booking: ")[1],
  ).searchParams.get("token")!;
  fakeGoogle.writes = [];
  return { token, event };
}

// Intl may use narrow no-break spaces.
const text = async (response: Response) =>
  (await response.text()).replace(/\s/g, " ");

const view = async (token: string, date?: string) =>
  text(
    await loader(
      routeArgs(
        proxyRequest("/proxy/manage", { token, ...(date && { date }) }),
      ),
    ),
  );

async function submit(token: string, slotStart?: string, shop = SHOP) {
  return action(
    routeArgs(
      new Request(
        proxyRequest("/proxy/manage", { token, intent: "reschedule" }, shop),
        {
          method: "POST",
          body: new URLSearchParams(slotStart ? { slotStart } : {}),
        },
      ),
    ),
  );
}
const move = async (token: string, slotStart: string) =>
  text(await submit(token, slotStart));

const offered = (page: string) =>
  [...page.matchAll(/name="slotStart" value="([^"]+)"/g)].map((m) => m[1]);
const emails = () =>
  fakeGoogle.writes.filter((write) => write.sendUpdates !== "none");
const external = (start: string, end: string) => ({
  id: "external",
  calendarId: "merchant@example.com",
  created: "2026-11-09T16:00:01Z",
  start,
  end,
});

test("a customer picks a date and Slot from server-rendered forms and the same event moves", async () => {
  const { token, event } = await makeBooking((await service()).handle);
  const before = structuredClone(event);
  const first = await view(token);
  expect(first).toContain('type="date" name="date"');
  expect(first).toContain(`name="token" value="${token}"`);
  expect(offered(first)).toEqual([]);

  const page = await view(token, "2026-11-16");
  expect(page).not.toContain("<script");
  expect(offered(page)).toContain("2026-11-16T18:00:00.000Z");
  expect(page).toContain("Monday, November 16, 2026 · PST");
  expect(page).toContain("<span>10:00 AM</span>");
  expect(page).toMatch(
    /<form method="post" action="\/apps\/appointments\/manage\/\?token=[^"]+intent=reschedule">/,
  );

  const moved = await move(token, "2026-11-16T18:00:00.000Z");
  expect(moved).toContain("Monday, November 16, 2026");
  expect(moved).toContain("10:00 – 10:30 AM PST");
  expect(fakeGoogle.events).toEqual([
    {
      ...before,
      start: "2026-11-16T18:00:00.000Z",
      end: "2026-11-16T18:30:00.000Z",
    },
  ]);
  expect(emails()).toEqual([
    expect.objectContaining({ method: "PATCH", sendUpdates: "all" }),
  ]);
  expect(await view(token)).toContain("Monday, November 16, 2026");
});

test("the Booking's own time doesn't block a move that overlaps it", async () => {
  const { token, event } = await makeBooking((await service()).handle);
  expect(offered(await view(token, "2026-11-09"))).toEqual(
    expect.arrayContaining(["2026-11-09T17:15:00.000Z"]),
  );
  expect(await move(token, "2026-11-09T17:15:00.000Z")).toContain("was moved");
  expect(event).toMatchObject({
    start: "2026-11-09T17:15:00.000Z",
    end: "2026-11-09T17:45:00.000Z",
  });
  expect(fakeGoogle.events).toHaveLength(1);
});

test("a Booking keeps its current length and otherwise follows the Service's Slot rules, Opening hours and busy times", async () => {
  const { handle } = await service({
    buffer_after_minutes: "15",
    start_interval_minutes: "30",
    min_notice_minutes: "60",
  });
  const { token, event } = await makeBooking(handle);
  event.end = "2026-11-09T18:00:00Z"; // Merchant extended it to 60 minutes.
  fakeGoogle.events.push(
    external("2026-11-16T19:30:00Z", "2026-11-16T20:00:00Z"),
  );
  // 09:00–12:00, busy from 11:30; 60 minutes + 15 buffer must fit before it.
  expect(offered(await view(token, "2026-11-16"))).toEqual([
    "2026-11-16T17:00:00.000Z",
    "2026-11-16T17:30:00.000Z",
    "2026-11-16T18:00:00.000Z",
  ]);
  expect(await view(token, "2026-11-17")).toContain("No available times");
  for (const refused of [
    "2026-11-16T18:30:00Z", // busy
    "2026-11-16T18:15:00Z", // off the start interval
    "2026-11-17T18:00:00Z", // closed
  ])
    expect(await move(token, refused)).toContain("has not changed");
  expect(fakeGoogle.writes).toEqual([]);
  await move(token, "2026-11-16T18:00:00Z");
  expect(event).toMatchObject({
    start: "2026-11-16T18:00:00.000Z",
    end: "2026-11-16T19:00:00.000Z",
  });
});

test("two customers racing for one Slot: one moves, the other keeps their time and gets no email", async () => {
  const { handle } = await service();
  const jane = await makeBooking(handle);
  const john = await makeBooking(handle, "2026-11-09T18:00:00Z", {
    email: "john@example.com",
  });
  const originals = structuredClone([jane.event, john.event]);
  const target = "2026-11-16T18:00:00.000Z";
  const pages = await Promise.all([
    move(jane.token, target),
    move(john.token, target),
  ]);
  const winner = pages.findIndex((page) => page.includes("was moved"));
  const loser = 1 - winner;
  expect(pages[loser]).toContain("That time was just taken");
  expect(pages[loser]).toContain('value="2026-11-16"');
  expect(offered(pages[loser])).not.toContain(target);
  const events = [jane.event, john.event];
  expect(events[winner].start).toBe(target);
  expect(events[loser]).toEqual(originals[loser]);
  expect(fakeGoogle.events).toHaveLength(2);
  expect(emails()).toHaveLength(1);
});

test("an external event appearing mid-move leaves the original unchanged and nobody emailed", async () => {
  const { token, event } = await makeBooking((await service()).handle);
  const original = structuredClone(event);
  fakeGoogle.beforeList = () => {
    fakeGoogle.beforeList = undefined;
    fakeGoogle.events.push(
      external("2026-11-16T18:15:00Z", "2026-11-16T18:45:00Z"),
    );
  };
  expect(await move(token, "2026-11-16T18:00:00Z")).toContain(
    "That time was just taken",
  );
  expect(event).toEqual(original);
  expect(fakeGoogle.events.map((e) => e.id)).toEqual([event.id, "external"]);
  expect(emails()).toEqual([]);
});

test("an event hidden behind the Booking's own busy time still blocks a move into it", async () => {
  const { token, event } = await makeBooking((await service()).handle);
  const original = structuredClone(event);
  // Entirely inside the Booking, so free/busy reports one merged interval.
  fakeGoogle.events.push(
    external("2026-11-09T17:15:00Z", "2026-11-09T17:30:00Z"),
  );
  expect(await move(token, "2026-11-09T17:15:00Z")).toContain(
    "That time was just taken",
  );
  expect(event).toEqual(original);
  expect(fakeGoogle.events).toHaveLength(2);
  expect(emails()).toEqual([]);
});

test("the hold carries no customer details and is not listed as a Booking", async () => {
  const { token } = await makeBooking((await service()).handle);
  let listed: { bookings: { id: string }[] } | undefined;
  let checking = false;
  server.use(
    http.patch(
      "https://www.googleapis.com/calendar/v3/calendars/:calendarId/events/:eventId",
      async () => {
        if (!checking) {
          checking = true;
          expect(fakeGoogle.events).toHaveLength(2);
          listed = await (
            await bookings(routeArgs(adminRequest("/app/bookings")))
          ).json();
        }
        return undefined;
      },
    ),
  );
  expect(await move(token, "2026-11-16T18:00:00Z")).toContain("was moved");
  expect(listed!.bookings).toHaveLength(1);
  const hold = fakeGoogle.writes.find((write) => write.method === "POST")!;
  expect(hold.sendUpdates).toBe("none");
  expect(hold.body).toEqual({
    summary: "Temporary hold",
    transparency: "opaque",
    start: expect.anything(),
    end: expect.anything(),
  });
  expect(fakeGoogle.events).toHaveLength(1);
});

test("a failed move removes the hold and leaves the original unchanged", async () => {
  const { token, event } = await makeBooking((await service()).handle);
  const original = structuredClone(event);
  server.use(
    http.patch(
      "https://www.googleapis.com/calendar/v3/calendars/:calendarId/events/:eventId",
      () => new HttpResponse(null, { status: 500 }),
    ),
  );
  await expect(submit(token, "2026-11-16T18:00:00Z")).rejects.toMatchObject({
    status: 503,
  });
  expect(fakeGoogle.events).toEqual([original]);
  expect(emails()).toEqual([]);
});

test("submitting the same move twice emails the customer once", async () => {
  const { token } = await makeBooking((await service()).handle);
  await move(token, "2026-11-16T18:00:00Z");
  expect(await move(token, "2026-11-16T18:00:00Z")).toContain("was moved");
  expect(emails()).toHaveLength(1);
});

test.each(["unpublish", "delete"])(
  "after a Service %s, cancel is still offered but reschedule is not",
  async (intent) => {
    const { handle, id } = await service();
    const { token, event } = await makeBooking(handle);
    await changeService(
      routeArgs(
        adminRequest("/app/services", {
          method: "POST",
          body: new URLSearchParams({ intent, id }),
        }),
      ),
    );
    const page = await view(token, "2026-11-16");
    expect(page).toContain("Cancel Booking");
    expect(page).toContain("9:00 – 9:30 AM PST");
    expect(page).not.toContain("Reschedule");
    expect(offered(page)).toEqual([]);
    await expect(submit(token, "2026-11-16T18:00:00Z")).rejects.toMatchObject({
      status: 503,
    });
    expect(event.start).toBe("2026-11-09T17:00:00.000Z");
    expect(fakeGoogle.writes).toEqual([]);
  },
);

test("a cancelled Booking can't be rescheduled", async () => {
  const { token, event } = await makeBooking((await service()).handle);
  event.status = "cancelled";
  expect(await move(token, "2026-11-16T18:00:00Z")).toContain(
    "Booking cancelled",
  );
  expect(fakeGoogle.writes).toEqual([]);
});

test("a cancel during a move waits for it, then cancels the moved Booking", async () => {
  const { token } = await makeBooking((await service()).handle);
  let cancel: Promise<Response> | undefined;
  server.use(
    http.post("https://www.googleapis.com/calendar/v3/freeBusy", async () => {
      cancel ??= action(
        routeArgs(
          new Request(proxyRequest("/proxy/manage", { token }), {
            method: "POST",
          }),
        ),
      ) as Promise<Response>;
      // Give an unserialised cancel time to finish first.
      await new Promise((resolve) => setTimeout(resolve, 200));
    }),
  );
  expect(await move(token, "2026-11-16T18:00:00Z")).toContain("was moved");
  expect(await text(await cancel!)).toContain("Booking cancelled");
  expect(fakeGoogle.events).toEqual([]);
  expect(emails().map((write) => write.method)).toEqual(["PATCH", "DELETE"]);
});

test("a move that Google answers with a cancelled event is not reported as moved", async () => {
  const { token, event } = await makeBooking((await service()).handle);
  server.use(
    http.patch(
      "https://www.googleapis.com/calendar/v3/calendars/:calendarId/events/:eventId",
      () =>
        HttpResponse.json({
          ...event,
          status: "cancelled",
          start: { dateTime: "2026-11-16T18:00:00Z" },
          end: { dateTime: "2026-11-16T18:30:00Z" },
        }),
    ),
  );
  const page = await move(token, "2026-11-16T18:00:00Z");
  expect(page).toContain("Booking cancelled");
  expect(page).not.toContain("was moved");
});

test("a Booking whose calendar no longer has a Resource can still be cancelled", async () => {
  const { handle, id, resource } = await service();
  const { token } = await makeBooking(handle);
  const post = (path: string, fields: Record<string, string>) =>
    routeArgs(
      adminRequest(path, {
        method: "POST",
        body: new URLSearchParams(fields),
      }),
    );
  await changeService(post("/app/services", { intent: "delete", id }));
  await changeResource(
    post("/app/google/calendars", { intent: "remove", id: resource.id }),
  );
  const response = await action(
    routeArgs(
      new Request(proxyRequest("/proxy/manage", { token }), { method: "POST" }),
    ),
  );
  expect(await text(response as Response)).toContain("Booking cancelled");
  expect(fakeGoogle.events).toEqual([]);
});

test("invalid and foreign Manage links can't reschedule", async () => {
  const { token } = await makeBooking((await service()).handle);
  await installShop("other.myshopify.com");
  const slot = "2026-11-16T18:00:00Z";
  const tampered = token.replace(/.$/, (c) => (c === "0" ? "1" : "0"));
  await expect(submit(tampered, slot)).rejects.toMatchObject({ status: 403 });
  await expect(
    submit(token, slot, "other.myshopify.com"),
  ).rejects.toMatchObject({ status: 403 });
  expect(fakeGoogle.writes).toEqual([]);
});

test("a reschedule without a usable time is refused, never treated as a cancel", async () => {
  const { token } = await makeBooking((await service()).handle);
  for (const slot of [undefined, "tomorrow"])
    await expect(submit(token, slot)).rejects.toMatchObject({ status: 400 });
  await expect(view(token, '"><b>')).rejects.toMatchObject({ status: 400 });
  expect(fakeGoogle.events).toHaveLength(1);
  expect(fakeGoogle.writes).toEqual([]);
});

test("a new remote Booking stores the customer's timezone, shows it, and keeps its Meet link when moved", async () => {
  const { handle } = await service({ location: "remote" });
  const { token, event } = await makeBooking(handle, undefined, {
    timezone: "Asia/Tokyo",
  });
  expect(event.extendedProperties?.private.customerTimeZone).toBe("Asia/Tokyo");
  const before = await view(token);
  expect(before).toContain("Tuesday, November 10, 2026");
  expect(before).toContain("2:00 – 2:30 AM GMT+9");
  // Monday 10:00 in the Shop is Tuesday in Tokyo.
  expect(offered(await view(token, "2026-11-16"))).toEqual([]);
  expect(offered(await view(token, "2026-11-17"))).toContain(
    "2026-11-16T18:00:00.000Z",
  );
  const moved = await move(token, "2026-11-16T18:00:00Z");
  expect(moved).toContain("Tuesday, November 17, 2026");
  expect(moved).toContain("3:00 – 3:30 AM GMT+9");
  expect(event.hangoutLink).toBe("https://meet.google.com/abc-defg-hij");
});

test.each([
  { location: "in-person", timezone: "Asia/Tokyo" },
  { location: "remote", timezone: "Not/AZone" },
  { location: "remote", timezone: 5 },
  { location: "remote", timezone: undefined },
])("shop timezone is used for %j", async ({ location, timezone }) => {
  const { handle } = await service({ location });
  const { token, event } = await makeBooking(handle, undefined, { timezone });
  expect(event.extendedProperties?.private).not.toHaveProperty(
    "customerTimeZone",
  );
  expect(await view(token)).toContain("9:00 – 9:30 AM PST");
});
