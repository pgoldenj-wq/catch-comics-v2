/**
 * lib/comicvine/publisher-match.ts — does a catalogue row's publisher agree
 * with a Comic Vine volume's publisher?
 *
 * The self-heal (PATCH /api/product/[slug]/comicvine-id) writes an id from a
 * title match alone. B9 (2026-12-14) showed a title match is not enough: the
 * AKIRA row has no publisher, and the 124k rows the self-heal can still reach
 * are 94% format OTHER, mostly non-comic books from academic and
 * self-publishing houses. Agreement between two recognised COMICS publishers
 * is the second, independent signal a write now needs.
 *
 * Unrecognised names — distributors (Penguin Random House NZ, Melia), trade
 * and academic houses, self-publishing platforms, blanks — never agree with
 * anything. Missing a write costs an issue grid; a wrong write is permanent
 * until someone notices, because the self-heal only fills empty ids.
 *
 * Pure and import-free: safe in routes, scripts and tests.
 */

// Matched against a lower-cased name with "&" as "and" and other punctuation
// as spaces. Imprints and owned labels map to their family.
const FAMILIES: Array<[string, RegExp]> = [
  ['marvel',        /\bmarvel\b/],
  // "DC Thomson" (Beano) is not DC Comics.
  ['dc',            /\bdc comics\b|^dc$|\bdc entertainment\b|\bvertigo\b|\bwildstorm\b|\bdc black label\b/],
  ['image',         /^image$|\bimage comics\b|\bskybound\b|\btop cow\b|\bshadowline\b/],
  ['dark horse',    /\bdark horse\b|\bberger books\b/],
  ['idw',           /\bidw\b|\bidea and design works\b|\btop shelf\b/],
  ['boom',          /\bboom\b|\barchaia\b|\bkaboom\b/],
  ['dynamite',      /\bdynamite\b/],
  ['valiant',       /\bvaliant\b/],
  ['archie',        /\barchie comics?\b/],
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
  ['andrews mcmeel', /\bandrews mcmeel\b/],
  ['scholastic',    /\bscholastic\b|\bgraphix\b/],
  ['cinebook',      /\bcinebook\b/],
  ['selfmadehero',  /\bself ?made ?hero\b/],
  ['titan',         /\btitan (comics|books|publishing)\b|^titan$/],
  ['panini',        /\bpanini\b/],
  // Manga and light-novel publishers, English editions
  ['viz',           /\bviz\b|\bshonen jump\b|\bsublime\b/],
  ['kodansha',      /\bkodansha\b|\bvertical\b|\bdel rey manga\b/],
  ['yen',           /\byen press\b|\byen on\b/],
  ['seven seas',    /\bseven seas\b|\bghost ship\b|\bairship\b|\bsteamship\b/],
  ['square enix',   /\bsquare enix\b/],
  ['tokyopop',      /\btokyopop\b/],
  ['crunchyroll',   /\bcrunchyroll\b/],
  ['j-novel',       /\bj novel\b/],
  ['udon',          /\budon\b/],
  ['denpa',         /\bdenpa\b/],
  ['one peace',     /\bone peace\b/],
  // Japanese originals, which Comic Vine lists for some volumes
  ['shueisha',      /\bshueisha\b/],
  ['shogakukan',    /\bshogakukan\b/],
  ['kadokawa',      /\bkadokawa\b|\bmedia factory\b/],
  ['hakusensha',    /\bhakusensha\b/],
  // European editions
  ['delcourt',      /\bdelcourt\b/],
  ['dargaud',       /\bdargaud\b/],
  ['dupuis',        /\bdupuis\b/],
  ['glenat',        /\bgl[eé]nat\b/],
  ['kurokawa',      /\bkurokawa\b/],
  ['pika',          /\bpika\b/],
  ['kana',          /^kana$|\bkana dargaud\b/],
  ['carlsen',       /\bcarlsen\b/],
  ['egmont',        /\begmont\b/],
  ['cross cult',    /\bcross cult\b/],
  ['milky way',     /\bmilky way\b/],
  ['bamboo',        /\bbamboo [eé]dition\b|^bamboo$/],
  ['meian',         /\bmeian\b/],
  ['nobi nobi',     /\bnobi nobi\b/],
]

function normalise(raw: string): string {
  return raw.toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9éè]+/g, ' ').trim()
}

/** Every family a publisher name belongs to ("Marvel UK/Panini UK" → marvel, panini). */
export function publisherFamilies(raw: string | null | undefined): Set<string> {
  const out = new Set<string>()
  if (!raw?.trim()) return out
  const n = normalise(raw)
  for (const [family, re] of FAMILIES) if (re.test(n)) out.add(family)
  return out
}

/**
 * True only when both names are recognised comics publishers that share a
 * family. Blank, unrecognised or distributor names never agree.
 */
export function publishersAgree(
  productPublisher: string | null | undefined,
  cvPublisher: string | null | undefined,
): boolean {
  const a = publisherFamilies(productPublisher)
  if (a.size === 0) return false
  const b = publisherFamilies(cvPublisher)
  for (const f of a) if (b.has(f)) return true
  return false
}
