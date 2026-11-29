# Pricing automation — handover, updated 29 November 2026

## Which retailers refresh unattended

| retailer | mechanism | unattended today? | evidence |
|---|---|---|---|
| ebay.co.uk / ebay.com | live Browse API, per shopper request | **yes** | n/a — every page view |
| travellingman.com | `offer-refresh-verified-offers`, 02:00 UTC | **yes — proven** | 28 Nov 02:01, 49 rows re-seen |
| worldofbooks.com | same | **yes — proven** | 28 Nov 02:01, 40 rows re-seen |
| waterstones.com | `sync-retailer-scheduled`, hourly | **no — import failing** | 28 Nov 22:01, HTTP 404 |
| scholastic.co.uk | same | **no — import failing** | 28 Nov 22:01, HTTP 404 |
| letsbuybooks.com | same | **no — import failing** | 28 Nov 22:01, HTTP 404 (now HTTP 500) |
| amazon.co.uk | none — affiliate links only | **no — and no route exists**, see below | 29 Nov, both routes refused at the provider |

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

Re-checked 29 November: still failing, and `letsbuybooks.com` now records
**HTTP 500** rather than 404. Same owner-only credential fix; the differing
status code is Awin's, not ours.

**Prices are not at risk yet.** The 30-day sweep does not reach these rows
until 26 December. They were deliberately NOT re-imported by hand: that would
move `last_seen_at`, clear the alarm, and hide a broken import behind a human
— the exact pattern this work exists to end.

**After fixing the key, run one import by hand** —
`npm run awin:ingest -- waterstones.com --write` — because the failure
cooldown doubles (1h, 2h, 4h, 8h, 16h, capped 24h) and a success is what
resets it. Without that, recovery can wait up to a day.

## Amazon UK — both authorised routes measured and closed (29 November)

**There is no way to put Amazon UK prices on the site today.** Not a
configuration gap and not a credential: both routes are refused by the
provider. Amazon stays affiliate-only, and a bare affiliate link is not a
pricing integration, so nothing was shipped that pretends otherwise.

### Route 1 — Awin "Amazon Sellers Programme (UK)", advertiser 118045

There was nothing to apply for: the account has been a member since
**20 May 2026** (status active / "Joined"). No terms to accept, no fee, no new
charge. Two feeds are entitled, confirmed both from the datafeed index and
from the Create-a-Feed advertiser picker in the Awin UI:

| feed | name | products | last built |
|---|---|---|---|
| 110672 | `ProductDeepLinksPerASIN(Default)` | 12,247 | 28 Nov 02:01 |
| 110739 | `StoreFrontLinksPerASIN` | 10,037 | 28 Nov 03:01 |

Both were streamed **in full** on 29 November — a census, not a sample:

```
                                      110672    110739
feed rows                             12,247    10,037
rows with a price > 0                 12,247    10,037   (100%, all GBP)
rows in stock                         12,247    10,037   (100%)
rows with ANY book identifier              0         0
rows with a checksum-valid ISBN-13         0         0
exact catalogue matches                    0         0
distinct marketplace sellers             201       146
```

The feeds do carry real GBP prices, stock and tracked `aw_deep_link`s. They do
not carry books. `isbn`, `ean`, `upc` and `product_GTIN` are empty on **every
one of the 22,284 rows**; the only populated identifier is the ASIN. The feed's
own categories, covering all 12,247 rows of 110672, are Home & Kitchen 2,283 ·
Electronics & Photo 2,046 · Fashion 1,479 · Computers 1,066 · DIY & Tools 837
and so on — **there is no Books category at all**.

So this is zero coverage, not thin coverage to be labelled carefully. Even if
a comic appeared there would be no identifier to match it on: matching would
need an ASIN→edition mapping, and guessing one is how a shopper gets sent to
the wrong book.

It is an Amazon **sellers** programme run through PartnerBoost — third-party
marketplace sellers who joined an affiliate network — not Amazon UK's retail
catalogue. Its own copy says so: "2,500 unique sellers and 200,000+ trackable
ASINs" is a global figure "once the programme rolls out across all regions".
It is the only Amazon programme on Awin, and we are already in it.

Re-measure with `npm run amazon:awin:coverage` (read-only, ~2s per feed).
`npm run amazon:awin:probe` dumps the raw feed header if you want to see the
columns yourself.

### Route 2 — Amazon Associates UK Creators API

Re-measured 29 November with `npm run amazon:creators:test`. Unchanged since
22 September:

- OAuth client_credentials token — **HTTP 200**, host `api.amazon.co.uk`
- `getItems` — **refused, `AssociateNotEligible`**
- Amazon's words: *"Your account does not currently meet the eligibility
  requirements."*
- Marketplace `www.amazon.co.uk` and tag `catchcomics-21` both correct.

Credentials, OAuth and transport are proven working. The gate is Amazon's
eligibility flag and no code change lifts it.

### What changed instead — the hold is now dated

The retailer row said only `scheduled_sync_disabled: true`, so every surface
reported "scheduled_sync_disabled — NO automated cover", which reads like a
switch someone could flip back. It now records the measured reason, and more
importantly a **review date**:

```
hold_reason          provider-blocked, not switched off — …both measured 2026-11-29
hold_review_at       2027-02-27
hold_review_command  npm run amazon:creators:test, then npm run amazon:awin:coverage
```

`retailer-health.ts` reports that reason in place of the generic line, and
raises a **`hold-review-due` warning** once the date passes, carrying the
re-measure command. Warning, not critical, and silent until the date — a
known-dark source must never bury a shop that broke today. The alarm is
covered by `npm run test:hold-review` (10 guards) rather than waiting until
2027 to discover it does not fire.

Side effect worth having: `uk.bookshop.org` already carried a `hold_reason`
from the Awin enablement work and now shows it too, instead of the same
generic line.

**Verified in production, not just locally.** Merge `9ea4e9c` (PR #67) and
`72e4765` (PR #68) deployed to production, and the hosted `Retailer monitor`
run **46209273862** — GitHub's infrastructure, calling
`POST https://www.catchcomics.com/api/monitor/retailers` — printed:

```
Deliberately dark (2):
  - amazon.co.uk: priced 0, review 2027-02-27 — provider-blocked, not
    switched off — Creators API returns AssociateNotEligible and the Awin
    Amazon Sellers feeds (advertiser 118045) carry 0 book identifiers in
    22,284 rows; both measured 2026-11-29. Affiliate links only.
  - uk.bookshop.org: priced 0, review none — Awin last built feed 99173 on
    2026-09-23…
```

That run still exits red, correctly, on the three Awin feed failures below —
Amazon adds no noise to it. This was a **manually triggered** hosted run; the
first unattended one lands on the usual `35 */3` schedule.

**If Amazon ever does open up**, the remaining work is a founder-approved
importer that only matches existing rows — `matchCanonical` can mint stub
canonicals, so it must run with creation off.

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

## Open finding — the cheapest price can be one you cannot buy

Noticed on 29 November while verifying that no Amazon price had leaked onto
the site. **Not fixed: `OffersTable` is hands-off and this is unrelated to
Amazon.** It wants its own task.

<https://www.catchcomics.com/product/cult-of-the-lamb-vol-2-last-sacrament-881119>
renders a genuine four-way comparison — Travelling Man £13.99 · eBay £15.21
(excl. postage) · Waterstones £17.99 · World of Books £23.29 — and labels
**Travelling Man "Best price" with no sold-out marker, while that row's
stored `stock_status` is `OUT_OF_STOCK`.**

That status is trustworthy: `last_seen_at` is 2026-11-28 02:02 from
`offer_refresh.verified_offers`, so it is a fresh live observation, **not**
the two-pass sweep artefact that makes every swept row read `OUT_OF_STOCK`.
So the headline cheapest price on the page points at something the retailer
says is unavailable.

For scale: 3,815 products now carry a price — 3,755 at one retailer, 45 at
two, 15 at three. Real comparison exists now, which is exactly why a wrong
"best price" matters more than it used to.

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
