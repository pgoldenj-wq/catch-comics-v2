/**
 * scripts/audit-cv-match-mismatch-dry.ts — READ-ONLY audit (launch blocker B9)
 *
 * How many catalogue products carry ANOTHER comic's ComicVine data?
 * Known case: /product/akira-hardcover-collection-volume-1-511341 points at
 * CV volume 36732 and renders Powers characters and a Powers issue grid.
 *
 * Guarantees
 *   - No database writes. Every query runs inside a READ ONLY transaction, so
 *     Postgres itself refuses a write. Only live CV-matched rows are read
 *     (comicvine_id IS NOT NULL), capped at MAX_ROWS.
 *   - No ComicVine calls, no KV reads. Stored data only.
 *   - No files written unless --json <path> is passed.
 *
 * Where the matched volume's NAME comes from
 *   cv_metadata has never stored the CV volume name. scripts/enrich-catalogue-cv.ts
 *   printed it to its log and stored cv_volume_id, cv_publisher, match_sim,
 *   characters and synopsis. Products whose comicvine_id was set anywhere else
 *   (the runtime self-heal PATCH /api/product/[slug]/comicvine-id, or older
 *   scripts) have no cv_metadata at all. In order of trust:
 *     log    `match: "<name>" (<year>) id=<id>` lines in the enrichment logs
 *            (logs/enrich-catalogue*.log, UTF-16 when PowerShell redirected them)
 *     proxy  series_name of a product on the same volume with match_sim >= 0.85
 *            (the enrichment copies the CV name into an empty series_name)
 *     none   nothing stored names the volume
 *
 * Signals (a product is flagged when any fires)
 *   NAME       the title shares no significant token with the volume's CV name
 *   PUBLISHER  publisher and the volume's cv_publisher are recognised, different
 *              publisher families (distributors and unknown names never flag)
 *   BETTER     no stored name; the title's significant tokens equal a known CV
 *              volume name with a different id, AND generic words alone could
 *              have carried the self-heal's title match (the AKIRA class: "Akira"
 *              is 40664, AKIRA Hardcover Collection 1 points at 36732)
 *   SIBLING    no stored name, and the title shares no token with any other
 *              product on the same volume
 *
 * Usage, from the repo root (where .env.local and logs/ live)
 *   npm run audit:cv-mismatch:dry
 *   npm run audit:cv-mismatch:dry -- --sample 15 --seed 7   # hand-check sample per group
 *   npm run audit:cv-mismatch:dry -- --slug <canonical_slug>  # explain one product
 *   npm run audit:cv-mismatch:dry -- --names-log <path>       # repeatable; replaces defaults
 *   npm run audit:cv-mismatch:dry -- --no-logs                # database evidence only
 *   npm run audit:cv-mismatch:dry -- --json <path>            # also save the result
 */

import { Prisma, PrismaClient } from '@prisma/client'
import { closeSync, createReadStream, existsSync, openSync, readSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const prisma = new PrismaClient()

const MAX_ROWS      = 20_000  // live CV-matched rows were 11,958 on 2026-12-14
const PROXY_MIN_SIM = 0.85
const EVIDENCE_CAP  = 600     // volumes whose characters/synopsis are fetched for printing
const KNOWN_WRONG   = ['akira-hardcover-collection-volume-1-511341'] // B9, seen 2026-12-14

// ── Arguments ─────────────────────────────────────────────────────────────────

interface Args {
  sample: number
  seed:   number
  top:    number
  slug:   string | null
  logs:   string[]
  json:   string | null
}

function parseArgs(argv: string[]): Args {
  const a: Args = { sample: 0, seed: 1, top: 25, slug: null, logs: [], json: null }
  let noLogs = false
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i]
    const val = (): string => {
      const v = argv[++i]
      if (v === undefined) throw new Error(`${k} needs a value`)
      return v
    }
    if (k === '--sample') a.sample = Number(val())
    else if (k === '--seed') a.seed = Number(val())
    else if (k === '--top') a.top = Number(val())
    else if (k === '--slug') a.slug = val()
    else if (k === '--names-log') a.logs.push(val())
    else if (k === '--no-logs') noLogs = true
    else if (k === '--json') a.json = val()
    else throw new Error(`Unknown argument ${k} — this audit is read-only and has no write mode`)
  }
  if (noLogs) a.logs = []
  else if (a.logs.length === 0) a.logs = ['logs/enrich-catalogue.log', 'logs/enrich-catalogue-w2.log']
  return a
}

// ── Significant tokens ────────────────────────────────────────────────────────
// "Akira Hardcover Collection Volume 1" and "Powers: The Definitive Hardcover
// Collection" share only words from these lists. The self-heal matcher keeps
// "hardcover" and "collection", scored the pair 0.57 and stored the match.

const FUNCTION_WORDS = new Set((
  'a an the of and or to in on at for with by from as is it its into onto vs versus ' +
  'de la le les el los las da del du di von van der den no ni wa ga wo na ' +
  'my your our his her their this that these those who what when where why how ' +
  'you me we us he she they them be are was were not but so if up out off over under ' +
  'after before about more most other another some any each every only own same than too very ' +
  'can will just do does did have has had get got must shall should would could may might thus ' +
  'die das'
).split(' '))

const GENERIC_WORDS = new Set((
  // edition, format, packaging
  'vol vols volume volumes book books bk part parts chapter chapters issue issues number ' +
  'edition editions ed collection collections collected collector collectors complete ' +
  'deluxe omnibus omni absolute compendium hardcover hardback hc hb paperback softcover ' +
  'softback pb sc tpb tp trade graphic novel novels novella gn ogn manga manhwa manhua ' +
  'comic comics series box boxed boxset set slipcase slipcased special anniversary ' +
  'definitive library treasury masterwork masterworks epic essential essentials ultimate ' +
  'classic classics original originals adventure adventures tale tales story stories ' +
  'chronicle chronicles saga legend legends annual annuals digest color colour black white bw ' +
  'art artbook artist artists gallery oversized oversize premiere illustrated unabridged ' +
  'english japanese translation translated light year years season seasons arc act presents ' +
  'featuring starring official guide companion handbook archive archives reader magazine ' +
  'strip strips pocket pocketbook mini miniseries limited variant cover covers printing ' +
  'reprint facsimile exclusive bundle pack sampler ' +
  // counting and sequence
  'one two three four five six seven eight nine ten first second third final last new all ' +
  // publisher brands that prefix titles ("Marvel Masterworks: …")
  'marvel dc image idw boom viz kodansha yen panini titan dynamite vertigo skybound ' +
  // compound halves shared across unrelated heroes (Spider-Man / Iron Man)
  'man men woman women'
).split(' '))

// Second halves of names often written apart: "spider man", "x men", "spider verse".
const COMPOUND_TAILS = new Set(['man', 'men', 'woman', 'women', 'girl', 'boy', 'verse', 'force', 'factor'])

const stem = (w: string) => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w)

function isNoise(w: string): boolean {
  return w.length < 2
    || /^\d+[a-z]{0,2}$/.test(w)               // 12, 1st, 3b
    || /^v\d+$/.test(w)                        // v2
    || (w.length <= 4 && /^[ivx]+$/.test(w))   // ii, xiv
    || FUNCTION_WORDS.has(w) || GENERIC_WORDS.has(w)
}

function significantTokens(s: string | null | undefined): Set<string> {
  const out = new Set<string>()
  if (!s) return out
  const raw = s.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/['’`]/g, '')
    .split(/[^a-z0-9]+/).filter(Boolean)
  for (let i = 0; i < raw.length; i++) {
    const w = raw[i]
    if (!isNoise(w) && !isNoise(stem(w))) out.add(stem(w))
    // Names written apart or hyphenated: "spider man" ↔ "spiderman",
    // "x men" ↔ "xmen". Only before a compound tail, so "akira hardcover"
    // never becomes a token of its own.
    const nx = raw[i + 1]
    if (nx && COMPOUND_TAILS.has(stem(nx)) && /^[a-z]+$/.test(w) && !FUNCTION_WORDS.has(w) && !GENERIC_WORDS.has(w)) {
      const joined = stem(w + nx)
      if (joined.length >= 4) out.add(joined)
    }
  }
  return out
}

type Overlap = 'shared' | 'none' | 'insufficient'

function overlap(a: Set<string>, b: Set<string>): Overlap {
  if (a.size === 0 || b.size === 0) return 'insufficient'
  for (const x of a) {
    for (const y of b) {
      if (x === y) return 'shared'
      const [s, l] = x.length <= y.length ? [x, y] : [y, x]
      if (s.length >= 5 && l.includes(s)) return 'shared' // bakemonogatari ⊃ monogatari
    }
  }
  return 'none'
}

const tokenKey = (t: Set<string>) => [...t].sort().join(' ')

// ── Generic-carry risk ────────────────────────────────────────────────────────
// The runtime self-heal (lib/comicvine/title-match.ts) stores the best CV
// volume whose word-overlap F1 against `seriesName ?? title` is >= 0.5, using
// the tokeniser below. F1 = 2h / (|Q| + |N|) with h shared words, so a match
// that shares NO distinctive word needs h >= |Q|/3 shared generic words. When
// the query has fewer generic words than that, any volume it matched must
// share a distinctive word (same work, at worst another edition of it).
// AKIRA's query {akira, hardcover, collection} has two of three generic — so
// "Powers: The Definitive Hardcover Collection" could win (0.57 > "Akira" 0.50).

const SELF_HEAL_STOP = new Set(['the', 'a', 'an', 'of', 'and', 'vol', 'volume',
  'edition', 'book', 'part', 'absolute', 'omnibus', 'deluxe', 'complete'])

function genericCarryRisk(query: string | null): boolean {
  if (!query) return false
  const q = new Set(query.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/)
    .filter(w => w.length > 1 && !SELF_HEAL_STOP.has(w)))
  let generic = 0
  for (const w of q) {
    const s = stem(w)
    if (GENERIC_WORDS.has(w) || GENERIC_WORDS.has(s) || (w.length >= 3 && FUNCTION_WORDS.has(w))) generic++
  }
  return generic > 0 && 3 * generic >= q.size
}

// ── Publisher families ────────────────────────────────────────────────────────
// Matched against a normalised name. Anything unrecognised — distributors
// (Penguin Random House, Hachette, Simon & Schuster), Japanese originators,
// one-offs — is "unknown" and never counts as a disagreement.

const PUBLISHER_FAMILIES: Array<[string, RegExp]> = [
  ['marvel',        /\bmarvel\b/],
  ['dc',            /\bdc\b|\bvertigo\b|\bwildstorm\b|\bblack label\b/],
  ['image',         /^image$|\bimage comics\b|\bskybound\b|\btop cow\b|\bshadowline\b/],
  ['dark horse',    /\bdark horse\b|\bberger books\b/],
  ['idw',           /\bidw\b|\btop shelf\b/],
  ['boom',          /\bboom\b|\barchaia\b|\bkaboom\b/],
  ['dynamite',      /\bdynamite\b/],
  ['valiant',       /\bvaliant\b/],
  ['archie',        /\barchie\b/],
  ['oni',           /\boni press\b|\blion forge\b/],
  ['aftershock',    /\baftershock\b/],
  ['ablaze',        /\bablaze\b/],
  ['mad cave',      /\bmad cave\b/],
  ['humanoids',     /\bhumanoids\b/],
  ['rebellion',     /\brebellion\b|\b2000 ?ad\b/],
  ['fantagraphics', /\bfantagraphics\b/],
  ['drawn and quarterly', /\bdrawn and quarterly\b/],
  ['first second',  /\bfirst second\b/],
  ['abrams',        /\babrams\b/],
  ['scholastic',    /\bscholastic\b|\bgraphix\b/],
  ['cinebook',      /\bcinebook\b/],
  ['selfmadehero',  /\bself ?made ?hero\b/],
  ['viz',           /\bviz\b|\bshonen jump\b/],
  ['kodansha',      /\bkodansha\b|\bvertical\b|\bdel rey\b/],
  ['yen',           /\byen press\b|\byen on\b/],
  ['seven seas',    /\bseven seas\b|\bghost ship\b|\bairship\b/],
  ['square enix',   /\bsquare enix\b/],
  ['tokyopop',      /\btokyopop\b/],
  ['j-novel',       /\bj novel\b/],
  ['udon',          /\budon\b/],
  ['denpa',         /\bdenpa\b/],
  ['one peace',     /\bone peace\b/],
  ['titan',         /\btitan\b/],
  ['panini',        /\bpanini\b/],
]
// Never a clear disagreement: licensed reprinters publish other families'
// books, and J-Novel Club's CV volumes are the light novels of the same work
// whose manga Seven Seas or Yen Press publish (wrong edition, not wrong comic).
const REPRINTERS = new Set(['titan', 'panini', 'j-novel'])

function publisherFamily(p: string | null): string | null {
  if (!p) return null
  const n = p.toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim()
  for (const [family, re] of PUBLISHER_FAMILIES) if (re.test(n)) return family
  return null
}

type PubCheck = 'agree' | 'disagree' | 'unknown' | 'missing'

function comparePublishers(product: string | null, cv: string | null): PubCheck {
  if (!product?.trim() || !cv?.trim()) return 'missing'
  const a = publisherFamily(product), b = publisherFamily(cv)
  if (!a || !b) return 'unknown'
  return a === b || REPRINTERS.has(a) || REPRINTERS.has(b) ? 'agree' : 'disagree'
}

// ── Stored evidence ───────────────────────────────────────────────────────────

const MATCH_LINE = /match: "(.*)" \([^)]*\) id=(\d+) sim=/

// PowerShell decoded node's UTF-8 output with the console code page (CP437)
// before writing the log, so "Pokémon" arrived as "Pok├⌐mon". Re-encoding to
// CP437 bytes and decoding as UTF-8 restores the name; anything that does not
// round-trip cleanly is left as it was.
const CP437_HIGH =
  'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐' +
  '└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ '

function repairConsoleText(s: string): string {
  if (/^[\x00-\x7f]*$/.test(s)) return s
  const bytes: number[] = []
  for (const ch of s) {
    const c = ch.codePointAt(0) ?? 0
    if (c < 0x80) { bytes.push(c); continue }
    const i = CP437_HIGH.indexOf(ch)
    if (i < 0) return s
    bytes.push(0x80 + i)
  }
  const decoded = Buffer.from(bytes).toString('utf8')
  return decoded.includes('�') ? s : decoded
}

async function loadLoggedNames(paths: string[]) {
  const names = new Map<string, string>()
  const read: string[] = []
  const missing: string[] = []
  for (const p of paths) {
    if (!existsSync(p)) { missing.push(p); continue }
    const head = Buffer.alloc(2)
    const fd = openSync(p, 'r')
    readSync(fd, head, 0, 2, 0)
    closeSync(fd)
    const utf16 = (head[0] === 0xff && head[1] === 0xfe) || (head[0] !== 0 && head[1] === 0)
    const lines = createInterface({ input: createReadStream(p, { encoding: utf16 ? 'utf16le' : 'utf8' }), crlfDelay: Infinity })
    for await (const line of lines) {
      const m = MATCH_LINE.exec(line)
      if (m && !names.has(m[2])) names.set(m[2], repairConsoleText(m[1]))
    }
    read.push(p)
  }
  return { names, read, missing }
}

interface Row {
  id:            string
  slug:          string
  title:         string
  series_name:   string | null
  publisher:     string | null
  format:        string
  comicvine_id:  string
  has_meta:      boolean
  meta_vol:      string | null
  issue_row:     boolean
  cv_publisher:  string | null
  match_sim:     string | null
  cv_start_year: string | null
  suspect:       string | null
  release_year:  number | null
}

/** Every query in one READ ONLY transaction: Postgres rejects any write. */
function readOnly<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return prisma.$transaction(async tx => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`
    await tx.$executeRaw`SET LOCAL statement_timeout = '90s'`
    return fn(tx)
  }, { maxWait: 20_000, timeout: 180_000 })
}

// ── Verdicts ──────────────────────────────────────────────────────────────────

type Signal = 'NAME' | 'PUBLISHER' | 'BETTER' | 'SIBLING'
type Group  = 'NAME/log' | 'NAME/proxy' | 'BETTER' | 'SIBLING' | 'PUBLISHER'
const GROUP_ORDER: Group[] = ['NAME/log', 'NAME/proxy', 'SIBLING', 'PUBLISHER', 'BETTER']

interface Verdict {
  row:         Row
  vol:         string
  nameSource:  'log' | 'proxy' | 'none'
  cvName:      string | null
  name:        Overlap | 'unknown'
  volPub:      string | null
  pub:         PubCheck
  better:      Array<{ id: string; name: string }>
  risk:        boolean   // generic words alone could have carried a title-similarity match
  siblings:    string[]
  outlier:     boolean
  suspect:     boolean
  signals:     Signal[]
  group:       Group | null
}

function judge(rows: Row[], logged: Map<string, string>): Verdict[] {
  // The volume the page renders: ingested issue rows keep the issue id in
  // comicvine_id and the volume in cv_metadata; everything else is the volume.
  const volOf = (r: Row) => (r.issue_row && r.meta_vol ? r.meta_vol : r.comicvine_id)

  const byVol = new Map<string, Row[]>()
  for (const r of rows) {
    const v = volOf(r)
    const list = byVol.get(v)
    if (list) list.push(r)
    else byVol.set(v, [r])
  }

  const volPub   = new Map<string, string>()
  const volProxy = new Map<string, { name: string; sim: number }>()
  for (const [v, list] of byVol) {
    for (const r of list) {
      if (r.cv_publisher && !volPub.has(v)) volPub.set(v, r.cv_publisher)
      const sim = Number(r.match_sim)
      if (r.series_name && sim >= PROXY_MIN_SIM && sim > (volProxy.get(v)?.sim ?? -1)) {
        volProxy.set(v, { name: r.series_name, sim })
      }
    }
  }

  // Every volume whose name is known (logged, or a high-similarity proxy),
  // keyed by its significant tokens: "akira" → {40664}.
  const knownByKey = new Map<string, Map<string, string>>()
  const addKnown = (id: string, name: string) => {
    const k = tokenKey(significantTokens(name))
    if (!k) return
    const ids = knownByKey.get(k) ?? new Map<string, string>()
    ids.set(id, name)
    knownByKey.set(k, ids)
  }
  for (const [id, name] of logged) addKnown(id, name)
  for (const [id, p] of volProxy) if (!logged.has(id)) addKnown(id, p.name)

  const titleTokens = new Map<string, Set<string>>()
  for (const r of rows) titleTokens.set(r.id, significantTokens(r.title))

  return rows.map(r => {
    const vol = volOf(r)
    const tTok = titleTokens.get(r.id) ?? new Set<string>()
    const logName = logged.get(vol) ?? null
    const proxy = volProxy.get(vol)?.name ?? null
    const nameSource: Verdict['nameSource'] = logName ? 'log' : proxy ? 'proxy' : 'none'
    const cvName = logName ?? proxy
    const name: Verdict['name'] = cvName ? overlap(tTok, significantTokens(cvName)) : 'unknown'

    const vp = volPub.get(vol) ?? null
    const pub = comparePublishers(r.publisher, vp)

    const others = (byVol.get(vol) ?? []).filter(o => o.id !== r.id)
    let better: Verdict['better'] = []
    let outlier = false
    const risk = genericCarryRisk(r.series_name ?? r.title)
    if (nameSource === 'none') {
      // Another volume of the same name is usually the same work (Japanese
      // original vs English edition), so BETTER also needs the generic-carry
      // risk that let "Powers … Hardcover Collection" outscore "Akira".
      const k = tokenKey(tTok)
      const ids = k ? knownByKey.get(k) : undefined
      if (risk && ids && !ids.has(vol)) better = [...ids].map(([id, name]) => ({ id, name }))
      if (others.length > 0 && tTok.size > 0) {
        outlier = others.every(o => overlap(tTok, titleTokens.get(o.id) ?? new Set()) === 'none')
      }
    }

    const signals: Signal[] = []
    if (name === 'none') signals.push('NAME')
    if (pub === 'disagree') signals.push('PUBLISHER')
    if (better.length) signals.push('BETTER')
    if (outlier) signals.push('SIBLING')

    const group: Group | null =
      name === 'none' ? (nameSource === 'log' ? 'NAME/log' : 'NAME/proxy')
      : outlier ? 'SIBLING'
      : pub === 'disagree' ? 'PUBLISHER'
      : better.length ? 'BETTER'   // lowest confidence: most are another volume of the same work
      : null

    const suspect = !!r.suspect && !['false', 'null'].includes(r.suspect)
    return {
      row: r, vol, nameSource, cvName, name, volPub: vp, pub, better, risk,
      siblings: others.slice(0, 3).map(o => o.title), outlier, suspect, signals, group,
    }
  })
}

// ── Output helpers ────────────────────────────────────────────────────────────

function mulberry32(seed: number) {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const pct = (n: number, d: number) => (d ? `${((n / d) * 100).toFixed(1)}%` : '—')
const fmt = (n: number) => n.toLocaleString('en-GB')
const cut = (s: string | null | undefined, n: number) => (!s ? '—' : s.length > n ? `${s.slice(0, n - 1)}…` : s)

interface Evidence { chars: string | null; syn: string | null }

function printVerdict(v: Verdict, offers: Map<string, number>, ev: Map<string, Evidence>) {
  const r = v.row
  const e = ev.get(v.vol)
  console.log(`  [${v.group ?? 'not flagged'}] ${r.title}`)
  console.log(`      /product/${r.slug} · ${r.format} · offers ${offers.get(r.id) ?? 0} · signals ${v.signals.join('+') || 'none'}${v.risk ? ' · generic-carry risk' : ''}`)
  console.log(`      CV ${v.vol}: ${v.cvName ? `"${v.cvName}" (${v.nameSource})` : 'no stored name'} · cv_publisher ${v.volPub ?? '—'} · start ${r.cv_start_year ?? '—'} · match_sim ${r.match_sim ? Number(r.match_sim).toFixed(2) : '—'}`)
  console.log(`      product: publisher ${r.publisher ?? '—'} · series ${r.series_name ?? '—'} · released ${r.release_year ?? '—'} · cv_metadata ${r.has_meta ? 'yes' : 'none'}`)
  if (v.better.length) console.log(`      better-fitting known volume(s): ${v.better.slice(0, 3).map(b => `${b.id} "${b.name}"`).join(', ')}`)
  if (v.siblings.length) console.log(`      others on this volume: ${v.siblings.map(s => cut(s, 50)).join(' | ')}`)
  if (e?.chars || e?.syn) console.log(`      CV characters: ${cut(e.chars, 90)} · synopsis: ${cut(e.syn, 110)}`)
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  const args = parseArgs(process.argv.slice(2))

  // Logs are parsed before any transaction opens, so none is held for seconds.
  const { names: logged, read, missing } = await loadLoggedNames(args.logs)

  const rows = await readOnly(tx => tx.$queryRaw<Row[]>`
    SELECT cp.id::text                                   AS id,
           cp.canonical_slug                             AS slug,
           cp.title, cp.series_name, cp.publisher,
           cp.format::text                               AS format,
           cp.comicvine_id,
           (cp.cv_metadata IS NOT NULL)                  AS has_meta,
           cp.cv_metadata->>'cv_volume_id'               AS meta_vol,
           COALESCE(cp.cv_metadata ? 'cv_issue_id', false) AS issue_row,
           cp.cv_metadata->>'cv_publisher'               AS cv_publisher,
           cp.cv_metadata->>'match_sim'                  AS match_sim,
           cp.cv_metadata->>'start_year'                 AS cv_start_year,
           cp.cv_metadata->>'cv_match_suspect'           AS suspect,
           EXTRACT(YEAR FROM cp.release_date)::int       AS release_year
    FROM canonical_products cp
    WHERE cp.deleted_at IS NULL AND cp.comicvine_id IS NOT NULL
    ORDER BY cp.id
    LIMIT ${MAX_ROWS + 1}`)

  const truncated = rows.length > MAX_ROWS
  if (truncated) rows.length = MAX_ROWS

  const verdicts = judge(rows, logged)
  const flagged = verdicts.filter(v => v.group)

  // Choose what to print, then fetch only that evidence.
  const rand = mulberry32(args.seed)
  const byGroup = new Map<Group, Verdict[]>(GROUP_ORDER.map(g => [g, flagged.filter(v => v.group === g)]))
  const samples = new Map<Group, Verdict[]>()
  if (args.sample > 0) {
    for (const [g, list] of byGroup) {
      const pool = [...list]
      const pick: Verdict[] = []
      while (pick.length < args.sample && pool.length) pick.push(pool.splice(Math.floor(rand() * pool.length), 1)[0])
      samples.set(g, pick)
    }
  }
  const known = verdicts.filter(v => KNOWN_WRONG.includes(v.row.slug) || v.suspect)
  const explain = args.slug ? verdicts.find(v => v.row.slug === args.slug) ?? null : null

  const flaggedIds = flagged.map(v => v.row.id)
  const printVols = [...new Set([
    ...flagged.map(v => v.vol),
    ...known.map(v => v.vol),
    ...(explain ? [explain.vol] : []),
  ])].slice(0, EVIDENCE_CAP)

  const { offerRows, evidenceRows } = await readOnly(async tx => ({
    offerRows: flaggedIds.length === 0 ? [] : await tx.$queryRaw<Array<{ id: string; offers: number }>>`
      SELECT l.canonical_product_id::text AS id, COUNT(*)::int AS offers
      FROM retailer_listings l JOIN retailers rt ON rt.id = l.retailer_id
      WHERE l.canonical_product_id = ANY(${flaggedIds}::uuid[])
        AND l.deleted_at IS NULL AND l.price_amount > 0 AND rt.is_active
      GROUP BY 1`,
    evidenceRows: printVols.length === 0 ? [] : await tx.$queryRaw<Array<{ vol: string; chars: string | null; syn: string | null }>>`
      SELECT DISTINCT ON (vol) vol, chars, syn FROM (
        SELECT COALESCE(cp.cv_metadata->>'cv_volume_id', cp.comicvine_id) AS vol,
               CASE WHEN jsonb_typeof(cp.cv_metadata->'characters') = 'array' THEN (
                 SELECT string_agg(c->>'name', ', ')
                 FROM (SELECT jsonb_array_elements(cp.cv_metadata->'characters') AS c LIMIT 6) x)
               END AS chars,
               LEFT(regexp_replace(COALESCE(cp.cv_metadata->>'synopsis', ''), '<[^>]+>', ' ', 'g'), 240) AS syn
        FROM canonical_products cp
        WHERE cp.deleted_at IS NULL AND cp.cv_metadata IS NOT NULL
          AND COALESCE(cp.cv_metadata->>'cv_volume_id', cp.comicvine_id) = ANY(${printVols}::text[])
      ) t
      ORDER BY vol, (chars IS NULL), length(syn) DESC
      LIMIT ${EVIDENCE_CAP}`,
  }))
  await prisma.$disconnect()

  const offers = new Map(offerRows.map(o => [o.id, o.offers]))
  const evidence = new Map<string, Evidence>(evidenceRows.map(e => [e.vol, {
    chars: e.chars,
    syn: e.syn ? e.syn.replace(/\s+/g, ' ').trim() || null : null,
  }]))

  // ── Report ──────────────────────────────────────────────────────────────────
  const total = verdicts.length
  const withMeta = verdicts.filter(v => v.row.has_meta).length
  const src = (s: Verdict['nameSource']) => verdicts.filter(v => v.nameSource === s).length
  const nameEvaluable = verdicts.filter(v => v.name === 'shared' || v.name === 'none').length
  const pubEvaluable = verdicts.filter(v => v.pub === 'agree' || v.pub === 'disagree').length
  const sig = (s: Signal) => verdicts.filter(v => v.signals.includes(s)).length
  // No stored name and nothing fired. Agreeing with other products on the same
  // volume is not verification: AKIRA HC 2/4/6 on one wrong id would agree.
  const unverifiable = verdicts.filter(v => v.nameSource === 'none' && !v.group)
  const unverifiedAlone = unverifiable.filter(v => v.siblings.length === 0).length

  console.log('━'.repeat(78))
  console.log(`CV MATCH MISMATCH AUDIT — read-only, stored data only — ${new Date().toISOString()}`)
  console.log('━'.repeat(78))
  console.log(`Names from logs : ${fmt(logged.size)} CV volume ids from ${read.length ? read.join(', ') : 'no log'}`)
  if (missing.length) console.log(`  (not found: ${missing.join(', ')} — name evidence falls back to series_name proxies)`)
  if (truncated) console.log(`  WARNING: more than ${fmt(MAX_ROWS)} CV-matched rows — result truncated at the cap`)
  console.log('')
  console.log(`Denominator     : ${fmt(total)} live products with comicvine_id`)
  console.log(`  with cv_metadata (gated enrichment) ${fmt(withMeta)} · comicvine_id only ${fmt(total - withMeta)}`)
  console.log(`  volume name known: log ${fmt(src('log'))} · proxy ${fmt(src('proxy'))} · none ${fmt(src('none'))}`)
  console.log(`  name check evaluable ${fmt(nameEvaluable)} · publisher check evaluable ${fmt(pubEvaluable)}`)
  console.log(`  unverifiable from stored data (no name, no signal): ${fmt(unverifiable.length)} — ${fmt(unverifiedAlone)} alone on their volume, ${fmt(unverifiable.length - unverifiedAlone)} sharing it`)
  console.log(`    of which generic-carry risk (AKIRA's pattern, needs a CV name to confirm): ${fmt(unverifiable.filter(v => v.risk).length)}`)
  console.log(`  comicvine_id-only rows with format OTHER (often not comics): ${fmt(verdicts.filter(v => !v.row.has_meta && v.row.format === 'OTHER').length)}`)
  console.log('')
  console.log(`FLAGGED         : ${fmt(flagged.length)} of ${fmt(total)} (${pct(flagged.length, total)})`)
  for (const g of GROUP_ORDER) {
    const list = byGroup.get(g) ?? []
    console.log(`  ${g.padEnd(11)} ${fmt(list.length).padStart(6)}   (cv_metadata: ${list.filter(v => v.row.has_meta).length}, comicvine_id only: ${list.filter(v => !v.row.has_meta).length})`)
  }
  console.log(`  signals (overlapping): NAME ${sig('NAME')} · PUBLISHER ${sig('PUBLISHER')} · BETTER ${sig('BETTER')} · SIBLING ${sig('SIBLING')} · NAME+PUBLISHER ${verdicts.filter(v => v.signals.includes('NAME') && v.signals.includes('PUBLISHER')).length}`)
  console.log(`  NAME rate where a name is evaluable: ${pct(sig('NAME'), nameEvaluable)}`)
  console.log(`  flagged with priced offers: ${flagged.filter(v => (offers.get(v.row.id) ?? 0) > 0).length}`)

  console.log('\nKnown cases (B9 + cv_match_suspect rows)')
  for (const v of known) printVerdict(v, offers, evidence)
  for (const slug of KNOWN_WRONG) {
    if (!verdicts.some(v => v.row.slug === slug)) console.log(`  ${slug}: not CV-matched any more`)
  }

  const rank = (v: Verdict) => GROUP_ORDER.indexOf(v.group as Group) * 10 - (v.signals.length > 1 ? 1 : 0)
  const top = [...flagged].sort((a, b) =>
    rank(a) - rank(b) || (offers.get(b.row.id) ?? 0) - (offers.get(a.row.id) ?? 0) || a.row.title.localeCompare(b.row.title))
  console.log(`\nTop ${Math.min(args.top, top.length)} flagged (strongest signal first, then most priced offers)`)
  for (const v of top.slice(0, args.top)) printVerdict(v, offers, evidence)

  if (args.sample > 0) {
    console.log(`\nHand-check sample — up to ${args.sample} per group, seed ${args.seed}`)
    for (const [g, list] of samples) {
      console.log(`\n── ${g} (${list.length} of ${(byGroup.get(g) ?? []).length}) ──`)
      for (const v of list) printVerdict(v, offers, evidence)
    }
  }

  if (args.slug) {
    console.log(`\nExplain ${args.slug}`)
    if (!explain) console.log('  not a live CV-matched product')
    else {
      printVerdict(explain, offers, evidence)
      console.log(`      title tokens: ${[...significantTokens(explain.row.title)].join(', ') || '—'}`)
      if (explain.cvName) console.log(`      name tokens : ${[...significantTokens(explain.cvName)].join(', ') || '—'} → ${explain.name}`)
      console.log(`      publisher   : ${explain.pub}`)
    }
  }

  if (args.json) {
    writeFileSync(args.json, JSON.stringify({
      generatedAt: new Date().toISOString(),
      denominator: total, withCvMetadata: withMeta, flagged: flagged.length,
      groups: Object.fromEntries(GROUP_ORDER.map(g => [g, (byGroup.get(g) ?? []).length])),
      rows: top.map(v => ({
        slug: v.row.slug, title: v.row.title, group: v.group, signals: v.signals,
        cvVolumeId: v.vol, cvName: v.cvName, nameSource: v.nameSource,
        publisher: v.row.publisher, cvPublisher: v.volPub, offers: offers.get(v.row.id) ?? 0,
        betterVolumes: v.better, hasCvMetadata: v.row.has_meta,
      })),
    }, null, 2))
    console.log(`\n→ ${args.json}`)
  }
}

main().catch(async e => {
  console.error(e)
  await prisma.$disconnect()
  process.exit(1)
})
