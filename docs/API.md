# API reference

JSON over HTTP. Sign in with `POST /api/login` (`{"username","password","otp"}`; `otp` only if two-factor sign-in is on); the server sets an HttpOnly `hotel_session` cookie. Every non-GET request must also send the header `x-hotel-csrf: 1` (the signed webhooks are the only exception). Money is integer minor units (cents, paise); tax rates are basis points (500 = 5%). Dates are `YYYY-MM-DD`. Errors return `{"error": "...", "code": "..."}` with an HTTP status. A machine-readable description is served at `GET /api/openapi.json` (paths, methods and required permission; request bodies are described below and in the source).

## Permissions

| Role | Grants |
|------|--------|
| owner | everything, including users, backups, data export and erasure |
| manager | stays, folios (+ reversals, credit notes), rooms, housekeeping, restaurant, stock, payroll, reports, setup, night audit, attendance, audit log, guests, accounts, maintenance, messages, channels |
| front_desk | stays, folios, rooms, housekeeping, night audit, guests, maintenance, messages, read accounts, own attendance |
| housekeeping | rooms, housekeeping, maintenance, own attendance |
| restaurant | restaurant, stock, read rooms, own attendance |
| accountant | read folios, reports and exports, payroll, audit log, accounts, read guests |

Holding a permission such as `stays` grants read and write; `x.read` is granted by holding `x`. A permission of `*` means owner only. A user whose password was reset can call nothing except `/api/me`, `/api/logout` and `/api/me/password` until a new password is set.

## Endpoints

| Method | Path | Permission |
|--------|------|------------|
| `POST` | `/api/login` | public |
| `POST` | `/api/logout` | `any` |
| `GET` | `/api/me` | `any` |
| `GET` | `/api/settings` | `setup` |
| `PUT` | `/api/settings` | `setup` |
| `POST` | `/api/users` | `*` |
| `GET` | `/api/users` | `*` |
| `POST` | `/api/room-types` | `setup` |
| `GET` | `/api/room-types` | `rooms.read` |
| `POST` | `/api/rooms` | `setup` |
| `POST` | `/api/tax-rules` | `setup` |
| `GET` | `/api/tax-rules` | `folio.read` |
| `DELETE` | `/api/tax-rules/:id` | `setup` |
| `GET` | `/api/rooms` | `rooms.read` |
| `POST` | `/api/rooms/:id/housekeeping` | `hk` |
| `POST` | `/api/rooms/:id/out-of-order` | `rooms` |
| `GET` | `/api/availability` | `stays.read` |
| `GET` | `/api/reservations` | `stays.read` |
| `POST` | `/api/reservations` | `stays` |
| `GET` | `/api/reservations/:id` | `stays.read` |
| `GET` | `/api/payments/config` | `folio.read` |
| `POST` | `/api/folios/:id/stripe-link` | `folio` |
| `GET` | `/api/folios/:id/payment-requests` | `folio.read` |
| `POST` | `/api/payment-requests/:id/refund` | `folio.reverse` |
| `POST` | `/api/webhooks/stripe` | none (Stripe signature) |
| `GET` / `POST` | `/api/guests/:id/consents` | `guests.read` / `guests` |
| `GET` / `POST` | `/api/reservations/:id/companions` (`/remove`) | `stays.read` / `stays` |
| `GET` | `/api/rates/grid` | `rooms.read` |
| `POST` | `/api/rates/bulk` | `setup` |
| `GET` / `POST` | `/api/los-tiers` (`/remove`) | `rooms.read` / `setup` |
| `GET` / `POST` | `/api/fee-tiers` (`/remove`) | `rooms.read` / `setup` |
| `GET` / `POST` | `/api/reservations/:id/upgrade-offers`, `/upgrade` | `stays.read` / `stays` |
| `GET` | `/api/reports/upsells` | `reports` |
| `GET` / `POST` | `/api/packages` | `rooms.read` / `setup` |
| `GET` / `PUT` | `/api/rate-plans/:id/packages` | `rooms.read` / `setup` |
| `GET` / `POST` | `/api/reservations/:id/packages` (`/remove`) | `stays.read` / `stays` |
| `GET` / `POST` | `/api/groups` | `stays.read` / `stays` |
| `GET` / `PATCH` | `/api/groups/:id` | `stays.read` / `stays` |
| `PUT` | `/api/groups/:id/block` | `stays` |
| `POST` | `/api/groups/:id/rooming-list` (`{ csv, dry_run? }`) | `stays` |
| `POST` | `/api/groups/:id/cancel` | `stays` |
| `POST` | `/api/auto-assign` | `stays` |
| `PUT` | `/api/rooms/:id/features` | `setup` |
| `GET` / `POST` | `/api/room-connections` (`/remove`) | `rooms.read` / `setup` |
| `GET` | `/api/reservations/:id/checkin-prep` | `stays` |
| `POST` | `/api/reservations/:id/check-in` | `stays` |
| `GET` | `/api/reservations/:id/checkout-prep` | `stays` |
| `POST` | `/api/reservations/:id/check-out` | `stays` |
| `POST` | `/api/reservations/:id/cancel` | `stays` |
| `POST` | `/api/reservations/:id/folios` | `folio` |
| `GET` | `/api/folios/:id` | `folio.read` |
| `POST` | `/api/folios/:id/charges` | `folio` |
| `POST` | `/api/folios/:id/payments` | `folio` |
| `POST` | `/api/folio-lines/:id/reverse` | `folio.reverse` |
| `POST` | `/api/folios/:id/close` | `folio` |
| `POST` | `/api/night-audit` | `night_audit` |
| `GET` | `/api/menu` | `restaurant.read` |
| `POST` | `/api/menu` | `restaurant` |
| `POST` | `/api/tables` | `restaurant` |
| `GET` | `/api/orders` | `restaurant.read` |
| `POST` | `/api/orders` | `restaurant` |
| `GET` | `/api/orders/:id` | `restaurant.read` |
| `POST` | `/api/orders/:id/items` | `restaurant` |
| `POST` | `/api/orders/:id/items/:item/void` | `restaurant` |
| `POST` | `/api/orders/:id/kitchen` | `restaurant` |
| `POST` | `/api/orders/:id/bill` | `restaurant` |
| `POST` | `/api/orders/:id/void` | `restaurant` |
| `GET` | `/api/employees` | `payroll.read` |
| `POST` | `/api/employees` | `payroll` |
| `POST` | `/api/employees/:id/components` | `payroll` |
| `POST` | `/api/employees/:id/clock-in` | `attendance.self` |
| `POST` | `/api/employees/:id/clock-out` | `attendance.self` |
| `POST` | `/api/employees/:id/leave` | `payroll` |
| `GET` | `/api/payroll-runs` | `payroll.read` |
| `POST` | `/api/payroll-runs` | `payroll` |
| `GET` | `/api/payroll-runs/:id` | `payroll.read` |
| `POST` | `/api/payroll-runs/:id/recalculate` | `payroll` |
| `POST` | `/api/payroll-runs/:id/finalize` | `payroll` |
| `GET` | `/api/reports/summary` | `reports` |
| `GET` | `/api/audit-log` | `audit` |
| `POST` | `/api/me/password` | `any` |
| `POST` | `/api/me/2fa/setup` | `any` |
| `POST` | `/api/me/2fa/enable` | `any` |
| `POST` | `/api/me/2fa/disable` | `any` |
| `PATCH` | `/api/users/:id` | `*` |
| `POST` | `/api/users/:id/reset-password` | `*` |
| `GET` | `/api/guests` | `guests.read` |
| `GET` | `/api/guests/retention` | `*` |
| `GET` | `/api/guests/:id` | `guests.read` |
| `PATCH` | `/api/guests/:id` | `guests` |
| `GET` | `/api/guests/:id/export` | `*` |
| `POST` | `/api/guests/:id/erase` | `*` |
| `PATCH` | `/api/reservations/:id` | `stays` |
| `POST` | `/api/reservations/:id/move` | `stays` |
| `POST` | `/api/reservations/:id/no-show` | `stays` |
| `POST` | `/api/walk-in` | `stays` |
| `GET` | `/api/rate-plans` | `rooms.read` |
| `POST` | `/api/rate-plans` | `setup` |
| `GET` | `/api/rate-rules` | `rooms.read` |
| `POST` | `/api/rate-rules` | `setup` |
| `DELETE` | `/api/rate-rules/:id` | `setup` |
| `GET` | `/api/restrictions` | `rooms.read` |
| `POST` | `/api/restrictions` | `setup` |
| `DELETE` | `/api/restrictions/:id` | `setup` |
| `GET` | `/api/quote` | `stays.read` |
| `POST` | `/api/folios/:id/discount` | `folio` |
| `POST` | `/api/folios/:id/credit-notes` | `folio.reverse` |
| `GET` | `/api/credit-notes` | `folio.read` |
| `POST` | `/api/folios/:id/direct-bill` | `folio` |
| `POST` | `/api/folios/:id/payment-requests` | `folio` |
| `GET` | `/api/shift` | `folio` |
| `POST` | `/api/shift/open` | `folio` |
| `POST` | `/api/shift/close` | `folio` |
| `GET` | `/api/shifts` | `reports` |
| `GET` | `/api/accounts` | `accounts.read` |
| `POST` | `/api/accounts` | `accounts` |
| `GET` | `/api/ar/aging` | `accounts.read` |
| `POST` | `/api/ar/:id/payments` | `accounts` |
| `GET` | `/api/commissions` | `accounts.read` |
| `POST` | `/api/hk/generate` | `hk` |
| `GET` | `/api/hk/tasks` | `rooms.read` |
| `POST` | `/api/hk/assign` | `hk` |
| `PATCH` | `/api/hk/tasks/:id` | `hk` |
| `POST` | `/api/rooms/:id/dnd` | `hk` |
| `GET` | `/api/work-orders` | `rooms.read` |
| `POST` | `/api/work-orders` | `ops` |
| `PATCH` | `/api/work-orders/:id` | `ops` |
| `GET` | `/api/lost-found` | `rooms.read` |
| `POST` | `/api/lost-found` | `ops` |
| `PATCH` | `/api/lost-found/:id` | `ops` |
| `POST` | `/api/orders/:id/transfer` | `restaurant` |
| `PATCH` | `/api/menu/:id` | `restaurant` |
| `POST` | `/api/menu/:id/modifiers` | `restaurant` |
| `GET` | `/api/menu/:id/modifiers` | `restaurant.read` |
| `GET` | `/api/stock` | `stock.read` |
| `POST` | `/api/stock` | `stock` |
| `POST` | `/api/stock/:id/moves` | `stock` |
| `PUT` | `/api/menu/:id/recipe` | `stock` |
| `GET` | `/api/stock/report` | `stock.read` |
| `PATCH` | `/api/employees/:id` | `payroll` |
| `DELETE` | `/api/pay-components/:id` | `payroll` |
| `GET` | `/api/payroll-packs` | `payroll.read` |
| `GET` | `/api/roster` | `payroll.read` |
| `POST` | `/api/roster` | `payroll` |
| `DELETE` | `/api/roster/:id` | `payroll` |
| `GET` | `/api/reports/sources` | `reports` |
| `GET` | `/api/reports/pickup` | `reports` |
| `GET` | `/api/reports/flash` | `reports` |
| `POST` | `/api/expenses` | `reports` |
| `GET` | `/api/expenses` | `reports` |
| `GET` | `/api/exports/:name` | `reports` |
| `GET` | `/api/reports/guest-register` | `guests` |
| `GET` | `/api/documents/invoice/:id` | `folio.read` |
| `GET` | `/api/documents/receipt/:id` | `folio.read` |
| `GET` | `/api/documents/credit-note/:id` | `folio.read` |
| `GET` | `/api/documents/kot/:id` | `restaurant.read` |
| `GET` | `/api/documents/registration/:id` | `stays.read` |
| `GET` | `/api/documents/payslip/:id` | `payroll.read` |
| `GET` | `/api/documents/statement/:id` | `accounts.read` |
| `GET` | `/api/ical-feeds` | `channels` |
| `POST` | `/api/ical-feeds` | `channels` |
| `DELETE` | `/api/ical-feeds/:id` | `channels` |
| `POST` | `/api/ical/sync` | `channels` |
| `GET` | `/ical/:token` | public |
| `GET` | `/api/channel/outbox` | `channels` |
| `POST` | `/api/channel/flush` | `channels` |
| `POST` | `/api/webhooks/channel` | public |
| `POST` | `/api/webhooks/payments` | public |
| `GET` | `/api/messages` | `messages` |
| `POST` | `/api/messages/:id/sent` | `messages` |
| `POST` | `/api/messages/flush` | `messages` |
| `POST` | `/api/messages/pre-arrival` | `messages` |
| `GET` | `/api/public/availability` | public |
| `POST` | `/api/public/book` | public |
| `GET` | `/api/public/precheckin` | public |
| `POST` | `/api/public/precheckin` | public |
| `GET` | `/api/floor-plan` | `rooms.read` |
| `POST` | `/api/floors` | `setup` |
| `PATCH` | `/api/floors/:id` | `setup` |
| `DELETE` | `/api/floors/:id` | `setup` |
| `POST` | `/api/floor-plan/rooms` | `setup` |
| `POST` | `/api/floor-plan/rooms/bulk` | `setup` |
| `POST` | `/api/floor-plan/quick-layout` | `setup` |
| `PATCH` | `/api/floor-plan/rooms/:id` | `setup` |
| `DELETE` | `/api/floor-plan/rooms/:id` | `setup` |
| `POST` | `/api/floor-plan/rooms/:id/restore` | `setup` |
| `POST` | `/api/floor-plan/elements` | `setup` |
| `PATCH` | `/api/floor-plan/elements/:id` | `setup` |
| `DELETE` | `/api/floor-plan/elements/:id` | `setup` |
| `PATCH` | `/api/room-types/:id` | `setup` |
| `DELETE` | `/api/room-types/:id` | `setup` |
| `POST` | `/api/backup/run` | `*` |
| `GET` | `/api/backup/health` | `*` (last good backup, encryption, off-site status) |
| `GET` | `/api/promo-codes` | `rooms.read` |
| `POST` | `/api/promo-codes` | `setup` |
| `PUT` | `/api/promo-codes/:id/active` | `setup` |
| `GET` | `/api/night-audit/pack` | `night_audit` |
| `GET` | `/api/documents/audit-pack` | `night_audit` (printable) |
| `GET` | `/api/guests/duplicates` | `guests` |
| `POST` | `/api/guests/merge` | `approve` |
| `POST` | `/api/guests/not-duplicate` | `guests` |
| `POST` | `/api/guests/:id/reveal` | `guests` (needs a purpose; audited) |
| `POST` | `/api/guests/purge-id-data` | `*` |
| `GET` | `/api/approvals` | `any` (own, or all for approvers) |
| `POST` | `/api/approvals/:id/approve` | `approve` |
| `POST` | `/api/approvals/:id/reject` | `approve` |
| `POST` | `/api/approvals/:id/cancel` | `any` (requester) |
| `GET` | `/api/roles` | `*` (permission catalogue and custom roles) |
| `POST` | `/api/roles` | `*` |
| `PUT` | `/api/roles/:id` | `*` |
| `DELETE` | `/api/roles/:id` | `*` |
| `GET` | `/api/night-audit/checklist` | `night_audit` |
| `POST` | `/api/night-audit/reopen` | `*` (owner) |
| `GET` | `/api/audit-log/verify` | `audit` (hash-chain check) |
| `PUT` | `/api/rate-plans/:id/active` | `setup` |
| `GET` | `/api/me/sessions` | `any` |
| `DELETE` | `/api/me/sessions/:id` | `any` |
| `POST` | `/api/me/sessions/revoke-all` | `any` |
| `POST` | `/api/me/email` | `any` |
| `POST` | `/api/users/:id/sign-out` | `*` |
| `GET` | `/api/openapi.json` | `any` |
| `GET` | `/api/backup` | owner (database file download) |

## Formats you will need

**Create a reservation** `POST /api/reservations`: `room_type_id`, `check_in`, `check_out`, and either `guest_id` or `guest_name` (+ optional `phone`, `email`, `state`, `nationality`, `tax_id`, `company`), optional `adults`, `children`, `rate_plan_id`, `rate_per_night` (a flat override), `account_id`, `source`, `notes`, `external_ref`. Restrictions (minimum stay, closed to arrival or departure, stop sell) apply unless a manager sets `override_restrictions`.

**Floor plan** `POST /api/floor-plan/rooms`: `floor_id`, `room_type_id`, `number`, optional `x`, `y` (zero-based grid cell, otherwise the first free cell), `w`, `h` (1 to 8 cells), `notes`. `PATCH /api/floor-plan/rooms/:id` moves, resizes, renames or changes type; it refuses overlaps, cells outside the floor's grid, a type change while the room is occupied, and any change that would leave a night oversold. `DELETE` removes a never-used room, or deactivates one with history (`POST .../restore` brings it back). `POST /api/floor-plan/quick-layout` builds `floors` x `rooms_per_floor` rooms in one step. `GET /api/floor-plan` returns floors, rooms with live state, spaces (corridors, stairs, lift, restaurant), unplaced and removed rooms.

**Tax rules** `POST /api/tax-rules`: `dept`, `name`, `min_unit`, `max_unit`, `rate_bp`, `code` (SAC/HSN), and optional `components` and `components_inter`: lists of `{name, share_bp}` whose shares total 10000, for example `[{"name":"CGST","share_bp":5000},{"name":"SGST","share_bp":5000}]`; `components_inter` (for example IGST) is used when the guest's `state` differs from the hotel's `home_state` setting.

**Signed webhooks** (`x-signature` = hex HMAC-SHA256 of the raw body, keyed with the secret in Settings): see [DISTRIBUTION.md](DISTRIBUTION.md).

## Example

```bash
curl -c jar -H 'x-hotel-csrf: 1' -H 'content-type: application/json' \
  -d '{"username":"owner","password":"..."}' http://127.0.0.1:1996/api/login

curl -b jar -H 'x-hotel-csrf: 1' -H 'content-type: application/json' \
  -d '{"room_type_id":1,"guest_name":"Priya Sharma","check_in":"2026-11-04","check_out":"2026-11-07"}' \
  http://127.0.0.1:1996/api/reservations
# -> {"id":1,"code":"R000001","folio_id":1}
```

### Multi-room bookings and the public quote

- `POST /api/bookings` (permission `stays`): `{ rooms: [{ room_type_id, adults?, children?, rate_plan_id? }] (1-4), guest_name | guest_id, check_in, check_out, ... }` -> `{ booking_ref, reservations: [{ id, code, folio_id }] }`. All rooms or none (409 `no_availability`). `booking_ref` is null for a single room. Fixed rates are refused here.
- `POST /api/bookings/{ref}/cancel`: `{ reservation_ids?: [..], fee?, reason }`. Without ids every unarrived room is cancelled. Each room uses its own terms unless `fee` is given.
- `GET /api/reservations/{id}` now includes `linked` (the other rooms of the booking); the list includes `booking_ref`.
- `POST /api/public/book` accepts `rooms: [{ room_type_id, adults, children }]` (the old `room_type_id` form still works) and returns `rooms: [{ code, checkin_token }]` and `booking_ref`. `POST /api/public/confirm` with any room's token confirms every room.
- `GET /api/public/quote?from&to&rooms=typeId:adults:children,...&extras=id,id&promo_code=` -> `{ rooms: [...], rooms_total, extras_total, total, deposit_due, deposit_bp, display_currencies: [{ code, rate_e8 }], display_currencies_as_of, charged_in }`. `rate_e8` is units of that currency per 1 unit of hotel currency times 1e8 (integer). Display only.
- Setting `display_currency_rates`: one `USD 0.012` per line (max 8).

### Contract rates, bulk-edit undo, schedules, terms

`GET/POST /api/accounts/{id}/rates` (`{ room_type_id, start_date, end_date, amount, dow_mask?, note? }`), `DELETE /api/account-rates/{id}`. `POST /api/rates/undo`, `GET /api/rates/edits`. `POST /api/rates/bulk` answers 202 `approval_required` for a person who cannot approve when the setting `require_approval_bulk_edit` is 1. `GET/PUT /api/reservations/{id}/schedule` (`{ schedule: [{ due_date, amount, label }] }`). `GET /api/reservations/{id}/terms` (current terms, text, change log); `POST /api/reservations/{id}/terms` (permission `folio.reverse`; `{ reason, cancel_free_hours, cancel_fee_kind, cancel_fee_value, noshow_fee_kind, noshow_fee_value, deposit_bp, deposit_due_hours }`, only the fields sent change).

### Preferences, connecting rooms, companions

`POST /api/public/book`: `prefs: ["quiet", ...]` (only tags returned in `preference_options` of the availability answer), `family: true` with exactly two rooms (409 `no_connecting` when no connected pair is free; `can_connect` in the availability answer says whether any connections exist). `POST /api/public/precheckin`: `companions: [{ name, relation, age, nationality, id_number }]` (max 8) with `companions_ok: true`. `GET /api/public/precheckin` returns the companions already recorded (no ID numbers). The guest register CSV gains `companion_of, relation, age, nationality_assumed`.

### Groups, part 2

`PATCH /api/groups/{id}` `{ status: tentative | quoted | definite }` (definite only from quoted), `{ contract_terms }`. `PUT /api/groups/{id}/deposits` `{ schedule: [{ due_date, amount, label }], remind_days, auto_release_unpaid, release_grace_days }`. `PUT /api/groups/{id}/attrition` `{ attrition_bp | null, attrition_charge_bp }`; `POST /api/groups/{id}/attrition/post` (permission `folio.reverse`, once). `PUT /api/groups/{id}/routes` `{ routes: [{ dept, to_master }] }`. `POST /api/groups/{id}/rooming-list` `{ csv | xlsx_base64, dry_run, update }` (update = match guests by name and dates and edit them). `GET /api/groups/{id}` adds `deposits`, `attrition`, `routes`, `group.stage`.

### Channex adapter

Never run against Channex. Staff routes (permission `channels`): `GET/PUT /api/channex` (property id, on/off, room type and rate plan mapping, health), `GET /api/channex/remote` (Channex's room types and rate plans), `POST /api/channex/sync` (`{ resend_all? }`: check bookings, push changes now). `POST /api/webhooks/channex` is a signal only (headers `x-hmac-timestamp`, `x-hmac-signature-256` over `{timestamp}.{raw body}`, secret in `CHANNEX_WEBHOOK_SECRET`); the booking is read and acknowledged through the Channex API. Environment: `CHANNEX_API_KEY`, `CHANNEX_BASE_URL` (default `https://staging.channex.io/api/v1`).

### Metasearch feed

`GET /api/feed/metasearch?token=<feed token>&format=json|xml&from=YYYY-MM-DD&days=1..365` (default 90 days, no session needed, wrong or missing token = 404). Fields: `notice`, `generated_at`, `hotel`, `currency`, `price_unit` (minor units per room per night, before promotions), `room_types[]` with `nights[]`: `date, price, available, min_los, max_los, closed_to_arrival, closed_to_departure, stop_sell`. Staff routes: `GET/POST/DELETE /api/metasearch(/token)` (permission `channels`). Not a Google Hotel Ads format; never loaded by Google.

### Outbound channel feed

When `channel_webhook_url` and `channel_inbound_secret` are set, changes are POSTed as `{ id, kind, created_at, data }` with header `x-signature` = hex HMAC-SHA256 of the body (secret = `channel_inbound_secret`); a non-2xx answer is retried up to five times. Kinds: `availability` (`data.room_types[].nights[] = { date, available }`) and **`rates`**, a full snapshot of the next 365 days, queued whenever a rate rule, restriction, bulk edit, length-of-stay tier or room type changes and at each night audit (a newer snapshot replaces a still-queued one): `data = { from, to, currency, room_types: [{ room_type_id, room_type, included_adults, included_children, extra_adult_rate, extra_child_rate, nights: [{ date, rate, available, min_los, max_los, cta, ctd, stop_sell }] }] }`. Amounts are integer minor units. Inbound bookings use `POST /api/webhooks/channel` (signed the same way). This is a neutral feed for a channel-manager bridge you or an aggregator write; no provider-specific adapter is included.

`check-in` body: `{ room_id, guest?: { id_type, id_number, passport_no, nationality, date_of_birth, address, visa_no, purpose_of_visit, signature, phone, email }, deposit?: { method, amount } }`. ID, deposit and room are recorded in one transaction. With the setting `require_id_at_checkin` it answers 409 `id_required` until an ID number or passport is on file. `check-out` body: `{ payment?: { method } }` takes the open balance and checks out in one transaction. `checkin-prep` lists rooms (ready or why not), the suggested room, ID fields (masked), deposit due and policy text; `checkout-prep` lists blockers (`balance_due`, `refund_due`) and warnings (`early_departure`, `late_departure`).

Booking the last room twice returns HTTP 409 with `"code":"no_availability"`.
