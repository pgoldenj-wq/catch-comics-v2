# Amazon UK links on product pages — scope

**Status: proposed, not built.** Written 29 November 2026.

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
unreachable by construction, not by weak traffic. This scope builds that stage
and nothing else.

## What it is, and is not

- **Is:** one link-only Amazon entry per eligible product, carrying **no
  price**, rendered in the "More retailers" strip that already exists.
- **Is not:** a price, an `OffersTable` change, a schema change, a new API, or
  any spend.

## Mechanism — almost entirely existing parts

1. **ISBN-13 → ASIN, by arithmetic.** For a `978` ISBN the ISBN-10 *is* the
   Amazon ASIN: drop the prefix, recompute the check digit, giving
   `https://www.amazon.co.uk/dp/<isbn10>`. Verified against two independently
   known pairs (`9780306406157 → 0306406152`, `9781861972712 → 1861972717`)
   and against a catalogue title (`9781646511341 → 1646511344`, Akira HC Vol 1).
   This is derivation, not edition guessing.
2. **Store as a zero-price listing** on the `amazon.co.uk` retailer.
3. **It renders itself.** `getDynamicLinks` in `app/product/[slug]/page.tsx`
   already selects exactly `deletedAt: null, priceAmount: { lte: 0 },
   retailer: { isActive: true }`.
4. **Tracking already works.** `/go/{listingId}` logs the click, and
   `lib/affiliate.ts` `case 'amazon'` appends `tag=<associateId>` to a `/dp/`
   URL.

## Why it cannot publish a false price

Every priced surface requires `price_amount > 0` — `OffersTable`, the hero
price, the JSON-LD offers. A zero-price row is structurally invisible to all
three. The failure we care most about is unreachable by construction rather
than by discipline.

## Settle these first

`npm run amazon:status` (read-only) answers all three; the ISBN split was
added to it in this PR.

1. **Is `amazon.co.uk` `isActive`?** If false, nothing renders at all.
2. **Does it carry `affiliateNetwork='amazon'` and the associate tag?** The
   report already wraps a sample URL and states whether the tag survives.
3. **Coverage: how many canonicals are 978 versus 979-8?** Unmeasured so far.
   979-8 has **no ISBN-10 at all** and is common on recent indie and manga
   printings, so the excluded share could be large. If most of the catalogue is
   979-8, this plan covers a minority and should be judged on that basis.

## The real risk: the sweep will delete these rows

`lib/inngest/functions/cleanup-stale.ts` soft-deletes any listing whose
`lastSeenAt` is older than 30 days, with **no exemption for zero-price rows**.
Created once, every Amazon link would silently disappear after 30 days — the
same shape of failure as the retention sweep that zeroed pricing.

Two options:

- **(a) Exempt zero-price link rows from the sweep.** Defensible: a derived
  `/dp/` URL is a function of an ISBN that does not change, so it has no
  freshness to lose. Cheaper and more honest.
- **(b) Re-stamp `lastSeenAt` on a schedule.** Keeps the sweep untouched but
  invents activity that did not happen.

(a) is recommended. Either way it is a deliberate change to a shared job, which
is why it is in this scope rather than assumed.

## Copy

The chip renders `{retailer.name}` plus **"Search ↗"**. For a `/dp/` link that
word is wrong — it is a direct edition link, not a search. One line, either
changed or made conditional on the listing type.

## Honest limitations

- A `/dp/` link for an ISBN Amazon does not stock lands on a "not found" page.
  Verifying would mean fetching Amazon product pages at scale, which is
  scraping; not proposed here.
- **No price is shown.** This does not satisfy "see a genuine Amazon UK price".
  It is the precondition for ever being allowed to.
- 979-8 editions get nothing, deliberately. A keyword search link would be a
  guess at the edition, and guessing editions is out of bounds.

## Sequence

1. `npm run amazon:status` — settle the three blockers, size the coverage.
2. Dry-run the link builder over a handful of products.
3. Ship, verify on production, keep the existing design.
4. Watch `/go` Amazon clicks — `amazon:status` already reports all-time and 30-day.
5. At 10 qualifying sales in a rolling 30 days, re-run `npm run amazon:creators:test`.
