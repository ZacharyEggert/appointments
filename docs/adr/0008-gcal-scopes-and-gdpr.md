# 8. Google scopes and GDPR redaction

Status: accepted (2026-11-05); superseded in part by ADR-0010 ("no background jobs", for the reminder sweep only)

Scopes: `calendar.events`, `calendar.freebusy`, `calendar.calendarlist.readonly`. Believed sensitive, not restricted → Google OAuth verification, no CASA audit. Unverified — confirm in Google Cloud console before submitting for verification. `calendar.events` covers Meet creation via `conferenceData`.

`customers/redact` (arrives ~10 days after request, 30 days to complete): find events by customer email hash or Shopify customer id; clear summary PII, description, attendee, and PII extended props; keep the busy block.

`customers/data_request`: respond 200; collect matching Bookings and deliver to the merchant (not in the webhook response).

Known limit: if Google is disconnected or the app is uninstalled (token revoked) when a redaction arrives, it cannot run. Log the failure; no retry infrastructure in v1 (free app, no background jobs). Revisit if it occurs in practice.

Bookings auto-confirm (no approval step in v1).

Update (#28): Bookings stay on a calendar after its Resource is moved off it or removed, so the app remembers those calendar IDs in the `PreviousCalendar` table, written in the same transaction as the change and deleted with other Shop data. Both webhooks search current and remembered calendars. Redaction scrubs everything reachable first, then returns 500 if any lookup or write failed, so Shopify retries. A remembered calendar that Google answers with 404 or 410 is logged and skipped, so it can't cause endless failure; a current one is still a failure. Calendars left before this table existed are not covered.
