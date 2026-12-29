import type { AdminApiContext } from "@shopify/shopify-app-react-router/server";

export async function graphql<T>(
  admin: AdminApiContext,
  query: string,
  variables = {},
) {
  const response = await admin.graphql(query, { variables });
  const result = (await response.json()) as { data?: T; errors?: unknown };
  if (!result.data || result.errors)
    throw new Response("Could not load data from Shopify", { status: 502 });
  return result.data;
}

export interface ShopInfo {
  name: string;
  ianaTimezone: string;
}

export async function loadShopInfo(admin: AdminApiContext) {
  const { shop } = await graphql<{ shop: ShopInfo }>(
    admin,
    "query ShopInfo { shop { name ianaTimezone } }",
  );
  return shop;
}
