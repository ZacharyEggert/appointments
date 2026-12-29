import type { LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData, useRouteLoaderData } from "react-router";
import { useEffect, useState } from "react";
import type { Resource } from "@prisma/client";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { listResources } from "../resources.server";
import type { CalendarEntry } from "../google-calendar.server";
import type { loader as appLoader } from "./app";

interface SetupData {
  shop: { name: string; ianaTimezone: string };
  google: { status: string } | null;
  resources: Resource[];
  serviceDefinition: { id: string; type: string } | null;
  themeEditorUrl: string | null;
  templateSetupUrl: string | null;
}
export async function loader({ request }: LoaderFunctionArgs) {
  const { admin, session } = await authenticate.admin(request);
  const response = await admin.graphql(
    `query ShopSetup {
      shop { name ianaTimezone }
      metaobjectDefinitionByType(type: "$app:service") {
        id type
        capabilities { onlineStore { data { urlHandle } } }
      }
      metaobjects(type: "$app:service", first: 1) { nodes { handle } }
    }`,
  );
  const result = (await response.json()) as {
    data?: {
      shop: SetupData["shop"];
      metaobjectDefinitionByType:
        | (NonNullable<SetupData["serviceDefinition"]> & {
            capabilities?: {
              onlineStore?: { data?: { urlHandle: string } | null } | null;
            };
          })
        | null;
      metaobjects?: { nodes: { handle: string }[] };
    };
    errors?: unknown;
  };
  if (!result.data?.shop || result.errors) {
    throw new Response("Could not load Shop setup", { status: 502 });
  }
  const google = await prisma.googleConnection.findUnique({
    where: { shop: session.shop },
    select: { status: true },
  });
  const resources = await listResources(session.shop);
  const definition = result.data.metaobjectDefinitionByType;
  const editor = `https://${session.shop}/admin/themes/current/editor`;
  // Apps can't create theme templates, so the merchant creates it first by
  // previewing a Service page in the editor; only then can a block be deep-linked.
  const firstService = result.data.metaobjects?.nodes[0]?.handle;
  const urlHandle =
    definition?.capabilities?.onlineStore?.data?.urlHandle ?? "services";
  const templateSetupUrl = firstService
    ? `${editor}?` +
      new URLSearchParams({
        previewPath: `/pages/${urlHandle}/${firstService}`,
      })
    : null;
  const themeEditorUrl = definition
    ? `${editor}?` +
      new URLSearchParams({
        template: `metaobject/${definition.type}`,
        addAppBlockId: `${process.env.SHOPIFY_API_KEY}/book_service`,
        target: "newAppsSection",
      })
    : null;
  return Response.json(
    {
      themeEditorUrl,
      templateSetupUrl,
      shop: result.data.shop,
      google,
      resources,
      serviceDefinition: result.data.metaobjectDefinitionByType,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
function ResourceForm({
  resource,
  resources,
  calendars,
}: {
  resource?: Resource;
  resources: Resource[];
  calendars: CalendarEntry[];
}) {
  const save = useFetcher<{
    resource?: Resource;
    error?: string;
    disconnected?: boolean;
  }>();
  const free = calendars.filter(
    (calendar) =>
      !resources.some(
        (r) => r.id !== resource?.id && r.calendarId === calendar.id,
      ),
  );
  const current = free.some((c) => c.id === resource?.calendarId)
    ? resource?.calendarId
    : "";
  const error = save.data?.disconnected
    ? "Google is disconnected. Reconnect Google, then try again."
    : save.data?.error;
  if (!free.length)
    return (
      <s-text color="subdued">
        Every writable calendar already has a Resource. Add a calendar in Google
        to add another.
      </s-text>
    );
  return (
    <save.Form method="post" action="/app/google/calendars">
      <input type="hidden" name="id" value={resource?.id ?? ""} />
      <s-stack gap="base">
        <s-grid
          gridTemplateColumns="@container (inline-size > 480px) 1fr 1fr, 1fr"
          gap="base"
        >
          <s-text-field
            label="Name"
            name="name"
            maxLength={255}
            placeholder="Calendar name"
            defaultValue={resource?.name ?? ""}
          />
          <s-select
            label="Calendar"
            name="calendarId"
            value={current}
            details={
              resource
                ? "After a change, Bookings on the old calendar stay in Google Calendar but leave the app's list and reminders. Customer privacy requests still cover them."
                : undefined
            }
            required
          >
            <s-option value="">Choose a calendar</s-option>
            {free.map((calendar) => (
              <s-option key={calendar.id} value={calendar.id}>
                {calendar.summaryOverride || calendar.summary}
              </s-option>
            ))}
          </s-select>
        </s-grid>
        {error && (
          <s-banner tone="critical" heading="Could not save Resource">
            {error}
          </s-banner>
        )}
        <s-stack
          direction="inline"
          gap="base"
          alignItems="center"
          justifyContent="end"
        >
          {save.data?.resource && save.state === "idle" && (
            <s-text tone="success">Resource saved</s-text>
          )}
          <s-button
            type="submit"
            variant={resource ? "secondary" : "primary"}
            loading={save.state !== "idle"}
          >
            {resource ? "Save Resource" : "Add Resource"}
          </s-button>
        </s-stack>
      </s-stack>
    </save.Form>
  );
}

export default function Index() {
  const { shop, google, resources, themeEditorUrl, templateSetupUrl } =
    useLoaderData<SetupData>();
  const app = useRouteLoaderData<typeof appLoader>("routes/app");
  const connect = useFetcher<{ authorizationUrl: string }>();
  const calendarList = useFetcher<{
    calendars: CalendarEntry[];
    disconnected?: boolean;
  }>();
  const removal = useFetcher<{ removed?: true; error?: string }>();
  const [removing, setRemoving] = useState<Resource>();
  const disconnected = calendarList.data?.disconnected;
  const googleStatus = disconnected
    ? "disconnected"
    : (app?.googleStatus ?? google?.status);
  const loadCalendars = calendarList.load;
  useEffect(() => {
    if (googleStatus === "connected")
      void loadCalendars("/app/google/calendars");
  }, [googleStatus, loadCalendars]);

  const badge =
    googleStatus === "connected" ? (
      <s-badge tone="success">Connected</s-badge>
    ) : googleStatus === "disconnected" ? (
      <s-badge tone="warning">Disconnected</s-badge>
    ) : (
      <s-badge>Not connected</s-badge>
    );

  return (
    <s-page heading="Setup">
      <s-section heading="Google account">
        <s-stack gap="base">
          {disconnected && app?.googleStatus !== "disconnected" && (
            <s-banner heading="Reconnect Google" tone="warning">
              Booking unavailable. Reconnect Google to restore Bookings.
            </s-banner>
          )}
          <s-stack
            direction="inline"
            gap="base"
            alignItems="center"
            justifyContent="space-between"
          >
            <s-stack gap="small-200">
              <s-stack direction="inline" gap="small-200" alignItems="center">
                <s-text type="strong">Google Calendar</s-text>
                {badge}
              </s-stack>
              <s-text color="subdued">
                {googleStatus === "connected"
                  ? "Bookings are written to your Google Calendar."
                  : "Connect Google to check availability and write Bookings."}
              </s-text>
            </s-stack>
            <connect.Form method="post" action="/app/google/connect">
              <s-button
                type="submit"
                variant={google ? "secondary" : "primary"}
                loading={connect.state !== "idle"}
              >
                {google ? "Reconnect Google" : "Connect Google"}
              </s-button>
            </connect.Form>
          </s-stack>
          {connect.data && (
            <s-banner tone="info">
              <s-link href={connect.data.authorizationUrl} target="_top">
                Continue to Google
              </s-link>{" "}
              to finish connecting.
            </s-banner>
          )}
        </s-stack>
      </s-section>
      {(googleStatus === "connected" || resources.length > 0) && (
        <s-section heading="Resources">
          <s-stack gap="base">
            <s-paragraph color="subdued">
              Staff members, rooms or benches your Services are booked on. You
              choose one for each Service; customers don&apos;t. Each has its
              own calendar, whose busy times block Slots, and its own{" "}
              <s-link href="/app/settings">Opening hours</s-link>. In-person
              times show in the shop timezone ({shop.ianaTimezone}).
            </s-paragraph>
            {removal.state === "idle" && removal.data?.error && (
              <s-banner tone="critical" heading="Resource not removed">
                {removal.data.error}
              </s-banner>
            )}
            {resources.map((resource) => (
              <s-box
                key={resource.id}
                padding="base"
                borderWidth="base"
                borderColor="base"
                borderRadius="base"
              >
                <s-stack gap="base">
                  <s-stack
                    direction="inline"
                    gap="base"
                    alignItems="center"
                    justifyContent="space-between"
                  >
                    <s-stack gap="small-300">
                      <s-text type="strong">{resource.name}</s-text>
                      <s-text color="subdued">{resource.timeZone}</s-text>
                    </s-stack>
                    <s-button
                      tone="critical"
                      variant="tertiary"
                      accessibilityLabel={`Remove ${resource.name}`}
                      disabled={removal.state !== "idle"}
                      commandFor="remove-resource"
                      command="--show"
                      onClick={() => setRemoving(resource)}
                    >
                      Remove
                    </s-button>
                  </s-stack>
                  {googleStatus === "connected" &&
                    !!calendarList.data?.calendars.length && (
                      <ResourceForm
                        resource={resource}
                        resources={resources}
                        calendars={calendarList.data.calendars}
                      />
                    )}
                </s-stack>
              </s-box>
            ))}
            {googleStatus === "connected" &&
              (calendarList.data ? (
                calendarList.data.calendars.length ? (
                  <s-stack gap="base">
                    <s-heading>Add a Resource</s-heading>
                    <ResourceForm
                      // Clear the form once its Resource is in the list.
                      key={resources.map((r) => r.id).join()}
                      resources={resources}
                      calendars={calendarList.data.calendars}
                    />
                  </s-stack>
                ) : (
                  <s-banner tone="warning" heading="No writable calendars">
                    Add a calendar in Google, then reconnect.
                  </s-banner>
                )
              ) : (
                <s-stack direction="inline" gap="small-200" alignItems="center">
                  <s-spinner
                    size="base"
                    accessibilityLabel="Loading calendars"
                  />
                  <s-text color="subdued">Loading calendars…</s-text>
                </s-stack>
              ))}
          </s-stack>
        </s-section>
      )}
      <s-modal id="remove-resource" heading="Remove this Resource?">
        {removing && (
          <s-paragraph>
            {removing.name} and its Opening hours are deleted. Existing Bookings
            stay in Google Calendar but leave the app&apos;s Bookings list. The
            app no longer sends their reminders or lets customers reschedule
            them. Customer privacy requests still cover them.
          </s-paragraph>
        )}
        <s-button
          slot="primary-action"
          variant="primary"
          tone="critical"
          commandFor="remove-resource"
          command="--hide"
          onClick={() => {
            if (removing)
              void removal.submit(
                { intent: "remove", id: removing.id },
                { method: "post", action: "/app/google/calendars" },
              );
          }}
        >
          Remove Resource
        </s-button>
        <s-button
          slot="secondary-actions"
          commandFor="remove-resource"
          command="--hide"
        >
          Keep Resource
        </s-button>
      </s-modal>
      {themeEditorUrl && (
        <s-section heading="Service pages">
          <s-stack gap="base">
            <s-paragraph color="subdued">
              One-time setup. Each Service gets its own storefront page once
              your theme has a Service page template.
            </s-paragraph>
            <s-ordered-list>
              <s-list-item>
                {templateSetupUrl ? (
                  <s-link href={templateSetupUrl} target="_blank">
                    Create the Service page template
                  </s-link>
                ) : (
                  "Create a Service first, then come back to create the template"
                )}
                : in the theme editor, choose Create template, then Save.
              </s-list-item>
              <s-list-item>
                <s-link href={themeEditorUrl} target="_blank">
                  Add the booking block
                </s-link>{" "}
                to that template, then Save.
              </s-list-item>
            </s-ordered-list>
            <s-paragraph color="subdued">
              Colors, corners, spacing and which customer fields show are set
              per block in the theme editor.
            </s-paragraph>
          </s-stack>
        </s-section>
      )}
    </s-page>
  );
}
