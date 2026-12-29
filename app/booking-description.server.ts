import type { Answers } from "./questions";

interface Details {
  service: string;
  customer: { name: string; phone: string; notes: string };
  answers: Answers;
  product?: string;
}

// Google's reported limit on an event description, in characters.
const MAX_DESCRIPTION = 8192;

// Google's editor turns line breaks into <br>, so typed ones count as breaks too.
const BR = /<br\b[^>]*>/gi;
const LINE_BREAK = /\r\n|[\n\r\u2028\u2029]|<br\b[^>]*>/i;

const oneLine = (text: string) =>
  text.replace(BR, " ").replace(/\s+/g, " ").trim();

/** Indented, so no line after the first can start like a field. */
const indented = (text: string) =>
  text
    .split(LINE_BREAK)
    .map((line, index) => (index && line ? `  ${line}` : line))
    .join("\n");

function cut(text: string, max: number) {
  if (text.length <= max) return text;
  if (max < 1) return "";
  // Never end on half of a surrogate pair.
  return `${text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;
}

/** Shortens notes first, then everything else, so that `footer` always fits. */
export function bookingDescription(
  { service, customer, answers, product }: Details,
  footer = "",
) {
  // Each answer is one line starting with a bullet, so it can't pose as a field.
  const asked = answers
    .map(
      ({ label, answer }) =>
        `\n• ${oneLine(label)}${/[?:]$/.test(label) ? "" : ":"} ${oneLine(answer)}`,
    )
    .join("");
  const details = (notes: string) =>
    `Service: ${oneLine(service)}\nCustomer: ${oneLine(customer.name)}\nPhone: ${oneLine(customer.phone)}\nNotes: ${notes}${product ? `\nProduct: ${oneLine(product)}` : ""}${asked && `\n${asked}`}`;
  const room = MAX_DESCRIPTION - footer.length;
  const notes = indented(customer.notes);
  const excess = Math.max(0, details(notes).length - room);
  return cut(details(cut(notes, notes.length - excess)), room) + footer;
}

/** Fields are empty when missing, such as after an edit in Google. */
export function parseBookingDescription(description = "") {
  const text = description.replace(BR, "\n");
  const field = (name: string) =>
    new RegExp(`^${name}: (.*)$`, "m").exec(text)?.[1] ?? "";
  return {
    service: field("Service"),
    customer: field("Customer"),
    product: field("Product"),
  };
}
