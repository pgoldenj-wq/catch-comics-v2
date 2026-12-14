/**
 * The self-heal write must not take its value from the caller.
 *
 * History: PATCH /api/product/{slug}/comicvine-id is public (proxy.ts matches
 * only /admin/* and /api/admin/*). It originally took an unconditional update
 * from the request body. That was narrowed to gap-fill on 2026-11-22, which
 * stopped overwrites — but ~125k products have a null comicvine_id, and for
 * every one of those an anonymous caller still chose the FIRST value. Gap-fill
 * then refused to correct it, so a poisoned id was permanent.
 *
 * The gate that authorised the write (title similarity) ran in the browser.
 * These tests assert it now runs on the server and that the body is ignored.
 *
 * B9 (2026-12-14): the server-side gate still wrote wrong ids. Format words
 * carried the match on their own ("Akira Hardcover Collection Volume 1" took
 * "Powers: The Definitive Hardcover Collection" at 0.57), so a title match is
 * no longer enough. The scorer refuses matches with no shared naming word, the
 * route also needs publisher agreement, the cached search answer is versioned,
 * and the page shows only CV data the database stores.
 *
 * Local only: static source assertions plus the real scorer and publisher
 * modules, imported as TypeScript (Node 24 strips the types). No network, no
 * database, no production request.
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const ROUTE  = readFileSync(join(ROOT, 'app/api/product/[slug]/comicvine-id/route.ts'), 'utf8')
const CLIENT = readFileSync(join(ROOT, 'components/useIssueList.ts'), 'utf8')
const LIB    = readFileSync(join(ROOT, 'lib/comicvine/title-match.ts'), 'utf8')
const SCORER = readFileSync(join(ROOT, 'lib/comicvine/title-similarity.ts'), 'utf8')
const COUNT  = readFileSync(join(ROOT, 'components/IssueCountLine.tsx'), 'utf8')
const PAGE   = readFileSync(join(ROOT, 'app/product/[slug]/page.tsx'), 'utf8')

// The shipped modules themselves, not copies. They are pure (no imports), so
// plain Node can load them.
const load = (rel) => import(new URL(rel, import.meta.url).href)
const { titleSimilarity }                    = await load('../lib/comicvine/title-similarity.ts')
const { publishersAgree, publisherFamilies } = await load('../lib/comicvine/publisher-match.ts')
const { isCvMatchSuspect }                   = await load('../lib/comicvine/suspect.ts')

let pass = 0, fail = 0
const ok = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}`) }
  else { fail++; console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`) }
}

console.log('\nTHE BODY IS NOT DATA — an anonymous caller cannot choose the id')
ok('route never parses the request body',
   !/request\.json\(\)|req\.json\(\)/.test(ROUTE))
ok('route never reads comicvineId out of a body',
   !/body.*comicvineId|comicvineId.*in body|'comicvineId' in/.test(ROUTE))
ok('the only value written comes from the server-side lookup',
   /data: *\{ *comicvineId: match\.volumeId *\}/.test(ROUTE),
   'the written value must be match.volumeId')
ok('route performs its own Comic Vine lookup',
   /searchVolumeByTitle\(searchTitle\)/.test(ROUTE))
ok('the search title comes from the database row, not the caller',
   /product\.seriesName \?\? product\.title/.test(ROUTE))

console.log('\nTHE CONFIDENCE GATE RUNS ON THE SERVER')
ok('route recomputes similarity itself',
   /const similarity = titleSimilarity\(searchTitle, match\.name\)/.test(ROUTE))
ok('route refuses below the threshold',
   /similarity < SELF_HEAL_THRESHOLD/.test(ROUTE))
ok('write stays gap-fill only (cannot overwrite)',
   /where: *\{ *canonicalSlug: slug, comicvineId: null *\}/.test(ROUTE))
ok('route is still throttled',
   /enforceRateLimit\(request, 'comicvine-id', 30\)/.test(ROUTE))
ok('soft-deleted products are not healed',
   /deletedAt: null/.test(ROUTE))

console.log('\nTHE CLIENT NO LONGER HOLDS THE GATE')
ok('client sends no body at all',
   !/comicvine-id[\s\S]{0,200}body:/.test(CLIENT))
ok('client-side similarity scorer is gone',
   !/function titleSimilarity/.test(CLIENT))
ok('client-side threshold constant is gone',
   !/SELF_HEAL_THRESHOLD *=/.test(CLIENT))
ok('exactly one implementation of the scorer remains',
   /export function titleSimilarity/.test(SCORER)
   && !/function titleSimilarity/.test(LIB)
   && !/function titleSimilarity/.test(CLIENT))

console.log('\nPROBING REVEALS NOTHING')
{
  const noChangeArms = (ROUTE.match(/NextResponse\.json\(NO_CHANGE\)/g) || []).length
  ok('unknown slug and already-set answer identically', noChangeArms >= 4,
     `found ${noChangeArms} identical no-change returns`)
  ok('the no-change body carries no detail',
     /const NO_CHANGE = \{ ok: true, updated: false \}/.test(ROUTE))
}

console.log('\nTHE REAL SCORER REJECTS A MISMATCHED VOLUME')
{
  const shipped = Number((LIB.match(/SELF_HEAL_THRESHOLD = ([\d.]+)/) || [])[1])
  const THRESHOLD = 0.45
  ok(`these cases test the shipped threshold (${shipped})`, shipped === THRESHOLD)

  const cases = [
    ['Absolute Batman', 'Absolute Batman',       true,  'exact match heals'],
    ['Absolute Batman', 'Spawn',                 false, 'unrelated volume refused'],
    ['Saga',            'Saga',                  true,  'single-word exact heals'],
    ['Absolute Batman', 'Absolute Wonder Woman', false, 'sibling edition refused'],
    ['Absolute Batman', 'Absolute Flash',        false, 'the edition word alone carries nothing'],
    // B9: format, edition and function words carried these on their own.
    // Every one was an accepted enrichment match (logs/enrich-catalogue*.log).
    ['Akira Hardcover Collection Volume 1', 'Powers: The Definitive Hardcover Collection',
                                                false, 'AKIRA refuses Powers (was 0.57)'],
    ['Akira Hardcover Collection Volume 1', 'Akira', true, 'AKIRA heals to Akira'],
    ['MARS 30th Anniversary Edition 2', 'The Sandman 30th Anniversary Edition',
                                                false, 'MARS refuses Sandman (was 0.67)'],
    ['WE3: DC Compact Comics Edition', 'DC Comics: Bombshells: The Deluxe Edition',
                                                false, 'WE3 refuses Bombshells (was 0.57)'],
    ['Spacewalking With You Volume 2', 'With You and the Rain',
                                                false, 'function words carry nothing (was 0.67)'],
    ['Christmas in Camelot Graphic Novel', 'Turtle in Paradise: The Graphic Novel',
                                                false, "'graphic novel' carries nothing (was 0.60)"],
    // Titles made only of weak words still match themselves.
    ['1776',                             '1776',           true, 'an all-number title still matches'],
    ['NO. 6 Manga Omnibus 1 (Vol. 1-3)', 'No. 6',          true, 'a title with no naming word still matches'],
    ['Ultimate X-Men, Vol. 1',           'Ultimate X-Men', true, 'a line word plus a name still matches'],
  ]
  for (const [title, cvName, shouldHeal, label] of cases) {
    const sim = titleSimilarity(title, cvName)
    const heals = sim >= THRESHOLD
    ok(`${label} (sim ${sim.toFixed(2)})`, heals === shouldHeal,
       `expected heal=${shouldHeal}, got ${heals}`)
  }

  // ── Edition words: the tie is fixed, a residual is kept visible ──────────
  // Until B9 'absolute' was a STOP word, so "Absolute Batman" scored 1.00
  // against both "Absolute Batman" and the classic "Batman" volume, and the
  // tie went to the volume with more issues: the classic one. That is how the
  // Absolute rows got classic-volume credits. 'absolute' is now a WEAK word:
  // it counts, so the Absolute volume wins, but it cannot carry a match alone.
  const edition = titleSimilarity('Absolute Batman', 'Absolute Batman')
  const classic = titleSimilarity('Absolute Batman', 'Batman')
  ok(`the Absolute volume outranks the classic one (${edition.toFixed(2)} > ${classic.toFixed(2)})`,
     edition > classic)

  // RESIDUAL, asserted so it cannot drift unnoticed: when Comic Vine returns
  // only the classic volume, it still clears the threshold. Title words cannot
  // tell a relaunch from its parent, and the publisher gate cannot either
  // (both DC). Rows that slip through are what cv_match_suspect is for.
  ok(`KNOWN: a classic volume alone still clears the threshold (sim ${classic.toFixed(2)})`,
     classic >= THRESHOLD,
     'if this now FAILS the scorer changed — re-run scripts/replay-cv-title-match-dry.ts')
}

console.log('\nA TITLE MATCH ALONE IS NOT ENOUGH — the publisher must agree')
{
  const gateAt   = ROUTE.indexOf('publisherFamilies(product.publisher).size === 0')
  const lookupAt = ROUTE.indexOf('searchVolumeByTitle(searchTitle)')
  const agreeAt  = ROUTE.indexOf('!publishersAgree(product.publisher, match.publisher)')
  const writeAt  = ROUTE.search(/data: *\{ *comicvineId: match\.volumeId *\}/)
  ok('the route reads the row\'s own publisher', /publisher: *true/.test(ROUTE))
  ok('a row with no recognised comics publisher is refused before any Comic Vine call',
     gateAt > -1 && lookupAt > -1 && gateAt < lookupAt)
  ok('the write needs publisher agreement', agreeAt > -1 && writeAt > -1 && agreeAt < writeAt)

  const pairs = [
    [null,                      'Image',               false, 'no product publisher: refused'],
    ['Kodansha',                'Kodansha Comics USA', true,  'same publisher, different imprint name'],
    ['Panini Books',            'Marvel UK/Panini UK', true,  'a co-published imprint agrees'],
    ['Image Comics',            'DC Comics',           false, 'different publishers: refused'],
    ['DC Thomson',              'DC Comics',           false, 'DC Thomson is not DC Comics'],
    ['Penguin Random House NZ', 'Kodansha',            false, 'a book distributor is not a comics publisher'],
  ]
  for (const [ours, theirs, agrees, label] of pairs) {
    ok(`${label} (${JSON.stringify(ours)} vs "${theirs}")`, publishersAgree(ours, theirs) === agrees,
       `expected ${agrees}`)
  }
  // The page asks for a self-heal only where the route could accept one.
  ok('the page offers a self-heal only to rows the route would consider',
     /selfHealTitle = !cvSuspect && !product\.comicvineId && publisherFamilies\(product\.publisher\)\.size > 0/.test(PAGE))
  ok('an unknown publisher has no family', publisherFamilies('Melia Publishing').size === 0)
}

console.log('\nA CHANGED SCORER CANNOT SERVE ITS OLD ANSWERS')
{
  const version = Number((LIB.match(/SEARCH_CACHE_VERSION = 'v(\d+)'/) || [])[1])
  ok('the cached search answer is keyed by scorer version',
     /`cv-search-vol:\$\{SEARCH_CACHE_VERSION\}:/.test(LIB))
  ok(`the version moved past v1, whose AKIRA entry held Powers (now v${version})`, version >= 2)
}

console.log('\nTHE PAGE SHOWS ONLY COMIC VINE DATA THE DATABASE STORES')
{
  ok('the issue grid fetches only the stored volume',
     (CLIENT.match(/\/issues`/g) || []).length === 1
     && /fetch\(`\/api\/comic\/\$\{comicvineId\}\/issues`\)/.test(CLIENT))
  ok('search results only decide whether to ask for a self-heal',
     CLIENT.indexOf('function requestSelfHeal') > -1
     && CLIENT.indexOf('function requestSelfHeal') < CLIENT.indexOf('export function useIssueList'))
  ok('the issue count never searches', !/fetch\(\s*`\/api\/comic\/search/.test(COUNT)
     && /fetch\(`\/api\/comic\/\$\{comicvineId\}\/issues`\)/.test(COUNT))
}

console.log('\nA FLAGGED ROW SHOWS NO COMIC VINE DATA')
{
  ok('the page reads the flag', /const cvSuspect = isCvMatchSuspect\(cvMetaStored\)/.test(PAGE))
  ok('a flagged row has no volume id on the page', /const cvId *= cvSuspect \? null : product\.comicvineId/.test(PAGE))
  ok('a flagged row has no CV synopsis or creators', /const cvMeta *= cvSuspect \? null : cvMetaStored/.test(PAGE))
  ok('nor a description the enrichment copied from the synopsis',
     /const descIsCvCopy *= cvSuspect && storedSynopsis !== ''/.test(PAGE)
     && /const dbDesc *= product\.description && !descIsCvCopy \?/.test(PAGE))
  ok('the cover has no live CV fallback', /<CVCoverImage[\s\S]{0,200}comicvineId=\{cvId\}/.test(PAGE))
  ok('character tags need the id', /\{cvId && \(\s*[\s\S]{0,120}<CVCharacterTags comicvineId=\{cvId\}/.test(PAGE))
  ok('product.comicvineId is read only where the flag is applied',
     (PAGE.match(/product\.comicvineId/g) || []).length === 2)

  const flags = [
    [{ cv_match_suspect: 'classic-volume credits on a 2025 Absolute title' }, true, 'a prose flag'],
    [{ cv_match_suspect: true },    true,  'true'],
    [{ cv_match_suspect: false },   false, 'false'],
    [{ cv_match_suspect: 'false' }, false, "'false' (as the audit SQL reads it)"],
    [{ cv_match_suspect: null },    false, 'null'],
    [{},                            false, 'no flag'],
    [null,                          false, 'no cv_metadata'],
  ]
  for (const [meta, suspect, label] of flags) {
    ok(`flag ${label} → ${suspect ? 'hidden' : 'shown'}`, isCvMatchSuspect(meta) === suspect)
  }
}

console.log('\nATTACK SIMULATION — the old hole, against the new route')
{
  // An attacker POSTs {comicvineId: "999999"} at a blank-id product.
  // Old route: stored 999999. New route: the body is never read, so the only
  // path to a write is the server's own lookup scoring >= 0.45.
  const bodyIsRead = /request\.json\(\)|req\.json\(\)/.test(ROUTE)
  ok('attacker-supplied id cannot reach the database', !bodyIsRead)
  ok('attacker cannot pre-seed via /api/comic/search either — same shared lookup',
     /searchVolumeByTitle/.test(readFileSync(join(ROOT, 'app/api/comic/search/route.ts'), 'utf8')))
}

console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'} — ${pass} passed · ${fail} failed\n`)
process.exit(fail > 0 ? 1 : 0)
