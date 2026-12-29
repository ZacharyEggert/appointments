# 9. Storefront + admin v1 scope

Status: accepted (2026-11-05)

Storefront:
- Service metaobject is renderable (online store, ADR-0007) → each Service gets `/pages/services/<handle>`, or `/pages/appointment-services/<handle>` when Shopify reports `URL_HANDLE_TAKEN`. The address is chosen once, when the definition is created. The theme's `metaobject/<type>` template starts empty: merchant must create it in the theme editor and add the booking block. Admin onboarding deep-links there.
- Pick-a-service block: all published Services, optional list setting to narrow.
- Product-page block: Services chosen in theme editor; current product auto-attached as Subject product; hidden when out of stock.
- Widget is vanilla JS, under 10,000 B raw (Shopify's app-block JS limit), enforced by the build (`widget/build.mjs`). Fixed form: name, email, phone?, notes.
- Abuse: per-IP (from `X-Forwarded-For` on the proxied request) + per-email rate limit, honeypot. No CAPTCHA.
- Google disconnected → widget shows "Booking unavailable".

Admin (embedded): Google connect (+ reconnect banner), Resource Opening hours, Service CRUD, Bookings list (read from GCal `events.list` filtered by private extended props, per ADR-0001).

Uninstall: revoke Google token, delete shop's Postgres rows, leave GCal events. The Service definition is created through the Admin API, so it and its entries can remain after uninstall and are reused on reinstall. A leftover definition keeps its URL handle.

Deferred: paid bookings, approval flow, capacity > 1, branded email. (Reschedule was deferred here; it shipped from the Manage link in #32 and from the admin Bookings list in #33. The admin offers available Slots only: for other times the merchant moves the event in Google Calendar. Multi-Resource UI shipped in #38.)

Update (#36): Questions are no longer deferred. Each Service stores up to 5 as JSON in its `questions` field, asked in addition to the fixed form. Older Service definitions gain the field in place when the merchant opens Services. Choice and checkbox types (#37) use the same field; choice Questions add an `options` list.

Implementation detail (#16): limits are 10 attempts per IP and 3 per normalized email per Shop in fixed 15-minute windows. Hashed counters live in the operational `BookingRateLimit` Postgres table, extending ADR-0007's table inventory so limits work across app processes. Short transaction advisory locks serialize counter consumption per Shop, before external API calls. Counters expire logically after 15 minutes and are deleted on the Shop's next check or lifecycle cleanup. A filled `website` honeypot returns a synthetic confirmation without writing a Booking.
