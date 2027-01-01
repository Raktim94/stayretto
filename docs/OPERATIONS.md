# Operations guide

## Requirements

Node.js 22.13+ (Node 24 recommended) on any machine that can stay on: a small PC, mini-server or cloud VM. One process, one database file.

## Install and first start

```bash
git clone https://github.com/Raktim94/nodedr-hotel.git && cd nodedr-hotel
ADMIN_PASSWORD='a-long-password' npm run init     # empty hotel, owner account only
npm start                                          # http://127.0.0.1:1996
```

Verified: this path, on Node 22, from a clean copy. Use `npm run demo` for sample data.

First steps in the UI, in order: **Setup > Hotel & tax** (name, address, your tax ID, home state, currency, tax rules), **Rooms & rates**, **Restaurant menu**, **Users & security** (create staff accounts, turn on two-factor sign-in for yourself). Create staff with the screen or `NEW_USER_PASSWORD='...' node src/cli.js user <username> <role> "<Full name>"`.

## Lay out your hotel (floors and rooms)

Setup > **Floor plan** is where the owner or manager draws the hotel. Nothing is hard-coded: you choose the floors, the rooms and where they sit.

1. **Room types first** (names, rates, how many sleep, a colour). Add as many as you sell.
2. **Quick start for a new hotel:** "Number of floors", "Rooms on each floor", a room type and a numbering style (101, 102 ... 201, 202 or one running list). The whole hotel appears and you can change anything afterwards.
3. **Or build by hand:** add a floor (its grid size is squares across and down), click an empty square (+) to add a room or a space, or use "Add many rooms at once" for a run such as 201 to 212. Spaces (corridor, stairs, lift, lobby, reception, restaurant, entrance, toilets, storage) are drawn on the plan but are not rooms and are never sold.
4. **Move things:** drag a room onto an empty square, or select it and press the arrow keys, or type its column and row. A room can span several squares (a suite). Change its number, type, floor or notes in the side panel.
5. **Remove a room:** a room that was never used is deleted; a room with any history (bookings, cleaning, maintenance, moves, found items) is taken out of the hotel and listed under "Removed rooms", where it can be restored. Its past stays correct on old bills and reports.
6. **See it live:** Rooms > **Floor map** shows each floor coloured by vacant, occupied, needs cleaning and out of order. Click a room for who is in it and the housekeeping actions.

The system protects the books while you edit. It refuses a change that would leave any night with more bookings than rooms of that type, refuses to remove or retype a room while a guest is in it, and never lets two rooms or spaces overlap or leave the floor's grid. Rooms that existed before floor plans were added are placed automatically, one floor per floor label, on the first start of this version.

## Configuration

See `.env.example`. The server listens on `127.0.0.1` by default. To let other front-desk computers connect, put a TLS reverse proxy (Caddy, nginx) in front and set `COOKIE_SECURE=1`; do not expose the plain HTTP port to the internet. Set the **public address** in Setup > Channels > Online booking so confirmation messages carry working links.

## Backups (do this before anything else)

- **Automatic:** set `BACKUP_DIR` (default in the Docker file is `/data/backups`). A snapshot is written at start-up and then every `BACKUP_INTERVAL_HOURS` (24); the newest `BACKUP_KEEP` (14) are kept. The directory is created private (0700) and files are 0600. Every snapshot is integrity-checked, then **restored into a scratch copy and compared** (row counts and money totals) before it counts as good; a failed check deletes it, writes an audit entry and puts a red alert on the owner's dashboard. The dashboard also warns when no good backup has completed in about 1.5 intervals.
- **Encryption:** set `BACKUP_PASSPHRASE` (12+ characters, held by the owner, never stored in the database). Files become `hotel-<time>.db.enc` (AES-256-GCM, key from scrypt, tamper-evident) and the owner download (`GET /api/backup`) is encrypted too. **Lose the passphrase and the backups cannot be opened.** `verify` and `restore` read the same variable.
- **On demand:** `npm run backup`, or Setup > Data and backups (owner), or `GET /api/backup` to download (streamed from a private temporary file, removed afterwards).
- **Off the machine:** set `BACKUP_S3_ENDPOINT`, `BACKUP_S3_BUCKET`, `BACKUP_S3_ACCESS_KEY`, `BACKUP_S3_SECRET_KEY` (optional `BACKUP_S3_REGION`, `BACKUP_S3_PREFIX`) to upload each backup to S3, Cloudflare R2, Backblaze B2, MinIO or Wasabi. Use a key that can only write to that bucket. Or set `BACKUP_AFTER_COMMAND` to a program that is run with the backup file path as its only argument (rclone, scp, sftp). A failed copy raises a dashboard alert. SFTP is only supported through that command.
- **Check a backup:** `node src/cli.js verify <file>`.
- **Restore:** stop the server, then `DB_PATH=./data/hotel.db node src/cli.js restore <backup-file> --yes`. The old database is kept next to it as `.before-restore-<time>`. **Test a restore on a spare machine at least once.**

## Updating

Back up, stop the server, `git pull`, start. On start-up the database is upgraded in place by numbered migrations (each in a transaction; a failure rolls back and stops the server). Read the changelog first, and never skip the backup.

## Running as a service

- **Linux:** `deploy/nodedr-hotel.service` is a systemd unit (not yet tested on a real server by the maintainers).
- **Windows:** run `node src/server.js` under a service wrapper such as NSSM; not tested.
- **Docker:** `docker-compose.yml` binds to `127.0.0.1:1996` and keeps `/data` in a volume. **Not yet built and run end to end** (no container runtime was available where it was written).

## Routine

Daily: run **night audit** after the restaurant closes. It refuses to run while restaurant orders are open and reports reservations still awaiting arrival and overdue departures. Open and close cashier shifts if you enable "require an open shift" in Setup. Weekly: check that backups exist off the machine.

## Troubleshooting

| Symptom | Cause and fix |
|---------|---------------|
| "No X rooms available on DATE" | Fully booked, out of order, or blocked by a calendar feed. Check Rooms and the calendar sync tab. |
| "Closed to arrival / Minimum stay ..." | A restriction applies. A manager can tick "Override rate restrictions". |
| Cannot check in: dirty room | Mark the room clean or inspected (or complete its cleaning task). |
| Cannot check out: balance due | Record the payment, bill to a company account, or reverse a wrong charge. |
| Night audit refuses | Bill or void the listed restaurant orders. |
| "Open your cashier shift" | Setup requires a shift for cash payments; open one on the front desk page. |
| Locked out after failed passwords | Five failures lock that username, 20 lock that client address, for 15 minutes. Behind a reverse proxy set `TRUST_PROXY` (for example `loopback`) so each visitor has their own address. |
| Lost two-factor device | Another owner can reset your password; or stop the server and clear `totp_enabled` for your user with the `sqlite3` shell. |
| Forgot the only owner password | On the server, run `NEW_USER_PASSWORD='a-long-password' node src/cli.js user rescue owner "Rescue owner"` (with the same `DB_PATH`), sign in as `rescue`, then reset the old account's password in Setup > Users and deactivate `rescue`. |
| `Cannot find module 'node:sqlite'` | Node is older than 22.5. Upgrade to 22.13 or newer. |
| Payroll says a pack is not applied | Draft packs need acknowledgement in Staff > Country pack. |

## Health and shutdown

`GET /healthz` returns 200 while the process runs; `GET /readyz` returns 200 only when the database answers (503 otherwise). Neither returns hotel data. On SIGTERM or SIGINT the server stops accepting connections, finishes running requests (up to 10 seconds), closes the database and exits 0.
