# Distribution: calendars, channel managers, online booking, payments

**What this software does not do:** it has no direct connection to Booking.com, Airbnb, Expedia, MakeMyTrip or any other OTA. Those platforms only accept certified connectivity partners. Anything below is either an interim calendar sync or the integration surface a certified partner needs.

## 1. iCal (interim, availability only)

Setup > Channels and messages > Calendar sync.

- **Publish** your availability: each room type gets a private link (`/ical/<secret>.ics`) that lists the fully sold-out nights as busy. Give the link to the other site.
- **Read** another calendar: paste its link; its events block one room of the chosen type. Events that disappear upstream are released. Calendars are re-read every 30 minutes or on "Sync now".
- **Limits, honestly:** iCal carries dates only, no prices or rules, and sites refresh their copy of your feed on their own schedule (reports range from 30 minutes to several hours). Two guests can still book the last room inside that window. Use a channel manager if you sell on OTAs.

## 2. Channel manager link (the real fix)

Pick a channel-manager provider that offers a webhook or API for PMS partners (for example the white-label services listed in the market research). NodeDR Hotel provides:

**Outbound: availability.** Configure the provider's URL and a shared secret. After each night audit, and whenever queued, a JSON message is POSTed:

```json
{ "id": 7, "kind": "availability", "created_at": "...", "data": { "from": "2030-03-04", "to": "2031-03-04",
  "room_types": [ { "room_type_id": 1, "room_type": "Standard", "nights": [ { "date": "2030-03-04", "available": 2 } ] } ] } }
```

Header `x-signature`: hex HMAC-SHA256 of the exact body with the shared secret. Failed posts retry up to five times, then show as failed in the queue.

**Inbound: reservations.** The provider POSTs to `/api/webhooks/channel` with the same signature scheme:

```json
{ "action": "create", "external_ref": "BKG-123", "source": "booking.com", "room_type_id": 1, "guest_name": "A Guest",
  "email": "a@example.test", "check_in": "2030-03-10", "check_out": "2030-03-12", "adults": 2, "rate_per_night": 9000 }
```

`action` is `create`, `modify` or `cancel`. It is idempotent on `external_ref` (a replayed create returns `duplicate`). A create can use dates restricted for staff but never exceeds inventory: it fails with `no_availability`.

**Not built:** rates and restrictions are not pushed outbound yet (only availability), and no specific provider's API is implemented because the provider documentation could not be read from the build environment. A bridge for a given provider is a small adapter around these two endpoints.

## 3. Online booking page

Setting > Online booking: `/book.html` lets guests search, choose a room type and book. No card details are collected: payment is at the hotel. It is rate-limited per address, validates dates and inventory with the same transaction as the front desk, and sends the confirmation message. Embed it by linking to it from your website.

## 4. Pre-check-in

Each confirmation message carries `/checkin.html?t=<token>`: the guest enters registration details and signs on screen, and must tick a consent box. The data lands on the guest profile and the registration card.

## 5. Payments

The software records payments; it never handles card numbers. To collect online, create a payment link in your gateway's dashboard, register it with `POST /api/folios/:id/payment-requests` (`provider`, `amount`, `external_id`, `link`), and point the gateway's webhook at `/api/webhooks/payments`. The webhook is verified with HMAC-SHA256 over the raw body (secret in Settings), checks the amount, and posts the payment once. The signature scheme is generic; confirm that your gateway can sign this way (or put a small relay in front) before relying on it. Provider-specific link creation is not built.

## 6. Guest messages

Messages are stored. With no provider they are marked "manual" and the desk gets a click-to-send link (WhatsApp, email, SMS) with the text filled in. With a provider URL and secret set, queued messages are POSTed (signed) as `{ id, channel, to, template, subject, body, reservation }`. WhatsApp business messaging itself needs an approved provider and templates, which is outside this software.
