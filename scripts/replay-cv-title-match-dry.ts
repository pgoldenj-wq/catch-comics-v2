/**
 * scripts/replay-cv-title-match-dry.ts — READ-ONLY replay (launch blocker B9)
 *
 * Replays the ComicVine title scorer, before and after the B9 fix, over real
 * (product title, CV volume name) pairs. The pairs come from the enrichment
 * logs, the only place CV volume names were ever stored.
 *
 * Old = titleSimilarity as shipped until 2026-12-14 (frozen copy below).
 * New = titleSimilarity from lib/comicvine/title-match.ts, imported, so this
 *       replays exactly the code that ships.
 *
 * Guarantees
 *   - No database, no ComicVine, no KV, no network. It reads two log files.
 *   - Writes nothing unless --json <path> is passed.
 *
 * Sections
 *   A  Logged matches. Each `[n/N] <title>` line followed by
 *      `match: "<name>" (<year>) id=<id> sim=… issues=<n>`. The enrichment
 *      accepted these with its own matcher, and the B9 audit found about 1%
 *      wrong, so this mostly measures what the new rule gives up.
 *   B  Ranking. For every logged title, pick a volume the way
 *      searchVolumeByTitle does (exact name first, then best score above
 *      SIMILARITY_THRESHOLD, ties to the most issues), from the pool of all
 *      logged volumes. Compared with the volume the enrichment chose.
 *   C  Titles the enrichment could NOT match. Any volume the self-heal would
 *      pick for them from the pool is suspect.
 *   D  AKIRA and the 4 cv_match_suspect rows, scored against named volumes.
 *
 * Usage, from the main checkout root (logs/ is not in worktrees):
 *   npx tsx scripts/replay-cv-title-match-dry.ts
 *   npx tsx scripts/replay-cv-title-match-dry.ts --names-log <path>   # repeatable
 *   npx tsx scripts/replay-cv-title-match-dry.ts --show 40 --json <path>
 */

import { createReadStream, existsSync, openSync, readSync, closeSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { titleSimilarity, SIMILARITY_THRESHOLD, SELF_HEAL_THRESHOLD } from '../lib/comicvine/title-match'

// ── Arguments ─────────────────────────────────────────────────────────────────

interface Args { logs: string[]; show: number; json: string | null }

function parseArgs(argv: string[]): Args {
  const a: Args = { logs: [], show: 25, json: null }
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i]
    const val = (): string => {
      const v = argv[++i]
      if (v === undefined) throw new Error(`${k} needs a value`)
      return v
    }
    if (k === '--names-log') a.logs.push(val())
    else if (k === '--show') a.show = Number(val())
    else if (k === '--json') a.json = val()
    else throw new Error(`Unknown argument ${k} — this replay is read-only and has no write mode`)
  }
  if (a.logs.length === 0) a.logs = ['logs/enrich-catalogue.log', 'logs/enrich-catalogue-w2.log']
  return a
}

// ── The scorer as shipped until 2026-12-14 (frozen) ──────────────────────────

function oldTitleSimilarity(query: string, candidate: string): number {
  const STOP = new Set(['the', 'a', 'an', 'of', 'and', 'vol', 'volume',
    'edition', 'book', 'part', 'absolute', 'omnibus', 'deluxe', 'complete'])

  const tokenise = (s: string) =>
    s.toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter(w => w.length > 1 && !STOP.has(w))

  const qWords = new Set(tokenise(query))
  const cWords = new Set(tokenise(candidate))

  if (qWords.size === 0 || cWords.size === 0) return 0

  let hits = 0
  for (const w of qWords) if (cWords.has(w)) hits++

  const precision = hits / qWords.size
  const recall    = hits / cWords.size

  if (precision + recall === 0) return 0
  return (2 * precision * recall) / (precision + recall)
}

// ── Log parsing ───────────────────────────────────────────────────────────────
// Same repair as scripts/audit-cv-match-mismatch-dry.ts: PowerShell decoded
// node's UTF-8 output with the console code page (CP437) before writing the
// log, so "Pokémon" arrived as "Pok├⌐mon". Re-encoding to CP437 bytes and
// decoding as UTF-8 restores it; anything that does not round-trip is kept.

const CP437_HIGH =
  'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐' +
  '└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ '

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

const TITLE_LINE   = /^\[\d+\/\d+\] (.*)$/
const MATCH_LINE   = /match: "(.*)" \(([^)]*)\) id=(\d+) sim=([\d.]+) pubOk=(\w+) issues=(\d+)/
const NO_MATCH     = /no confident match/

interface Pair   { title: string; name: string; id: string; year: string; issues: number }
interface Volume { id: string; name: string; year: string; issues: number }

async function loadLogs(paths: string[]) {
  const pairs: Pair[] = []
  const unmatched = new Set<string>()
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
    let title: string | null = null
    for await (const raw of lines) {
      const line = raw.replace(/^﻿/, '')
      const t = TITLE_LINE.exec(line)
      if (t) { title = repairConsoleText(t[1]); continue }
      if (title === null) continue
      const m = MATCH_LINE.exec(line)
      if (m) {
        pairs.push({ title, name: repairConsoleText(m[1]), year: m[2], id: m[3], issues: Number(m[6]) })
        title = null
      } else if (NO_MATCH.test(line)) {
        unmatched.add(title)
        title = null
      }
    }
    read.push(p)
  }
  // A title logged in several runs is one decision: keep its first match.
  const seen = new Set<string>()
  const unique = pairs.filter(p => {
    const k = `${p.title}\u0000${p.id}`
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })
  for (const p of unique) unmatched.delete(p.title)
  return { pairs: unique, unmatched: [...unmatched], read, missing }
}

// ── Ranking, the way searchVolumeByTitle picks ────────────────────────────────

const rawTokens = (s: string) => s.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(w => w.length > 1)
// Neither scorer can match on these, so they never make a volume a candidate.
const NEVER_SCORED = new Set(['the', 'a', 'an', 'of', 'and', 'vol', 'volume', 'edition', 'book', 'part', 'omnibus', 'deluxe', 'complete'])

class Pool {
  readonly byToken = new Map<string, Volume[]>()
  constructor(readonly volumes: Volume[]) {
    for (const v of volumes) {
      for (const w of new Set(rawTokens(v.name))) {
        if (NEVER_SCORED.has(w)) continue
        const list = this.byToken.get(w) ?? []
        list.push(v)
        this.byToken.set(w, list)
      }
    }
  }
  candidates(title: string): Volume[] {
    const out = new Set<Volume>()
    for (const w of new Set(rawTokens(title))) for (const v of this.byToken.get(w) ?? []) out.add(v)
    return [...out]
  }
}

function pick(title: string, candidates: Volume[], score: (q: string, c: string) => number) {
  const lower = title.toLowerCase()
  const exact = candidates.find(v => v.name.toLowerCase() === lower)
  if (exact) return { v: exact, sim: score(title, exact.name), exact: true }
  let best: { v: Volume; sim: number } | null = null
  for (const v of candidates) {
    const sim = score(title, v.name)
    if (sim < SIMILARITY_THRESHOLD) continue
    if (!best || sim > best.sim || (sim === best.sim && v.issues > best.v.issues)) best = { v, sim }
  }
  return best ? { ...best, exact: false } : null
}

// Same work when the ids match or the names normalise to the same words.
const sameName = (a: string, b: string) => rawTokens(a).join(' ') === rawTokens(b).join(' ')

// ── Output helpers ────────────────────────────────────────────────────────────

const fmt = (n: number) => n.toLocaleString('en-GB')
const pct = (n: number, d: number) => (d ? `${((n / d) * 100).toFixed(1)}%` : '—')
const f2  = (n: number) => n.toFixed(2)
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const { pairs, unmatched, read, missing } = await loadLogs(args.logs)
  console.log('CV title-match replay — read-only, no database, no ComicVine')
  console.log(`  logs read: ${read.join(', ') || 'none'}${missing.length ? `   MISSING: ${missing.join(', ')}` : ''}`)
  if (pairs.length === 0) { console.log('  No logged matches found — run from the main checkout root or pass --names-log.'); process.exit(1) }
  console.log(`  thresholds: search ${SIMILARITY_THRESHOLD}, self-heal write ${SELF_HEAL_THRESHOLD}`)

  const json: Record<string, unknown> = {}

  // ── A. Logged matches ──
  const scored = pairs.map(p => ({ ...p, old: oldTitleSimilarity(p.title, p.name), new: titleSimilarity(p.title, p.name) }))
  console.log(`\nA. LOGGED MATCHES — ${fmt(scored.length)} distinct (title, volume) pairs, ${fmt(new Set(scored.map(p => p.id)).size)} volumes`)
  const a: Record<string, unknown> = {}
  for (const thr of [SELF_HEAL_THRESHOLD, SIMILARITY_THRESHOLD]) {
    const acceptedOld = scored.filter(p => p.old >= thr)
    const lost        = acceptedOld.filter(p => p.new < thr)
    const gained      = scored.filter(p => p.old < thr && p.new >= thr)
    console.log(`  at ${thr}: old accepts ${fmt(acceptedOld.length)}; new rejects ${fmt(lost.length)} of those (${pct(lost.length, acceptedOld.length)}); new newly accepts ${fmt(gained.length)}`)
    a[String(thr)] = { acceptedOld: acceptedOld.length, newRejects: lost.length, newlyAccepted: gained.length }
  }
  const lostAtWrite = scored.filter(p => p.old >= SELF_HEAL_THRESHOLD && p.new < SELF_HEAL_THRESHOLD)
  const zeroed = lostAtWrite.filter(p => p.new === 0)
  console.log(`  of the rejected at ${SELF_HEAL_THRESHOLD}: ${fmt(zeroed.length)} share no naming word (score 0); ${fmt(lostAtWrite.length - zeroed.length)} share one but fall under the threshold`)
  console.log(`  rejected pairs (up to ${args.show}):`)
  for (const p of lostAtWrite.slice(0, args.show)) {
    console.log(`    ${f2(p.old)} → ${f2(p.new)}  "${cut(p.title, 60)}"  →  "${cut(p.name, 50)}" (id ${p.id})`)
  }
  const deltas = scored.map(p => p.new - p.old)
  console.log(`  score moved: up ${fmt(deltas.filter(d => d > 1e-9).length)}, down ${fmt(deltas.filter(d => d < -1e-9).length)}, same ${fmt(deltas.filter(d => Math.abs(d) <= 1e-9).length)}`)
  a.rejected = lostAtWrite.map(p => ({ title: p.title, name: p.name, id: p.id, old: p.old, new: p.new }))
  json.loggedMatches = a

  // ── B. Ranking over the logged volume pool ──
  const volumes = new Map<string, Volume>()
  for (const p of pairs) if (!volumes.has(p.id)) volumes.set(p.id, { id: p.id, name: p.name, year: p.year, issues: p.issues })
  const pool = new Pool([...volumes.values()])
  const titles = new Map<string, Pair>()
  for (const p of pairs) if (!titles.has(p.title)) titles.set(p.title, p)

  let oldRight = 0, newRight = 0, oldNone = 0, newNone = 0
  const fixed: string[] = [], broken: string[] = [], bothWrongDiffer: string[] = []
  const verdict = (title: string, logged: Pair, r: ReturnType<typeof pick>) =>
    !r ? 'none' : (r.v.id === logged.id || sameName(r.v.name, logged.name) ? 'right' : 'other')
  for (const [title, logged] of titles) {
    const cands = pool.candidates(title)
    const o = pick(title, cands, oldTitleSimilarity)
    const n = pick(title, cands, titleSimilarity)
    const vo = verdict(title, logged, o), vn = verdict(title, logged, n)
    if (vo === 'right') oldRight++
    if (vn === 'right') newRight++
    if (vo === 'none') oldNone++
    if (vn === 'none') newNone++
    const line = (r: ReturnType<typeof pick>) => (r ? `"${cut(r.v.name, 40)}" ${f2(r.sim)}${r.exact ? ' exact' : ''}` : 'nothing')
    if (vo === 'other' && vn === 'right') fixed.push(`"${cut(title, 55)}": old ${line(o)} → new ${line(n)}`)
    if (vo === 'right' && vn !== 'right') broken.push(`"${cut(title, 55)}": logged "${cut(logged.name, 35)}"; old ${line(o)} → new ${line(n)}`)
    if (vo === 'other' && vn === 'other' && o!.v.id !== n!.v.id) bothWrongDiffer.push(`"${cut(title, 55)}": old ${line(o)} → new ${line(n)}`)
  }
  const T = titles.size
  console.log(`\nB. RANKING — ${fmt(T)} logged titles, each choosing from ${fmt(pool.volumes.length)} logged volumes`)
  console.log(`  picks the enrichment's volume: old ${fmt(oldRight)} (${pct(oldRight, T)}), new ${fmt(newRight)} (${pct(newRight, T)})`)
  console.log(`  picks another volume:          old ${fmt(T - oldRight - oldNone)} (${pct(T - oldRight - oldNone, T)}), new ${fmt(T - newRight - newNone)} (${pct(T - newRight - newNone, T)})`)
  console.log(`  picks nothing:                 old ${fmt(oldNone)}, new ${fmt(newNone)}`)
  console.log(`  another → the enrichment's volume (fixed): ${fmt(fixed.length)}`)
  for (const s of fixed.slice(0, args.show)) console.log(`    ${s}`)
  console.log(`  the enrichment's volume → another or nothing (lost): ${fmt(broken.length)}`)
  for (const s of broken.slice(0, args.show)) console.log(`    ${s}`)
  console.log(`  another → a different other: ${fmt(bothWrongDiffer.length)}`)
  for (const s of bothWrongDiffer.slice(0, Math.min(10, args.show))) console.log(`    ${s}`)
  json.ranking = { titles: T, volumes: pool.volumes.length, oldRight, newRight, oldNone, newNone, fixed, broken, bothWrongDiffer }

  // ── C. Titles the enrichment could not match ──
  let oldPicks = 0, newPicks = 0
  const stillPicked: string[] = [], stopped: string[] = [], started: string[] = []
  for (const title of unmatched) {
    const cands = pool.candidates(title)
    const o = pick(title, cands, oldTitleSimilarity)
    const n = pick(title, cands, titleSimilarity)
    if (o) oldPicks++
    if (n) newPicks++
    const line = (r: NonNullable<ReturnType<typeof pick>>) => `"${cut(r.v.name, 40)}" ${f2(r.sim)}`
    if (o && !n) stopped.push(`"${cut(title, 60)}": old ${line(o)}`)
    if (!o && n) started.push(`"${cut(title, 60)}": new ${line(n)}`)
    if (o && n) stillPicked.push(`"${cut(title, 60)}": old ${line(o)} / new ${line(n)}`)
  }
  console.log(`\nC. UNMATCHED BY THE ENRICHMENT — ${fmt(unmatched.length)} titles; any pick from the pool is suspect`)
  console.log(`  self-heal would pick a volume: old ${fmt(oldPicks)} (${pct(oldPicks, unmatched.length)}), new ${fmt(newPicks)} (${pct(newPicks, unmatched.length)})`)
  console.log(`  picked by old, refused by new: ${fmt(stopped.length)}`)
  for (const s of stopped.slice(0, args.show)) console.log(`    ${s}`)
  console.log(`  refused by old, picked by new: ${fmt(started.length)}`)
  for (const s of started.slice(0, args.show)) console.log(`    ${s}`)
  console.log(`  picked by both (sample):`)
  for (const s of stillPicked.slice(0, Math.min(15, args.show))) console.log(`    ${s}`)
  json.unmatched = { titles: unmatched.length, oldPicks, newPicks, stopped, started, stillPicked }

  // ── D. Named cases ──
  const named = (id: string, fallback: string) => volumes.get(id)?.name ?? fallback
  const cases: Array<[string, string[]]> = [
    ['Akira Hardcover Collection Volume 1', ['Powers: The Definitive Hardcover Collection', 'Akira']],
    ['AKIRA Hardcover Collection 2',        ['Powers: The Definitive Hardcover Collection', 'Akira']],
    ['Akira Hardcover Collection Volume 6', ['Powers: The Definitive Hardcover Collection', 'Akira']],
    ['Absolute Flash Vol. 1: Of Two Worlds', ['The Flash', 'Absolute Flash', named('125283', 'The Flash')]],
    ['Absolute Green Lantern Volume 1 Without Fear', ['Green Lantern', 'Absolute Green Lantern', named('2839', 'Green Lantern')]],
    ['Absolute Martian Manhunter Volume 1: Martian Vision', ['Martian Manhunter', 'Absolute Martian Manhunter', named('6176', 'Martian Manhunter')]],
    ['Absolute Batman', ['Batman', 'Absolute Batman', 'Absolute Wonder Woman', 'Absolute Superman']],
  ]
  console.log('\nD. NAMED CASES — old → new')
  const d: Array<Record<string, unknown>> = []
  for (const [title, names] of cases) {
    console.log(`  "${title}"`)
    for (const name of [...new Set(names)]) {
      const o = oldTitleSimilarity(title, name), n = titleSimilarity(title, name)
      console.log(`    ${f2(o)} → ${f2(n)}  "${name}"`)
      d.push({ title, name, old: o, new: n })
    }
  }
  json.named = d

  if (args.json) {
    writeFileSync(args.json, JSON.stringify(json, null, 2))
    console.log(`\nJSON written to ${args.json}`)
  }
}

main().catch(err => { console.error(err); process.exit(1) })
