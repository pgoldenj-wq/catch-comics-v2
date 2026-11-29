# Pricing automation — handover, updated 28 November 2026

## Which retailers refresh unattended

| retailer | mechanism | unattended today? | evidence |
|---|---|---|---|
| ebay.co.uk / ebay.com | live Browse API, per shopper request | **yes** | n/a — every page view |
| travellingman.com | `offer-refresh-verified-offers`, 02:00 UTC | **yes — proven** | 28 Nov 02:01, 49 rows re-seen |
| worldofbooks.com | same | **yes — proven** | 28 Nov 02:01, 40 rows re-seen |
| waterstones.com | `sync-retailer-scheduled`, hourly | **no — import failing** | 28 Nov 22:01, HTTP 404 |
| scholastic.co.uk | same | **no — import failing** | 28 Nov 22:01, HTTP 404 |
| letsbuybooks.com | same | **no — import failing** | 28 Nov 22:01, HTTP 404 |

**Two of the six now refresh with nobody watching.** At 02:01 on 28 November
`offer_refresh.verified_offers` (run `01M8FY2Y80F2S1V24G4GA1YYWC`) checked 89
listings — 49 Travelling Man, 40 World of Books — with 0 failures and 3 sold
out. Those are the first feed-based prices on this site ever refreshed without
a human running a command. The 04:00 health check
(run `01M8G4YNG0XVBH68AQ40K7RJQ5`) independently recorded that refresh as the
last successful one, so the two jobs corroborate each other.

## The three Awin feeds — scheduler fixed, credential not

The hourly cron was resumed on 28 November and **it works**: at 22:01:22 it
recorded its first ever tick (run `01M8J2R6R01TTEDKXHBD0H1MHS`) and correctly
enqueued all three due retailers. All three then failed in about two seconds:

```
[fetch] Feed download failed: HTTP 404
```

That is a credential fault, not a schedule fault. The datafeed key is a path
segment of the download URL, so a wrong key returns 404 rather than 401 — and
an absent key would have thrown `no datafeed key for retailer …` instead, so
production does hold *a* key. The key in `.env.local` was checked against
Awin's feed-list endpoint on 28 Nov and returned HTTP 200 with all three
advertisers live (Scholastic 2957, Waterstones 3787, Lets Buy Books 112530).
Production reads the same Neon database, so `feed_id` and `sync_config` are
identical in both places; the only input that differs is
`process.env.AWIN_DATAFEED_KEY`.

Not fully excluded: Awin refusing Vercel's egress IPs with a 404. It cannot be
told apart from here without making production call Awin itself, but it would
be unusual — a blocked source normally answers 403.

**Prices are not at risk yet.** The 30-day sweep does not reach these rows
until 26 December. They were deliberately NOT re-imported by hand: that would
move `last_seen_at`, clear the alarm, and hide a broken import behind a human
— the exact pattern this work exists to end.

**After fixing the key, run one import by hand** —
`npm run awin:ingest -- waterstones.com --write` — because the failure
cooldown doubles (1h, 2h, 4h, 8h, 16h, capped 24h) and a success is what
resets it. Without that, recovery can wait up to a day.

## Where you will receive alerts

**Working today — GitHub Actions email.** `Retailer monitor` runs every 3 hours
on GitHub's infrastructure, independent of Inngest, and calls
`POST /api/monitor/retailers`. It is red while an incident is open and green
when all sources are fresh or legitimately not due.
→ <https://github.com/pgoldenj-wq/catch-comics-v2/actions/workflows/retailer-monitor.yml>

**Verified, not asserted.** Its first production run correctly reported the
real open incident — *"The hourly price scheduler is not running; the
dispatcher has never recorded a tick"* — and a drill forcing
`scholastic.co.uk` stale produced *"scholastic.co.uk has stopped refreshing →
Run npm run awin:ingest -- scholastic.co.uk --write"*. The drill wrote no
prices and no incident state: Scholastic still shows 18 priced offers last seen
2026-11-27 00:03, and only one `monitor.retailer_health` row exists.

**Once you add the webhook — Slack.** The endpoint already calls the real
notifier. It alerts **only on a transition**: one message when an incident
opens, one when it recovers, nothing in between, so routine runs stay silent.

### What it detects

- **scheduler-missed** — the hourly dispatcher has not ticked for 3h. Checked
  first, so one dead scheduler is not reported as five overdue retailers.
- **retailer-overdue** — one retailer late while the others are fine, which a
  site-wide smoke test cannot see. 6h grace on top of its own interval, because
  GitHub throttles schedules and Inngest ticks drift.
- **coverage-drop** — priced offers fall more than 20% with no single retailer
  looking broken.

## Deployment

The Vercel–Inngest integration **was not registering new functions on deploy**:
PR #54's two functions stayed absent through nine merges until you re-synced by
hand. That no longer matters — `Inngest sync on deploy` now registers the
deployed functions after every successful production deployment, triggered by
`deployment_status` so it never registers a build that is still compiling.

Verified on the very next deployment: `HTTP 200 {"message":"Successfully
registered"}`. It skipped the preview deployment correctly, and registration
cannot resume a paused function, so your deliberate pauses are preserved.

## Owner-only — what is left

**1. Fix `AWIN_DATAFEED_KEY` in production.** This is the one thing blocking
unattended Awin pricing.
<https://vercel.com/pgoldenj-wqs-projects/catch-comics-v2/settings/environment-variables>
→ set **`AWIN_DATAFEED_KEY`** (Production) to the 32-character key that works
locally → **redeploy**, since a changed variable does not reach an existing
deployment. Then run one manual import to clear the backoff.

**2. `price-check` is still paused.** Resumed on 28 Nov: the hourly scheduler
only. `price_check.canonical_products` last ran 2026-08-09, and it writes its
`job_runs` row before looking for work, so that absence is conclusive.
<https://app.inngest.com/env/production/functions> → resume **`price-check`**.
It is a 4-hourly top-up for the most-clicked titles — supplementary to the
hourly cron, not required by it.

**3. Add the Slack webhook**, if you want alerts off GitHub email.
Same environment-variables page → add `SLACK_WEBHOOK_URL` (Production) →
redeploy.

Everything else is handled: the three imports, the monitor, the deploy sync,
and the first-run verification of both workflows.
