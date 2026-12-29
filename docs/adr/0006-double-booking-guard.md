# 6. Double-booking guard: advisory lock + check-insert-verify

Status: accepted (2026-11-05)

Consequence of ADR-0001 (no transactional store). Booking flow:
1. Postgres advisory lock keyed on Resource (serialises our own requests).
2. GCal free/busy check → insert event **without attendee, `sendUpdates=none`**.
3. Re-list overlapping events; if any other blocking (non-transparent, non-cancelled) event overlaps, delete ours → "slot just taken". No created-order tiebreak: the per-Resource advisory lock serialises app bookings, so any overlap seen here is a pre-existing or externally-made event and our provisional event always yields. The losing racer is never emailed.
4. Patch event to add the customer as attendee with `sendUpdates=all` (ADR-0003).

Step 3 catches races with edits made directly in GCal. Non-blocking Bookings are written `transparency: transparent`; GCal free/busy is expected to ignore them (verify in the fake-calendar tests against real API behaviour once).

Reschedule (#32) varies this flow. The event already has its customer, so it can't be the provisional insert. Under the same lock, the app inserts an anonymous **hold** at the new time (no app marker, no attendee, `sendUpdates=none`), re-lists overlaps ignoring the hold and the Booking itself, moves the event with `sendUpdates=all`, then deletes the hold. Until that move the original is untouched and nobody is emailed. If Google answers the move with a cancelled event, it is reported as cancelled, not moved.

Locking rule (#28):
- Booking and rescheduling re-read the Resource after taking its lock and use that row. If it was removed or moved to another calendar meanwhile, the request is refused as unavailable.
- Changing a Resource's calendar or removing it also takes that Resource's lock, so a Booking is never confirmed on a calendar its Resource no longer uses.
- Lock order is Shop (ADR-0002), then Resource. Code holding a Resource lock must not take the Shop lock.
- Cancel takes the Resource lock when the calendar still has a Resource, so it can't interleave with a reschedule. Without one it runs unlocked, since nothing can move the Booking.

Google reads and token refresh time out after 10 seconds. Event writes do not: whether a timed-out write happened is unknown.
