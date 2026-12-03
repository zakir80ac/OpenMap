# ADR-086 — Embedded analytics pass Superset's CSRF check on the guest token when cross-site

Status: Accepted · Date: 2026-12-03 · Tracker: REQ-UI-017, REQ-UI-023 · Amends: ADR-012, ADR-080

## Context

With the console opened at `http://127.0.0.1:3000`, every chart in the embedded Analytics dashboards showed
"Unexpected error". Superset logged `CSRFError: 400 Bad Request: The CSRF session token is missing` for each
`POST /api/v1/chart/data`.

The console embeds Superset from `PUBLIC_SUPERSET_URL` (`http://localhost:8088`). `127.0.0.1` and `localhost` are
different sites, so the frame is cross-site. The browser does not send Superset's session cookie (no `SameSite`
attribute, so treated as `Lax`) with the frame's requests. Superset's frontend sends an `X-CSRFToken` header, but Flask-WTF
compares it with the token stored in that session, so finds none and rejects the request. The same happens wherever the
console and Superset sit on two registrable domains, and in browsers that block third-party cookies outright.

T-675 did not catch it, for three reasons:

- it ran only from `PUBLIC_CONSOLE_URL` (`localhost:3000`, the same site as Superset);
- it looked for Ant Design alerts, while Superset 4.1 shows a failed chart query with its own alert element
  (`role="alert"`), so even from the cross-site address the walk passed over five failed charts.

## Decision

1. `deploy/compose/superset/superset_config.py` wraps Flask-WTF's `csrf_protect` hook through `FLASK_APP_MUTATOR`.
   A request that carries the guest-token header (`GUEST_TOKEN_HEADER_NAME`) skips the cookie-bound CSRF check;
   every other request keeps it. Superset fails to start if the hook is not found, rather than serving broken
   dashboards.
2. Why that is safe: a guest request authenticates with the header, not a cookie. A cross-site page cannot add a
   custom header without a CORS preflight, and Superset grants none (`ENABLE_CORS` is off). A request carrying the
   header is not a forged form post, which is the threat the CSRF token defends against. Signed-in Superset users
   (cookie sessions) are still checked on every endpoint.
3. Rejected: adding the chart-data, filter-state and permalink endpoints to `WTF_CSRF_EXEMPT_LIST`, which would drop the
   check for cookie sessions too. Also rejected: `SESSION_COOKIE_SAMESITE="None"` with `Secure`, which needs HTTPS on
   Superset's origin and still fails where third-party cookies are blocked.
4. T-675 walks every dashboard from `PUBLIC_CONSOLE_URL` and, when set, from `PUBLIC_CONSOLE_ALIAS_URL` (the
   cross-site case), each in a fresh browser context, and asserts sign-in returns to the address being walked. It fails
   on any `role="alert"` or Ant Design alert inside a chart card, and on any non-2xx response from
   `/api/v1/chart/data`. `PUBLIC_CONSOLE_ALIAS_URL` is in `deploy/compose/.env.example` (the compose default) so host
   runs walk both addresses. Without the hook the spec fails (five failed charts on the estate dashboard); with it,
   en and ar pass.

## Consequences

- The Analytics screen works from either console address, and on deployments where the console and Superset are on
  different domains.
- Deploy: restart `superset` to load the config; nothing else changes.
- If a Superset upgrade renames Flask-WTF's hook, Superset refuses to start with a message naming this ADR's cause,
  instead of failing silently in the browser.
