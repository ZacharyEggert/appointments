# 2. One Google account per Shop; one calendar per Resource

Status: accepted (2026-11-05)

Each Shop OAuth-connects one Google account. Each Resource maps to one calendar in it. v1 exposes a single Resource, but the model carries Resource from day one to avoid a later migration.

Update (#38): Shops can have several Resources, each with its own calendar and Opening hours. A calendar backs at most one Resource per Shop. This is enforced by a per-Shop Postgres advisory lock around the check and write, not a unique constraint. The same lock covers saving a Service's Resource and removing a Resource, because Services live in Shopify and no foreign key can protect them.
