# Deployment Guide — www.rightread.net

Same Hetzner box and the same pattern as `uk-property-analyzer` (rightdata.uk):
Docker container behind Caddy, which terminates TLS and gets certificates from
Let's Encrypt automatically.

## Server details
- **Provider:** Hetzner Cloud
- **IP:** `<SERVER_IP>`
- **OS:** Ubuntu 24.04 LTS
- **User:** `root` (password auth — see the security note at the bottom)
- **App directory:** `/opt/rightread`
- **Live URL:** https://www.rightread.net

## Port map on this host

| Port | What |
| --- | --- |
| 80 / 443 | Caddy |
| 3000 | uk-property-analyzer — rightdata.uk |
| 3001 | Caddy listener fronting rightmind + scribe |
| 3010 | rightmind container |
| 3020 | rightscribe |
| 4416 | pot-provider |
| **3003** | **rightread** (on `127.0.0.1` only) |

Verify with `ss -tlnp` before assuming a port is free.

`docker-compose.yml` publishes the port as `127.0.0.1:3003:3000`, so only Caddy
on the same host can reach the app. Keep the `127.0.0.1`: Docker publishes a
bare `3003:3000` on every interface and writes its own firewall rules ahead of
ufw's, which would put the app on the internet as plain HTTP, past Caddy and
its certificate.

## Why HTTPS is mandatory here

Not a hardening step — the app's main features don't exist without it. Chrome
gates all of these on a secure origin and fails **silently** when it isn't one:

- the **share target** (rightread never appears in the Android share sheet)
- **WebAPK install** — "Add to Home screen" only creates a bookmark shortcut,
  which you can spot by the Chrome badge on the icon
- the **service worker**, so no offline reading

This is the same class of problem `uk-property-analyzer` documents under
"Login not working": a `Secure` cookie that only works over HTTPS.

## First-time setup

**1. DNS** — both hostnames must resolve to the box before Caddy can get a
certificate (Let's Encrypt connects to whatever the name resolves to):

```
rightread.net.      A  <SERVER_IP>
www.rightread.net.  A  <SERVER_IP>
```

At Gandi, delete any Web Forwarding on `www` first — it creates a CNAME to
`webredir.vip.gandi.net` that overrides the A record. Leave the MX records
alone.

**2. Caddy** — append the block in this repo's `Caddyfile` to
`/etc/caddy/Caddyfile` (keep the existing `rightdata.uk` block), then:

```bash
systemctl restart caddy
systemctl status caddy --no-pager
```

Caddy requests the certificate on the first request to the new hostname.

**3. Environment** — create `/opt/rightread/.env.prod`:

```bash
AUTH_SECRET="<openssl rand -hex 32>"       # NOT the same as any other app's
AUTH_URL="https://www.rightread.net"
AUTH_TRUST_HOST=true
AUTH_RESEND_KEY="<resend key>"
EMAIL_FROM="rightread <noreply@send.example.com>"   # MUST be a verified domain
DATABASE_URL="file:/app/data/production.db"
RIGHTREAD_ALLOWED_EMAILS="you@example.com,someone@else.com"
OPENROUTER_API_KEY="<openrouter key>"
OPENROUTER_MODEL="openai/gpt-5.6-luna"
OPENROUTER_SUMMARY_MODEL="openai/gpt-5.6-sol"   # optional; blank = OPENROUTER_MODEL
ANTHROPIC_API_KEY=""                            # optional; blank = the reading nudge has no model line
ANTHROPIC_NUDGE_MODEL=""                        # optional; blank = claude-haiku-5-5
TINYFISH_API_KEY=""                             # optional; blank = no fetch fallback
VAPID_PUBLIC_KEY=""                             # optional; blank = no phone notifications
VAPID_PRIVATE_KEY=""                            # secret; pair of the one above
VAPID_SUBJECT=""                                # optional; blank = https://www.rightread.net
```

`EMAIL_FROM` must use a domain **verified at resend.com/domains**, and this
only starts to matter once there is more than one user. On the shared
`onboarding@resend.dev` sender a Resend account is in testing mode and will
deliver *only to the account owner's own address*, rejecting everyone else with
a 403. So the box appears to work perfectly for whoever owns the Resend account
and fails for every other person on the allow list — the one failure the
account owner cannot reproduce.

Verify a **subdomain** (`send.rightread.net`), never the apex. A domain may
carry only one SPF record, and `rightread.net` already has one for Gandi mail;
verifying the apex means hand-merging it, and a mistake there breaks ordinary
email for the domain. A subdomain gets its own SPF and DKIM and leaves the
existing mail setup alone.

`RIGHTREAD_ALLOWED_EMAILS` is the sign-in gate, and it is the one variable that
**must not** be forgotten here: leave it out and it reaches the container as an
empty string, which is read as "deny everyone" — the login page will refuse
every address, including yours, until it is set and the container restarted.
That is the deliberate direction to fail (a blank gate that admitted everyone
would be a silent, production-only hole), but it does mean adding or removing a
person is an edit to this file plus a redeploy. Check it took with:

```bash
docker-compose --env-file .env.prod exec app printenv RIGHTREAD_ALLOWED_EMAILS
```

`OPENROUTER_*` drives page classification and thread summaries. If the key is
absent the app still works — pages classify as `other`, the Summarise button
reports that the summariser is unavailable, and nothing else errors.
`OPENROUTER_SUMMARY_MODEL` lets summaries use a stronger model than the cheap
one classification needs; each summary row records the model that wrote it.

`TINYFISH_API_KEY` turns on the fetch fallback (`src/lib/fetch-fallback/`).
Some sites answer every request from a server with a bot wall, so a save of a
page you were just reading arrives as a failed row. With a key set, a save that
fails **that way and only that way** (HTTP 403/429/503 carrying Cloudflare's
block or challenge markers) is fetched through TinyFish's Fetch API instead,
and a paginated forum thread is followed page by page into one item, at most 40
pages, one request every 1.5 seconds. Things to know before setting it:

- The URL of each blocked page is sent to TinyFish. Nothing else is. Pages that
  fetch normally, 404s and timeouts never go there.
- It is free up to 1,000 pages a day at the time of writing; beyond that the
  API answers 402 and the save simply fails as it would without the key.
- Blank or missing means off, and the app behaves exactly as it did before the
  feature existed. Like every runtime variable it must be in `.env.prod` *and*
  listed under `environment:` in `docker-compose.yml` (it is).
- Each use logs one line,
  `fetch fallback (tinyfish) host=… pages=… outcome=… stop=… links=… first=… total=…`.
  `stop` is why the walk ended: `page_total` (reached the last page), `no_next_link`
  (nothing named a next page), `page_failed:<code>`, `page_mismatch` (the next page came
  back as a different page), `cap`, `size`, `budget`, `repeat`. `links` is the number of
  links received with the first page; `first` and `total` are the page numbers the first
  page reported (`?` when it reported none).

`VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY` turn on phone notifications
(`src/lib/notify/`, Web Push). When someone shares a link into a group, the
group's other members get a system notification on each device where they
switched notifications on in Settings. The person who asked for a thread
summary gets one when it is ready. Each kind has its own switch in Settings.

- Generate the pair once: `docker run --rm rightread_app:latest node scripts/vapid-keys.mjs`
  prints the two lines for `.env.prod`. Nothing is written to disk. The private
  key is a secret; the public key is sent to browsers by design.
- **Do not regenerate the pair** unless the private key has leaked. A new pair
  invalidates every device's subscription, and each device then has to be
  switched off and on again in Settings.
- Blank or missing means off: no request is made, and Settings says
  notifications are not set up. `VAPID_SUBJECT` is the contact push services
  see, an `https:` or `mailto:` URL (default `https://www.rightread.net`).
- The server sends only to the browsers' own push services (Google, Mozilla,
  Microsoft, Apple), over https, with a 10 second timeout. A group-share message
  carries the group name, who shared, the title and the site; a summary message
  carries the item's title and the start of the summary. Both are encrypted for
  that device.
- A device is removed when the push service says its subscription is gone
  (404/410), when the user switches it off, and when they sign out.
- Each batch logs one line, `[notify] type=… recipients=… sent=… failed=… pruned=…`,
  where `type` is `group_share`, `summary_ready` or `reading_nudge`.
  No titles, addresses or endpoints are logged. `sent` means the push service
  accepted the message, not that the phone showed it.
- The reading nudge is checked every five minutes. A run that found something
  due logs `[nudge] due=… sent=… empty=… late=… failed=… off=… errors=…
  teaser_ok=… teaser_fallback=…`: `empty` had nothing unread to mention, `late`
  was more than three hours past its time and was skipped, `failed` reached no
  device, `off` belongs to a user who has switched it off. `teaser_fallback`
  counts nudges sent without the model's line, and `teaser_why=…` (present
  only when there was one) says why, as `code:count` pairs: `no_key`,
  `timeout`, `network`, `http_401` (the status the API answered),
  `stop_max_tokens` or `stop_refusal` (why the model stopped), `empty`,
  `bad_line` (the answer was not the one field asked for),
  `unusable` (an answer that was not a short plain sentence), `slow` (past
  the 20-second limit). The line itself is never logged. The line is asked of
  Anthropic's API with `ANTHROPIC_API_KEY`, once per nudge and never retried;
  the model is `ANTHROPIC_NUDGE_MODEL`. Nothing else in the app uses that key.
- Check after deploy: `docker exec rightread_app_1 sh -c 'echo ${#VAPID_PUBLIC_KEY} ${#VAPID_PRIVATE_KEY}'`
  must print `87 43`.
  The key is never logged.

`AUTH_URL` matters. With it set, `src/app/api/auth/[...nextauth]/route.ts`
stops deriving the host from request headers. That derivation exists only to
make LAN testing work and trusts a client-supplied `Host` — fine on your own
network, not something to leave enabled on a public box.

**4. Deploy** (see below).

## Deploying an update

> **Ask for the SSH password before connecting.** The server uses password
> authentication and SSH hangs silently without it.

```bash
cd /opt/rightread
git pull
docker-compose --env-file .env.prod up -d --build
```

### Known quirk: docker-compose v1 on Ubuntu 24.04

The box has `docker-compose` v1.29.2, which cannot recreate existing containers
against a newer Docker Engine — it fails with `KeyError: 'ContainerConfig'`.
Remove the old container first:

```bash
docker rm -f $(docker ps -aq -f name=rightread) 2>/dev/null || true
docker-compose --env-file .env.prod up -d --build
```

### Before an update goes live

Test and build first, then check the new image in a browser before it replaces
the running one. One of these at a time: each takes most of a gigabyte of memory.

```bash
docker run --rm -v "$PWD":/app -w /app node:24-bookworm-slim sh -c \
  "npm ci && DATABASE_URL=file:/tmp/x.db npx prisma generate && npm test"
docker-compose build
tests/e2e/run.sh
```

`npm test` runs from the source tree because `tests/` is left out of the image.

`tests/e2e/run.sh` runs the built app in a real browser on a closed Docker
network (about a minute; see `tests/e2e/README.md`). `tests/e2e/canary.sh` makes
one real save through TinyFish on a throwaway copy; it is not part of a routine
deploy.

### Rolling back a release that added tables

`start.sh` runs `npx prisma db push` at boot under `set -e`, and `db push`
refuses to drop a table that has rows in it. So rolling back to a commit whose
`schema.prisma` predates a new model is not a plain code rollback: push plans a
`DROP TABLE`, refuses, exits non-zero, the boot dies, and `restart:
unless-stopped` turns that into a crash loop with the site down.

Two consequences worth holding onto:

- **Ship a schema change and the code that uses it as separate deploys.** The
  schema alone is inert — new tables nothing reads — so the second deploy is
  the only one that needs reverting, and reverting it is pure code.
- **If you must roll the schema back**, empty the tables first, from a shell on
  the box, in foreign-key order. For the group models that is:

  ```bash
  docker-compose --env-file .env.prod exec app \
    node -e "const{DatabaseSync}=require('node:sqlite');new DatabaseSync('/app/data/production.db').exec('DROP TABLE IF EXISTS GroupShareDismissal; DROP TABLE IF EXISTS GroupShare; DROP TABLE IF EXISTS GroupInvite; DROP TABLE IF EXISTS MemberOf; DROP TABLE IF EXISTS \"Group\";')"
  ```

  (The image has no `sqlite3` command; Node's built-in SQLite does the same.)

  For the reading-nudge models the statement is `DROP TABLE IF EXISTS
  NudgeEvent; DROP TABLE IF EXISTS NudgeSchedule; DROP TABLE IF EXISTS
  ReadingHour;` (none refers to another).

  Take a backup first (`npm run db:backup`) — this is the one operation here
  that genuinely destroys data.

## Data — nothing is lost unless you delete it

SQLite lives in the named volume `rightread_sqlite_data`, mounted at
`/app/data/production.db`.

Groups are the exception to the merge story below: `scripts/db-merge.mjs` does
not carry them, because a group has no natural key that survives a database
boundary. Merging by name would fuse two unrelated groups and hand each side's
members the other's shelf. The script says so in its output when the source has
any; recreate them by hand on the target.

> **Do not copy uk-property-analyzer's database step.** That project uploads
> local `prisma/dev.db` over the server's copy on every deploy, because its
> local database is the source of truth. rightread is the opposite: you save
> articles *on the server*, from your phone. A file copy in either direction
> silently destroys whichever side it overwrites.

Use `scripts/db-merge.mjs` instead. It inserts rows and never updates or
deletes them, so:

- rows only on the server stay
- rows only in the imported file get added
- where both have the same item, **the server wins** — it is the live side
- running it twice does nothing the second time

Users are matched **by email, not row id**, because signing in on the server
creates a `User` row with a different cuid for the same person. Items are
remapped onto the server's user id; without that they would all be orphaned.

### Seeding the server from your local database

```bash
# 1. Local: back up, then copy the database up
npm run db:backup
node scripts/remote.mjs --put prisma/dev.db /opt/rightread/incoming.db
# On Git Bash prefix with MSYS_NO_PATHCONV=1, or it rewrites the remote
# absolute path into a Windows one before Node ever sees it.

# 2. Server: back up the live database FIRST
docker exec $(docker ps -q -f name=rightread) node scripts/db-backup.mjs

# 3. Server: preview, then apply
docker cp /opt/rightread/incoming.db $(docker ps -q -f name=rightread):/tmp/incoming.db
docker exec $(docker ps -q -f name=rightread) \
  node scripts/db-merge.mjs --from /tmp/incoming.db --to /app/data/production.db --dry-run
docker exec $(docker ps -q -f name=rightread) \
  node scripts/db-merge.mjs --from /tmp/incoming.db --to /app/data/production.db
```

`--dry-run` reports exactly what would be added and writes nothing. Always run
it first.

Both databases must be on the same Prisma schema. Columns the target lacks are
reported and ignored rather than crashing the merge; the whole thing runs in one
transaction and rolls back on any error.

### Routine backups

```bash
docker exec $(docker ps -q -f name=rightread) node scripts/db-backup.mjs
```

Writes a timestamped copy to `/app/data/backups/`, keeping the latest 20. It
uses SQLite's backup API rather than `cp`, so it is safe against a database the
app is actively writing to — copying a live SQLite file can catch a torn page
or miss the `-wal` contents. Worth a cron entry.

To pull a backup down:

```bash
docker cp $(docker ps -q -f name=rightread):/app/data/backups ./server-backups
```

### Does the volume survive a redeploy?

Yes. Named volumes outlive `docker rm` and `docker-compose up --build`; only
`docker volume rm` or `docker-compose down -v` destroy them. The `docker rm -f`
in the v1 workaround above is safe. Back up before deploying anyway — the cost
is a second and the alternative is your reading library.

Count saved items:

```bash
docker exec $(docker ps -q -f name=rightread) \
  node -e "const{DatabaseSync}=require('node:sqlite');console.log(new DatabaseSync('/app/data/production.db').prepare('SELECT count(*) c FROM Item').get())"
```

## After deploying

1. Visit https://www.rightread.net and sign in — confirm the magic-link email
   arrives and its link points at `www.rightread.net`, not localhost.
2. On Android Chrome, menu → it should now offer **Install app**, not just
   "Add to Home screen". Install it.
3. Share a link from any app — rightread should appear in the sheet.
4. Update the browser extension's server address to
   `https://www.rightread.net` and issue a fresh capture token.

If the share sheet still doesn't list it, delete the old home-screen icon
first: a shortcut added over HTTP never becomes a WebAPK.

## Troubleshooting

```bash
docker logs $(docker ps -q -f name=rightread) --tail 100
journalctl -u caddy -n 50 --no-pager
curl -s -o /dev/null -w "%{http_code}" http://localhost:3003
```

## Security note

The server accepts root logins by password over SSH, which is scanned
continuously on a public IP. Worth moving to key-based auth with
`PermitRootLogin prohibit-password`.

Real host details (IP, credentials location) are in `DEPLOYMENT.local.md`,
which is gitignored and stays on your machine.
