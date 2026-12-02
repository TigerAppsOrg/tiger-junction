# Stellic Gateway

An internal service that links a student's Stellic account to TigerJunction and keeps that link signed in, so TigerJunction can read from (and later write to) Stellic on the student's behalf.

The student signs in once with their NetID, password and a Duo push. The password is used for that one sign-in and never stored. The gateway keeps only the resulting cookies, encrypted, and renews them in the background for 11 hours. After that the student signs in again.

```
browser ──► web app (/api/client/stellic/*) ──► stellic-gateway ──► CAS / Duo / Stellic
            signed-in user → netid              service key          stored, renewed
                                                                      session (Postgres)
```

The gateway trusts the netid it is given. The web app's routes are what make that safe: they take the netid from the signed-in user's `@princeton.edu` email, never from the browser. Only the web app's server code should call the gateway.

## Run it locally

Prerequisites: [Bun](https://bun.sh/) and Docker.

```sh
cd apps/stellic-gateway
bun install
cp .env.example .env        # defaults work with the Docker database below
bun run docker:up           # Postgres on localhost:5434
bun run db:migrate          # create the tables
```

Then run **both** processes, each in its own terminal:

```sh
bun run dev                 # HTTP server on http://localhost:3100
bun run worker              # keeps stored sessions signed in
```

Without the worker, sessions run out about an hour after sign-in.

To call it from the web app, add to `apps/web/.env`:

```sh
STELLIC_GATEWAY_URL=http://localhost:3100
STELLIC_GATEWAY_TOKEN=dev-change-me   # the gateway's SERVICE_API_KEY
STELLIC_DEV_NETID=yournetid           # optional, see below
```

`STELLIC_DEV_NETID` lets the web app's `/api/client/stellic` routes act as that netid without a Supabase login. It only works under `npm run dev`; production builds ignore it.

## Environment variables

| Variable           | Meaning                                                                                                                                                |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POSTGRES_URL`     | Postgres connection string. The default matches `docker-compose.yml`.                                                                                  |
| `SERVICE_API_KEY`  | Shared secret. Every request except `/health` and `/docs` must send `Authorization: Bearer <key>`.                                                     |
| `SESSION_SEAL_KEY` | 64 hex characters (`openssl rand -hex 32`). Encrypts stored sessions. Changing it makes every stored session unreadable, so everyone has to reconnect. |
| `HTTP_TIMEOUT_MS`  | Timeout for each request to Stellic, CAS and Duo. Default 30000.                                                                                       |
| `PORT`             | HTTP port. Default 3100.                                                                                                                               |
| `STELLIC_DEBUG`    | Set to `1` to log every request to Stellic, CAS and Duo: method, URL without query, status, and cookie **names** (never values).                       |

## Linking a student

Linking takes two calls, because the student has to approve a Duo push in between:

1. **`POST /connect/start`** with `{ netid, password }`. The gateway signs in to CAS and sends the Duo push. It returns a `connectionToken`, plus the `device` the push went to and a `verificationCode` if Duo wants one entered in the app. Show both to the student.
2. **`POST /connect/finish`** with `{ connectionToken, netid }`, repeated until it stops returning `202`. Each call answers within about 5 s:
   - `202 { status: "pending" }`: the push isn't approved yet. Call again after 1–2 s.
   - `200 { netid, status: "active" }`: linked.
   - `410 push_not_approved`: the push expired or was declined. Start over.

   The gateway waits up to 90 s for the push, so keep polling for longer than that (2 min is a good limit). Otherwise the client gives up before the final answer arrives.

A `connectionToken` is only valid for the netid it was issued to, and only for 5 minutes.

## API

Every route except `/health` and `/docs` needs `Authorization: Bearer <SERVICE_API_KEY>`. While the server is running, http://localhost:3100/docs lists the endpoints.

| Method and path                     | Body                                              | Success                                                                                            |
| ----------------------------------- | ------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `GET /health`                       |                                                   | `200 { status: "ok", timestamp }`                                                                  |
| `POST /connect/start`               | `{ netid, password }`                             | `200 { connectionToken, device, verificationCode, pushNeeded }`                                    |
| `POST /connect/finish`              | `{ connectionToken, netid }`                      | `200 { netid, status: "active" }`, or `202` while pending                                          |
| `GET /connect/:netid/status`        |                                                   | `200 { netid, status, casExpiresAt, stellicExpiresAt, lastRefreshedAt }`, or `404` if never linked |
| `DELETE /connect/:netid`            |                                                   | `200 { netid, status: "disconnected" }`. Deletes the stored session.                               |
| `GET /actions/:netid/courses`       |                                                   | `200 { netid, courses: [{ code, title, units }] }`, the current semester                           |
| `POST /actions/:netid/export`       | see [Exporting a schedule](#exporting-a-schedule) | `200` outcome, or `202 { status: "pending", jobId }` while it runs                                 |
| `GET /actions/:netid/export/:jobId` |                                                   | `200` outcome, or `202` while it runs. Each job answers once, then is gone.                        |

In the status response, `status` is `active`, `needs_reconnect` or `disconnected`. `casExpiresAt` is when the link ends (11 h after sign-in), and `stellicExpiresAt` is when the gateway next renews the session.

### Errors

| Status | Body `error`             | Meaning                                                    | What the caller should do                         |
| ------ | ------------------------ | ---------------------------------------------------------- | ------------------------------------------------- |
| 400    |                          | Missing fields                                             | Fix the request                                   |
| 401    | `unauthorized`           | Wrong or missing service key                               | Check `STELLIC_GATEWAY_TOKEN`                     |
| 404    |                          | Unknown netid, or unknown/expired `connectionToken`        | Link the student first, or start over             |
| 409    | `needs_reconnect`        | The link has ended: past 11 h, or CAS refused to renew it  | Ask the student to sign in again                  |
| 409    | `export_in_progress`     | This student already has an export running                 | Wait for it, then export again                    |
| 410    | `push_not_approved`      | The Duo push expired or was declined                       | Start over; `detail` is a message for the student |
| 502    | `stellic_login_failed`   | CAS, Duo or Stellic rejected a step, e.g. a wrong password | Show `detail`; it says what failed                |
| 502    | `stellic_unreachable`    | Network error or timeout talking to Stellic, CAS or Duo    | Try again later                                   |
| 502    | `stellic_request_failed` | Stellic answered but did not do what was asked             | Show `detail`                                     |

### Web app routes

The web app wraps the gateway for the browser, with the netid taken from the signed-in user:

| Web route                                                    | Calls                                                                                                  |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `GET /api/client/stellic`                                    | `GET /connect/:netid/status`. A never-linked user gets `{ status: "not_connected" }` instead of a 404. |
| `DELETE /api/client/stellic`                                 | `DELETE /connect/:netid`                                                                               |
| `POST /api/client/stellic/start` with `{ password }`         | `POST /connect/start`                                                                                  |
| `POST /api/client/stellic/finish` with `{ connectionToken }` | `POST /connect/finish`                                                                                 |
| `POST /api/client/stellic/export`                            | `POST /actions/:netid/export`. A never-linked or lapsed link becomes `401 { needsLogin: true }`.       |
| `GET /api/client/stellic/export/:jobId`                      | `GET /actions/:netid/export/:jobId`                                                                    |

Statuses and bodies pass through unchanged. The web routes add three of their own: `401` when nobody is signed in, `403` when the signed-in email isn't `netid@princeton.edu`, and `504` when the gateway takes longer than 8 s.

## Exporting a schedule

`POST /actions/:netid/export` adds a TigerJunction schedule, with each course's chosen sections, to the student's Stellic plan for one term.

```jsonc
{
  "term": 1274, // Princeton term code: 1274 = Spring 2027
  "courses": [
    {
      "code": "COS435/ECE433", // cross-listings are tried in order
      "sections": [
        {
          "name": "L01",
          "meetings": [
            { "days": ["monday", "wednesday"], "start": 895, "end": 975 },
          ],
        },
        {
          "name": "P03",
          "meetings": [{ "days": ["friday"], "start": 800, "end": 850 }],
        },
      ],
    },
  ],
  "decisions": { "COS 435|ORF 245": "replace" }, // answers to conflicts
  "prereqDecisions": { "EGR 153": "add" }, // answers to "add anyway?"
  "only": ["EGR 153"], // write only these (the prerequisite follow-up)
}
```

Times are minutes after midnight. An export is a few dozen requests to Stellic, longer than the web app may wait, so it runs in the background like the Duo wait: the call answers within about 5 s with the outcome, or `202 { status: "pending", jobId }` to poll at `GET /actions/:netid/export/:jobId`.

The outcome is one of:

- **`{ needsDecision: true, conflicts }`**: some sections overlap a course already in that Stellic term, e.g. `{ id: "COS 435|ORF 245", junctionCode: "COS 435", existingCode: "ORF 245", when: "Mon/Wed 2:55–4:15 PM" }`. **Nothing has been written.** Ask the student, then resend with `decisions[id]` = `"replace"` (use the TigerJunction schedule) or `"skip"` (keep the Stellic course and leave the TigerJunction one out).
- **`{ needsDecision: false, added, skipped, failed, replaced, keptExisting, sectionNotes, prereqWarnings, prereqQuestions, prereqDeclined, sessionExpired }`**: done. If `prereqQuestions` is not empty, Stellic refused those courses for unmet prerequisites and nothing was written for them: ask "add anyway?" and resend the same schedule with `prereqDecisions` and `only`.

Rules the export keeps:

- A course that replaces another is **added first**; the other is removed only once Stellic has the new one. Courses the student is registered for are never removed.
- Unmet prerequisites are only overridden (`force=true`, as Stellic's own "add anyway" does) after the student says so.
- Sections: Stellic sets the most specific section and fills in its parent, so only precepts/labs are sent when their lecture is implied.
- **No write is ever resent.** A lapse found while reading the plan renews the session and starts over; once a write has been sent, a lapse returns what was done with `sessionExpired: true` instead.

The Stellic requests behind it (captured on Spring 2027, Nov 2026) are in `src/stellic/planner.ts`; the logic is in `src/stellic/export.ts`.

## How sessions stay signed in

There are three time limits:

- **Each Stellic session lasts 1 hour.** Princeton's login server sets that deadline (`SessionNotOnOrAfter` in the SAML response), and Stellic's "Extend Session" button can't move it.
- **CAS renews for 12 hours.** A new Stellic session can be fetched through CAS without the password or Duo, until 12 h after the password sign-in. After that CAS wants the password again.
- **The gateway stops at 11 hours,** an hour before CAS does, as a safety margin.

The worker runs every 60 s and does two things:

1. Connections past their 11 h limit become `needs_reconnect`, and their stored session is deleted.
2. Any other session within 5 minutes of its deadline is replaced with a new one from CAS, which carries a new 1 h deadline. That works out to a renewal about every 55 minutes.

A renewal that fails with a network error or an unexpected answer is retried on the next tick. After 3 failures in a row the worker backs off and retries after 5, 10, 20 and 30 minutes, once each. If the retry after the 30-minute wait fails too (the 7th failure in a row, about 67 minutes after the first), the connection becomes `needs_reconnect` and its stored session is deleted. A success at any point clears the count. A session that lapses during a backoff is still renewed through CAS, and reads renew a lapsed session themselves. The worker logs each failure with its count and the next retry time.

A renewal takes a few seconds. If the student signs in again or disconnects while one runs, its result is thrown away: it never overwrites the newer session or marks it `needs_reconnect`, and its failures don't count toward the new sign-in's backoff.

So any connection marked `active` holds a working session. If a request still finds one lapsed (for example after the worker was down), `currentCourses` renews it once and retries.

## Adding a Stellic action

Read actions follow `currentCourses`:

1. Add the Stellic request as a method on `StellicSession` (`src/stellic/session.ts`). Use `parseStellicJson()` on the response.
2. Add a method to `ConnectionService` (`src/service.ts`) that loads the connection with `loadActive()` and runs the request inside `markIfLapsed()`, so a dead session is marked `needs_reconnect`.
3. Add a route in `src/routes/actions.ts`, and map errors with `handleStellicError()`.

**Writes:** don't copy `currentCourses`' retry. It renews and resends on any `StellicLoginError`, and an unexpected response to a write that Stellic actually applied raises the same error, so a retry can apply the write twice. Decide per write whether resending is safe. The export (`startExport`) only retries before its first write is sent, and add Stellic requests to `StellicPlanner` (`src/stellic/planner.ts`).

Never log or return a stored session. Besides Stellic's cookies, it holds the student's CAS sign-in cookie, which works for any Princeton CAS service until CAS's 12 h run out.

## Testing

```sh
bun run test                # unit tests, no network or database
bun run lint                # prettier + eslint
bun run format              # fix formatting
```

`src/scripts/manual-login.ts` runs the real flow against your own Stellic account: sign-in, Duo push, a course read, then a CAS renewal (as the worker does) and another course read. It needs no server or database.

```sh
bun src/scripts/manual-login.ts <netid>
```

To exercise the server itself, use `curl`. Read the password with `read -s` so it isn't echoed or saved in your shell history:

```sh
KEY=dev-change-me; NETID=yournetid
read -s PW
jq -n --arg n "$NETID" --arg p "$PW" '{netid: $n, password: $p}' |
  curl -s localhost:3100/connect/start -H "Authorization: Bearer $KEY" \
       -H 'content-type: application/json' -d @-
unset PW
# approve the push, then repeat until it stops answering 202:
curl -s localhost:3100/connect/finish -H "Authorization: Bearer $KEY" \
     -H 'content-type: application/json' \
     -d "{\"connectionToken\": \"<token>\", \"netid\": \"$NETID\"}"
curl -s localhost:3100/actions/$NETID/courses -H "Authorization: Bearer $KEY"
```

## Production

The gateway runs on the `junction-engine` EC2 host (`52.45.218.243`), next to the engine and ask-gateway. Merging a change under `apps/stellic-gateway/` to `main` deploys it: `.github/workflows/stellic-gateway-cd.yml` runs the tests, copies the app to `/opt/stellic-gateway/`, runs `bun install` and `bun run db:migrate`, reinstalls the two service units and restarts them. A deploy cancels logins that are waiting on a Duo push.

| Piece       | Where                                                                                                                       |
| ----------- | --------------------------------------------------------------------------------------------------------------------------- |
| Server      | `stellic-gateway.service`, listening on `127.0.0.1:3100`                                                                    |
| Worker      | `stellic-gateway-worker.service`                                                                                            |
| Config      | `/opt/stellic-gateway/.env` (mode 600; deploys never touch it)                                                              |
| Database    | The host's Postgres 16: database and role `stellic_gateway`. Other roles cannot connect to it.                              |
| Bun         | `/opt/stellic-bun/bin/bun`, pinned to 1.4.5. The engine's Bun on this host is older and cannot read this app's `bun.lock`.  |
| Public URL  | `https://52.45.218.243/stellic/` (nginx, `deploy/nginx-stellic-gateway.conf`). Only `/health`, `/connect/` and `/actions/`. |
| Certificate | Let's Encrypt, for the IP address. `stellic-gateway-cert.timer` renews it with [lego](https://go-acme.github.io/lego/).     |
| Logs        | `journalctl -u stellic-gateway -u stellic-gateway-worker`                                                                   |
| Monitoring  | `.github/workflows/uptime.yml` probes `/stellic/health` and fails if the certificate has under 2 days left.                 |

**HTTPS only.** `/connect/start` carries a student's password, so the gateway is not served on port 80 or through `junction-engine.tigerapps.org`: Cloudflare reaches this host over plain HTTP. Keep it that way.

**The certificate lasts 6 days.** Let's Encrypt only issues IP-address certificates that short. The timer checks every 6 hours and renews with about 3 days left. If the uptime check reports the certificate, run `sudo systemctl start stellic-gateway-cert` on the host and read `journalctl -u stellic-gateway-cert`. A DNS name that points straight at the host (not proxied by Cloudflare) would allow an ordinary 90-day certificate; change `--domains`, `--profile` and the nginx file to switch.

The web app reaches the gateway through `STELLIC_GATEWAY_URL` (`https://52.45.218.243/stellic`) and `STELLIC_GATEWAY_TOKEN` (the `SERVICE_API_KEY` in `.env`). Both are GitHub Actions secrets that `apps/web/sst.config.ts` puts on the site's server function at deploy time. To rotate the key, change it in `.env`, restart `stellic-gateway`, update the `STELLIC_GATEWAY_TOKEN` secret and redeploy the web app.

### Setting up a host from scratch

```sh
# Bun for the gateway (check the download against SHASUMS256.txt)
sudo install -D -m 755 bun /opt/stellic-bun/bin/bun

# Database (as the postgres superuser)
CREATE ROLE stellic_gateway LOGIN PASSWORD '...';
CREATE DATABASE stellic_gateway OWNER stellic_gateway;
REVOKE ALL ON DATABASE stellic_gateway FROM PUBLIC;

# /opt/stellic-gateway/.env, mode 600, owned by ec2-user
POSTGRES_URL=postgres://stellic_gateway:...@127.0.0.1:5432/stellic_gateway
SERVICE_API_KEY=...        # openssl rand -hex 32
SESSION_SEAL_KEY=...       # openssl rand -hex 32
HTTP_TIMEOUT_MS=30000
PORT=3100

# Services, certificate and nginx, from deploy/
sudo install -m 644 deploy/*.service deploy/*.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now stellic-gateway stellic-gateway-worker
sudo systemctl start stellic-gateway-cert        # first certificate
sudo systemctl enable --now stellic-gateway-cert.timer
sudo install -m 644 deploy/nginx-stellic-gateway.conf /etc/nginx/conf.d/stellic-gateway.conf
sudo nginx -t && sudo systemctl reload nginx
```

The certificate step needs nginx's port-80 server to serve `/.well-known/acme-challenge/` from `/var/www/acme` (it does, in `junction-engine.conf`), and `lego` in `/usr/local/bin`.

## Limits

- **Run one server instance.** Logins waiting on a Duo push are kept in memory, so `/connect/finish` must reach the same process that handled `/connect/start`. The worker can run separately.
- **Restarting the server** cancels any logins waiting on a push; the student starts over. Stored sessions are unaffected.
- **`/connect/start` makes about six requests in a row** to CAS and Duo. If CAS is slow, the web app's 8 s timeout can fire after the push was already sent; the student then has to start over.
- **`/docs` is public on the gateway's own port.** It only lists endpoints and can't call them without the key. In production nginx does not proxy it.
