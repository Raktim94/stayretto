# Security policy

Report vulnerabilities privately to **mail@raktimranjit.com** with steps to reproduce. Please do not open a public issue. Expect an acknowledgement within 5 working days. This is early software maintained by a small team; there is no bug bounty.

Supported: the latest 0.x release only.

## What is in place

Passwords use scrypt; optional TOTP two-factor sign-in; sessions are HttpOnly, SameSite=Strict cookies (set `COOKIE_SECURE=1` behind HTTPS); state-changing requests need an `x-hotel-csrf: 1` header; login throttling; strict Content-Security-Policy; webhooks verified with HMAC-SHA256 in constant time; parameterised SQL throughout; the UI builds DOM without `innerHTML`; CSV exports neutralise spreadsheet formulas; card numbers are never collected or stored. The server binds to 127.0.0.1 by default: put a TLS reverse proxy in front if you expose it.

## What is not

No independent audit or penetration test has been done. Read [docs/SECURITY-REVIEW.md](docs/SECURITY-REVIEW.md) for the maintainers' own review and its limits.
