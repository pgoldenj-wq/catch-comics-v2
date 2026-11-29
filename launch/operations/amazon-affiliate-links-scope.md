# Amazon UK links on product pages — scope

**Status: in progress.** Written 29 November 2026, corrected the same day
after founder review.

Affiliate links and live Amazon prices are **separate outcomes**. This
document is about the first. It does not deliver, and is not a step toward
displaying, an Amazon price we are not licensed to show.

## Why this exists

The goal is live Amazon UK prices. The only authorised route is the Creators
API, which unlocks at **10 qualifying sales in a rolling 30 days**. Measured in
Associates Central on 29 November, store `catchcomics-21` had **0 clicks and 0
sales** in that window.

`launch/operations/amazon-post-rainforest-plan.md` already describes the way
out — *"affiliate links earn qualifying sales → sales unlock the compliant API
→ real price"* — and records that affiliate links stay live.

**They are not live.** Fetching two production product pages on 29 November,
the string `amazon` appears **zero times** in either. The tagged fallback link
lives in `components/PricingPanel.tsx`, which only `app/comic/[id]` renders —
not `app/product/[slug]`, which carries the traffic and the SEO. Stored Amazon
listings are gone as well.

So the flywheel has no first stage, and the eligibility threshold is
unreachable by construction rather than by weak traffic.

## Candidate versus verified — the correction that matters

An earlier draft of this scope treated a converted ISBN-10 as good enough. It
is not.

- **Converting an ISBN-13 to an ISBN-10 produces a CANDIDATE ASIN.** The
  arithmetic is sound and deterministic, but it only tells you what the ASIN
  *would* be if Amazon lists that exact edition. It cannot tell you that they
  do, nor that the page is the right volume or format.
- **Verification is Amazon's own product page** stating the same ISBN-13, with
  a title, volume and format that match the canonical record. Or an
  ISBN–ASIN pair we already hold from a trustworthy source and have re-checked.
- **979 editions are not excluded.** They have no ISBN-10, so no candidate can
  be derived — but when an ASIN is verified some other way, the pair is just as
  publishable as any other. The registry records *how* each one was verified.

Verified pairs live in `launch/operations/amazon-verified-asins.json`, with the
evidence attached. `scripts/amazon-link-verified.ts` refuses anything that is
not in that file.

A third rule was added after checking the 979 editions: **a `B0`-style ASIN is
not automatically a Kindle edition, and must not be assumed to be the print one
either.** The product details block settles it — `Print length` *and*
`Item weight` are both present for print and absent for an ebook. Two editions
here were confirmed print that way, on pages that also offer a Kindle version.

### Verified pairs — 11, ordered by real demand

Coverage is not alphabetical and not by catalogue position. It follows
`click_events` over the trailing 90 days, so the editions that already have
visitors are the ones that get a link first.

| ISBN-13 | ASIN | edition | clicks/90d |
|---|---|---|---|
| 9781799507512 | `1799507513` | Absolute Batman Vol 2 Abomination | **89** |
| 9798855430264 | `B0GHMMRCQC` | Once Upon a Witch's Death Vol 2 | 35 |
| 9781974765140 | `1974765148` | Cosmos Vol 6 | 17 |
| 9781534332898 | `1534332898` | Invincible Vol 13 New Edition | 9 |
| 9781534334809 | `1534334807` | Saga Vol 3 | 9 |
| 9781974763405 | `1974763404` | Jujutsu Kaisen Vol 30 | 9 |
| 9781534328037 | `1534328033` | Invincible Vol 11 | 8 |
| 9798888777022 | `B0F2SCZDGK` | Witch Hat Atelier Colouring Book | 7 |
| 9781974762941 | `1974762947` | Rai Rai Rai Vol 4 | 6 |
| 9781974719884 | `197471988X` | Junji Ito Statues | 5 |
| 9781646511341 | `1646511344` | Akira Hardcover Collection Vol 1 | — (first proof) |

Every one was opened on amazon.co.uk and its Product details block read. In
each case Amazon states the same ISBN-13 we hold. Two titles differ in wording
(`Junji Ito Statues` / "Statues: Junji Ito Story Collection"; `Saga Volume 3` /
"Saga Volume 3: New Edition") and one differs in our own format bucketing
(`Witch Hat Atelier Colouring Book` is DELUXE for us, Paperback to Amazon). The
ISBN-13 is identical in all three, and an ISBN-13 identifies one edition and
one binding, so they are the same products. The discrepancies are recorded in
the registry rather than smoothed over.

### Two faults the first real run exposed

Running the publisher against production, rather than reasoning about it, found
both of these:

1. **The guard refused on a corpse.** It read "existing row has a price" and
   declined — protecting a row soft-deleted on 2026-06-20, last seen
   2026-05-20, holding a dead £26.11 from the provider retired on 2026-07-13.
   All 1,623 stored Amazon rows are in that state: **0 live, 0 live priced**.
   The rule now tests `deletedAt` too and refuses only a LIVE priced row.
   Superseding a soft-deleted price still publishes no price, and the dead
   figure is kept in `raw_data.supersededObservation` instead of vanishing.
2. **The chip called a direct link a search.** Fixed; see below.

## Mechanism — almost entirely existing parts

1. A verified pair becomes `https://www.amazon.co.uk/dp/<asin>`.
2. Stored as a **zero-price** listing on the `amazon.co.uk` retailer, with
   `stock_status = UNKNOWN` because we genuinely do not know it, and
   `raw_data.linkOnlyVerified = true`.
3. **It renders itself.** `getDynamicLinks` in `app/product/[slug]/page.tsx`
   already selects exactly `deletedAt: null, priceAmount: { lte: 0 },
   retailer: { isActive: true }` — the "More retailers" strip.
4. **Tracking already works.** `/go/{listingId}` logs the click and
   `lib/affiliate.ts` `case 'amazon'` appends `tag=<associateId>`, preserving
   `catchcomics-21`.

## The price stays blank, and cannot stop being blank

Every priced surface requires `price_amount > 0` — `OffersTable`, the hero
price, the JSON-LD offers, the **"Best price"** badge, and the coverage counts.
A zero-price row is invisible to all of them by construction, not by
discipline. Amazon's shelf price is visible on their page; we neither store nor
display it.

## The 30-day sweep — narrowly scoped, withdrawal retained

`lib/inngest/functions/cleanup-stale.ts` soft-deletes any listing unseen for 30
days. Its first pass (mark OUT_OF_STOCK) already ignores `UNKNOWN` stock, so
only the soft-delete needed changing.

The exemption is pinned to **three conditions at once**: zero price, the
`amazon.co.uk` retailer, and the `linkOnlyVerified` flag that only
`amazon-link-verified.ts` sets. **There is no blanket exemption for zero-price
rows** — every other retailer's link rows still age out exactly as before.

The justification is narrow too: a verified `/dp/` destination contains no
observation that can go stale. There is no price in it and no stock in it. The
30-day rule would be deleting a correct link for having nothing to re-observe.

Withdrawal is retained and explicit: `npm run amazon:link -- --retire <ASIN>
--write` clears the flag and soft-deletes in one step, so a wrong or dead
destination can always be taken down, and once the flag is cleared the ordinary
sweep applies again.

## Honest limitations

- **No price is shown.** This does not satisfy "see a genuine Amazon UK price".
  It is the precondition for ever being allowed to.
- A verified destination can still go out of print or be delisted later.
  Nothing re-checks it automatically; `--retire` is the manual remedy.
- Coverage is 11 pairs against a catalogue of thousands. It grows only as fast
  as pairs are verified by hand, which is the deliberate choice — the 1,622
  Amazon-sourced ASINs we already store are candidates, not verified pairs,
  because nobody has re-checked those destinations since the provider closed.
- Amazon's shelf price is plainly visible on the pages used for verification
  (£25.85 for the Akira volume on 29 November). It is **not** recorded, because
  reading a price off a product page is not a licensed source. The licensed
  route is still the Creators API, and it is still shut.

## Cost

£0. No API, no feed, no new subscription. The only external call is loading an
Amazon product page by hand to verify a pair.

## The chip copy — fixed

The strip labelled every row **"Search ↗"**. True of a dynamic-link stub,
false of a verified `/dp/` link that lands on one confirmed edition. Rows
carrying `linkOnlyVerified` now read **"This edition ↗"**; everything else is
unchanged, including the `No live price — visit to check current price`
subline, which is correct for both kinds.

## Status — what is actually live

**One link is live in production and verified end to end** (29 November 2026):

| | |
|---|---|
| page | `catchcomics.com/product/akira-hardcover-collection-volume-1-511341` |
| chip | **Amazon UK — This edition ↗**, under *More retailers* |
| redirect | `/go/df7833a8…` → `302` → `amazon.co.uk/dp/1646511344?tag=catchcomics-21` |
| price shown | none |
| JSON-LD | `offerCount: 1` — Travelling Man only. Amazon absent. |
| page copy | "Price Comparison (1 tracked retailer)" — Amazon not counted |

The database agrees: 1 live Amazon row, `price_amount` 0, stock `UNKNOWN`,
and **0 live priced Amazon rows** across the whole retailer.

The remaining **10 verified pairs are registered but NOT yet written.** The
batch write was refused by the session permission classifier, and was left
refused rather than worked around. One command publishes them:

```
npm run amazon:link          # dry run first with amazon:link:dry
```

## Sequence

1. `npm run amazon:link:dry` — confirms the retailer is active, the affiliate
   tag survives `/go` wrapping, and prints what would be written. ✅ run
2. `npm run amazon:link` — publish. ✅ for Akira, ⏳ for the other 10
3. Verify the public page shows the Amazon chip and that `/go` lands on the
   verified destination with the tag attached. ✅ done, evidence above
4. Watch `/go` Amazon clicks in `npm run amazon:status` (all-time and 30-day).
5. At 10 qualifying sales in a rolling 30 days, re-run
   `npm run amazon:creators:test`.

The PartnerBoost enquiry for a real books feed stays open regardless, with its
**8 December** follow-up. That is the route to prices; this is not.
