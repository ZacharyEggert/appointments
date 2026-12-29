# Glossary

- **Shop** — a Shopify store that installed the app. Connects exactly one Google account.
- **Resource** — a bookable thing (staff member, room, bench). Maps 1:1 to a Google Calendar in the Shop's Google account. A Shop can have several; a calendar backs at most one Resource per Shop. Merchants choose it, customers don't.
- **Service** — a bookable offering (active = metaobject published) with its own duration; performed on exactly one Resource, chosen by the merchant. Either *blocking* or *non-blocking*.
- **Blocking service** — a Booking of it occupies its Resource; no overlapping Bookings allowed.
- **Non-blocking service** — a Booking of it is written to the calendar but does not consume availability.
- **Booking** — one customer appointment. Stored as a Google Calendar event (no DB row). See ADR-0001.
- **Subject product** — a Shopify product a Booking is *about* (e.g. "test-play this guitar"). Reference only; no payment.
- **Customer** — person booking. Guest (name, email, optional phone) or linked Shopify customer when logged in.
- _Avoid_: "appointment" (use Booking) — exception: the user-facing app name and App Proxy subpath `/apps/appointments`. Avoid "staff"/"calendar" for the bookable thing (use Resource).
- **Opening hours** — weekly hours set in-app per Resource. Availability = Opening hours − GCal busy.
- **Slot rules** — per-Service (shop defaults): duration, start interval, buffer before/after, min notice, max advance days.
- **Slot** — a candidate start time satisfying Opening hours, Slot rules, and GCal free/busy.
- **Manage link** — signed URL in the event description → app-proxy page where Customer can cancel or reschedule. Reschedule = the same Booking moves to another Slot, keeping its length, Manage link and Meet link.
- **Reminder** — app-sent email to the Customer before a Booking (Shop setting, default off). At most one per Booking start time. See ADR-0010.
- **Location** — per-Service: `in-person` (times shown in shop tz) or `remote` (customer tz; Google Meet link auto-added, toggle default on).
- **Service page** — `/pages/services/<handle>` (or `/pages/appointment-services/<handle>` if the Shop already uses that address) from the renderable Service metaobject. Needs a one-time theme template + booking block set up by the merchant.
- **Price note** — optional plain text on a Service ("$40, paid in store"). Display only.
- **Question** — short text, pick-one choice (2–20 options) or checkbox a merchant asks on one Service (up to 5, ordered, optional or required; a required checkbox must be ticked). Asked when that Service is chosen; answers go in the event description only.
