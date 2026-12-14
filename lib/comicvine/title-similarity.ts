/**
 * lib/comicvine/title-similarity.ts — "is this Comic Vine volume the same
 * book?", as a score in [0, 1].
 *
 * Pure and import-free, so the self-heal route, /api/comic/search, the
 * self-heal trust test (scripts/test-comicvine-selfheal-trust.mjs) and the
 * replay (scripts/replay-cv-title-match-dry.ts) all run this exact code.
 *
 * B9 (2026-12-14). Two words decided a match that named nothing:
 *   - "Akira Hardcover Collection Volume 1" scored 0.57 against "Powers: The
 *     Definitive Hardcover Collection" (shared: hardcover, collection) and
 *     0.50 against "Akira". The self-heal stored Powers' id on the AKIRA row.
 *   - "absolute" was dropped, so "Absolute Flash" tied with "The Flash" and
 *     the classic volume won on issue count.
 */

// Dropped from both sides before scoring. They say nothing about which work
// a book is, and on a product title they only dilute a true match.
const STOP = new Set([
  // articles
  'the', 'a', 'an', 'of', 'and',
  // numbering
  'vol', 'vols', 'volume', 'volumes', 'book', 'part',
  // edition words that were already here before B9
  'edition', 'editions', 'omnibus', 'deluxe', 'complete',
  // binding and format abbreviations
  'hardcover', 'hardback', 'hc', 'hb', 'paperback', 'softcover', 'softback',
  'pb', 'sc', 'tpb', 'tp', 'gn', 'ogn',
  // packaging
  'boxset', 'slipcase', 'slipcased',
])

// Removed only as a phrase: "box" alone is a title word ("Blue Box").
const PHRASES = /\b(box|boxed) sets?\b/g

// Scored like any word, but a match needs at least one shared word OUTSIDE
// this list. Shared alone, they name a format, a line, a number or nothing:
// "Akira Hardcover Collection" / "Powers: The Definitive Hardcover
// Collection", "Absolute Batman" / "Absolute Flash", "Christmas in Camelot" /
// "Turtle in Paradise", "Fables Compendium One" / "One Piece".
// Some of them name real volumes ("The Walking Dead Compendium", "Minecraft:
// The Manga"), so they are kept for scoring rather than dropped: the edition
// volume still outranks the main series when the title names the edition.
const WEAK = new Set([
  // edition, format and line words
  'collection', 'collections', 'collected', 'collector', 'collectors',
  'definitive', 'anniversary', 'compendium', 'library', 'special', 'annual',
  'graphic', 'novel', 'novels', 'manga', 'manhwa', 'manhua', 'comic', 'comics',
  'series', 'trade', 'box', 'set', 'classic', 'classics', 'absolute', 'ultimate',
  'essential', 'masterworks', 'epic', 'showcase', 'presents', 'marvel', 'dc', 'new',
  // counting
  'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
  'first', 'second', 'third', 'final', 'last',
  // function words, English and the particles common in translated titles
  'in', 'on', 'at', 'to', 'for', 'with', 'by', 'from', 'as', 'is', 'it', 'its',
  'into', 'or', 'vs', 'no', 'not', 'my', 'your', 'our', 'his', 'her', 'their',
  'me', 'you', 'we', 'us', 'he', 'she', 'they', 'them', 'be', 'are', 'was',
  'were', 'but', 'so', 'if', 'up', 'out', 'off', 'over', 'under', 'after',
  'before', 'about', 'all', 'this', 'that', 'these', 'those', 'who', 'what',
  'when', 'where', 'why', 'how', 'can', 'will', 'do', 'does', 'did', 'have',
  'has', 'had', 'get', 'got', 'more', 'most', 'than', 'too', 'very', 'just',
  'only', 'own', 'same', 'other', 'another', 'some', 'any', 'each', 'every',
  'am', 'like', 'without', 'within', 'through', 'between', 'against', 'upon',
  'de', 'la', 'le', 'les', 'el', 'los', 'las', 'da', 'del', 'du', 'di', 'von',
  'van', 'der', 'den', 'die', 'das', 'wa', 'ga', 'wo', 'na', 'ni',
])

const NUMBER = /^\d+(st|nd|rd|th)?$/

const isNaming = (w: string) => !WEAK.has(w) && !NUMBER.test(w)

function tokenise(s: string): Set<string> {
  const words = s.toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(PHRASES, ' ')
    .split(' ')
    .filter(w => w.length > 1 && !STOP.has(w))
  return new Set(words)
}

/**
 * Symmetric word-overlap similarity between two strings, in [0, 1].
 *
 * F1-style harmonic mean of precision and recall over tokenised words, so a
 * short candidate ("Batman") scores poorly against a long specific query
 * ("Absolute Batman Volume 2 Abomination") instead of matching it outright.
 *
 * Returns 0 when every shared word is WEAK or a number, unless neither name
 * has any other word ("No. 6 Manga Omnibus" / "No. 6", "1776" / "1776").
 */
export function titleSimilarity(query: string, candidate: string): number {
  const qWords = tokenise(query)
  const cWords = tokenise(candidate)

  if (qWords.size === 0 || cWords.size === 0) return 0

  let hits = 0
  let namingHits = 0
  for (const w of qWords) {
    if (!cWords.has(w)) continue
    hits++
    if (isNaming(w)) namingHits++
  }

  if (namingHits === 0) {
    const eitherNames = [...qWords].some(isNaming) || [...cWords].some(isNaming)
    if (eitherNames) return 0
  }

  const precision = hits / qWords.size
  const recall    = hits / cWords.size

  if (precision + recall === 0) return 0
  return (2 * precision * recall) / (precision + recall)
}
