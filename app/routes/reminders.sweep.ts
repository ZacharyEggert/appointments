import type { ActionFunctionArgs } from "react-router";
import { createHash, timingSafeEqual } from "node:crypto";
import { sweepReminders } from "../reminders.server";

const digest = (value: string) => createHash("sha256").update(value).digest();

// Called by an external cron, not Shopify.
export async function action({ request }: ActionFunctionArgs) {
  const secret = process.env.REMINDER_SWEEP_SECRET;
  if (
    !secret ||
    !timingSafeEqual(
      digest(request.headers.get("Authorization") ?? ""),
      digest(`Bearer ${secret}`),
    )
  )
    throw new Response("Unauthorized", { status: 401 });
  if (request.method !== "POST")
    throw new Response("Method not allowed", { status: 405 });
  return Response.json(await sweepReminders(), {
    headers: { "Cache-Control": "no-store" },
  });
}
