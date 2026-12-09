import { NextRequest, NextResponse } from 'next/server'
import { cvFetch, cvGet, cvSet } from '@/lib/comicvine'
import { enforceRateLimit } from '@/lib/security/rateLimit'
import { CDN_CATALOGUE, CDN_TRANSIENT } from '@/lib/http/cachePolicy'

// Detect Comic Vine's "no cover" placeholder URLs.
// Their default asset lives under user_id 0 in the uploads CDN.
function isPlaceholderImage(url: string | undefined | null): boolean {
  if (!url) return true
  if (url.includes('no_image')) return true
  if (/\/uploads\/[^/]+\/0\/\d+\//.test(url)) return true
  return false
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  // LB-6: KV caching absorbs normal traffic, but uncached-ID enumeration
  // would drain the shared 200/hr ComicVine budget the enrichment job also
  // uses. Product pages legitimately fire ~25 calls (issue grid + tags), so
  // the ceiling stays generous. Limiter fails open; RATE_LIMIT_DISABLED bypasses.
  const limited = await enforceRateLimit(request, 'comic', 200)
  if (limited) return limited

  const { id } = await context.params

  // Accept numeric volume IDs ("796") or issue IDs prefixed with "i" ("i892345").
  // Open Library IDs (ol-*) are resolved client-side and never reach this route.
  const isIssue  = /^i\d+$/.test(id)
  const isVolume = /^\d+$/.test(id)

  if (!isIssue && !isVolume) {
    return NextResponse.json({ error: 'Invalid comic ID' }, { status: 400 })
  }

  const numericId  = isIssue ? id.slice(1) : id
  const cachePrefix = isIssue ? 'issue' : 'volume'
  const cacheKey    = isIssue ? `issue:${numericId}` : `volume:${numericId}`

  // ── Cache check (KV → TTLCache fallback) ─────────────────────────────────
  const cached = await cvGet(cachePrefix, cacheKey)
  if (cached) {
    console.log(`[/api/comic] cache hit for ${id}`)
    return NextResponse.json({ comic: cached }, { headers: { 'Cache-Control': CDN_CATALOGUE } })
  }

  const apiKey = process.env.COMIC_VINE_API_KEY
  if (!apiKey) {
    console.error('[/api/comic] COMIC_VINE_API_KEY not set')
    return NextResponse.json({ error: 'Service temporarily unavailable.' }, { status: 500 })
  }

  const url = isIssue
    // Comic Vine issue resource prefix is 4000
    ? `https://comicvine.gamespot.com/api/issue/4000-${numericId}/?api_key=${apiKey}&format=json&field_list=id,name,image,issue_number,volume,cover_date,store_date,description,people`
    // Comic Vine volume resource prefix is 4050
    : `https://comicvine.gamespot.com/api/volume/4050-${numericId}/?api_key=${apiKey}&format=json&field_list=id,name,image,start_year,publisher,description,count_of_issues,people,characters`

  try {
    const response = await cvFetch(url)
    if (!response) {
      // Circuit open (429 cooldown) — return empty rather than 500
      return NextResponse.json({ comic: null }, { headers: { 'Cache-Control': CDN_TRANSIENT } })
    }
    const data = await response.json()

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let comic: any = (data.results && !Array.isArray(data.results)) ? data.results : null

    if (comic && isIssue) {
      // Map issue fields → volume-like structure that the detail page expects
      const volumeName  = (comic.volume?.name as string) || ''
      const issueNum    = (comic.issue_number as string) || ''
      const displayName = issueNum
        ? (volumeName ? `${volumeName} #${issueNum}` : `Issue #${issueNum}`)
        : (comic.name || volumeName || 'Unknown Issue')
      const coverYear = ((comic.cover_date || comic.store_date || '') as string).match(/^(\d{4})/)?.[1] || ''

      comic = {
        ...comic,
        name:           displayName,
        start_year:     coverYear,
        publisher:      comic.volume?.publisher || { name: '' },
        count_of_issues: 1,
        source:         'cv_issue',
      }
    }

    // Blank Comic Vine placeholder images so the frontend shows the letter fallback
    if (comic?.image) {
      if (isPlaceholderImage(comic.image.medium_url))   comic.image.medium_url   = ''
      if (isPlaceholderImage(comic.image.original_url)) comic.image.original_url = ''
    }

    if (comic) await cvSet(cachePrefix, cacheKey, comic)
    // A null here can be a ComicVine error status rather than a missing
    // volume, so it is only absorbed for a minute.
    return NextResponse.json({ comic }, { headers: { 'Cache-Control': comic ? CDN_CATALOGUE : CDN_TRANSIENT } })

  } catch (err) {
    console.error('[/api/comic] Unexpected error:', err)
    return NextResponse.json({ error: 'Failed to fetch comic details.' }, { status: 500 })
  }
}
