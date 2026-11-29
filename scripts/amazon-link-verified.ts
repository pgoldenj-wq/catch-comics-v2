#!/usr/bin/env tsx
/**
 * amazon-link-verified.ts — publish VERIFIED Amazon UK affiliate links.
 *
 * Creates one link-only `retailer_listings` row per verified ISBN-ASIN pair,
 * so the existing "More retailers" strip on the product page renders an exact
 * edition link to Amazon UK. It publishes NO price.
 *
 *   npm run amazon:link:dry                 report only, writes nothing
 *   npm run amazon:link                     apply
 *   npm run amazon:link -- --retire <ASIN>  withdraw one destination
 *
 * WHY THESE ROWS ARE SAFE
 * -----------------------
 * price_amount is 0, and every priced surface requires price_amount > 0:
 * OffersTable, the hero price, the JSON-LD offers, the "Best price" badge and
 * the coverage counts. A zero-price row is invisible to all of them by
 * construction, so this cannot publish an Amazon price we do not have.
 * stock_status stays UNKNOWN because we genuinely do not know it.
 *
 * WHAT "VERIFIED" MEANS
 * ---------------------
 * Converting an ISBN-13 to an ISBN-10 yields a CANDIDATE ASIN, never a fact.
 * A pair counts as verified only once Amazon's own product page states the
 * same ISBN-13 and its title, volume and format match the canonical record.
 * That judgement lives in launch/operations/amazon-verified-asins.json with
 * its evidence; this script refuses anything that is not in there.
 */

import { readFileSync }      from 'node:fs'
import { join }              from 'node:path'
import { prisma }            from '../lib/prisma'
import { makeCanonicalSlug } from '../lib/adapters/shared/matching'
import type { Prisma }       from '@prisma/client'

const WRITE  = process.argv.includes('--write')
const RETIRE = (() => {
  const i = process.argv.indexOf('--retire')
  return i >= 0 ? (process.argv[i + 1] ?? '').trim().toUpperCase() : null
})()

const DOMAIN   = 'amazon.co.uk'
const REGISTRY = join(process.cwd(), 'launch', 'operations', 'amazon-verified-asins.json')

interface VerifiedPair {
  isbn13: string
  asin: string
  canonicalTitle?: string
  amazonTitle?: string
  format?: string
  verifiedBy?: string
  verifiedAt?: string
  retired?: boolean
}

/** Shape + Bookland prefix + checksum — the same bar the product page applies. */
function isValidIsbn13(raw: string): boolean {
  const d = String(raw).replace(/[^0-9]/g, '')
  if (d.length !== 13) return false
  if (!(d.startsWith('978') || d.startsWith('979'))) return false
  let sum = 0
  for (let i = 0; i < 12; i++) sum += Number(d[i]) * (i % 2 === 0 ? 1 : 3)
  return (10 - (sum % 10)) % 10 === Number(d[12])
}

/** A book ASIN is an ISBN-10; other ASINs are B0-style. */
function isValidAsin(a: string): boolean {
  return /^[0-9]{9}[0-9X]$/.test(a) || /^B[0-9A-Z]{9}$/.test(a)
}

async function main() {
  console.log('')
  console.log('=== Amazon UK - verified affiliate links ===')
  console.log(`mode: ${RETIRE ? `RETIRE ${RETIRE}` : WRITE ? 'WRITE' : 'DRY-RUN (writes nothing)'}`)
  console.log('')

  const retailer = await prisma.retailer.findUnique({
    where : { domain: DOMAIN },
    select: { id: true, name: true, isActive: true, affiliateNetwork: true, affiliateId: true },
  })
  if (!retailer) {
    console.error(`No ${DOMAIN} retailer row exists. Nothing to do.`)
    process.exitCode = 2
    return
  }

  console.log(`retailer   ${retailer.name} - active=${retailer.isActive}`)
  console.log(`affiliate  network=${retailer.affiliateNetwork ?? 'NONE'} tag=${retailer.affiliateId ?? 'NONE'}`)
  if (!retailer.isActive) {
    console.log('')
    console.log('WARNING isActive is FALSE. getDynamicLinks filters on retailer.isActive,')
    console.log('        so these links would be written but never rendered.')
  }
  if (retailer.affiliateNetwork !== 'amazon' || !retailer.affiliateId) {
    console.log('')
    console.log('WARNING affiliate config incomplete - /go would not append the associate tag.')
  }

  // -- Retire one destination ------------------------------------------------
  if (RETIRE) {
    if (!isValidAsin(RETIRE)) {
      console.error(`"${RETIRE}" is not a well-formed ASIN.`)
      process.exitCode = 2
      return
    }
    const row = await prisma.retailerListing.findUnique({
      where : { retailerId_retailerSku: { retailerId: retailer.id, retailerSku: RETIRE } },
      select: { id: true, retailerUrl: true, deletedAt: true, priceAmount: true },
    })
    if (!row) {
      console.error(`No listing found for ASIN ${RETIRE}.`)
      process.exitCode = 2
      return
    }
    if (row.deletedAt) {
      console.log(`Already retired on ${row.deletedAt.toISOString()}.`)
      return
    }
    if (Number(row.priceAmount) > 0) {
      console.error('That row carries a price, so it is not a link-only row. Refusing.')
      process.exitCode = 2
      return
    }
    console.log(`would retire: ${row.retailerUrl}`)
    if (!WRITE) {
      console.log('')
      console.log('DRY-RUN - add --write to apply.')
      console.log('')
      return
    }
    // Soft-delete AND clear the flag, so the row stops being exempt from the
    // stale sweep as well as disappearing from the page.
    await prisma.retailerListing.update({
      where: { id: row.id },
      data : {
        deletedAt: new Date(),
        rawData  : { linkOnlyVerified: false, retiredAt: new Date().toISOString() } as Prisma.InputJsonObject,
      },
    })
    console.log('retired.')
    console.log('')
    return
  }

  // -- Publish verified pairs ------------------------------------------------
  const registry = JSON.parse(readFileSync(REGISTRY, 'utf8')) as { verified: VerifiedPair[] }
  const all      = registry.verified ?? []
  const pairs    = all.filter(p => !p.retired)
  console.log('')
  console.log(`registry   ${pairs.length} verified pair(s), ${all.length - pairs.length} retired`)
  console.log('')

  let written = 0
  let skipped = 0

  for (const p of pairs) {
    const label = `${p.isbn13} -> ${p.asin}`

    if (!isValidIsbn13(p.isbn13)) {
      console.log(`SKIP ${label}  ISBN-13 fails its checksum`)
      skipped++
      continue
    }
    if (!isValidAsin(p.asin)) {
      console.log(`SKIP ${label}  ASIN is malformed`)
      skipped++
      continue
    }

    const product = await prisma.canonicalProduct.findFirst({
      where : { isbn13: p.isbn13, deletedAt: null },
      select: { id: true, title: true, format: true },
    })
    if (!product) {
      console.log(`SKIP ${label}  no live canonical product carries that ISBN`)
      skipped++
      continue
    }

    const existing = await prisma.retailerListing.findUnique({
      where : { retailerId_retailerSku: { retailerId: retailer.id, retailerSku: p.asin } },
      select: {
        id: true, priceAmount: true, priceCurrency: true,
        deletedAt: true, lastSeenAt: true,
      },
    })
    // Never touch a LIVE priced row. That is a current observation a shopper
    // can see, and overwriting it would destroy a real price.
    if (existing && existing.deletedAt === null && Number(existing.priceAmount) > 0) {
      console.log(`SKIP ${label}  LIVE row carries price ${existing.priceAmount} - refusing to overwrite`)
      skipped++
      continue
    }
    // A soft-deleted priced row is a different thing entirely. It is already
    // invisible to every surface, and the only provider that ever wrote Amazon
    // prices was retired on 2026-07-13, so the figure cannot be re-observed or
    // trusted. Superseding it publishes NO price — price_amount becomes 0 — and
    // the dead observation is preserved in raw_data rather than silently lost.
    const superseded =
      existing && existing.deletedAt !== null && Number(existing.priceAmount) > 0
        ? {
            price     : String(existing.priceAmount),
            currency  : existing.priceCurrency,
            lastSeenAt: existing.lastSeenAt ? existing.lastSeenAt.toISOString() : null,
            deletedAt : existing.deletedAt.toISOString(),
            note      : 'retired-provider price, already soft-deleted; kept for the record, never displayed',
          }
        : null

    const url = `https://www.${DOMAIN}/dp/${p.asin}`
    console.log(`OK   ${label}`)
    console.log(`       canonical : ${product.title} [${product.format}]`)
    console.log(`       page      : /product/${makeCanonicalSlug(product.title, p.isbn13)}`)
    console.log(`       url       : ${url}`)
    console.log(`       action    : ${existing ? 'update existing link row' : 'create link row'}`)
    if (superseded) {
      console.log(`       supersedes: dead ${superseded.currency} ${superseded.price} observation, soft-deleted ${superseded.deletedAt.slice(0, 10)}`)
      console.log('                   publishes NO price - price_amount becomes 0')
    }

    if (!WRITE) continue

    const rawData = {
      linkOnlyVerified: true,
      asin            : p.asin,
      isbn13          : p.isbn13,
      verifiedBy      : p.verifiedBy ?? 'unrecorded',
      verifiedAt      : p.verifiedAt ?? null,
      amazonTitle     : p.amazonTitle ?? null,
      source          : 'amazon-link-verified.ts',
      ...(superseded ? { supersededObservation: superseded } : {}),
    } as Prisma.InputJsonObject

    const common = {
      canonicalProductId: product.id,
      retailerUrl       : url,
      title             : p.amazonTitle ?? product.title,
      priceAmount       : 0,
      priceCurrency     : 'GBP',
      condition         : 'NEW' as const,
      stockStatus       : 'UNKNOWN' as const,
      matchMethod       : 'ISBN' as const,
      matchConfidence   : 100,
      isbn13            : p.isbn13,
      rawData,
      lastSeenAt        : new Date(),
      deletedAt         : null,
    }

    await prisma.retailerListing.upsert({
      where : { retailerId_retailerSku: { retailerId: retailer.id, retailerSku: p.asin } },
      create: { retailerId: retailer.id, retailerSku: p.asin, ...common },
      update: common,
    })
    written++
  }

  // -- How many pairs do we already hold? ------------------------------------
  // Stored ASINs from the retired Rainforest era came from Amazon itself, so
  // they are strong CANDIDATES for the registry. They are NOT promoted
  // automatically, because nobody has re-checked those destinations.
  const [pool] = await prisma.$queryRaw<Array<Record<string, unknown>>>`
    SELECT COUNT(*) FILTER (WHERE rl.raw_data->>'asin' IS NOT NULL) AS rows_with_asin,
           COUNT(DISTINCT rl.canonical_product_id) FILTER (
             WHERE rl.raw_data->>'asin' IS NOT NULL
               AND rl.canonical_product_id IS NOT NULL)             AS products_with_asin,
           COUNT(*) FILTER (WHERE rl.raw_data->>'linkOnlyVerified' = 'true'
                              AND rl.deleted_at IS NULL)            AS live_verified_links
    FROM retailer_listings rl
    JOIN retailers r ON r.id = rl.retailer_id
    WHERE r.domain = ${DOMAIN}`

  // canonical_products.isbn_10 is an indexed column, and for a book the
  // ISBN-10 IS the ASIN. Anything stored there is therefore a ready-made
  // candidate — still a candidate, not a verified pair.
  const [stored] = await prisma.$queryRaw<Array<Record<string, unknown>>>`
    SELECT COUNT(*) FILTER (WHERE isbn_10 IS NOT NULL) AS with_isbn10
    FROM canonical_products
    WHERE deleted_at IS NULL`

  console.log('')
  console.log('-- Pairs we already hold --')
  console.log(`  registry (hand-verified)           : ${pairs.length}`)
  console.log(`  canonicals carrying an isbn_10     : ${Number(stored?.with_isbn10 ?? 0)} (candidate ASINs, unverified)`)
  console.log(`  stored Amazon rows carrying an ASIN: ${Number(pool?.rows_with_asin ?? 0)} row(s), ${Number(pool?.products_with_asin ?? 0)} product(s)`)
  console.log('      these came from the retired provider, so they are Amazon-sourced')
  console.log('      candidates - NOT verified until a destination is re-checked and')
  console.log('      added to launch/operations/amazon-verified-asins.json')
  console.log(`  live verified link rows published  : ${Number(pool?.live_verified_links ?? 0)}`)

  console.log('')
  console.log(`${WRITE ? `WROTE ${written}` : 'DRY-RUN'} - skipped ${skipped}`)
  if (!WRITE) console.log('Add --write to apply.')
  console.log('')
}

main()
  .catch(e => { console.error(e); process.exitCode = 1 })
  .finally(() => prisma.$disconnect())
