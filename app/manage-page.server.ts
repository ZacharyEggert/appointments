import type { Interval } from "./availability";
import type { GoogleEvent } from "./google-calendar.server";
import { escapeHtml } from "./html.server";
import { localDate } from "./timestamp.server";

// Rendered inside the merchant's theme, where the widget's stylesheet isn't
// loaded. Colors and fonts are inherited; spacing and controls match the widget.
const styles = `<style>
.appt-manage {
  box-sizing: border-box;
  max-width: 40rem;
  margin-inline: auto;
  padding: 32px 16px 48px;
  color: inherit;
}
.appt-manage * { box-sizing: border-box; }
.appt-manage h1, .appt-manage h2, .appt-manage p { margin: 0; }
.appt-manage h1 { font-size: 1.125em; line-height: 1.4; }
.appt-manage > * + * { margin-block-start: 24px; }
.appt-manage__muted { opacity: 0.75; }
.appt-manage > h1 + p { margin-block-start: 16px; }
.appt-manage__status {
  padding: 12px 16px;
  border: 1px solid currentColor;
  border-inline-start-width: 4px;
  border-radius: 4px;
}
.appt-manage__booking { display: grid; gap: 4px; }
.appt-manage h1 + .appt-manage__booking { margin-block-start: 8px; }
.appt-manage__booking h2 { font-size: clamp(1.75rem, 6vw, 2.5rem); line-height: 1.15; }
.appt-manage__time { font-size: 1.25em; font-variant-numeric: tabular-nums; }
.appt-manage__booking .appt-manage__muted { margin-block-start: 8px; overflow-wrap: anywhere; }
.appt-manage details { border-block-end: 1px solid color-mix(in srgb, currentColor 30%, transparent); }
.appt-manage details + details { margin-block-start: 0; }
.appt-manage summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  min-height: 56px;
  font-weight: 600;
  cursor: pointer;
  list-style: none;
}
.appt-manage summary::-webkit-details-marker { display: none; }
.appt-manage summary::after { content: "+"; font-size: 1.5em; font-weight: 400; line-height: 1; }
.appt-manage details[open] > summary::after { content: "\\2212"; }
.appt-manage__panel { display: grid; gap: 24px; padding-block: 8px 24px; }
.appt-manage__dates { display: flex; flex-wrap: wrap; align-items: end; gap: 12px; }
.appt-manage__dates label { flex: 1 1 12rem; }
.appt-manage__dates label span { display: block; margin-block-end: 6px; font-size: 0.875em; opacity: 0.8; }
.appt-manage input[type="date"], .appt-manage button {
  min-height: 48px;
  margin: 0;
  padding: 10px 16px;
  border: 1px solid currentColor;
  border-radius: 4px;
  background: transparent;
  color: inherit;
  font: inherit;
}
.appt-manage input[type="date"] { width: 100%; }
/* The browser's icon is black; this inverts it against any background. */
.appt-manage ::-webkit-calendar-picker-indicator { filter: invert(1); mix-blend-mode: difference; cursor: pointer; }
.appt-manage button { cursor: pointer; font-weight: 600; }
.appt-manage fieldset { margin: 0 0 24px; padding: 0; border: 0; }
.appt-manage legend { margin-block-end: 12px; padding: 0; font-weight: 600; }
.appt-manage__slots { display: grid; grid-template-columns: repeat(auto-fill, minmax(6.5rem, 1fr)); gap: 8px; }
.appt-manage__slots label {
  position: relative;
  display: grid;
  place-items: center;
  min-height: 44px;
  border: 1px solid currentColor;
  border-radius: 4px;
  cursor: pointer;
  font-variant-numeric: tabular-nums;
}
.appt-manage__slots input { position: absolute; inset: 0; width: 100%; height: 100%; margin: 0; opacity: 0; cursor: pointer; }
.appt-manage__slots label:hover { box-shadow: inset 0 0 0 1px currentColor; }
/* Filled with the theme's text color. The theme's background color is unknown,
   so the label inverts whatever the fill is. */
.appt-manage .appt-manage__primary, .appt-manage__slots label:has(:checked) { isolation: isolate; background: currentColor; }
.appt-manage__primary span, .appt-manage__slots :checked + span { color: #fff; mix-blend-mode: difference; font-weight: 600; }
.appt-manage__primary { width: 100%; }
.appt-manage :focus-visible, .appt-manage__slots label:has(:focus-visible) { outline: 2px solid currentColor; outline-offset: 3px; }
@media (forced-colors: active) {
  .appt-manage__primary span, .appt-manage__slots :checked + span { color: CanvasText; mix-blend-mode: normal; }
  .appt-manage__slots label:has(:checked) { outline: 3px solid Highlight; }
}
</style>`;

const page = (body: string) =>
  `${styles}\n<div class="appt-manage">${body}</div>`;

export const cancelledPage = page(
  "<h1>Booking cancelled</h1><p>To make a new Booking, return to the Service.</p>",
);

const longDate = (time: number, timeZone: string) =>
  new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "long",
    month: "long",
    day: "numeric",
    year: "numeric",
  }).format(time);

const clock = (timeZone: string, zone = false) =>
  new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "numeric",
    minute: "2-digit",
    ...(zone && { timeZoneName: "short" }),
  });

function bookingCard(event: GoogleEvent, timeZone: string) {
  const start = Date.parse(event.start.dateTime ?? "");
  const end = Date.parse(event.end.dateTime ?? "");
  const times = Number.isFinite(start)
    ? `<h2>${longDate(start, timeZone)}</h2>
      <p class="appt-manage__time">${clock(timeZone, true)
        .formatRange(start, end)
        .replace(/\s/g, " ")}</p>`
    : // All-day events (edited in Google) have a date only.
      `<h2>${event.start.date ? longDate(Date.parse(event.start.date), "UTC") : ""}</h2>`;
  return `<div class="appt-manage__booking">
      ${times}
      <p class="appt-manage__muted">${escapeHtml(event.summary ?? "Booking")}</p>
    </div>`;
}

function slotForm(url: string, slots: Interval[], date: string, zone: string) {
  const heading = longDate(Date.parse(date), "UTC");
  if (!slots.length)
    return `<p>No available times on ${heading}. Try another date.</p>`;
  const time = clock(zone);
  // Every Slot is on this day, so the heading carries the date and timezone.
  const zoneName = clock(zone, true)
    .formatToParts(Date.parse(slots[0].start))
    .find((part) => part.type === "timeZoneName")?.value;
  return `<form method="post" action="${url}&#38;intent=reschedule">
        <fieldset>
          <legend>${heading} · ${zoneName}</legend>
          <div class="appt-manage__slots">
            ${slots
              .map(
                ({ start }) =>
                  `<label><input type="radio" name="slotStart" value="${start}" required><span>${time.format(Date.parse(start))}</span></label>`,
              )
              .join("\n            ")}
          </div>
        </fieldset>
        <button type="submit" class="appt-manage__primary"><span>Move Booking</span></button>
      </form>`;
}

export function managePage({
  path,
  token,
  event,
  timeZone,
  message,
  choice,
}: {
  path: string;
  token: string;
  event: GoogleEvent;
  timeZone: string;
  message: string;
  /** Omitted when this Booking can't be rescheduled. */
  choice?: { date: string | null; slots: Interval[] };
}) {
  const manage = escapeHtml(path);
  const safeToken = escapeHtml(token);
  const url = `${manage}?token=${safeToken}`;
  const reschedule =
    choice &&
    `<details${choice.date ? " open" : ""}>
      <summary>Reschedule</summary>
      <div class="appt-manage__panel">
      <form method="get" action="${manage}" class="appt-manage__dates">
        <input type="hidden" name="token" value="${safeToken}">
        <label><span>Date</span><input type="date" name="date" value="${choice.date ?? ""}" min="${localDate(Date.now(), timeZone)}" required></label>
        <button type="submit">Show times</button>
      </form>
      ${choice.date ? slotForm(url, choice.slots, choice.date, timeZone) : ""}
      </div>
    </details>`;
  return page(`
    <h1>Manage Booking</h1>
    ${message && `<p role="status" class="appt-manage__status">${message}</p>`}
    ${bookingCard(event, timeZone)}
    ${reschedule ?? ""}
    <details>
      <summary>Cancel Booking</summary>
      <div class="appt-manage__panel">
        <p>This frees your time for someone else and can&#39;t be undone. Google Calendar will email you a confirmation.</p>
        <form method="post" action="${url}">
          <button type="submit" class="appt-manage__primary"><span>Yes, cancel Booking</span></button>
        </form>
      </div>
    </details>`);
}
