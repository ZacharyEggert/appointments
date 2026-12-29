import { beforeEach, expect, test } from "vitest";
import { http, HttpResponse } from "msw";
import { server } from "../setup";
import { loader, action } from "../../app/routes/app.services";
import { action as saveSettings } from "../../app/routes/app.settings";
import { fakeShopify } from "../fakes/shopify";
import {
  adminRequest,
  installShop,
  routeArgs,
  SHOP,
  resourceForShop,
} from "../helpers";

beforeEach(() => installShop());

test("Services setup creates a storefront-readable app definition once and finds it again after reinstall", async () => {
  await loader(routeArgs(adminRequest("/app/services")));
  const definition = fakeShopify.definitions.get(SHOP);
  expect(definition).toMatchObject({
    type: "$app:service",
    displayNameKey: "name",
    access: { admin: "MERCHANT_READ_WRITE", storefront: "PUBLIC_READ" },
    capabilities: {
      publishable: { enabled: true },
      renderable: {
        enabled: true,
        data: { metaTitleKey: "name", metaDescriptionKey: "description" },
      },
      onlineStore: { enabled: true, data: { urlHandle: "services" } },
    },
  });
  expect(definition?.fieldDefinitions.map((f) => f.key)).toEqual([
    "name",
    "description",
    "duration_minutes",
    "start_interval_minutes",
    "buffer_before_minutes",
    "buffer_after_minutes",
    "min_notice_minutes",
    "max_advance_days",
    "blocking",
    "location",
    "meet_enabled",
    "price_note",
    "resource_id",
    "questions",
  ]);
  await installShop();
  await loader(routeArgs(adminRequest("/app/services")));
  expect(fakeShopify.definitionCreates).toBe(1);
});

test("editing a Service clears overrides back to current shop defaults while preserving draft status", async () => {
  const resource = await resourceForShop();
  await change("create", {
    name: "Lesson",
    resource_id: resource.id,
    duration_minutes: "60",
    min_notice_minutes: "180",
    price_note: "$40",
  });
  const {
    services: [original],
  } = await services();
  await saveSettings(
    routeArgs(
      adminRequest("/app/settings", {
        method: "POST",
        body: new URLSearchParams({
          settings: JSON.stringify({
            slotRules: {
              durationMinutes: 45,
              startIntervalMinutes: 20,
              bufferBeforeMinutes: 5,
              bufferAfterMinutes: 10,
              minNoticeMinutes: 60,
              maxAdvanceDays: 90,
            },
          }),
        }),
      }),
    ),
  );
  expect(
    (
      await change("edit", {
        id: original.id,
        name: "New lesson",
        description: "Updated",
        resource_id: resource.id,
        start_interval_minutes: "30",
        buffer_before_minutes: "0",
        location: "remote",
      })
    ).status,
  ).toBe(200);
  expect((await services()).services).toEqual([
    expect.objectContaining({
      id: original.id,
      name: "New lesson",
      description: "Updated",
      priceNote: "",
      status: "DRAFT",
      blocking: true,
      meetEnabled: true,
      slotRules: {
        durationMinutes: 45,
        startIntervalMinutes: 30,
        bufferBeforeMinutes: 0,
        bufferAfterMinutes: 10,
        minNoticeMinutes: 60,
        maxAdvanceDays: 90,
      },
    }),
  ]);
});

async function services(shop = SHOP) {
  return (
    await loader(routeArgs(adminRequest("/app/services", {}, shop)))
  ).json();
}

function change(intent: string, fields: Record<string, string>, shop = SHOP) {
  return action(
    routeArgs(
      adminRequest(
        "/app/services",
        {
          method: "POST",
          body: new URLSearchParams({ intent, ...fields }),
        },
        shop,
      ),
    ),
  );
}

test("a merchant creates a draft Service with all offering fields and reads it back", async () => {
  const resource = await resourceForShop();
  const response = await change("create", {
    name: "Guitar lesson",
    description: "Bring your guitar",
    resource_id: resource.id,
    duration_minutes: "60",
    start_interval_minutes: "30",
    buffer_before_minutes: "10",
    buffer_after_minutes: "15",
    min_notice_minutes: "1440",
    max_advance_days: "90",
    blocking: "false",
    location: "remote",
    meet_enabled: "false",
    price_note: "$40, paid in store",
  });
  expect(response.status).toBe(200);
  expect((await services()).services).toEqual([
    expect.objectContaining({
      name: "Guitar lesson",
      description: "Bring your guitar",
      resourceId: resource.id,
      status: "DRAFT",
      blocking: false,
      location: "remote",
      meetEnabled: false,
      priceNote: "$40, paid in store",
      slotRules: {
        durationMinutes: 60,
        startIntervalMinutes: 30,
        bufferBeforeMinutes: 10,
        bufferAfterMinutes: 15,
        minNoticeMinutes: 1440,
        maxAdvanceDays: 90,
      },
    }),
  ]);
});

test("publishing and unpublishing a Service changes only its published status", async () => {
  const resource = await resourceForShop();
  await change("create", {
    name: "Lesson",
    resource_id: resource.id,
    duration_minutes: "60",
    blocking: "false",
  });
  const {
    services: [original],
  } = await services();
  await change("publish", { id: original.id });
  expect((await services()).services).toEqual([
    { ...original, status: "ACTIVE" },
  ]);
  await change("unpublish", { id: original.id });
  expect((await services()).services).toEqual([original]);
});

test("deleting a Service removes it from the merchant's list", async () => {
  const resource = await resourceForShop();
  await change("create", { name: "Lesson", resource_id: resource.id });
  const {
    services: [original],
  } = await services();
  expect((await change("delete", { id: original.id })).status).toBe(200);
  expect((await services()).services).toEqual([]);
});

test("the Service list includes every page from Shopify", async () => {
  const resource = await resourceForShop();
  for (const name of ["Lesson", "Setup", "Drop-off"])
    await change("create", { name, resource_id: resource.id });
  expect(
    (await services()).services.map((s: { name: string }) => s.name),
  ).toEqual(["Lesson", "Setup", "Drop-off"]);
});

test("simultaneous first admin loads reuse the definition when Shopify reports TAKEN", async () => {
  let reads = 0;
  server.use(
    http.post(
      "https://:shop/admin/api/:version/graphql.json",
      async ({ request }) => {
        const { query } = (await request.clone().json()) as { query: string };
        if (query.includes("query ServiceDefinition") && ++reads <= 2)
          return HttpResponse.json({
            data: { metaobjectDefinitionByType: null },
          });
      },
    ),
  );
  const results = await Promise.all([services(), services()]);
  expect(results.map((r) => r.definition.type)).toEqual([
    "app--12345--service",
    "app--12345--service",
  ]);
});

test("another Shop cannot read or mutate a Service or use its Resource", async () => {
  const resource = await resourceForShop();
  await change("create", { name: "Lesson", resource_id: resource.id });
  const {
    services: [original],
  } = await services();
  const other = "other.myshopify.com";
  await installShop(other);
  expect((await services(other)).services).toEqual([]);
  for (const intent of ["edit", "publish", "unpublish", "delete"]) {
    await expect(
      change(
        intent,
        { id: original.id, name: "Stolen", resource_id: resource.id },
        other,
      ),
    ).rejects.toMatchObject({ status: 404 });
  }
  await expect(
    change("create", { name: "Stolen", resource_id: resource.id }, other),
  ).rejects.toMatchObject({ status: 400 });
  expect((await services()).services).toEqual([original]);
});

test("a non-Service metaobject cannot be edited, published or deleted through Services", async () => {
  const resource = await resourceForShop();
  await change("create", { name: "Lesson", resource_id: resource.id });
  const object = fakeShopify.services.get(SHOP)![0];
  object.type = "some_other_type";
  for (const intent of ["edit", "publish", "delete"]) {
    await expect(
      change(intent, {
        id: object.id,
        name: "Wrong type",
        resource_id: resource.id,
      }),
    ).rejects.toMatchObject({ status: 404 });
  }
  expect(object.fields.find((f) => f.key === "name")?.value).toBe("Lesson");
});

test("invalid Service edits are rejected without changing the saved offering", async () => {
  const resource = await resourceForShop();
  await change("create", { name: "Lesson", resource_id: resource.id });
  const {
    services: [original],
  } = await services();
  const invalidEdits: Record<string, string>[] = [
    { duration_minutes: "0" },
    { min_notice_minutes: "-1" },
    { max_advance_days: "1.5" },
    { blocking: "yes" },
    { location: "anywhere" },
    { name: " " },
  ];
  for (const invalid of invalidEdits) {
    await expect(
      change("edit", {
        id: original.id,
        name: "Lesson",
        resource_id: resource.id,
        ...invalid,
      }),
    ).rejects.toMatchObject({ status: 400 });
  }
  await expect(change("unknown", { id: original.id })).rejects.toMatchObject({
    status: 400,
  });
  expect((await services()).services).toEqual([original]);
});

test("Shopify definition errors are shown without retrying an unavailable services URL handle", async () => {
  server.use(
    http.post(
      "https://:shop/admin/api/:version/graphql.json",
      async ({ request }) => {
        const { query } = (await request.clone().json()) as { query: string };
        if (query.includes("mutation CreateServiceDefinition"))
          return HttpResponse.json({
            data: {
              metaobjectDefinitionCreate: {
                metaobjectDefinition: null,
                userErrors: [
                  {
                    code: "URL_HANDLE_TAKEN",
                    message: "The services URL handle is already taken",
                  },
                ],
              },
            },
          });
      },
    ),
  );
  const error = await loader(routeArgs(adminRequest("/app/services"))).catch(
    (e: Response) => e,
  );
  expect(error.status).toBe(422);
  expect(await error.text()).toContain("services URL handle is already taken");
});

test("Shopify mutation userErrors are returned to the merchant without reporting success", async () => {
  const resource = await resourceForShop();
  server.use(
    http.post(
      "https://:shop/admin/api/:version/graphql.json",
      async ({ request }) => {
        const { query } = (await request.clone().json()) as { query: string };
        if (query.includes("mutation CreateService("))
          return HttpResponse.json({
            data: {
              metaobjectCreate: {
                metaobject: null,
                userErrors: [
                  {
                    field: ["metaobject", "values", "name"],
                    message: "Invalid Service name",
                  },
                ],
              },
            },
          });
      },
    ),
  );
  const response = await change("create", {
    name: "Lesson",
    resource_id: resource.id,
  });
  expect(response.status).toBe(422);
  expect(await response.json()).toMatchObject({
    userErrors: [{ message: "Invalid Service name" }],
  });
  expect((await services()).services).toEqual([]);
});

const question = (id: string, label: string, required = false) => ({
  id,
  type: "text",
  label,
  required,
});

/** A definition created before questions existed. */
async function oldDefinition() {
  await services();
  const definition = fakeShopify.definitions.get(SHOP)!;
  definition.fieldDefinitions = definition.fieldDefinitions.filter(
    (field) => field.key !== "questions",
  );
  return definition;
}

test("a merchant adds, edits, reorders and removes a Service's questions", async () => {
  const resource = await resourceForShop();
  const save = async (intent: string, questions: unknown[], id = "") => {
    const response = await change(intent, {
      id,
      name: "Lesson",
      resource_id: resource.id,
      questions: JSON.stringify(questions),
    });
    expect(response.status).toBe(200);
    return (await services()).services[0];
  };
  const guitar = question("q1", "Which guitar?", true);
  const level = question("q2", "Your level");
  const { id, questions } = await save("create", [
    { ...guitar, label: "  Which\nguitar? " },
    level,
  ]);
  expect(questions).toEqual([guitar, level]);
  const edited = { ...guitar, label: "Which amp?", required: false };
  expect((await save("edit", [level, edited], id)).questions).toEqual([
    level,
    edited,
  ]);
  expect((await save("edit", [edited], id)).questions).toEqual([edited]);
  expect((await save("edit", [], id)).questions).toEqual([]);
});

test("a merchant saves choice and checkbox questions", async () => {
  const resource = await resourceForShop();
  const choice = { ...question("q1", "Which amp?", true), type: "choice" };
  const agree = { ...question("q2", "I agree", true), type: "checkbox" };
  const most = Array.from({ length: 20 }, (_, i) => `Option ${i}`);
  await change("create", {
    name: "Lesson",
    resource_id: resource.id,
    questions: JSON.stringify([
      { ...choice, options: [" Tube ", "Solid\nstate"] },
      agree,
      { ...choice, id: "q3", options: most },
    ]),
  });
  expect((await services()).services[0].questions).toEqual([
    { ...choice, options: ["Tube", "Solid state"] },
    agree,
    { ...choice, id: "q3", options: most },
  ]);
});

const choices = (options?: unknown) => [
  { ...question("q1", "Q"), type: "choice", options },
];

test("an edit that doesn't mention questions keeps them", async () => {
  const resource = await resourceForShop();
  const fields = { name: "Lesson", resource_id: resource.id };
  const questions = [question("q1", "Which guitar?")];
  await change("create", { ...fields, questions: JSON.stringify(questions) });
  const { id } = (await services()).services[0];
  await change("edit", { ...fields, id });
  expect((await services()).services[0].questions).toEqual(questions);
});

test.each([
  ["not JSON", "{"],
  ["not a list", "{}"],
  [
    "a sixth question",
    Array.from({ length: 6 }, (_, i) => question(`q${i}`, "Q")),
  ],
  ["a blank label", [question("q1", " ")]],
  ["a long label", [question("q1", "x".repeat(101))]],
  ["a missing ID", [question("", "Q")]],
  ["a repeated ID", [question("q1", "A"), question("q1", "B")]],
  ["an unknown type", [{ ...question("q1", "Q"), type: "essay" }]],
  ["a non-boolean required", [{ ...question("q1", "Q"), required: "yes" }]],
  ["an empty entry", [null]],
  ["no options", choices()],
  ["options that aren't a list", choices("AB")],
  ["one option", choices(["A"])],
  [
    "a twenty-first option",
    choices(Array.from({ length: 21 }, (_, i) => `${i}`)),
  ],
  ["a blank option", choices(["A", " "])],
  ["a repeated option", choices(["A", " A "])],
  ["a long option", choices(["A", "x".repeat(101)])],
  ["a non-text option", choices(["A", 1])],
])(
  "a Service cannot be saved with %s in its questions",
  async (_, questions) => {
    const resource = await resourceForShop();
    await expect(
      change("create", {
        name: "Lesson",
        resource_id: resource.id,
        questions:
          typeof questions === "string" ? questions : JSON.stringify(questions),
      }),
    ).rejects.toMatchObject({ status: 400 });
    expect((await services()).services).toEqual([]);
  },
);

test("an existing Shop's definition gains questions once, keeping its Services", async () => {
  const resource = await resourceForShop();
  const definition = await oldDefinition();
  const before = structuredClone(definition.fieldDefinitions);
  // Written before the upgrade, so not through the route.
  fakeShopify.services.set(SHOP, [
    {
      id: "gid://shopify/Metaobject/1",
      type: "app--12345--service",
      handle: "lesson",
      capabilities: { publishable: { status: "ACTIVE" } },
      fields: [
        { key: "name", value: "Lesson" },
        { key: "resource_id", value: resource.id },
      ],
    },
  ]);
  const saved = structuredClone(fakeShopify.services.get(SHOP));
  expect((await services()).services).toEqual([
    expect.objectContaining({ name: "Lesson", questions: [] }),
  ]);
  await services();
  expect(fakeShopify.definitionUpdates).toBe(1);
  expect(fakeShopify.definitionCreates).toBe(1);
  expect(definition.fieldDefinitions).toEqual([
    ...before,
    { key: "questions", name: "Questions", type: "json" },
  ]);
  expect(fakeShopify.services.get(SHOP)).toEqual(saved);
});

test("simultaneous upgrades add questions once and both succeed", async () => {
  const definition = await oldDefinition();
  const stale = structuredClone(definition);
  let reads = 0;
  server.use(
    http.post(
      "https://:shop/admin/api/:version/graphql.json",
      async ({ request }) => {
        const { query } = (await request.clone().json()) as { query: string };
        if (query.includes("query ServiceDefinition") && ++reads <= 2)
          return HttpResponse.json({
            data: {
              metaobjectDefinitionByType: {
                ...stale,
                type: "app--12345--service",
              },
            },
          });
      },
    ),
  );
  await Promise.all([services(), services()]);
  expect(fakeShopify.definitionUpdates).toBe(2);
  expect(
    definition.fieldDefinitions.filter((field) => field.key === "questions"),
  ).toHaveLength(1);
});

test("a failed definition upgrade is reported, then retried on the next load", async () => {
  const definition = await oldDefinition();
  server.use(
    http.post(
      "https://:shop/admin/api/:version/graphql.json",
      async ({ request }) => {
        const { query } = (await request.clone().json()) as { query: string };
        if (query.includes("mutation UpdateServiceDefinition("))
          return HttpResponse.json({
            data: {
              metaobjectDefinitionUpdate: {
                userErrors: [{ code: "INTERNAL_ERROR", message: "Try later" }],
              },
            },
          });
      },
    ),
  );
  await expect(services()).rejects.toMatchObject({ status: 422 });
  server.resetHandlers();
  await services();
  expect(definition.fieldDefinitions.at(-1)?.key).toBe("questions");
});

test("Services use the fallback address when the Shop's 'services' address is taken", async () => {
  fakeShopify.takenUrlHandles.add("services");
  await services();
  const { capabilities } = fakeShopify.definitions.get(SHOP)!;
  expect(capabilities.onlineStore.data.urlHandle).toBe("appointment-services");
});

test("both Service page addresses being taken is reported", async () => {
  fakeShopify.takenUrlHandles.add("services").add("appointment-services");
  const error = await services().catch((response: Response) => response);
  expect(error).toMatchObject({ status: 422 });
  expect(await error.text()).toBe(
    'The URL handle "appointment-services" is already taken.',
  );
});
