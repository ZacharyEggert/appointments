import { beforeEach, expect, test } from "vitest";
import { loader } from "../../app/routes/app._index";
import { action as changeService } from "../../app/routes/app.services";
import { fakeShopify } from "../fakes/shopify";
import {
  adminRequest,
  installShop,
  resourceForShop,
  routeArgs,
} from "../helpers";

beforeEach(() => installShop());

test("an installed Shop sees its setup through authenticated Admin GraphQL", async () => {
  const response = await loader(routeArgs(adminRequest("/app")));
  expect(await response.json()).toMatchObject({
    shop: { name: "Test guitar shop", ianaTimezone: "America/Los_Angeles" },
  });
});

test("setup previews Service pages at the fallback address when that is in use", async () => {
  fakeShopify.takenUrlHandles.add("services");
  const resource = await resourceForShop();
  await changeService(
    routeArgs(
      adminRequest("/app/services", {
        method: "POST",
        body: new URLSearchParams({
          intent: "create",
          resource_id: resource.id,
          name: "Lesson",
        }),
      }),
    ),
  );
  const response = await loader(routeArgs(adminRequest("/app")));
  const { templateSetupUrl } = await response.json();
  expect(new URL(templateSetupUrl).searchParams.get("previewPath")).toBe(
    "/pages/appointment-services/service-1",
  );
});

test("setup deep-links the theme editor to the Service page template with the booking block", async () => {
  const resource = await resourceForShop();
  await changeService(
    routeArgs(
      adminRequest("/app/services", {
        method: "POST",
        body: new URLSearchParams({
          intent: "create",
          resource_id: resource.id,
          name: "Lesson",
        }),
      }),
    ),
  );
  const response = await loader(routeArgs(adminRequest("/app")));
  const { themeEditorUrl, templateSetupUrl } = await response.json();
  // Step 1: the template must exist before a block can be deep-linked into it.
  const setup = new URL(templateSetupUrl);
  expect(setup.origin + setup.pathname).toBe(
    "https://test-shop.myshopify.com/admin/themes/current/editor",
  );
  expect(Object.fromEntries(setup.searchParams)).toEqual({
    previewPath: "/pages/services/service-1",
  });
  const url = new URL(themeEditorUrl);
  expect(url.origin + url.pathname).toBe(
    "https://test-shop.myshopify.com/admin/themes/current/editor",
  );
  expect(Object.fromEntries(url.searchParams)).toEqual({
    template: "metaobject/app--12345--service",
    addAppBlockId: `${process.env.SHOPIFY_API_KEY}/book_service`,
    target: "newAppsSection",
  });
});
