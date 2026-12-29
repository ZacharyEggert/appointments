import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { delay, http, HttpResponse } from "msw";
import { action as sweepRoute } from "../../app/routes/reminders.sweep";
import { action as saveSettings } from "../../app/routes/app.settings";
import { action as book } from "../../app/routes/proxy.book";
import { action as manage } from "../../app/routes/proxy.manage";
import { action as uninstall } from "../../app/routes/webhooks.app.uninstalled";
import { action as redactShop } from "../../app/routes/webhooks.shop.redact";
import { action as redactCustomer } from "../../app/routes/webhooks.customers.redact";
import { emailHash } from "../../app/customer-email.server";
import { defaultSlotRules } from "../../app/slot-rules";
import db from "../../app/db.server";
import { fakeGoogle } from "../fakes/google";
import { fakeResend } from "../fakes/resend";
import { fakeShopify } from "../fakes/shopify";
import { server } from "../setup";
import {
  adminRequest,
  installShop,
  proxyRequest,
  resourceForShop,
  routeArgs,
  serviceForShop,
  SHOP,
  webhookRequest,
} from "../helpers";

const OTHER = "other.myshopify.com";
const EVENTS =
  "https://www.googleapis.com/calendar/v3/calendars/:calendarId/events";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-09T16:00:00Z"));
  await installShop();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function saveReminders(shop = SHOP, reminders = {}) {
  await saveSettings(
    routeArgs(
      adminRequest(
        "/app/settings",
        {
          method: "POST",
          body: new URLSearchParams({
            settings: JSON.stringify({
              slotRules: defaultSlotRules,
              reminders: {
                enabled: true,
                leadHours: 24,
                replyTo: "merchant@shop.example",
                ...reminders,
              },
            }),
          }),
        },
        shop,
      ),
    ),
  );
}

async function shopWithReminders(shop = SHOP) {
  await resourceForShop(shop);
  await saveReminders(shop);
}

type Event = (typeof fakeGoogle.events)[number];

function addBooking(
  { properties, ...event }: Partial<Event> & { properties?: object } = {},
  shop = SHOP,
) {
  const start = event.start ?? "2026-11-10T01:00:00Z";
  const booking: Event = {
    id: "booking1",
    calendarId: "merchant@example.com",
    created: "2026-11-01T00:00:00Z",
    start,
    end: new Date(Date.parse(start) + 30 * 60_000).toISOString(),
    summary: "Lesson – Jane Doe",
    description:
      "Service: Lesson\nCustomer: Jane Doe\nPhone: 555-1234\nNotes: Bring guitar",
    attendees: [{ email: "jane@example.com", displayName: "Jane Doe" }],
    extendedProperties: {
      private: {
        app: "appointments",
        shop,
        emailHash: emailHash("jane@example.com"),
        ...properties,
      },
    },
    ...event,
  };
  fakeGoogle.events.push(booking);
  return booking;
}

function sweep(authorization: string | null = "Bearer sweep_test_secret") {
  return sweepRoute(
    routeArgs(
      new Request("https://app.test/reminders/sweep", {
        method: "POST",
        headers: authorization ? { Authorization: authorization } : {},
      }),
    ),
  );
}

const recipients = () => fakeResend.requests.map((email) => email.to[0]);

test("a sweep emails the customer their Service, time, Meet link and Manage link", async () => {
  await shopWithReminders();
  addBooking({ hangoutLink: "https://meet.google.com/abc-defg-hij" });
  const response = await sweep();
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ sent: 1, failed: 0 });
  expect(fakeResend.requests).toHaveLength(1);
  const [email] = fakeResend.requests;
  expect(email).toMatchObject({
    from: "Appointments <reminders@app.test>",
    to: ["jane@example.com"],
    reply_to: "merchant@shop.example",
    subject: "Reminder: Lesson at Test guitar shop",
  });
  expect(email.html).toMatch(/Monday, November 9, 2026 at 5:00\sPM PST/);
  expect(email.html).toContain('href="https://meet.google.com/abc-defg-hij"');
  expect(email.html).toContain(
    `href="https://${SHOP}/apps/appointments/manage?token=`,
  );
});

test.each([null, "Bearer wrong", "sweep_test_secret"])(
  "a sweep without the right secret is rejected and sends nothing: %s",
  async (authorization) => {
    await shopWithReminders();
    addBooking();
    await expect(sweep(authorization)).rejects.toMatchObject({ status: 401 });
    expect(fakeResend.requests).toEqual([]);
  },
);

test("every sweep is rejected while no secret is configured", async () => {
  vi.stubEnv("REMINDER_SWEEP_SECRET", "");
  try {
    await expect(sweep("Bearer ")).rejects.toMatchObject({ status: 401 });
  } finally {
    vi.unstubAllEnvs();
  }
});

test("a Shop with reminders off gets none", async () => {
  await shopWithReminders();
  await saveReminders(SHOP, { enabled: false });
  addBooking();
  expect(await (await sweep()).json()).toEqual({ sent: 0, failed: 0 });
  expect(fakeResend.requests).toEqual([]);
});

test("overlapping and repeated sweeps send one reminder per Booking time", async () => {
  await shopWithReminders();
  addBooking();
  addBooking({ id: "booking2", start: "2026-11-10T02:00:00Z" });
  await Promise.all([sweep(), sweep(), sweep()]);
  await sweep();
  expect(fakeResend.requests).toHaveLength(2);
});

test("a Booking is reminded once its start is within the Shop's lead time", async () => {
  await shopWithReminders();
  await saveReminders(SHOP, { leadHours: 2 });
  addBooking(); // starts in 9 hours
  await sweep();
  expect(fakeResend.requests).toEqual([]);
  vi.setSystemTime(new Date("2026-11-09T23:30:00Z"));
  await sweep();
  expect(recipients()).toEqual(["jane@example.com"]);
});

test("a moved Booking is reminded for its new time", async () => {
  await shopWithReminders();
  const booking = addBooking();
  await sweep();
  booking.start = "2026-11-12T01:00:00Z";
  booking.end = "2026-11-12T01:30:00Z";
  await sweep();
  expect(fakeResend.requests).toHaveLength(1);
  vi.setSystemTime(new Date("2026-11-11T16:00:00Z"));
  await sweep();
  await sweep();
  expect(fakeResend.requests).toHaveLength(2);
  expect(fakeResend.requests[1].html).toMatch(
    /Wednesday, November 11, 2026 at 5:00\sPM PST/,
  );
});

test("cancelled, past, attendee-less and last-minute Bookings are skipped", async () => {
  await shopWithReminders();
  addBooking({ id: "cancelled", status: "cancelled" });
  addBooking({ id: "in-progress", start: "2026-11-09T15:45:00Z" });
  addBooking({ id: "no-attendee", attendees: [] });
  addBooking({ id: "late", created: "2026-11-09T15:00:00Z" });
  await sweep();
  expect(fakeResend.requests).toEqual([]);
});

test("a redacted Booking gets no reminder", async () => {
  await shopWithReminders();
  addBooking({
    properties: { proxyPath: "/tools/x", customerTimeZone: "Asia/Tokyo" },
  });
  await redactCustomer(
    routeArgs(
      webhookRequest("customers/redact", {
        customer: { email: "jane@example.com" },
      }),
    ),
  );
  await sweep();
  expect(fakeResend.requests).toEqual([]);
  expect(fakeGoogle.events[0].extendedProperties?.private).toEqual({
    app: "appointments",
    shop: SHOP,
  });
});

test("only this app's Bookings for this Shop are emailed, and only to the customer", async () => {
  await shopWithReminders();
  const foreign = [
    addBooking({ id: "other-shop" }, OTHER),
    addBooking({ id: "other-app", properties: { app: "another-app" } }),
    addBooking({ id: "dentist", extendedProperties: undefined }),
  ];
  const own = addBooking({
    attendees: [{ email: "staff@example.com" }, { email: "Jane@example.com" }],
  });
  // Google ORs repeated private property filters, so foreign events can appear.
  server.use(
    http.get(EVENTS, () =>
      HttpResponse.json({
        items: [...foreign, own].map((event) => ({
          ...event,
          start: { dateTime: event.start },
          end: { dateTime: event.end },
        })),
      }),
    ),
  );
  await sweep();
  expect(recipients()).toEqual(["Jane@example.com"]);
});

test.each([400, 422, 429])(
  "a reminder the email API refuses (%i) is retried by a later sweep",
  async (status) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await shopWithReminders();
    addBooking();
    fakeResend.respond = () =>
      HttpResponse.json({ name: "rate_limit_exceeded" }, { status });
    expect(await (await sweep()).json()).toEqual({ sent: 0, failed: 1 });
    fakeResend.respond = undefined;
    expect(await (await sweep()).json()).toEqual({ sent: 1, failed: 0 });
    await sweep();
    expect(fakeResend.requests).toHaveLength(2);
  },
);

test.each(["network", "http"])(
  "a reminder with an unknown outcome (%s) is not resent",
  async (failure) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await shopWithReminders();
    addBooking();
    fakeResend.respond = () =>
      failure === "network"
        ? HttpResponse.error()
        : new HttpResponse(null, { status: 500 });
    expect(await (await sweep()).json()).toEqual({ sent: 0, failed: 1 });
    fakeResend.respond = undefined;
    await sweep();
    expect(fakeResend.requests).toHaveLength(1);
  },
);

test.each(["google", "email"])(
  "one Shop's %s failure doesn't stop another Shop's reminders, and logs hold no customer details",
  async (failure) => {
    const logs = (["warn", "error", "info", "log"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => {}),
    );
    await installShop(OTHER);
    // Either Shop may be swept first; fail each in turn.
    for (const [index, failing] of [SHOP, OTHER].entries()) {
      await shopWithReminders(SHOP);
      await shopWithReminders(OTHER);
      fakeGoogle.events = [];
      fakeResend.reset();
      for (const shop of [SHOP, OTHER])
        addBooking(
          {
            id: `${shop}-${index}`,
            attendees: [{ email: `jane@${shop}` }],
            properties: { emailHash: emailHash(`jane@${shop}`) },
          },
          shop,
        );
      if (failure === "google")
        server.use(
          http.get(EVENTS, ({ request }) =>
            new URL(request.url).searchParams
              .getAll("privateExtendedProperty")
              .includes(`shop=${failing}`)
              ? new HttpResponse(null, { status: 500 })
              : undefined,
          ),
        );
      else
        fakeResend.respond = ({ to }) =>
          to[0] === `jane@${failing}`
            ? HttpResponse.json(
                { name: "validation_error", message: `Invalid to: ${to[0]}` },
                { status: 422 },
              )
            : undefined;
      expect(await (await sweep()).json()).toEqual({ sent: 1, failed: 1 });
      expect(recipients()).toContain(`jane@${failing === SHOP ? OTHER : SHOP}`);
      server.resetHandlers();
    }
    const logged = JSON.stringify(logs.map((log) => log.mock.calls));
    expect(logged).toContain(SHOP);
    expect(logged).not.toMatch(/jane|555-1234|guitar/i);
  },
);

test.each([
  ["in-person", {}, /Monday, November 9, 2026 at 8:00\sPM EST/],
  [
    "remote",
    { customerTimeZone: "Asia/Tokyo" },
    /Tuesday, November 10, 2026 at 10:00\sAM GMT\+9/,
  ],
  [
    "unusable customer timezone",
    { customerTimeZone: "Mars/Base" },
    /Monday, November 9, 2026 at 8:00\sPM EST/,
  ],
])("reminder times use the right timezone: %s", async (_, properties, time) => {
  await shopWithReminders();
  fakeShopify.shop.ianaTimezone = "America/New_York";
  addBooking({ properties });
  await sweep();
  expect(fakeResend.requests[0].html).toMatch(time);
});

test("a reminder's Manage link uses the customised proxy path the customer booked through", async () => {
  const service = await serviceForShop({}, [
    { dayOfWeek: 3, start: "09:00", end: "10:00" },
  ]);
  await saveReminders();
  const booked = await book(
    routeArgs(
      new Request(
        proxyRequest("/proxy/book", { path_prefix: "/tools/bookings" }),
        {
          method: "POST",
          body: JSON.stringify({
            service: service.handle,
            slotStart: "2026-11-11T17:00:00Z",
            name: "Jane Doe",
            email: "jane@example.com",
          }),
        },
      ),
    ),
  );
  expect(booked.status).toBe(201);
  vi.setSystemTime(new Date("2026-11-11T16:00:00Z"));
  await sweep();
  const { html } = fakeResend.requests[0];
  const link = new URL(/href="([^"]*\/manage[^"]*)"/.exec(html)![1]);
  expect(link.origin + link.pathname).toBe(
    `https://${SHOP}/tools/bookings/manage`,
  );
  const cancelled = await manage(
    routeArgs(
      new Request(
        proxyRequest("/proxy/manage", {
          token: link.searchParams.get("token")!,
        }),
        { method: "POST" },
      ),
    ),
  );
  expect(cancelled.status).toBe(200);
  expect(fakeGoogle.events).toEqual([]);
});

test("customer and merchant text is escaped in the email", async () => {
  await shopWithReminders();
  fakeShopify.shop.name = "<b>Shop</b>";
  addBooking({
    description: 'Service: <img src="x">\nCustomer: Jane',
    hangoutLink: 'https://meet.google.com/"><script>',
    properties: { proxyPath: '/a"><script>' },
  });
  await sweep();
  const { html } = fakeResend.requests[0];
  expect(html).toContain("&#60;b&#62;Shop&#60;/b&#62;");
  expect(html).toContain("&#60;img src=&#34;x&#34;&#62;");
  expect(html).not.toMatch(/<script|<img|<b>/);
});

test.each([
  { topic: "app/uninstalled", action: uninstall },
  { topic: "shop/redact", action: redactShop },
])(
  "the delivery record holds no customer details and $topic deletes it",
  async ({ topic, action }) => {
    await shopWithReminders();
    addBooking();
    await sweep();
    const startsAt = new Date("2026-11-10T01:00:00Z");
    // Not observable through a route: what is stored.
    expect(await db.reminderDelivery.findMany()).toEqual([
      { shop: SHOP, eventId: "booking1", startsAt },
    ]);
    await db.reminderDelivery.create({
      data: { shop: OTHER, eventId: "booking1", startsAt },
    });
    if (topic === "shop/redact") await db.session.deleteMany();
    await action(routeArgs(webhookRequest(topic)));
    expect(await db.reminderDelivery.findMany()).toEqual([
      { shop: OTHER, eventId: "booking1", startsAt },
    ]);
  },
);

const EVENT = `${EVENTS}/:eventId`;
/** Changes the Booking after the sweep listed it, before its email is sent. */
function beforeSending(change: () => void) {
  server.use(
    http.get(EVENT, () => {
      change();
    }),
  );
}
const silence = () => vi.spyOn(console, "warn").mockImplementation(() => {});

test.each<[string, (event: Event) => void]>([
  ["cancelled", (event) => (event.status = "cancelled")],
  ["deleted", () => (fakeGoogle.events = [])],
  ["moved", (event) => (event.start = "2026-11-10T03:00:00Z")],
  [
    "no longer this app's",
    (event) => (event.extendedProperties!.private.app = "other"),
  ],
  ["without its customer", (event) => (event.attendees = [])],
])(
  "a Booking found %s just before sending gets no email and keeps no claim",
  async (_, change) => {
    await shopWithReminders();
    const booking = addBooking();
    const original = structuredClone(booking);
    beforeSending(() => change(booking));
    expect(await (await sweep()).json()).toEqual({ sent: 0, failed: 0 });
    expect(fakeResend.requests).toEqual([]);
    server.resetHandlers();
    fakeGoogle.events = [original];
    expect(await (await sweep()).json()).toEqual({ sent: 1, failed: 0 });
  },
);

test("a reminder uses the Booking's details as they are when it is sent", async () => {
  await shopWithReminders();
  const booking = addBooking();
  beforeSending(() => {
    booking.description = "Service: Setup<br>Customer: Jane Doe";
  });
  await sweep();
  expect(fakeResend.requests[0].subject).toBe(
    "Reminder: Setup at Test guitar shop",
  );
});

test("a Booking that can't be read again is retried by a later sweep without stopping the others", async () => {
  silence();
  vi.spyOn(console, "error").mockImplementation(() => {});
  await shopWithReminders();
  addBooking();
  addBooking({ id: "booking2", start: "2026-11-10T02:00:00Z" });
  server.use(
    http.get(EVENT, ({ params }) =>
      params.eventId === "booking1"
        ? new HttpResponse(null, { status: 500 })
        : undefined,
    ),
  );
  expect(await (await sweep()).json()).toEqual({ sent: 1, failed: 1 });
  server.resetHandlers();
  expect(await (await sweep()).json()).toEqual({ sent: 1, failed: 0 });
});

test.each([
  ["event list", () => http.get(EVENTS, () => delay("infinite"))],
  ["event lookup", () => http.get(EVENT, () => delay("infinite"))],
  [
    "token refresh",
    () =>
      http.post("https://oauth2.googleapis.com/token", () => delay("infinite")),
  ],
])("a stalled Google %s can't hold up a sweep", async (what, stalled) => {
  silence();
  await shopWithReminders();
  addBooking();
  if (what === "token refresh")
    vi.setSystemTime(new Date("2026-11-09T17:30:00Z"));
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const limits = vi
    .spyOn(AbortSignal, "timeout")
    .mockImplementation(() => timeout(200));
  server.use(stalled());
  expect(await (await sweep()).json()).toEqual({ sent: 0, failed: 1 });
  expect(limits).toHaveBeenCalledWith(10_000);
  server.resetHandlers();
  expect(await (await sweep()).json()).toEqual({ sent: 1, failed: 0 });
});
