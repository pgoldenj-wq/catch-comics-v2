/**
 * amazon-creators-diagnose.ts — one-shot evidence capture for the Amazon
 * Creators API, for support escalation and eligibility re-checks.
 *
 * Exactly ONE token request and ONE getItems request. No retries, no database,
 * no writes. Prints the HTTP status, Amazon's error code and message, and every
 * response header (which is where Amazon puts its request id) so a refusal can
 * be quoted to Amazon verbatim.
 *
 * Never prints a credential value or the access token: only the token's length.
 * All bodies pass through redact() before printing.
 *
 * Run:  npm run amazon:creators:diagnose
 *       npm run amazon:creators:diagnose -- --asin 1607062011
 */

import { getAmazonCreatorsConfig } from '../lib/amazonCreatorsEnv'
import { redact } from '../lib/amazonCreators'

/** Official LwA token hosts by credential version (Creators API "Using cURL"). */
const TOKEN_HOST_BY_VERSION: Record<string, string> = {
  '3.1': 'https://api.amazon.com',
  '3.2': 'https://api.amazon.co.uk',
  '3.3': 'https://api.amazon.co.jp',
}

const CURATED_ASIN = '1607062011' // Saga Volume 1 (paperback), ISBN-10 = ASIN

function argAsin(): string {
  const i = process.argv.indexOf('--asin')
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1].trim().toUpperCase() : CURATED_ASIN
}

function printHeaders(res: Response): void {
  res.headers.forEach((value, name) => {
    if (name === 'set-cookie') return
    console.log(`     ${name}: ${redact(value)}`)
  })
}

async function main(): Promise<number> {
  const cfg = getAmazonCreatorsConfig()
  const version = cfg.credentialVersion.replace(/^v/i, '')
  const host = TOKEN_HOST_BY_VERSION[version]
  const asin = argAsin()

  console.log('\n═══ AMAZON CREATORS API — ONE-SHOT DIAGNOSTIC ═══')
  console.log(`  run at (UTC)      : ${new Date().toISOString()}`)
  console.log(`  credential version: ${version}`)
  console.log(`  marketplace       : ${cfg.marketplace}`)
  console.log(`  partner tag       : ${cfg.associateTag}`)
  console.log(`  ASIN              : ${asin}`)

  if (!host) {
    console.log(`\n  ✗ version ${version} is not a 3.x (Login with Amazon) credential; this diagnostic covers 3.1/3.2/3.3 only.`)
    return 1
  }

  // ── 1. Token ──────────────────────────────────────────────────────────────
  console.log(`\n1. TOKEN  POST ${host}/auth/o2/token`)
  const tokenRes = await fetch(`${host}/auth/o2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      grant_type: 'client_credentials',
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      scope: 'creatorsapi::default',
    }),
    signal: AbortSignal.timeout(15_000),
  })
  const tokenText = await tokenRes.text()
  console.log(`   HTTP ${tokenRes.status}`)
  printHeaders(tokenRes)

  let token: string | null = null
  try {
    const parsed = JSON.parse(tokenText) as Record<string, unknown>
    token = typeof parsed.access_token === 'string' ? parsed.access_token : null
    const rest = { ...parsed }
    delete rest.access_token
    console.log(`   body (token withheld): ${redact(JSON.stringify(rest))}`)
    if (token) console.log(`   access_token: present, ${token.length} chars (value withheld)`)
  } catch {
    console.log(`   body (not JSON): ${redact(tokenText).slice(0, 500)}`)
  }

  if (!tokenRes.ok || !token) {
    console.log('\nRESULT: AUTHENTICATION FAILED — see token response above.')
    return 1
  }

  // ── 2. getItems ───────────────────────────────────────────────────────────
  const endpoint = 'https://creatorsapi.amazon/catalog/v1/getItems'
  console.log(`\n2. GETITEMS  POST ${endpoint}`)
  const sentAt = new Date().toISOString()
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'x-marketplace': cfg.marketplace,
    },
    // Documented GetItems fields only — no PA-API 5.0 carry-overs such as partnerType.
    body: JSON.stringify({
      itemIds: [asin],
      itemIdType: 'ASIN',
      resources: ['itemInfo.title'],
      partnerTag: cfg.associateTag,
      marketplace: cfg.marketplace,
    }),
    signal: AbortSignal.timeout(15_000),
  })
  const text = await res.text()
  console.log(`   sent at (UTC): ${sentAt}`)
  console.log(`   HTTP ${res.status} ${res.statusText}`)
  printHeaders(res)
  console.log(`   body: ${redact(text).slice(0, 2000)}`)

  let code = ''
  try {
    const body = JSON.parse(text) as Record<string, unknown>
    const errors = Array.isArray(body.errors) ? (body.errors as Array<Record<string, unknown>>) : []
    code = String(body.reason ?? body.code ?? body.type ?? errors[0]?.code ?? '')
  } catch {
    // non-JSON body already printed
  }

  if (res.ok) {
    console.log('\nRESULT: PRODUCT DATA RETURNED — Creators API access is working.')
    return 0
  }
  if (/AssociateNotEligible/i.test(code) || /AssociateNotEligible/i.test(text)) {
    console.log('\nRESULT: BLOCKED — AssociateNotEligible (account eligibility, not credentials or code).')
    return 2
  }
  console.log(`\nRESULT: FAILED — HTTP ${res.status}${code ? ` ${code}` : ''}.`)
  return 1
}

main()
  .then(code => process.exit(code))
  .catch(err => {
    console.error(`\nFATAL: ${redact(err instanceof Error ? err.message : String(err))}`)
    process.exit(1)
  })
