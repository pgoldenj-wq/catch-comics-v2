# Amazon UK links on product pages — scope

**Status: links delivered, prices still shut.** Written 29 November 2026,
corrected the same day after founder review, completed 30 November when the
remaining ten pairs were published. All 11 verified links are live. **No
Amazon price is shown anywhere, and none can be until a licensed source
opens** — see "The price stays blank" and "Honest limitations".

**Amended 13 December 2026.** PR #74 has since built the licensed price path,
dormant. Two sections below are partly superseded — see the addendum at the
end of this document.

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
   The batch run found a **second** such corpse — £12.95 on Absolute Batman
   Vol 2, the most-visited edition in the catalogue — so this was not a
   one-off. Any future Amazon writer must assume a dead price is waiting.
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

## The price stays blank — true as written, narrowed by #74

> **Superseded in part on 13 December 2026.** This section was right on 30
> November and is no longer the whole truth: PR #74 built a licensed way for an
> Amazon price to reach the product page without ever entering `price_amount`.
> Read the addendum at the end of this document before relying on it.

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

**All 11 links are live in production and verified end to end** (Akira on
29 November 2026, the other ten on 30 November).

`WROTE 11 - skipped 0`. Read back from the database afterwards rather than
taken from the script's own summary:

| check | result |
|---|---|
| live Amazon rows | 11 |
| live **priced** Amazon rows | **0** |
| every row | `price_amount` 0, stock `UNKNOWN`, `ISBN`/100, `linkOnlyVerified` |
| public pages rendering the chip | **11 of 11**, HTTP 200 |
| Amazon in JSON-LD offers | absent on all 11 |

Two pages (Cosmos Vol 6, Once Upon a Witch's Death Vol 2) carry other
retailers' dynamic-link stubs alongside, still labelled **Search ↗** while the
Amazon row reads **This edition ↗** — the two kinds now read differently on the
same strip, which is what the chip fix was for.

### The best-price proof

Absolute Batman Vol 2 is the strongest single piece of evidence, because it
held a *second* dead price nobody had found: **GBP 12.95**, soft-deleted
2026-06-20. Its live JSON-LD now reads `offerCount: 2` — Travelling Man £14.99
and Waterstones £16.99 — and the **Best price** badge goes to £14.99.

Had the guard been "fixed" by overwriting the soft-deleted row instead of
superseding it, a £12.95 figure from a provider retired in July would now be
headlining the most-visited page in the catalogue as the best price available.
It is absent instead, and preserved in `raw_data.supersededObservation`.

Redirect confirmed on a row written in this batch, not just the first one:
`/go/b86eb548…` → `302` → `amazon.co.uk/dp/1799507513?tag=catchcomics-21`.
Only one redirect was exercised deliberately — `/go` writes a `click_events`
row, and following the `Location` would manufacture a tracked click on the
affiliate account, which is the very metric the eligibility gate counts.

## Sequence

1. `npm run amazon:link:dry` — confirms the retailer is active, the affiliate
   tag survives `/go` wrapping, and prints what would be written. ✅ run
2. `npm run amazon:link` — publish. ✅ all 11
3. Verify the public page shows the Amazon chip and that `/go` lands on the
   verified destination with the tag attached. ✅ done, evidence above
4. Watch `/go` Amazon clicks in `npm run amazon:status` (all-time and 30-day).
5. At 10 qualifying sales in a rolling 30 days, re-run
   `npm run amazon:creators:test`.

The PartnerBoost enquiry for a real books feed stays open regardless, with its
**8 December** follow-up. That is the route to prices; this is not.

---

# Addendum — 13 December 2026, reconciling this document with #74

Everything above describes 29–30 November and is left as the record of that
work. Two things in it have since been overtaken. Read this before quoting the
document.

## 1. A price CAN now reach the product page. Three surfaces, not all of them.

PR #74 shipped `lib/amazonOffer.ts`, `lib/amazonCreatorsRefresh.ts` and an
`amazon-price-refresh` Inngest job (every 6h), dormant until Amazon grants
access. When it runs, a genuine Creators API price is stored as a timestamped
snapshot in **`rawData.amazonOffer`** on the very link rows this document
published — and `price_amount` still stays 0.

So the claim "a zero-price row is invisible by construction" now needs
splitting in two. Verified by reading `origin/main`, not from the commit
message:

| surface | still excludes Amazon? | why |
|---|---|---|
| search, homepage deals, series pages | **yes** | key on `price_amount > 0` |
| JSON-LD offers | **yes** | same |
| price-history sparkline | **yes** | licence 2(y) forbids price tracking |
| offer monitoring / coverage counts | **yes** | same |
| product page comparison table | **no** | reads the snapshot |
| product page hero / "Best price" | **no** | competes on equal terms |

The exclusion was never really about the column. It holds for those surfaces
because none of them can carry the timestamp and disclaimers Amazon's licence
requires next to a price. The product page can, so it is the one place allowed
to show one.

## 2. A fresh snapshot moves the row out of "More retailers"

The mechanism section above says a verified row renders as a chip in the
*More retailers* strip. That is still what `getDynamicLinks` selects, but the
page now splits those rows in two (`app/product/[slug]/page.tsx`):
`freshAmazonOffers()` lifts any row carrying a snapshot younger than **23h**
into the priced comparison, and only the remainder stay as
**This edition ↗** chips.

Consequences worth knowing before debugging a "missing" chip:

- A fresh Amazon price makes the chip **disappear** from *More retailers* —
  the row has not gone, it has been promoted.
- Past **23h** at render, or **24h** in the browser, the row leaves the table
  and reverts to a chip. Both gates sit inside the licence's 24h cache limit.
- `IN_STOCK` is required for the hero slot; `LEADTIME` maps to `UNKNOWN`, which
  is shown in the table but can never earn "Best price" or the hero. Cheapest
  wins the slot, and a tie keeps it with the stored listing.
- Non-orderable availability stores **no price at all**, so the row stays an
  ordinary chip and makes no claim either way.

## 3. The eligibility gate is dispatched items, and we were one short

This document reports "0 clicks and 0 sales" for the trailing 30 days on
29 November, which was accurate and is also the least useful framing of it.
#74 established what Amazon actually counts: **dispatched items in a rolling
30-day window.** The best window this year held **9 against 14 orders**
(10–29 September). `getItems` still returns HTTP 403
`AccessDeniedException` / `AssociateNotEligible` (checked 2026-12-03).

That changes the shape of the problem recorded above. The threshold was never
remote — it was missed by one dispatch, in a window that closed before these
links existed. The eleven links are the only mechanism that can reopen it, and
on 30 November no real visitor had yet clicked one.

## What is unchanged

The 11 verified pairs, the registry rules, the corpse guard, the chip copy, the
sweep exemption, and the £0 cost. No Amazon price has ever been displayed, and
none can be until Amazon lifts the 403.
