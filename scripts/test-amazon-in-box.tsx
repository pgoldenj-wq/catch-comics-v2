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
import { splitAmazonCheckLink, amazonRowInBoxEnabled } from '@/lib/amazonCheckRow'

let pass = 0, fail = 0
const check = (name: string, ok: boolean, extra = '') => {
  if (ok) { pass++; console.log(`  ✓ ${name}`) }
  else { fail++; console.log(`  ✗ ${name}${extra ? ` — ${extra}` : ''}`) }
}
const count = (s: string, needle: string) => s.split(needle).length - 1

const AMZ = 'amazon.co.uk'
const TAG = 'catchcomics-21'
const ISBN_978 = '9781646511341'   // AKIRA Hardcover Collection 1 (registry)
const ISBN_979 = '9798855430264'   // Once Upon a Witch's Death Vol. 2 (registry)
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
  check('a verified exact edition wins, through /go', amazon?.href === '/go/a1' && amazon.destination === 'This edition')
  const v2 = splitAmazonCheckLink(links, new Set(), { isbn13: ISBN_979, tag: TAG })
  check('a verified edition also beats a generated ISBN search', v2.amazon?.href === '/go/a1')
  const s = splitAmazonCheckLink([link('a2', 'Amazon UK', AMZ)], new Set())
  check('an unverified stored link without an ISBN is labelled as a search', s.amazon?.href === '/go/a2' && s.amazon.destination === 'Search results')
  const priced = splitAmazonCheckLink([link('a1', 'Amazon UK', AMZ, true)], new Set(['a1']))
  check('a freshly priced Amazon row is not repeated as a check row', priced.amazon === null && priced.others.length === 0)
  check('no Amazon link and no ISBN → no row', splitAmazonCheckLink([link('fp', 'FP', 'forbiddenplanet.com')], new Set()).amazon === null)
}

console.log('\nGenerated Amazon.co.uk search by ISBN')
{
  const search = (isbn13: string | null, tag: string | null | undefined) =>
    splitAmazonCheckLink([link('fp', 'FP', 'forbiddenplanet.com')], new Set(), { isbn13, tag }).amazon
  for (const isbn of [ISBN_978, ISBN_979]) {
    const a = search(isbn, TAG)
    const u = a ? new URL(a.href) : null
    check(`${isbn.slice(0, 3)} ISBN → https www.amazon.co.uk /s`, !!u && u.protocol === 'https:' && u.host === 'www.amazon.co.uk' && u.pathname === '/s')
    check(`${isbn.slice(0, 3)} ISBN → k is the exact ISBN-13`, u?.searchParams.get('k') === isbn)
    check(`${isbn.slice(0, 3)} ISBN → tag=catchcomics-21 exactly once`, u?.searchParams.getAll('tag').length === 1 && u?.searchParams.get('tag') === TAG)
    check(`${isbn.slice(0, 3)} ISBN → labelled "Search by ISBN"`, a?.destination === 'Search by ISBN')
  }
  check('hyphenated ISBN is normalised before use', new URL(search('978-1-64651-134-1', TAG)!.href).searchParams.get('k') === ISBN_978)
  check('missing tag → no untagged link', search(ISBN_978, undefined) === null && search(ISBN_978, '') === null)
  check('a US -20 tag is refused for amazon.co.uk', search(ISBN_978, 'catchcomics-20') === null)
  check('a bad checksum ISBN → no row', search('9781646511342', TAG) === null)
  check('a non-book EAN → no row', search('5012345678900', TAG) === null)
}

console.log('\nDefault-off guard')
{
  check('off when unset', amazonRowInBoxEnabled({}) === false)
  check('off for "true", "yes", "0"', ['true', 'yes', '0', ' 1'].every(v => amazonRowInBoxEnabled({ AMAZON_ROW_IN_BOX: v }) === false))
  check('on only for exactly "1"', amazonRowInBoxEnabled({ AMAZON_ROW_IN_BOX: '1' }) === true)
}

const amazonCheck = { href: '/go/a1', retailerName: 'Amazon UK', destination: 'This edition' as const }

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
  check('Associates s.5 statement, exact wording, marked as an ad', html.includes('Ad: As an Amazon Associate I earn from qualifying purchases.'))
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
