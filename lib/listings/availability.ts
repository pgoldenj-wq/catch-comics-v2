/**
 * lib/listings/availability.ts — one definition of "a shopper can buy this".
 *
 * Sibling to trustedPrice.ts, which answers the other half of the same
 * question: that module decides whether an *amount* may be shown, this one
 * decides whether the offer behind it can actually be bought. A row needs
 * both before it may be presented as a purchasable price.
 *
 * WHY THIS EXISTS
 * ───────────────
 * The same three-status set was written out by hand in three places that have
 * to agree: the product page (hero price + JSON-LD offers), the offers table
 * ("Best price"), and the series grid ("from £X"). On 2026-11-29 they did not
 * agree. `OffersTable` had no availability test at all, so it badged
 * "Best price" on a Travelling Man row the retailer reported as sold out,
 * while the hero on the same page — gated on this exact set — quoted a
 * different, higher, buyable price. One page, two answers.
 *
 * Fixing the table meant writing the set a third time, which is a drift
 * waiting to happen. It lives here now so the next edit happens once.
 *
 * WHAT COUNTS
 * ───────────
 * A positive allow-list, never a deny-list. `UNKNOWN` is not purchasable:
 * dynamic-link stubs and feeds that carry no availability land there, and
 * treating "we don't know" as "yes" is how a shopper gets sent to a sold-out
 * page. An unrecognised status is not purchasable for the same reason.
 *
 * Note the asymmetry this enables, and keep it: NOT purchasable is not the
 * same as sold out. Only an explicit `OUT_OF_STOCK` says sold out. Everything
 * else is absence of a claim — see the 2026-06-15 note in OffersTable.tsx for
 * why asserting availability from unreliable data is worse than silence.
 *
 * DELIBERATELY NOT USING THIS (checked 2026-11-29, each is a different rule)
 * ─────────────────────────────────────────────────────────────────────────
 *   - app/api/homepage-deals/route.ts — `stock_status = 'IN_STOCK'` only.
 *     Stricter on purpose: a pre-order is not a deal.
 *   - lib/search/score.ts:73 — IN_STOCK/LOW_STOCK only, excluding PREORDER,
 *     because it counts stock on hand for scoring, not buyability.
 *   - lib/inngest/functions/cleanup-stale.ts — the same three statuses as a
 *     Prisma filter, but it is asking "did this row claim to be available
 *     before we swept it", which is a question about history, not a shopper.
 *   - lib/search/queryA.ts — same three statuses in tuned SQL.
 *
 * The first two would change behaviour if unified; the last two are only
 * reachable from SQL or a write job. If this set ever changes, re-read those
 * four and decide each on its own.
 */

/**
 * Stock statuses that mean a shopper can buy the offer right now.
 *
 * Mirrors `PURCHASABLE_KLASSES` in lib/retailers/shopify-verify.ts, which
 * draws the same line one layer down: a live read can be trustworthy and
 * still not be a purchasable offer.
 */
export const PURCHASABLE_STATUSES: ReadonlySet<string> = new Set([
  'IN_STOCK',
  'LOW_STOCK',
  'PREORDER',
])

/** Can a shopper buy an offer in this stock status right now? */
export function isPurchasableStatus(status: string | null | undefined): boolean {
  return status != null && PURCHASABLE_STATUSES.has(status)
}
