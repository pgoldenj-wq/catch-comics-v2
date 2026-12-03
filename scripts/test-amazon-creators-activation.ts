/**
 * test-amazon-creators-activation.ts — offline regression tests for the Amazon
 * Creators API price path. No network, no database, no credentials: fetch is
 * mocked and every fixture follows Amazon's documented response shapes
 * (creatorsapi/docs: get-items, offersV2, processing-of-errors,
 * error-codes-and-messages).
 *
 * Guards the defects found on 2026-12-03 that would have kept prices off the
 * site even after Amazon granted access:
 *   • the response wrapper is `itemsResult` in Amazon's examples — the client
 *     read only `itemResults`, so every item would have looked missing;
 *   • availability.type is an enum (IN_STOCK…) — the adapter matched the
 *     PA-API 5.0 value "Now", so every in-stock offer read UNKNOWN;
 *   • a 403 was retried three times, spending calls on a fixed answer;
 *   • partnerType (a PA-API 5.0 field) was sent though GetItems does not
 *     document it.
 *
 * Run:  npm run test:amazon:creators
 */

// Fake, credential-shaped values so the client can build a request. They are
// never sent anywhere: fetch is replaced below before any call is made.
process.env.AMAZON_CREATORS_CLIENT_ID = 'amzn1.application-oa2-client.offline-test'
process.env.AMAZON_CREATORS_CLIENT_SECRET = 'amzn1.oa2-cs.v1.offline-test-secret'
process.env.AMAZON_CREATORS_CREDENTIAL_VERSION = '3.2'
process.env.AMAZON_CREATORS_MARKETPLACE = 'www.amazon.co.uk'
process.env.AMAZON_UK_ASSOCIATE_TAG = 'catchcomics-21'

import {
  getItems,
  itemsOf,
  normaliseItem,
  selectListing,
  clearTokenCache,
  redact,
  OFFER_RESOURCES,
  AmazonCreatorsAccessError,
  AmazonCreatorsThrottleError,
  type RawItem,
  type AmazonCreatorsItem,
} from '../lib/amazonCreators'
import {
  amazonStockStatus,
  readAmazonOffer,
  isAmazonOfferFresh,
  formatAmazonAsOf,
  AMAZON_OFFER_RENDER_MAX_AGE_MS,
  AMAZON_OFFER_DISPLAY_MAX_AGE_MS,
  AMAZON_PRICE_DISCLAIMER,
  AMAZON_CONTENT_NOTICE,
} from '../lib/amazonOffer'
import { decideOffer } from '../lib/amazonCreatorsRefresh'

let failures = 0
let passes = 0
function check(label: string, ok: boolean, detail = ''): void {
  if (ok) passes++
  else failures++
  console.log(`  ${ok ? '✓' : '✗'} ${label}${!ok && detail ? ` — ${detail}` : ''}`)
}

// ── Fixtures ────────────────────────────────────────────────────────────────

/** The documented offersV2 sample, re-expressed for a UK book. */
function bookItem(asin: string, listing: Partial<Record<string, unknown>> = {}): RawItem {
  return {
    asin,
    detailPageURL: `https://www.amazon.co.uk/dp/${asin}?tag=catchcomics-21`,
    itemInfo: { title: { displayValue: 'Saga Volume 1' } },
    offersV2: {
      listings: [
        {
          availability: { maxOrderQuantity: 10, minOrderQuantity: 1, type: 'IN_STOCK' },
          condition: { value: 'New', subCondition: 'Unknown' },
          isBuyBoxWinner: true,
          merchantInfo: { name: 'Amazon.co.uk' },
          price: { money: { amount: 9.99, currency: 'GBP', displayAmount: '£9.99' } },
          violatesMAP: false,
          ...listing,
        },
      ],
    },
  }
}

function item(over: Partial<AmazonCreatorsItem> = {}): AmazonCreatorsItem {
  return {
    asin: '1607062011', title: 'Saga Volume 1', detailPageUrl: null, imageUrl: null,
    priceAmount: '9.99', priceCurrency: 'GBP', availability: 'IN_STOCK', availabilityType: 'IN_STOCK',
    condition: 'New', subCondition: 'Unknown', merchantName: 'Amazon.co.uk', isBuyBoxWinner: true,
    listingCount: 1, isbn13: null, ean: null, ...over,
  }
}

const SAGA = { asin: '1607062011', canonicalIsbn13: '9781607062011' }
const FETCHED = new Date('2026-12-03T16:02:04.000Z')

// ── Mocked transport ────────────────────────────────────────────────────────

type Handler = (url: string, init: RequestInit) => Response
const calls: Array<{ url: string; body: unknown; headers: Record<string, string> }> = []
let apiHandler: Handler = () => new Response('{}', { status: 200 })

globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
  const headers = (init.headers ?? {}) as Record<string, string>
  const body = typeof init.body === 'string' ? JSON.parse(init.body) : null
  calls.push({ url, body, headers })
  if (url === 'https://api.amazon.co.uk/auth/o2/token') {
    return new Response(
      JSON.stringify({ access_token: 'Atza|offline-test-token-not-real', token_type: 'bearer', expires_in: 3600, scope: 'creatorsapi::default' }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }
  if (url === 'https://creatorsapi.amazon/catalog/v1/getItems') return apiHandler(url, init)
  throw new Error(`test made an unexpected request to ${url}`)
}) as typeof fetch

const apiCalls = () => calls.filter(c => c.url.endsWith('/getItems'))
function reset(handler: Handler): void {
  calls.length = 0
  clearTokenCache()
  apiHandler = handler
}
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })

// ── Tests ───────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  console.log('\nAmazon Creators API — offline activation tests\n')

  console.log('Response parsing')
  const a = bookItem('1607062011')
  check('reads the documented `itemsResult` wrapper', itemsOf({ itemsResult: { items: [a] } }).length === 1)
  check('still reads `itemResults` (reference-page spelling)', itemsOf({ itemResults: { items: [a] } }).length === 1)
  check('empty response → no items, no throw', itemsOf({}).length === 0)

  const n = normaliseItem(a)!
  check('price from price.money.amount', n.priceAmount === '9.99' && n.priceCurrency === 'GBP', JSON.stringify(n))
  check('availability.type kept as the enum', n.availabilityType === 'IN_STOCK')
  check('merchant and Buy Box carried through', n.merchantName === 'Amazon.co.uk' && n.isBuyBoxWinner === true)
  check('offersV2: null → no price', normaliseItem({ asin: 'X', offersV2: null })?.priceAmount === null)

  console.log('\nOffer selection (lowest NEW price, per the UK comparison rule)')
  const pick = selectListing([
    { condition: { value: 'Used' }, price: { money: { amount: 5, currency: 'GBP' } } },
    { condition: { value: 'New' }, price: { money: { amount: 11, currency: 'GBP' } }, violatesMAP: true },
    { condition: { value: 'New' }, price: { money: { amount: 12.5, currency: 'GBP' } }, isBuyBoxWinner: false, merchantInfo: { name: 'Seller' } },
    { condition: { value: 'New' }, price: { money: { amount: 12.5, currency: 'GBP' } }, isBuyBoxWinner: true, merchantInfo: { name: 'Amazon.co.uk' } },
  ])
  check('ignores Used and MAP-hidden prices; Buy Box breaks a tie', pick?.merchantInfo?.name === 'Amazon.co.uk', JSON.stringify(pick))
  check('Used-only → nothing to show', selectListing([{ condition: { value: 'Used' }, price: { money: { amount: 3 } } }]) === null)
  check('zero price → nothing to show', selectListing([{ condition: { value: 'New' }, price: { money: { amount: 0 } } }]) === null)

  console.log('\nAvailability mapping (OffersV2 enum → site stock vocabulary)')
  const expect: Array<[string | null, string]> = [
    ['IN_STOCK', 'IN_STOCK'], ['IN_STOCK_SCARCE', 'LOW_STOCK'], ['PREORDER', 'PREORDER'],
    ['AVAILABLE_DATE', 'PREORDER'], ['LEADTIME', 'UNKNOWN'], ['OUT_OF_STOCK', 'OUT_OF_STOCK'],
    ['UNAVAILABLE', 'OUT_OF_STOCK'], ['UNKNOWN', 'UNKNOWN'], [null, 'UNKNOWN'], ['Now', 'UNKNOWN'],
  ]
  for (const [input, want] of expect) {
    check(`${input ?? 'null'} → ${want}`, amazonStockStatus(input) === want, amazonStockStatus(input))
  }

  console.log('\nStore decision (edition, currency, condition, availability)')
  const ok = decideOffer(SAGA, item(), FETCHED)
  check('valid offer is stored with Amazon\'s fetch time',
    ok.kind === 'offer' && ok.offer.amount === '9.99' && ok.offer.stockStatus === 'IN_STOCK' && ok.offer.fetchedAt === FETCHED.toISOString(),
    JSON.stringify(ok))
  check('not returned → nothing stored', decideOffer(SAGA, undefined, FETCHED).kind === 'no-offer')
  check('answer for another ASIN → nothing stored', decideOffer(SAGA, item({ asin: '1607066017' }), FETCHED).kind === 'no-offer')
  check('ASIN whose ISBN is another edition → nothing stored',
    decideOffer({ asin: '1607062011', canonicalIsbn13: '9781534300026' }, item(), FETCHED).kind === 'no-offer')
  check('Amazon-reported ISBN disagrees → nothing stored',
    decideOffer(SAGA, item({ isbn13: '9781534300026' }), FETCHED).kind === 'no-offer')
  check('B0 ASIN (no ISBN-10) relies on the verified pair',
    decideOffer({ asin: 'B0TESTASIN', canonicalIsbn13: '9798888888888' }, item({ asin: 'B0TESTASIN' }), FETCHED).kind === 'offer')
  check('non-GBP → nothing stored', decideOffer(SAGA, item({ priceCurrency: 'USD' }), FETCHED).kind === 'no-offer')
  check('no price → nothing stored', decideOffer(SAGA, item({ priceAmount: null }), FETCHED).kind === 'no-offer')
  check('OUT_OF_STOCK → nothing stored (no claim either way)',
    decideOffer(SAGA, item({ availabilityType: 'OUT_OF_STOCK' }), FETCHED).kind === 'no-offer')
  const lead = decideOffer(SAGA, item({ availabilityType: 'LEADTIME' }), FETCHED)
  check('LEADTIME → stored but never claimed in stock', lead.kind === 'offer' && lead.offer.stockStatus === 'UNKNOWN')
  check('implausible price → nothing stored', decideOffer(SAGA, item({ priceAmount: '1500.00' }), FETCHED).kind === 'no-offer')

  console.log('\nSnapshot validation (a broken snapshot can only hide a price)')
  const good = { amazonOffer: { ...(ok.kind === 'offer' ? ok.offer : {}) }, linkOnlyVerified: true }
  check('valid snapshot reads back', readAmazonOffer(good)?.amount === '9.99')
  const bad = (patch: Record<string, unknown>) => readAmazonOffer({ amazonOffer: { ...good.amazonOffer, ...patch } })
  check('USD rejected', bad({ currency: 'USD' }) === null)
  check('£0.00 rejected', bad({ amount: '0.00' }) === null)
  check('unformatted amount rejected', bad({ amount: '9.9' }) === null)
  check('foreign source rejected (e.g. Rainforest)', bad({ source: 'rainforest' }) === null)
  check('missing timestamp rejected', bad({ fetchedAt: undefined }) === null)
  check('unknown stock status rejected', bad({ stockStatus: 'SOMETIMES' }) === null)
  check('row without a snapshot → no price', readAmazonOffer({ linkOnlyVerified: true }) === null)
  check('null rawData → no price', readAmazonOffer(null) === null)

  console.log('\nFreshness (Amazon UK licence: at most 24h)')
  const now = FETCHED.getTime()
  const h = 60 * 60 * 1000
  const at = (ms: number) => new Date(ms).toISOString()
  check('22h old renders', isAmazonOfferFresh(at(now - 22 * h), now, AMAZON_OFFER_RENDER_MAX_AGE_MS))
  check('23.5h old does not render on the server', !isAmazonOfferFresh(at(now - 23.5 * h), now, AMAZON_OFFER_RENDER_MAX_AGE_MS))
  check('23.5h old may stay on a cached page', isAmazonOfferFresh(at(now - 23.5 * h), now, AMAZON_OFFER_DISPLAY_MAX_AGE_MS))
  check('25h old is removed in the browser', !isAmazonOfferFresh(at(now - 25 * h), now, AMAZON_OFFER_DISPLAY_MAX_AGE_MS))
  check('stamped 10 min in the future → rejected', !isAmazonOfferFresh(at(now + 10 * 60_000), now, AMAZON_OFFER_DISPLAY_MAX_AGE_MS))
  check('2 min clock skew tolerated', isAmazonOfferFresh(at(now + 2 * 60_000), now, AMAZON_OFFER_DISPLAY_MAX_AGE_MS))

  console.log('\nRequired wording')
  check('winter stamp in GMT', formatAmazonAsOf('2026-12-03T16:02:04.420Z') === '3 Dec 16:02 GMT', formatAmazonAsOf('2026-12-03T16:02:04.420Z'))
  check('summer stamp in BST', formatAmazonAsOf('2026-07-15T12:00:00.000Z') === '15 Jul 13:00 BST', formatAmazonAsOf('2026-07-15T12:00:00.000Z'))
  check('2(i) disclaimer text', AMAZON_PRICE_DISCLAIMER.includes('accurate as of the date/time indicated and are subject to change')
    && AMAZON_PRICE_DISCLAIMER.includes('displayed on Amazon.co.uk at the time of purchase will apply'))
  check('2(k) notice text', AMAZON_CONTENT_NOTICE.startsWith('CERTAIN CONTENT THAT APPEARS ON THIS SITE COMES FROM AMAZON.'))

  console.log('\nTransport contract (mocked fetch — no network)')

  reset(() => json(403,
    { type: 'AccessDeniedException', reason: 'AssociateNotEligible', message: 'Your account does not currently meet the eligibility requirements.' },
    { 'x-amzn-requestid': 'req-403-test', date: 'Thu, 03 Dec 2026 16:02:04 GMT' }))
  let accessErr: unknown = null
  try { await getItems(['1607062011'], { resources: OFFER_RESOURCES, condition: 'New' }) } catch (err) { accessErr = err }
  check('403 → AmazonCreatorsAccessError with Amazon\'s reason',
    accessErr instanceof AmazonCreatorsAccessError && accessErr.reason === 'AssociateNotEligible' && accessErr.isEligibilityBlock,
    String(accessErr))
  check('403 carries the request id', accessErr instanceof AmazonCreatorsAccessError && accessErr.requestId === 'req-403-test')
  check('403 is NOT retried (exactly one getItems call)', apiCalls().length === 1, `${apiCalls().length} calls`)

  const sent = apiCalls()[0]
  const body = sent?.body as Record<string, unknown> | undefined
  check('request omits partnerType (not a GetItems field)', body !== undefined && !('partnerType' in body))
  check('request asks for New condition only', body?.condition === 'New')
  check('request carries partner tag and marketplace',
    body?.partnerTag === 'catchcomics-21' && body?.marketplace === 'www.amazon.co.uk' && sent?.headers['x-marketplace'] === 'www.amazon.co.uk')
  check('request asks for no images', Array.isArray(body?.resources) && !(body!.resources as string[]).some(r => r.startsWith('images')))
  check('Authorization is a plain Bearer token (no Version suffix)', /^Bearer [^,]+$/.test(sent?.headers.Authorization ?? ''))

  reset(() => json(404, { type: 'ResourceNotFoundException', message: 'No items found for the requested item IDs.', resourceType: 'Item' }))
  const none = await getItems(['1607062011'], { resources: OFFER_RESOURCES })
  check('404 → empty result, ASIN reported missing', none.items.length === 0 && none.missingAsins[0] === '1607062011')

  let firstCall = true
  reset(() => {
    if (firstCall) { firstCall = false; return json(401, { type: 'UnauthorizedException', reason: 'TokenExpired', message: 'Authentication token has expired.' }) }
    return json(200, {
      errors: [{ code: 'InvalidParameterValue', message: 'The ItemIds B000000000 provided in the request is invalid.' }],
      itemsResult: { items: [bookItem('1607062011')] },
    })
  })
  const partial = await getItems(['1607062011', 'B000000000'], { resources: OFFER_RESOURCES })
  check('401 → one token refresh, then success', apiCalls().length === 2 && calls.filter(c => c.url.endsWith('/token')).length === 2)
  check('partial 200: valid item kept, invalid one reported', partial.items.length === 1 && partial.errors[0]?.code === 'InvalidParameterValue'
    && partial.missingAsins.includes('B000000000'))

  reset(() => json(429, { type: 'ThrottleException', message: 'Rate exceeded', retryAfterSeconds: 60 }))
  let throttle: unknown = null
  const t0 = Date.now()
  try { await getItems(['1607062011']) } catch (err) { throttle = err }
  check('429 with a long retryAfter fails fast instead of sleeping', throttle instanceof AmazonCreatorsThrottleError && Date.now() - t0 < 5_000 && apiCalls().length === 1)

  console.log('\nSecret hygiene')
  check('bearer tokens are redacted', redact('Bearer Atza|abcdefghijklmnopqrstuvwxyz').includes('[REDACTED]'))
  check('client secrets are redacted', !redact('amzn1.oa2-cs.v1.offline-test-secret').includes('offline-test-secret'))

  console.log(`\n${failures === 0 ? 'PASS' : 'FAIL'} — ${passes} passed, ${failures} failed\n`)
}

main()
  .catch(err => {
    failures++
    console.error(`FATAL: ${err instanceof Error ? err.stack : String(err)}`)
  })
  .finally(() => process.exit(failures > 0 ? 1 : 0))
