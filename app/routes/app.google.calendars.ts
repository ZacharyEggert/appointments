import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import {
  GoogleDisconnectedError,
  listGoogleCalendars,
} from "../google-calendar.server";
import {
  lockResource,
  rememberCalendar,
  withResourcesLock,
} from "../resources.server";
import { listServices } from "../services.server";
import { invalid } from "../settings.server";
import { defaultSlotRules } from "../slot-rules";

export async function loader({ request }: LoaderFunctionArgs) {
  const { session } = await authenticate.admin(request);
  try {
    return Response.json(
      { calendars: await listGoogleCalendars(session.shop) },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    if (!(error instanceof GoogleDisconnectedError)) throw error;
    return Response.json(
      { calendars: [], disconnected: true },
      { headers: { "Cache-Control": "no-store" } },
    );
  }
}

export async function action({ request }: ActionFunctionArgs) {
  const { admin, session } = await authenticate.admin(request);
  const { shop } = session;
  const form = await request.formData();
  const id = String(form.get("id") ?? "");
  const fail = (error: string, status: number) =>
    Response.json({ error }, { status });
  const notFound = () => fail("Resource not found.", 404);
  if (form.get("intent") === "remove")
    return withResourcesLock(shop, async (tx) => {
      const resource = await tx.resource.findFirst({ where: { id, shop } });
      if (!resource) return notFound();
      const services = (await listServices(admin, defaultSlotRules)).filter(
        (service) => service.resourceId === id,
      );
      if (services.length)
        return fail(
          `${resource.name} is still used by: ${services.map((s) => s.name).join(", ")}. Choose another Resource for each, or delete them, then try again.`,
          409,
        );
      await lockResource(tx, id);
      await rememberCalendar(tx, resource);
      await tx.resource.delete({ where: { id, shop } });
      return Response.json({ removed: true });
    });
  const calendarId = form.get("calendarId");
  const name = String(form.get("name") ?? "").trim();
  if (name.length > 255) invalid("Enter a name up to 255 characters");
  let calendars;
  try {
    calendars = await listGoogleCalendars(shop);
  } catch (error) {
    if (!(error instanceof GoogleDisconnectedError)) throw error;
    return Response.json(
      { disconnected: true },
      { headers: { "Cache-Control": "no-store" } },
    );
  }
  const calendar = calendars.find((item) => item.id === calendarId);
  if (!calendar)
    throw new Response("Choose a writable calendar from your Google account", {
      status: 400,
    });
  const data = {
    calendarId: calendar.id,
    timeZone: calendar.timeZone,
    name: name || calendar.summaryOverride || calendar.summary,
  };
  return withResourcesLock(shop, async (tx) => {
    const existing =
      id && (await tx.resource.findFirst({ where: { id, shop } }));
    if (id && !existing) return notFound();
    const taken = await tx.resource.findFirst({
      where: { shop, calendarId: calendar.id, NOT: { id } },
    });
    if (taken)
      return fail(
        `${taken.name} already uses this calendar. Choose another calendar.`,
        409,
      );
    if (existing && existing.calendarId !== calendar.id) {
      await lockResource(tx, id);
      await rememberCalendar(tx, existing);
    }
    const resource = id
      ? await tx.resource.update({ where: { id, shop }, data })
      : await tx.resource.create({ data: { shop, ...data } });
    return Response.json(
      { resource },
      { headers: { "Cache-Control": "no-store" } },
    );
  });
}
