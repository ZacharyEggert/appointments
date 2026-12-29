import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import {
  isRouteErrorResponse,
  useFetcher,
  useLoaderData,
  useRouteError,
} from "react-router";
import { Fragment, useState } from "react";
import { authenticate } from "../shopify.server";
import {
  ensureServiceDefinition,
  listServices,
  createService,
  getService,
  updateService,
  deleteService,
} from "../services.server";
import { listResources, withResourcesLock } from "../resources.server";
import { slotRuleFields } from "../slot-rules";
import { invalid, shopSlotRules } from "../settings.server";
import {
  MAX_LABEL,
  MAX_OPTION,
  MAX_OPTIONS,
  MAX_QUESTIONS,
  MIN_OPTIONS,
  parseOptions,
  parseQuestions,
  type Question,
} from "../questions";
import type { Service } from "../services.server";
import type { SlotRules } from "../slot-rules";

interface ResourceChoice {
  id: string;
  name: string;
}
type ListedService = Service & { resourceMissing: boolean };

interface MutationResult {
  userErrors: { message: string }[];
}

export async function loader({ request }: LoaderFunctionArgs) {
  const { admin, session } = await authenticate.admin(request);
  const definition = await ensureServiceDefinition(admin);
  const slotRules = await shopSlotRules(session.shop);
  const resources = await listResources(session.shop);
  return Response.json(
    {
      definition,
      resources,
      slotRules,
      services: (await listServices(admin, slotRules)).map((service) => ({
        ...service,
        resourceMissing: !resources.some((r) => r.id === service.resourceId),
      })),
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}

export async function action({ request }: ActionFunctionArgs) {
  const { admin, session } = await authenticate.admin(request);
  const form = await request.formData();
  const intent = form.get("intent");
  if (
    !["create", "edit", "publish", "unpublish", "delete"].includes(
      String(intent),
    )
  )
    invalid("Unknown Service action");
  const definition = await ensureServiceDefinition(admin);
  const id = String(form.get("id") ?? "");
  const current =
    intent === "create" ? null : await getService(admin, id, definition.type);
  if (intent === "delete") {
    const result = await deleteService(admin, id);
    return Response.json(result, {
      status: result.userErrors.length ? 422 : 200,
    });
  }
  if (intent === "publish" || intent === "unpublish") {
    const result = await updateService(admin, id, {
      capabilities: {
        publishable: { status: intent === "publish" ? "ACTIVE" : "DRAFT" },
      },
    });
    return Response.json(result, {
      status: result.userErrors.length ? 422 : 200,
    });
  }
  const resourceId = String(form.get("resource_id") ?? "");
  const name = String(form.get("name") ?? "").trim();
  if (!name || name.length > 255)
    invalid("Enter a Service name (up to 255 characters)");
  const values: Record<string, unknown> = {
    name,
    resource_id: resourceId,
  };
  for (const field of ["description", "price_note"] as const) {
    const value = String(form.get(field) ?? "").trim();
    if (value) values[field] = value;
  }
  for (const rule of slotRuleFields) {
    const raw = String(form.get(rule.field) ?? "").trim();
    if (!raw) continue;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < rule.min || value > rule.max)
      invalid(`Invalid ${rule.label}`);
    values[rule.field] = value;
  }
  const location = String(form.get("location") ?? "in-person");
  if (!["in-person", "remote"].includes(location))
    invalid("Choose in-person or remote");
  values.location = location;
  for (const field of ["blocking", "meet_enabled"]) {
    const value = form.get(field) ?? "true";
    if (value !== "true" && value !== "false") invalid(`Invalid ${field}`);
    values[field] = value === "true";
  }
  // Shopify clears omitted fields, so carry over questions the form didn't send.
  const questions = parseQuestions(
    String(
      form.get("questions") ??
        current?.fields.find((field) => field.key === "questions")?.value ??
        "[]",
    ),
  );
  if (!questions)
    invalid(
      `Provide up to ${MAX_QUESTIONS} questions, each with a label (up to ${MAX_LABEL} characters). ${optionsRule}`,
    );
  if (questions.length) values.questions = questions;
  const result = await withResourcesLock(session.shop, async (tx) => {
    if (
      !(await tx.resource.findFirst({
        where: { id: resourceId, shop: session.shop },
      }))
    )
      invalid("Choose one of your Resources for this Service");
    return intent === "create"
      ? createService(admin, values)
      : updateService(admin, id, { values });
  });
  return Response.json(result, {
    status: result.userErrors.length ? 422 : 200,
  });
}

const ruleGrid =
  "@container (inline-size > 640px) 1fr 1fr 1fr, @container (inline-size > 400px) 1fr 1fr, 1fr";

const optionsRule = `Choice questions need ${MIN_OPTIONS} to ${MAX_OPTIONS} different options, up to ${MAX_OPTION} characters each.`;

/** Drops blank lines left by typing one option per line. */
const filled = (options: string[] = []) => options.filter((o) => o.trim());

function QuestionFields({ initial }: { initial: Question[] }) {
  const [questions, setQuestions] = useState(initial);
  const edit = (id: string, change: Partial<Question>) =>
    setQuestions((all) =>
      all.map((q) => (q.id === id ? { ...q, ...change } : q)),
    );
  const swap = (i: number) =>
    setQuestions((all) => [
      ...all.slice(0, i),
      all[i + 1],
      all[i],
      ...all.slice(i + 2),
    ]);
  return (
    <s-stack gap="base">
      <input
        type="hidden"
        name="questions"
        value={JSON.stringify(
          questions.map((q) => ({ ...q, options: filled(q.options) })),
        )}
      />
      <s-stack gap="small-200">
        <s-heading>Questions</s-heading>
        <s-text color="subdued">
          Customers answer these when they book. Answers appear in the calendar
          event.
        </s-text>
      </s-stack>
      {questions.map(({ id, type, label, required, options }, i) => (
        <s-stack key={id} gap="base">
          <s-grid
            gridTemplateColumns="@container (inline-size > 560px) 1fr auto auto auto, 1fr"
            gap="base"
            alignItems="end"
          >
            <s-text-field
              label={`Question ${i + 1}`}
              required
              maxLength={MAX_LABEL}
              value={label}
              error={label && !label.trim() ? "Enter a question" : undefined}
              onInput={(event) =>
                edit(id, { label: event.currentTarget.value })
              }
            />
            <s-select
              label={`Question ${i + 1} type`}
              value={type}
              onChange={(event) =>
                edit(id, {
                  type: event.currentTarget.value as Question["type"],
                })
              }
            >
              <s-option value="text">Short text</s-option>
              <s-option value="choice">Pick one</s-option>
              <s-option value="checkbox">Checkbox</s-option>
            </s-select>
            <s-checkbox
              label={type === "checkbox" ? "Must be ticked" : "Required"}
              accessibilityLabel={`Question ${i + 1} ${type === "checkbox" ? "must be ticked" : "is required"}`}
              checked={required}
              onChange={(event) =>
                edit(id, { required: event.currentTarget.checked })
              }
            />
            <s-stack direction="inline" gap="small-200">
              <s-button
                variant="tertiary"
                icon="arrow-up"
                accessibilityLabel={`Move question ${i + 1} up`}
                disabled={i === 0}
                onClick={() => swap(i - 1)}
              />
              <s-button
                variant="tertiary"
                icon="arrow-down"
                accessibilityLabel={`Move question ${i + 1} down`}
                disabled={i === questions.length - 1}
                onClick={() => swap(i)}
              />
              <s-button
                variant="tertiary"
                icon="delete"
                accessibilityLabel={`Remove question ${i + 1}`}
                onClick={() =>
                  setQuestions(questions.filter((q) => q.id !== id))
                }
              />
            </s-stack>
          </s-grid>
          {type === "choice" && (
            <s-text-area
              label={`Question ${i + 1} options`}
              details="One per line."
              rows={3}
              required
              value={(options ?? []).join("\n")}
              error={parseOptions(filled(options)) ? undefined : optionsRule}
              onInput={(event) =>
                edit(id, { options: event.currentTarget.value.split("\n") })
              }
            />
          )}
        </s-stack>
      ))}
      <s-stack direction="inline">
        <s-button
          icon="plus"
          disabled={questions.length >= MAX_QUESTIONS}
          onClick={() =>
            setQuestions([
              ...questions,
              {
                id: crypto.randomUUID(),
                type: "text",
                label: "",
                required: false,
              },
            ])
          }
        >
          Add question
        </s-button>
      </s-stack>
    </s-stack>
  );
}

function ServiceForm({
  service,
  resources,
  slotRules,
  onCancel,
}: {
  service?: ListedService;
  resources: ResourceChoice[];
  slotRules: SlotRules;
  onCancel?: () => void;
}) {
  const save = useFetcher<MutationResult>();
  // Only preselect when there is nothing to decide.
  const resourceId = service
    ? service.resourceMissing
      ? ""
      : service.resourceId
    : resources.length === 1
      ? resources[0].id
      : "";
  return (
    <save.Form
      method="post"
      onSubmit={(event) => {
        // The field shows the problem; a rejected request would lose the edits.
        const { questions } = Object.fromEntries(
          new FormData(event.currentTarget),
        );
        if (!parseQuestions(String(questions))) event.preventDefault();
      }}
    >
      <input type="hidden" name="intent" value={service ? "edit" : "create"} />
      <input type="hidden" name="id" value={service?.id ?? ""} />
      <s-stack gap="large">
        <s-stack gap="base">
          <s-grid
            gridTemplateColumns="@container (inline-size > 560px) 2fr 1fr, 1fr"
            gap="base"
          >
            <s-text-field
              label="Name"
              name="name"
              required
              maxLength={255}
              defaultValue={service?.name ?? ""}
            />
            <s-text-field
              label="Price note"
              name="price_note"
              placeholder="$40, paid in store"
              details="Shown to customers. No payment is taken."
              defaultValue={service?.priceNote ?? ""}
            />
          </s-grid>
          <s-text-area
            label="Description"
            name="description"
            rows={3}
            defaultValue={service?.description ?? ""}
          />
        </s-stack>
        <s-stack gap="base">
          <s-heading>Booking</s-heading>
          <s-grid gridTemplateColumns={ruleGrid} gap="base">
            <s-select
              label="Resource"
              name="resource_id"
              value={resourceId}
              details="Performs this Service. Customers don't choose it."
              required
            >
              <s-option value="">Choose a Resource</s-option>
              {resources.map(({ id, name }) => (
                <s-option key={id} value={id}>
                  {name}
                </s-option>
              ))}
            </s-select>
            <s-select
              label="Availability"
              name="blocking"
              value={service?.blocking === false ? "false" : "true"}
              details="Blocking Bookings take the time off the calendar."
            >
              <s-option value="true">Blocking</s-option>
              <s-option value="false">Non-blocking</s-option>
            </s-select>
            <s-select
              label="Location"
              name="location"
              value={service?.location ?? "in-person"}
            >
              <s-option value="in-person">In-person</s-option>
              <s-option value="remote">Remote</s-option>
            </s-select>
            <s-select
              label="Google Meet"
              name="meet_enabled"
              value={service?.meetEnabled === false ? "false" : "true"}
              details="Remote Services only."
            >
              <s-option value="true">Add Meet link</s-option>
              <s-option value="false">No Meet link</s-option>
            </s-select>
          </s-grid>
        </s-stack>
        <s-stack gap="base">
          <s-stack gap="small-200">
            <s-heading>Slot rules</s-heading>
            <s-text color="subdued">Empty fields use shop defaults.</s-text>
          </s-stack>
          <s-grid gridTemplateColumns={ruleGrid} gap="base">
            {slotRuleFields.map((rule) => (
              <s-number-field
                key={rule.field}
                label={rule.label}
                name={rule.field}
                min={rule.min}
                max={rule.max}
                step={1}
                placeholder={`Default: ${slotRules[rule.key]}`}
                defaultValue={String(service?.fields[rule.field] ?? "")}
              />
            ))}
          </s-grid>
        </s-stack>
        <QuestionFields initial={service?.questions ?? []} />
        {save.data?.userErrors.length ? (
          <s-banner tone="critical" heading="Could not save Service">
            {save.data.userErrors.map((e) => e.message).join("; ")}
          </s-banner>
        ) : null}
        <s-stack
          direction="inline"
          gap="base"
          alignItems="center"
          justifyContent="end"
        >
          {save.data &&
            !save.data.userErrors.length &&
            save.state === "idle" && (
              <s-text tone="success">Service saved</s-text>
            )}
          {onCancel && (
            <s-button variant="tertiary" onClick={onCancel}>
              Cancel
            </s-button>
          )}
          <s-button
            type="submit"
            variant="primary"
            loading={save.state !== "idle"}
          >
            {service ? "Save Service" : "Create draft Service"}
          </s-button>
        </s-stack>
      </s-stack>
    </save.Form>
  );
}

function ServiceEntry({
  service,
  resources,
  slotRules,
}: {
  service: ListedService;
  resources: ResourceChoice[];
  slotRules: SlotRules;
}) {
  const change = useFetcher<MutationResult>();
  const [editing, setEditing] = useState(false);
  const resource = resources.find((r) => r.id === service.resourceId);
  const published = service.status === "ACTIVE";
  const act = (intent: string) =>
    void change.submit({ id: service.id, intent }, { method: "post" });
  return (
    <s-box paddingBlock="base">
      <s-stack gap="base">
        <s-stack
          direction="inline"
          gap="base"
          alignItems="center"
          justifyContent="space-between"
        >
          <s-stack gap="small-300">
            <s-stack direction="inline" gap="small-200" alignItems="center">
              <s-text type="strong">{service.name}</s-text>
              <s-badge tone={published ? "success" : "neutral"}>
                {published ? "Published" : "Draft"}
              </s-badge>
              {service.resourceMissing && (
                <s-badge tone="critical">Needs a Resource</s-badge>
              )}
            </s-stack>
            <s-text color="subdued">
              {service.slotRules.durationMinutes} min ·{" "}
              {service.location === "remote" ? "Remote" : "In-person"} ·{" "}
              {service.blocking ? "Blocking" : "Non-blocking"}
              {resource && ` · ${resource.name}`}
              {service.priceNote && ` · ${service.priceNote}`}
            </s-text>
            {service.resourceMissing && (
              <s-text tone="critical">
                Customers can&apos;t book this Service.{" "}
                {resources.length ? (
                  "Edit it and choose a Resource."
                ) : (
                  <>
                    <s-link href="/app">Add a Resource</s-link>, then choose it
                    here.
                  </>
                )}
              </s-text>
            )}
          </s-stack>
          <s-stack direction="inline" gap="small-200">
            {resources.length > 0 && !editing && (
              <s-button onClick={() => setEditing(true)}>Edit</s-button>
            )}
            <s-button
              disabled={change.state !== "idle"}
              onClick={() => act(published ? "unpublish" : "publish")}
            >
              {published ? "Unpublish" : "Publish"}
            </s-button>
            <s-button
              tone="critical"
              variant="tertiary"
              disabled={change.state !== "idle"}
              onClick={() => act("delete")}
            >
              Delete
            </s-button>
          </s-stack>
        </s-stack>
        {change.data?.userErrors.length ? (
          <s-banner tone="critical">
            {change.data.userErrors.map((e) => e.message).join("; ")}
          </s-banner>
        ) : null}
        {resources.length > 0 && editing && (
          <s-box
            padding="base"
            borderWidth="base"
            borderColor="base"
            borderRadius="base"
          >
            <ServiceForm
              service={service}
              resources={resources}
              slotRules={slotRules}
              onCancel={() => setEditing(false)}
            />
          </s-box>
        )}
      </s-stack>
    </s-box>
  );
}

export default function Services() {
  const { resources, slotRules, services } = useLoaderData<{
    resources: ResourceChoice[];
    slotRules: SlotRules;
    services: ListedService[];
  }>();
  return (
    <s-page heading="Services">
      <s-section heading="Your Services">
        {services.length ? (
          <s-stack gap="none">
            {services.map((service, i) => (
              <Fragment key={service.id}>
                {i > 0 && <s-divider />}
                <ServiceEntry
                  service={service}
                  resources={resources}
                  slotRules={slotRules}
                />
              </Fragment>
            ))}
          </s-stack>
        ) : (
          <s-paragraph color="subdued">
            No Services yet. Create one below; it starts as a draft.
          </s-paragraph>
        )}
      </s-section>
      <s-section heading="Create a Service">
        {resources.length ? (
          <ServiceForm resources={resources} slotRules={slotRules} />
        ) : (
          <s-paragraph>
            <s-link href="/app">Add a Resource</s-link> before creating a
            Service.
          </s-paragraph>
        )}
      </s-section>
    </s-page>
  );
}

export function ErrorBoundary() {
  const error = useRouteError();
  return (
    <s-page heading="Services">
      <s-banner tone="critical" heading="Could not load or save Services">
        {isRouteErrorResponse(error) ? String(error.data) : "Please try again."}{" "}
        <s-link href="/app/services">Return to Services</s-link>
      </s-banner>
    </s-page>
  );
}
