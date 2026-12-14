/**
 * lib/comicvine/title-match.ts — one implementation of "is this the same book",
 * and one server-side volume lookup.
 *
 * `titleSimilarity` existed twice, copy-pasted into app/api/comic/search and
 * components/useIssueList. Two copies of a trust decision is one too many: the
 * client's copy was the only thing standing between an anonymous caller and a
 * write to canonical_products, and nothing on the server re-checked it.
 *
 * Both thresholds live here so the search endpoint and the self-heal write
 * cannot drift apart. The scorer itself is in ./title-similarity, import-free
 * so tests and the replay script can run it without KV or Comic Vine.
 */

import { cvFetch, cvGet, cvSet } from '@/lib/comicvine'
import { titleSimilarity } from './title-similarity'

export { titleSimilarity }

/**
 * Version of the cached search answer. The cache stores the scorer's CHOICE,
 * so bump this whenever titleSimilarity or the selection below changes, or
 * searchVolumeByTitle keeps serving the old choice for up to a day (KV TTL).
 *   v2 (2026-12-14, B9): format words no longer carry a match. The v1 entry
 *      for "Akira Hardcover Collection Volume 1" held Powers (CV 36732).
 */
const SEARCH_CACHE_VERSION = 'v2'

/** Minimum similarity for /api/comic/search to return a volume at all. */
export const SIMILARITY_THRESHOLD = 0.5

/** Minimum similarity before a self-heal is allowed to WRITE the id back. */
export const SELF_HEAL_THRESHOLD = 0.45

interface CVVolume {
  id: number
  name: string
  count_of_issues: number
  start_year: string | null
  publisher: { name: string } | null
}

export interface VolumeMatch {
  volumeId:  string | null
  name:      string | null
  startYear: string | null
  publisher: string | null
}

/**
 * Find the best Comic Vine volume for a title, server-side.
 *
 * Shared by GET /api/comic/search and the self-heal write, so the id a caller
 * can read is computed by exactly the code that decides what may be stored.
 *
 * Returns `{ volumeId: null }` when nothing clears SIMILARITY_THRESHOLD, when
 * the breaker is open, or when no API key is configured — never a guess.
 * Definitive answers are cached (nulls included, so an unknown title does not
 * re-spend Comic Vine's 200/hour budget on every page view).
 */
export async function searchVolumeByTitle(q: string): Promise<VolumeMatch> {
  const EMPTY: VolumeMatch = { volumeId: null, name: null, startYear: null, publisher: null }

  const cacheKey = `cv-search-vol:${SEARCH_CACHE_VERSION}:${q.toLowerCase()}`
  const cached = await cvGet<VolumeMatch>('search', cacheKey)
  if (cached !== null) return cached

  const apiKey = process.env.COMIC_VINE_API_KEY
  if (!apiKey) {
    console.error('[cv/title-match] COMIC_VINE_API_KEY not set')
    return EMPTY
  }

  const url =
    `https://comicvine.gamespot.com/api/search/` +
    `?api_key=${apiKey}&format=json` +
    `&query=${encodeURIComponent(q)}` +
    `&resources=volume` +
    `&field_list=id,name,count_of_issues,start_year,publisher` +
    `&limit=10`

  try {
    const res = await cvFetch(url)
    // Circuit open or 429 — return empty and do NOT cache, so it retries later.
    if (!res) return EMPTY

    const data = await res.json()
    const results: CVVolume[] = Array.isArray(data.results) ? data.results : []

    // 1. Exact name match wins immediately.
    // 2. Otherwise score every candidate and require SIMILARITY_THRESHOLD.
    //    Among those that clear it, prefer the most issues.
    // 3. Nothing clears it → null. Never write a probably-wrong id back.
    const normalised = q.toLowerCase()
    let best = results.find(r => r.name?.toLowerCase() === normalised)

    if (!best && results.length > 0) {
      const scored = results
        .map(r => ({ r, sim: titleSimilarity(q, r.name ?? '') }))
        .filter(({ sim }) => sim >= SIMILARITY_THRESHOLD)
        .sort((a, b) =>
          b.sim !== a.sim
            ? b.sim - a.sim
            : (b.r.count_of_issues ?? 0) - (a.r.count_of_issues ?? 0)
        )
      best = scored[0]?.r ?? undefined
    }

    const result: VolumeMatch = {
      volumeId:  best ? String(best.id) : null,
      name:      best?.name ?? null,
      startYear: best?.start_year ?? null,
      publisher: best?.publisher?.name ?? null,
    }

    await cvSet('search', cacheKey, result)
    return result

  } catch (err) {
    console.error('[cv/title-match] Unexpected error:', err)
    return EMPTY
  }
}
