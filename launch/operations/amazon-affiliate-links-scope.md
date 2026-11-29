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

### First verified pair

| | |
|---|---|
| canonical | Akira Hardcover Collection Volume 1, ISBN 9781646511341, Hardcover |
| candidate | ISBN-10 conversion gave `1646511344` |
| verified | `amazon.co.uk/dp/1646511344` states ISBN-10 `1646511344`, ISBN-13 `978-1646511341`, Kodansha Comics, **Book 1 of 6: AKIRA**, hardcover |
| checked | 29 November 2026 |

ISBN, volume and format all match. The conversion was the hypothesis; the page
was the proof.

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
- Coverage is one pair today. It grows only as fast as pairs are verified, by
  deliberate choice.
- The chip renders `{retailer.name}` plus **"Search ↗"**, which is wrong for a
  direct `/dp/` link. One line of copy, not yet changed.

## Cost

£0. No API, no feed, no new subscription. The only external call is loading an
Amazon product page by hand to verify a pair.

## Sequence

1. `npm run amazon:link:dry` — confirms the retailer is active, the affiliate
   tag survives `/go` wrapping, and prints what would be written.
2. `npm run amazon:link` — publish.
3. Verify the public page shows the Amazon chip and that `/go` lands on the
   verified destination with the tag attached.
4. Watch `/go` Amazon clicks in `npm run amazon:status` (all-time and 30-day).
5. At 10 qualifying sales in a rolling 30 days, re-run
   `npm run amazon:creators:test`.

The PartnerBoost enquiry for a real books feed stays open regardless, with its
**8 December** follow-up. That is the route to prices; this is not.
