/**
 * test-amazon-in-box.tsx — Amazon UK sits inside the retailer box, once.
 *
 * Founder brief 13 Dec 2026: the bordered box wraps OffersTable, but the
 * unpriced Amazon link rendered below it under "More retailers". Amazon must
 * be one neutral row inside the table: no price, no "Best price", no change to
 * tracked counts, through /go (which applies the UK Associates tag), with the
 * Associates statement beside it. Other link-only retailers keep their chips.
 *
 * Offline: renders the real component to static markup. No DB, no network.
 * Run: npm run test:amazon-in-box
 */
import { renderToStaticMarkup } from 'react-dom/server'
import OffersTable, { type OfferRow } from '@/components/OffersTable'
import { splitAmazonCheckLink } from '@/lib/amazonCheckRow'

let pass = 0, fail = 0
const check = (name: string, ok: boolean, extra = '') => {
  if (ok) { pass++; console.log(`  ✓ ${name}`) }
  else { fail++; console.log(`  ✗ ${name}${extra ? ` — ${extra}` : ''}`) }
}
const count = (s: string, needle: string) => s.split(needle).length - 1

const AMZ = 'amazon.co.uk'
const link = (id: string, name: string, domain: string, verified = false) => ({
  id, retailerUrl: `https://${domain}/x`, rawData: verified ? { linkOnlyVerified: true } : {},
  retailer: { name, domain, trustScore: 50 },
})
const offer = (id: string, name: string, price: number): OfferRow => ({
  listingId: id, retailerName: name, retailerUrl: 'https://x', condition: 'NEW',
  conditionDetail: null, priceAmount: price, currency: 'GBP', shippingAmount: 0,
  stockStatus: 'IN_STOCK', lastSeenAt: new Date().toISOString(), trustScore: 80,
})

console.log('\nSplitting link-only rows')
{
  const links = [link('fp', 'Forbidden Planet', 'forbiddenplanet.com'), link('a1', 'Amazon UK', AMZ, true), link('a2', 'Amazon UK', AMZ)]
  const { amazon, others } = splitAmazonCheckLink(links, new Set())
  check('Amazon leaves the external chip list', others.every(l => l.retailer.domain !== AMZ))
  check('other link-only retailers keep their chips', others.length === 1 && others[0].id === 'fp')
  check('exactly one Amazon row is chosen', amazon !== null)
  check('a verified exact edition wins over a search link', amazon?.listingId === 'a1' && amazon.destination === 'This edition')
  const s = splitAmazonCheckLink([link('a2', 'Amazon UK', AMZ)], new Set())
  check('an unverified link is labelled honestly as a search', s.amazon?.destination === 'Search results')
  const priced = splitAmazonCheckLink([link('a1', 'Amazon UK', AMZ, true)], new Set(['a1']))
  check('a freshly priced Amazon row is not repeated as a check row', priced.amazon === null && priced.others.length === 0)
  check('no Amazon link → no row', splitAmazonCheckLink([link('fp', 'FP', 'forbiddenplanet.com')], new Set()).amazon === null)
}

const amazonCheck = { listingId: 'a1', retailerName: 'Amazon UK', destination: 'This edition' as const }

console.log('\nRow inside the table, alongside priced retailers')
{
  const html = renderToStaticMarkup(
    <OffersTable offers={[offer('w', 'Waterstones', 20), offer('b', 'Blackwells', 18)]} amazonCheck={amazonCheck} />,
  )
  check('one Amazon row, through /go', count(html, 'href="/go/a1"') === 1)
  check('row is sponsored and opens a new tab', /href="\/go\/a1" target="_blank" rel="noopener noreferrer sponsored"/.test(html))
  check('row says "Check price", with the destination', html.includes('Check price') && html.includes('This edition'))
  check('Amazon row comes after the priced rows', html.indexOf('/go/a1') > html.indexOf('/go/w') && html.indexOf('/go/a1') > html.indexOf('/go/b'))
  check('"Best price" stays on one priced row only', count(html, '>Best price<') === 1)
  check('tab counts ignore the Amazon row', html.includes('(2)') && !html.includes('(3)'))
  check('no £0 or placeholder price', !html.includes('£0.00'))
  check('Associates statement is shown', html.includes('As an Amazon Associate, Catch Comics earns from qualifying purchases.'))
  check('aria-label is honest about no price', html.includes('aria-label="Amazon UK — no tracked price, check price on Amazon — This edition"'))
}

console.log('\nNo tracked prices: row still offered, empty copy kept')
{
  const html = renderToStaticMarkup(<OffersTable offers={[]} amazonCheck={amazonCheck} />)
  check('truthful empty copy is preserved', html.includes('No all listings available.'))
  check('Amazon row still available', count(html, 'href="/go/a1"') === 1)
}

console.log('\nWithout an Amazon link nothing changes')
{
  const html = renderToStaticMarkup(<OffersTable offers={[offer('w', 'Waterstones', 20)]} />)
  check('no Amazon row', !html.includes('Check price'))
  check('no Associates statement', !html.includes('As an Amazon Associate'))
}

console.log(`\n${pass} passed, ${fail} failed`)
if (fail > 0) process.exit(1)
