# Catch Cost Guard — runbook

Permanent multi-provider cost monitoring, circuit breakers and hard-spend
protection. Built 2026-08-03 after the July Neon incident ($178.94, of which
$138.69 was ~1.89 TB of public network transfer from an ungated hourly sync).

**Principle: enforcement, not display.** The system refuses nonessential
work when spend misbehaves. The customer-facing site is never taken down by
Cost Guard itself — only the provider-native catastrophic pause (which you
configure deliberately, below) can do that.

---

## Where things live

| Piece | Location |
|---|---|
| Config (ALL budgets/thresholds) | `lib/costguard/config.ts` |
| State machine | `lib/costguard/engine.ts` |
| Job gate + runtime budgets | `lib/costguard/gate.ts` (+ `lib/costguard/inngest.ts`) |
| Provider adapters | `lib/costguard/providers/*.ts` |
| State/snapshots/events store | Vercel KV (`costguard:*` keys); local fallback `.costguard-state/` |
| Collection endpoint | `POST /api/costguard/collect` (bearer `COSTGUARD_CRON_SECRET`) |
| State endpoint | `GET /api/costguard/state` (bearer or admin cookie) |
| Vercel spend webhook | `POST /api/costguard/vercel-webhook` (no secret in the URL; HMAC-SHA1 `x-vercel-signature` required) |
| Hourly check + PR scan | `.github/workflows/cost-guard.yml` |
| Mission Control panel | `launch/mission-control.html` ← `launch/operations/costguard-latest.json` |
| CLI | `npm run costguard:collect` / `costguard:status` / `costguard:clear` |
| Tests | `npm run test:costguard` (simulations, no network) |
| CI hazard scan | `npm run check:cost-hazards` |

## States and what they do

| State | Trigger (examples) | Automatic action |
|---|---|---|
| GREEN | spend + burn normal, telemetry fresh | everything runs within its own limits |
| AMBER | projected > soft budget; anomaly vs baseline; stale/missing provider data | notify; bulk jobs must declare explicit limits or they are refused; public reads unaffected |
| RED | projected > approved max; sustained rate breach (e.g. Neon >25 GB/day); 3 consecutive abnormal samples; provider near budget | nonessential + high-risk jobs REFUSED (hourly retailer syncs, enrichment, backfills, bulk refreshes); deferrable + essential still run; every refusal recorded |
| LOCKDOWN | MTD > catastrophic limit; Vercel Spend Management ≥100%; verified runaway | only essential operations run; read-only dry-runs/reports stay available; latch requires founder action to clear |

Recovery: de-escalation needs 6 consecutive clean hourly samples per level.
LOCKDOWN never auto-clears:

```bash
npm run costguard:clear -- --confirm CLEAR
```

drops it to RED; hysteresis walks it down from there.

## Budgets (edit only in `lib/costguard/config.ts`)

Variable metered spend only — fixed plan fees are reported but can never
trip a breaker.

| Scope | Expected | Soft (AMBER) | Max (RED) | Catastrophic (LOCKDOWN) |
|---|---|---|---|---|
| Global | $45 | $90 | $150 | $250 |
| Neon | $45 | $60 | $90 | $150 |
| Vercel (metered) | $5 | $15 | $40 | $100 |
| GitHub | $0 | $5 | $10 | $25 |
| Cloudflare | $2 | $5 | $15 | $30 |

Rates: Neon transfer AMBER >10 GB/day, RED >25 GB/day (baseline ~3; July
disaster ~61). Neon compute AMBER >30 CU-hr/day, RED >60 (baseline ~12).

## Adding a new bulk job

Every new scheduled/bulk process MUST call the gate before any work:

```ts
import { assertJobAllowed } from '../lib/costguard/gate'
const budget = await assertJobAllowed({
  operation: 'script:my-new-job', jobClass: 'high-risk',
  estRows: 5_000, estRequests: 1_000, maxRuntimeMs: 60 * 60_000, write: true,
})
// in loops: budget.countRow() / budget.countRequest() — throws at the ceiling
```

The PR workflow runs `check-cost-hazards.mjs`, which flags unbounded
`findMany` on hot models in request paths (hard fail) and ungated bulk-write
scripts (warning). Suppress a deliberate exception with
`// costguard-allow: <reason>` on the line above.

---

## Secrets — two DIFFERENT values, never in a URL

| Variable | Where it comes from | Used for |
|---|---|---|
| `COSTGUARD_CRON_SECRET` | **you generate it** (`openssl rand -hex 32`) | bearer auth on `POST /api/costguard/collect`; must be identical in Vercel env AND the GitHub Actions repo secret |
| `COSTGUARD_WEBHOOK_SECRET` | **Vercel generates it** and shows it once when you save the Spend Management webhook | verifying the `x-vercel-signature` HMAC on each delivery |
| `VERCEL_TEAM_ID` | Vercel → Team Settings → General (not a secret) | rejecting deliveries from another team (403) |

Rules:
- **The webhook URL contains no secret**: `https://www.catchcomics.com/api/costguard/vercel-webhook`.
- **Never reuse the webhook signing secret as the cron secret** (different trust domains, different rotation).
- Neither secret may be shared, logged, committed, or pasted into a URL/query string.
- If `COSTGUARD_WEBHOOK_SECRET` is absent the endpoint returns 503 and processes nothing — it fails **closed**. An unsigned event is never valid.

### Webhook setup order (matters)

1. Generate `COSTGUARD_CRON_SECRET` yourself; put it in Vercel env + the GitHub Actions secret.
2. In Vercel → Team Settings → Billing → Spend Management, add the webhook with the bare URL above.
3. Vercel shows a **signing secret** on save — copy it.
4. Put that copied value in Vercel env as `COSTGUARD_WEBHOOK_SECRET`, add `VERCEL_TEAM_ID`, then redeploy.

## Manual actions (founder) — provider credentials and native hard caps

Cost Guard enforces with whatever telemetry exists and treats missing
telemetry as AMBER, never GREEN. To light up each provider, follow
**"Do this now"** below. Summary of what each native control truly is:

| Provider | Native control | Is it a true hard cap? |
|---|---|---|
| Neon | Spending **notifications** (org Billing page) | **No** — email alert only; Cost Guard's RED/LOCKDOWN is the enforcement |
| Vercel | Spend Management: alerts + webhook + **auto-pause project** at limit | **Yes** for compute/functions when "Pause production deployment" is enabled — the site goes down at the cap; already-incurred usage is still billed |
| GitHub | Budget with **"Stop usage when limit reached"** for Actions | **Yes** for paid Actions minutes (free included minutes unaffected) |
| Cloudflare | Notifications only for R2 usage | **No** — alert only; Cost Guard rate-detects Class A surges |

**What visitors see if the Vercel catastrophic pause fires:** the site
returns errors (paused deployment) until you raise/remove the limit in
Vercel → Settings → Billing → Spend Management and redeploy. That is the
deliberate last resort at $100 — everything before it (AMBER/RED/LOCKDOWN)
protects spend while keeping reads alive.

### Do this now — activate provider telemetry

Shared authentication is **live** as of 2026-08-06: `COSTGUARD_CRON_SECRET` is
set in the GitHub Actions repo secret, Vercel Production and `.env.local`, and
the scheduled job performs a real authenticated collection. What is still
missing is provider telemetry — without it Cost Guard sits at AMBER and CI
reports **NOT CONFIGURED** (a red run), by design.

Already configured — nothing to do: `COSTGUARD_CRON_SECRET`,
`CLOUDFLARE_ACCOUNT_ID`, `VERCEL_TEAM_ID`, `KV_REST_API_URL`,
`KV_REST_API_TOKEN`.

Each step below ends with a value that is shown **once**. Paste it straight
into Vercel; never into a commit, a URL, a screenshot or a chat window.

**1. Neon — `NEON_API_KEY`** (the highest-value one: Neon is ~90% of variable spend)
1. Neon Console → account menu (top right) → **Account settings** → **API keys**.
2. **Create new API key**, name it `catch-costguard`, copy the value.
3. Vercel → project `catch-comics-v2` → **Settings → Environment Variables** →
   add `NEON_API_KEY`, scope **Production**.

**2. Cloudflare — `CLOUDFLARE_API_TOKEN`**
1. Cloudflare dashboard → **My Profile → API Tokens** → **Create Token** →
   **Create Custom Token**.
2. Permissions: **Account → Account Analytics → Read**. Account Resources:
   include the account that owns the R2 bucket. (If the adapter later reports a
   GraphQL authorization error, re-edit the token and also add
   **Account → Workers R2 Storage → Read**.)
3. Create, copy, then add `CLOUDFLARE_API_TOKEN` to Vercel **Production**.
4. Confirm the existing `CLOUDFLARE_ACCOUNT_ID` equals your `R2_ACCOUNT_ID` —
   they are the same Cloudflare account id.

**3. GitHub — `GITHUB_BILLING_TOKEN`**
1. github.com → **Settings → Developer settings → Personal access tokens →
   Fine-grained tokens** → **Generate new token**.
2. Resource owner `pgoldenj-wq`; under **Account permissions** set
   **Plan → Read-only**. No repository permissions are needed.
3. Generate, copy, add `GITHUB_BILLING_TOKEN` to Vercel **Production**.

Note: `catch-comics-v2` is a **public** repo, so Actions minutes are free and
this provider should report ~$0. It is a tripwire, not a live cost centre.

**4. Vercel — `COSTGUARD_WEBHOOK_SECRET` (and the only true auto-pause)**
1. Vercel → **Team Settings → Billing → Spend Management**.
2. Add the webhook with the bare URL — no secret in the URL:
   `https://www.catchcomics.com/api/costguard/vercel-webhook`
3. Vercel shows a **signing secret once** on save — copy it.
4. Add `COSTGUARD_WEBHOOK_SECRET` to Vercel **Production**. Optionally add
   `VERCEL_SPEND_LIMIT_USD` mirroring the dashboard limit.

**5. Redeploy, then confirm**
Environment variables only reach the running functions on a new deployment:

```
vercel redeploy <current production url>
npm run costguard:status
```

`costguard:status` should print a state with `source: production`, and the
provider list in Mission Control should show the newly configured providers
with real numbers instead of `not configured`. Once at least one provider
returns telemetry, the scheduled Cost Guard run goes green again.

## Incident checklist

1. Open Mission Control → Cost Guard panel (or `npm run costguard:status`).
2. Read the reasons + events — every automatic block records trigger,
   measured value, threshold, action, timestamp.
3. Check the driving provider's own dashboard for ground truth.
4. Fix the runaway (disable the retailer, kill the script, revert the deploy).
5. Watch recovery: RED → AMBER → GREEN needs 6 clean samples per step.
6. If LOCKDOWN: `npm run costguard:clear -- --confirm CLEAR` **after** the
   cause is contained — clearing without fixing re-latches on the next cycle.

### "Cost Guard store unavailable" (KV refusing commands)

Cost Guard keeps its state, snapshots and events in the shared Upstash KV
(`upstash-kv-erin-ball`, Free plan: 500k commands/month, no payment method, so
it refuses commands rather than bill). When KV refuses, each hourly run still
measures every provider and reports what it measured, but it cannot save it:

- The run is **AMBER with a `::warning::`** naming the store error, never
  GREEN. The step summary's table shows each provider's status, measured
  time, last fresh reading, and month-to-date spend (or `unknown`).
- **Vercel shows `failed`/unknown**: its spend comes from the Spend Management
  webhook report held in KV. The webhook answers 503 while KV refuses, so the
  delivery shows as failed in Vercel. Vercel's own budget emails still arrive.
- No write follows a refused read, so the month's history, the event log, the
  webhook ledger and any LOCKDOWN latch are never overwritten with less.
- Zero fresh providers still fails the run (NOT CONFIGURED), as before.

It clears by itself when KV accepts commands again (the monthly reset, or a
plan change the founder approves). First seen 7 Dec 2026, when a ~26-hour
crawl spent the month's quota in one day; see PR "fix(kv): the rate limiter
spent the Upstash quota".

## Alerts — what emails you, and how late

The alert channel is GitHub's "workflow run failed" email to the founder's
GitHub account (Slack is not configured: `SLACK_WEBHOOK_URL` is unset).

| Condition | Where it shows | Email |
|---|---|---|
| Collection fails, endpoint down, secrets mismatched | Cost Guard run fails | Every run that sees it |
| New RED / LOCKDOWN finding | Cost Guard run fails | Per new or changed finding (store dedupe, 6-hourly reminder) |
| A provider's spend unknown (failed, unconfigured, not collected) | `::warning::` + ledger table on every run | Once when it has lasted 24 h, then weekly while it lasts |
| No Cost Guard run for over 24 h | next Cost Guard run fails | Once |
| Cost Guard disabled, or silent for 26 h+ | Launch smoke (daily) fails | Each daily run while true |
| Test | Actions → Cost Guard → Run workflow → tick "Fail this run on purpose" | Once |

**Schedule.** Cost Guard is scheduled at :20 and :50 every hour and the launch
smoke at 08:00 UTC, but GitHub runs schedules best-effort. In December 2026
Cost Guard actually ran 1–4 times a day, 9–14 h apart, and the 08:00 smoke ran
anywhere between 05:00 and 21:00 UTC (and skipped 1 Dec). So a failure is
reported at the next run that GitHub actually starts — typically within 14 h —
and a stopped schedule within about two days.

**Known gaps (Dec 2026).** GitHub spend is unknown until `GITHUB_BILLING_TOKEN`
is renewed (HTTP 401 since 4 Nov). Vercel spend is unknown to Cost Guard while
the Redis store refuses commands, because its Spend Management report is kept
there; until the Upstash monthly reset, Vercel's own budget emails are the
Vercel alarm. Weekly reminders keep both in view without teaching you to
ignore Cost Guard's emails.

**Independent of GitHub:** Vercel's Spend Management emails at budget
thresholds and Upstash's quota emails do not depend on Cost Guard at all. For
an alert when runs *stop*, set up a free dead-man's switch (for example a
healthchecks.io check, period 1 h, grace 16 h) and save its ping URL as the
repo secret `COSTGUARD_HEARTBEAT_URL`; every run pings it, failures ping
`/fail`, and the service emails when pings stop.

**Ledger.** The last successful reading per provider lives in the Actions
cache (`costguard-ledger-*`), not in Redis, so a Redis outage cannot erase it.
It is rebuilt from `.github/costguard-ledger-seed.json` if the cache is ever
evicted (unused for 7 days). Delete the cache entries to reset it.

## Why product pages stay dynamic

`/product/[slug]` renders on every request (`ƒ` in the build output):
`revalidate = 3600` alone does not turn on ISR for a dynamic segment with no
`generateStaticParams` (Next 16 docs). Turning ISR on was considered and
rejected in Dec 2026:

- Every ISR (re)generation writes the page — about 70–90 KB of HTML plus its
  RSC payload — to Vercel's billed ISR store in 8 KB units. Nearly all product
  traffic is one-off visits across ~100k long-tail pages, so those writes would
  cost more than the ~240 ms renders they replace.
- ISR serves the cached copy to the first visitor after a quiet period with no
  upper bound on its age, which would show sold-out or expired offers.
- Custom CDN headers on dynamic HTML were rejected too: Next's RSC
  cache-poisoning guard is off in the mode Vercel runs it in.

Instead the page stays fresh, and the public, visitor-independent routes it
calls from the browser (`/api/comic/search`, `/api/comic/[id]`,
`/api/comic/[id]/issues`, `/api/ebay`) are CDN-cached — see
`lib/http/cachePolicy.ts`. CDN caching of route responses is not billed.
