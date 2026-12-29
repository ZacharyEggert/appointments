# 10. App-sent email reminders from a cron sweep

Status: accepted (2026-12-29)

Supersedes ADR-0003's "no email infrastructure" for reminders only: Google still sends confirmations, updates and cancellations. Supersedes ADR-0008's "no background jobs" for this sweep only; failed redactions still have no retry.

Why app-sent: Google event reminders are private to each person's own calendar, so the app can't set them for a customer.

- **Sweep:** an external cron calls `POST /reminders/sweep` with a Bearer secret. It reads each connected Shop's upcoming Bookings from Google (ADR-0001) and emails those starting within the lead time. Nothing is queued, so moves and deletions made in Google are respected.
- **Email:** Resend over HTTP, no SDK, from one app-owned address, with Reply-To set to the merchant's address.
- **At most once:** a `ReminderDelivery` row, unique per Shop, event and start time, is claimed before sending. It has no customer details and extends ADR-0007's table inventory. Rows are deleted a day after the start time, and with other Shop data.
- **Outcomes:** a 4xx (except 408) means Resend refused the email, so the claim is released and a later sweep retries. A timeout, network error or 5xx is unknown, so the claim stays: a missed reminder beats a duplicate.
- **No `Idempotency-Key`:** the claim already prevents duplicates. Resend's keys expire after 24 hours, and reusing one with a changed body (say, an edited Service name) returns 409.
- **Skipped:** Bookings created inside the lead time, and events with no attendee matching the Booking's email hash (redacted Bookings and holds).
- **Event properties:** new Bookings store `proxyPath` so Manage links respect a customised app proxy path. `customerTimeZone`, set on remote Bookings, selects the display timezone; otherwise the shop timezone is used. Redaction removes both.

Privacy: attendee emails read from Google go to Resend, so the privacy policy names it. Mention this in Google OAuth verification. No new Google scopes.
