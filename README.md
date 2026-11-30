# FCS CRM

Lead management for an event catering and chef-booking business: import Meta lead-form exports, assign leads, call and follow up, move enquiries through sales stages, and report on performance.
**Stack:** Next.js 16 (App Router, Cache Components) · React 19 · TypeScript · Tailwind CSS 4 · Supabase (Auth, Postgres with Row Level Security, pg_cron, Storage, Realtime) · SheetJS · Vitest · Playwright.

Business defaults: Asia/Kolkata time, dates as `DD MMM YYYY`, INR, India as the default phone country, at most 1,000 rows per import, invite-only staff who sign in with a username and password (nothing is emailed).

## Setup (development against the staging project)

Requirements: Node 22+, pnpm 11.

1. Install dependencies.
   ```bash
   pnpm install
   ```
2. Create `.env` with the tooling variables. These are used only by the scripts, never by the app. `.env.example` lists every variable, including the app ones that `pnpm env:pull` writes for you.
   ```bash
   ACCESS_TOKEN=sbp_…                         # Supabase personal access token
   SUPABASE_PROJECT_REF=ijletxnxnsepuxemjtlk   # live project
   SUPABASE_STAGING_PROJECT_REF=…               # staging project (demo data and tests)
   ```
3. Prepare staging.
   ```bash
   pnpm db:inspect --target staging     # read-only: what's already in the database
   pnpm db:migrate --target staging     # applies supabase/migrations in order and records them
   pnpm env:pull --target staging       # writes .env.local (URL, publishable key, secret key)
   pnpm auth:config --target staging --site-url http://localhost:3000
   pnpm seed:demo                        # demo staff and leads; refuses to run against live
   ```
4. Start the app with `pnpm dev`, then open http://localhost:3000. Demo sign-ins are in `.env.demo.local`.

## Going live

The live project only ever receives the migrations and real staff. Demo data never touches it.

```bash
pnpm db:inspect --target live                               # check before changing anything
pnpm db:migrate --target live
pnpm auth:config --target live --site-url https://crm.your-domain.com
pnpm env:pull --target live                                         # writes .env.production.local
pnpm bootstrap:admin --target live --username owner --name "Owner Name" [--password "…"]
pnpm build && pnpm start
```

`bootstrap:admin` creates the first admin and prints the username and password once. After that, the admin adds everyone else from **Team → Add member** (name, username, role, password) and sends them the details, for example on WhatsApp. Forgotten passwords are reset from **Team → Reset password**. Everyone can change their own password from the account menu. If no admin can sign in, run `pnpm staff:password --target live --user <username or email> [--username new-name] [--password …]`.

**Current deployment:** https://fcs-crm-sales.vercel.app. This is the Vercel project `fcs-crm-sales` in the `fcs25` team. `vercel.json` sets the Next.js preset and runs functions in Mumbai (`bom1`), next to the Supabase project in `ap-south-1`. To redeploy, run `npx vercel deploy --prod`. `.vercelignore` keeps every `.env*` file out of the upload.

If you deploy to a host such as Vercel, set these variables in its dashboard instead of using `.env.production.local`:

| Variable | Where it's used |
|---|---|
| `NEXT_PUBLIC_SUPABASE_URL` | Browser and server |
| `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | Browser and server. Safe to expose because RLS protects all data. |
| `SUPABASE_SECRET_KEY` | **Server only.** Used for username sign-in, creating staff logins, password resets, bans, and storing original import files. |
| `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY` | Recommended when running more than one instance |

Never deploy `ACCESS_TOKEN`. It is an account-level token used only by the scripts in `scripts/`.

## Google Sheet sync

New rows in the Meta leads Google Sheet are imported automatically, from **every tab** (or only the ticked ones), through the same cleaning and duplicate checks as a manual import. Admins and managers set it up under **Imports → Google Sheet sync**: paste the link, load the tabs, choose how often (5, 10, 15, 30 or 60 minutes), and save. The top bar shows **Synced 3 min ago** to everyone, and each run that finds new rows appears under **Imports**, named after its tab.

A sheet can also be imported once, by hand: **New import → Or import from a Google Sheet link** fetches every tab and continues like an uploaded file.

- **Access.** The sheet is shared as *Anyone with the link → Viewer*. The CRM reads the tab list from the sheet's HTML view and each tab's CSV export, and can never change the sheet. Anyone who has the link can read the sheet, so don't post it anywhere.
- **Tabs.** With "every tab" on, tabs added to the sheet later are picked up on the next run and renamed tabs keep their progress. Each tab keeps its own progress and status; a tab with no phone column is reported on that tab and the others carry on.
- **Schedule.** Supabase `pg_cron` + `pg_net` check every 5 minutes and call `POST /api/sync/sheet` with a secret only when the chosen interval has passed. Both are free. Vercel Cron isn't used because the Hobby plan only runs it daily. The secret is kept in Supabase Vault, and only its hash is stored in `public.sheet_sync`. No env vars are needed.
- **Efficiency.**
  - An unchanged tab costs one download and one row update.
  - Normally only rows added since the last run are read.
  - If someone edits rows that were already synced, those rows are rechecked with index lookups.
  - Each tab handles at most 2,000 new rows per run, and a backlog continues on the next run.
- **Duplicates.**
  - A lead already in the CRM, including one imported from a file or another tab, is skipped.
  - A possible duplicate (same phone and same event) is skipped and listed in the import report.
  - A repeat customer (same phone, different event) is imported.
- **Failures.** A failed run changes no data, and the chip turns red. After 3 failed runs in a row, admins get a notification.

The schedule is installed once per database:

```bash
pnpm db:migrate --target live
pnpm sync:setup --target live --sheet "<sheet link>" --actor <admin username>   # installs the schedule (disabled)
pnpm sync:sheet --target live                  # dry run per tab: counts only, changes nothing
pnpm sync:setup --target live --enable         # or turn it on in the app
```

## BDE pipeline (four desks)

Leads can run through four desks, each staffed by its own salespeople (separate logins):

| Desk | Does | Hands on when | KPI |
|---|---|---|---|
| BDE 1 · Lead desk | Calls every new lead | Interested → **push to BDE 2** (needs a connected call and a note) | 100% attended; first call within the target minutes |
| BDE 2 · Qualification | Works interested leads | Qualified → **push to BDE 3** (needs event type, date, location, guests, service and budget) | 70% qualified |
| BDE 3 · Closing | Quotes, follows up, collects the advance | **Confirm booking**, refused until an advance is recorded → BDE 4 | 40% of qualified leads booked |
| BDE 4 · Operations | Acknowledges the handover, assigns the chef, completes the event | — | 100% handed over |

- **Setup.** An admin puts each salesperson on a desk and switches the pipeline on under **Team → BDE pipeline**. It can't be switched on while a desk is empty. Off (the default) means everything works as before; switching it off again changes no data.
- **Ownership.** Each handoff gives the lead to the next person on that desk in turn, so the owner is always whoever is working it now (salespeople see only their own leads). Pending follow-ups move with it. Managers can move a lead to any desk and choose the person.
- **Stages.** Each desk can only set its own stages: BDE 1 New / Contact Attempted / Contacted, BDE 2 Interested, BDE 3 Qualified / Quote Sent / Negotiation / Advance Pending. A lead can be marked Lost or Unqualified at any desk, and the desk is recorded. Booked stays Booked through operations; a cancelled booking is marked Lost ("Booking cancelled") with any refund in the ledger.
- **Payments** are an append-only ledger (advance, balance, refund). Gross booked, advance and balance collected, outstanding, and realized (events completed) are reported separately.
- **Service** (Chef on Demand / Catering) is filled in from the sheet tab or form name on import and can be edited on the lead.
- **Targets** (`/targets`, admins and managers): the monthly plan (leads/day, working days, rates, ticket sizes, mix), month to date against target and pace, the 100-point desk scorecard (25 / 25 / 30 / 20), revenue, per-person numbers, loss reasons, and the daily report for any day. Desk staff see their own desk's numbers on their dashboard.

Rollout: run `pnpm db:migrate` on the database **before** deploying the app (the migration is additive and works with the current app), deploy, then assign desks and switch it on.

## AI calling (BDE 1)

A BDE 1 person switches **AI calling** on from their home page, and the voice agent calls their own new leads (New or Contact Attempted, still with BDE 1), newest first, a few at a time. Each call's outcome, summary, transcript and recording land on the lead, with **The AI heard** suggestions (event date, guests, location, service, menu, budget) behind a **Review & apply** button. Nothing moves to BDE 2 by itself: the person reads the call and pushes the lead. A connected AI call counts for the "connected call before BDE 2" check.

- **Where it runs.** The voice backend (`agents-code/voice-backend`: Plivo for the phone line, Sarvam for speech and the AI model) runs on the VPS behind `https://voice-api.fcs-sales.tech`. This app only places calls and receives the results, so Vercel does very little work. The backend handled 300 calls at once on 2 CPU / 4 GB in its stress test. The real limits are the Plivo and Sarvam plans. **Each call minute costs Plivo plus Sarvam money**, even though the VPS is prepaid.
- **Flow.**
  - `pg_cron` calls `POST /api/voice/dispatch` every minute, but only while someone has AI calling on.
  - `ai_dispatch_claim()` picks leads within the caps, and the app places each call with `POST /v1/calls`. The request carries a `crm` link (the attempt id and a per-call token).
  - The backend reports back, signed with HMAC, to `/api/voice/provider-voice-ai-event` (answered, no answer, recording ready) and `/api/voice/provider-ai-agent-result` (outcome, summary, answers, transcript). A finished call starts the next one straight away.
- **Rules.**
  - Admins set calls at once in total and per person, tries per lead (when nobody picks up) and minutes between tries under **Settings → AI calling**. They can also switch anyone's AI calling on or off there.
  - Someone who talked, a wrong number, or "do not call" is never called again by the AI.
  - A callback request adds a follow-up for the owner. The owner gets a notification whenever the AI reaches someone.
  - Call hours are enforced by the voice backend (`CALL_HOURS_*`).
- **Separate from people's own calls.** AI calls are stored in `ai_calls`, not `call_logs`, so the leaderboard, reports and desk KPIs keep counting people's own calls.

Setup, once:

1. **DNS** (Hostinger → `fcs-sales.tech` → Edit DNS): add `A voice-api → 189.72.182.241` and `A voice → 189.72.182.241` (TTL 300). Leave `@` and `www` alone.
2. **VPS**:
   - Open only ports 22, 80 and 443, and use SSH keys.
   - Install Docker and copy `agents-code`. Fill the root `.env`:
     - `APP_ENV=production`, `PUBLIC_BASE_URL=https://voice-api.fcs-sales.tech`, `API_DOMAIN=voice-api.fcs-sales.tech`, `DASHBOARD_DOMAIN=voice.fcs-sales.tech`
     - `CRM_EDGE_BASE_URL=https://fcs-crm-sales.vercel.app/api/voice` and `CRM_SERVICE_SECRET=<openssl rand -hex 32>`
     - `CALL_ALLOWED_PREFIXES=+91`, `CALL_HOURS_*`, `MAX_ACTIVE_CALLS`
     - Plivo and Sarvam keys, new passwords
   - Then `./scripts/download_models.sh` and `docker compose -f docker-compose.yml -f docker-compose.prod.yml --env-file ../.env up -d --build` (details in `voice-backend/README.md`).
3. **Voice dashboard** (`https://voice.fcs-sales.tech`):
   - Create the agent: persona, voice, knowledge base.
   - Don't add fields named `call_outcome`, `occasion`, `event_date`, `guests`, `location`, `service_type`, `menu` or `budget`. The CRM asks for these on every call (`src/lib/voice/map.ts`).
   - Create an organisation API key (read + call) and place a test call to your own phone.
4. **Vercel**: `VOICE_API_URL=https://voice-api.fcs-sales.tech`, `VOICE_API_KEY=vk_…`, `VOICE_AGENT_ID=<agent id>`, `AI_AGENT_SERVICE_SECRET=<same as CRM_SERVICE_SECRET>`. Redeploy.
5. `pnpm db:migrate --target live`, then `pnpm voice:setup --target live` (stores the cron secret in Vault and schedules the minute job).
6. **Settings → AI calling**: switch it on and set the caps. Then switch it on for one BDE 1 person first.

## How it works

**Permissions are enforced in Postgres.**
- Every table has RLS enabled, and the `anon` role has no access.
- Signed-in users get `SELECT` only, filtered by role:
  - Admins and managers see all leads.
  - Salespeople see only the leads they own, plus those leads' notes, calls, follow-ups, timeline, and assignment history.
- Every write goes through a `SECURITY DEFINER` function in `supabase/migrations/20261015100200_lead_workflows.sql`. Each one:
  - checks the caller's role and lead access,
  - writes the change and its audit event in one transaction,
  - rejects stale edits (version check),
  - and is idempotent per request ID, so double-clicks and retries are safe.
- Roles live in `profiles` and are managed only by admins. JWT and user metadata are never trusted for roles.
- Deactivated staff lose all access immediately, and their login is also banned.

**Sign-in:** staff use a username and password. Nothing is emailed: there are no invite, magic or reset links. Supabase Auth still keys logins by email, so the server looks up the username and signs in with the internal address behind it. Username-only accounts use `<username>@fcs-staff.invalid`, which can never receive mail. Usernames are unique and checked in Postgres (3–32 characters: a–z, 0–9, `.`, `_`, `-`).

**Imports** (`src/lib/import/*`, `src/app/api/imports/*`):
1. The browser parses the file for an instant preview. Each step has its own screen: sheet, column mapping, cleaning, duplicates, confirm.
2. On confirm, the server re-parses the uploaded file itself. It repeats the 1,000-row check, re-cleans every row, and re-checks duplicates against the database before staging anything.
3. Rows are processed in chunks of 100. Each row runs in its own sub-transaction, and concurrent processing of the same batch uses `SKIP LOCKED`.
4. Unique source IDs make retries and parallel imports safe: an existing ID is skipped and linked, never duplicated.
5. An interrupted import keeps its progress and can be resumed. Totals always reconcile: created + skipped + invalid + failed = rows.

**Data cleaning rules:**
- IDs stay text. Values rounded by Excel are flagged and never "repaired".
- `p:+91…` phones become E.164, and the original value is kept.
- Dates without a year (`29 October`) need an explicit year choice, or are imported as *Date needs review*.
- Ambiguous dates (`05/10/2025`) and impossible ones (`31 nov`) are flagged.
- `CREATED` becomes stage New. `CRM UPDATE` is kept only as a legacy marker.

**Reminders:** `pg_cron` runs `private.generate_follow_up_reminders()` every minute. It creates due and overdue notifications that persist until read, so they're waiting even if nobody had the app open. Overdue badges are computed live from pending follow-ups.

**Reports and exports** use a single filter function, `public.search_leads`, so report totals, drill-down lists, and exports always agree.
- Acquisition metrics use the original lead creation time. Activity metrics use when the work happened. Import time is reported separately.
- Exports keep phones and IDs as text and write real Excel dates.
- Exports guard against formula injection and label whether they contain selected rows or the full filtered result.

**Calling:** the Call button opens `tel:` and records only a "dial requested" event. A call counts only when someone logs an outcome.

## Scripts

| Command | Purpose |
|---|---|
| `pnpm dev` / `pnpm build` / `pnpm start` | Run the app |
| `pnpm lint` / `pnpm typecheck` | Static checks |
| `pnpm test` | Unit tests plus database tests. The database tests run the real migrations in embedded Postgres (PGlite). No server needed. |
| `pnpm test:e2e` | Playwright at 360 px and 1440 px. Workflow specs need a seeded staging project. |
| `pnpm db:projects` / `db:inspect` / `db:migrate` | Supabase Management API tooling (`--target staging\|live`) |
| `pnpm env:pull` / `auth:config` / `bootstrap:admin` / `seed:demo` | Environment and auth setup, first admin, demo data |
| `pnpm sync:setup` / `sync:sheet` | Google Sheet sync: configure and schedule it, or dry-run what the next sync would import |
| `pnpm voice:setup` | AI calling: schedule the minute dispatch job (`--rotate-secret`, `--remove`) |
| `pnpm fixtures` | Regenerates the import test files in `tests/fixtures/` |

## Project layout

```
supabase/migrations/   schema, RLS, workflow RPCs, imports, search/reports, reminders
src/app/(app)/         dashboard, leads, follow-ups, imports, reports, team, settings, more
src/app/api/           import pipeline, exports, dial tracking
src/lib/import/        parser, cleaning rules, duplicate detection (shared by browser and server)
src/lib/sheet-sync/    Google Sheet sync: what to import each run, CSV download, run against the database
src/components/        UI kit, shell, leads, imports, reports, team
tests/unit, tests/db   Vitest (cleaning rules, exports, permissions, workflows, full import pipeline)
tests/e2e              Playwright
```
