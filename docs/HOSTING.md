# Hosted mode

NodeDR Hotel can run in two ways from the same code:

1. **Self-hosted (single hotel).** One process, one database file, on the hotel's own machine. This is the default.
2. **Hosted (many hotels).** `TENANT_DIR` and `TENANT_BASE_DOMAIN` switch the server to one **isolated database per hotel**, chosen by sub-domain (`sunrise.stays.example.com` -> `tenants/sunrise.db`).

## What exists

- Per-hotel databases with no shared tables; a hotel can be backed up, restored or deleted on its own file.
- Host-based routing with a bounded cache of open databases; unknown hosts get a 404; slugs are validated and reserved names (`www`, `admin`, `api` ...) are refused.
- `node src/cli.js tenant <slug> "<Hotel name>"` provisions a hotel and its owner account.
- **Operator API** (set `PROVISION_TOKEN`, 24+ characters; without it the routes do not exist). Only on the base domain itself (`stays.example.com`), never on a hotel's address; bearer token compared in constant time. `GET /api/admin/tenants` lists hotels with rooms, users, storage and limits; `POST /api/admin/tenants` `{slug, hotel_name, owner_password (10+), currency?, quotas?}` creates one; `PUT /api/admin/tenants/:slug/quota` `{rooms?, users?, storage_mb?}` sets limits (`null` clears one). Example: `curl -H "Authorization: Bearer $PROVISION_TOKEN" -H "x-hotel-csrf: 1" -d '{"slug":"dunes","hotel_name":"Dunes","owner_password":"..."}' https://stays.example.com/api/admin/tenants`.
- **Plan limits** per hotel: rooms and active users are enforced by database triggers (any code path; HTTP 403 `quota`, message starts "Plan limit reached"); storage is checked on every write request, over the limit writes get HTTP 413 `storage_quota` while reads and sign-in/out still work. The hotel's own owner cannot change limits (they are not in the settings whitelist). Changes are audited (`tenant.quota`).
- Everything in the product works per hotel (rates, billing, restaurant, payroll, channels, public pages).
- Tested: two hotels are isolated; host mapping; invalid and unknown hotels are rejected.

## What does not exist yet

Public sign-up, subscription billing, an operator console, deleting a hotel through the API, throttling of wrong operator tokens, per-hotel backup scheduling in hosted mode (run `BACKUP_DIR` jobs per file yourself), background jobs per hotel (calendar sync, message and channel queues run only in single-hotel mode), usage metrics, a status page, support tooling, and a data-processing agreement and privacy terms for customers. A hosted plan also needs 24-hour operations: monitoring, patching, backups off the machine, incident response.

## Why a hosted plan matters

Reviews and trade articles say most small hotels expect cloud software and lack IT staff for backups and patching. A hosted plan also lets a channel-manager fee be passed through per hotel. These are market observations from vendor sources, not proof of demand for this product.
