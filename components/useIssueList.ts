'use client'

/**
 * useIssueList — shared hook that fetches the issue list of a product's
 * STORED Comic Vine volume. Used by IssueListGrid and CVIssuesGrid.
 *
 *   1. comicvineId set   → fetch that volume's issues.
 *   2. comicvineId null  → show nothing. If a searchTitle and productSlug are
 *      given, ask the server to self-heal: /api/comic/search finds a
 *      candidate, then PATCH /api/product/{slug}/comicvine-id repeats the
 *      lookup server-side and writes the id only if it passes the title and
 *      publisher gates. A healed id shows from the next page view.
 *
 * It used to SHOW the search result's issues on a product with no id. That
 * display was unverified — and invisible to any audit of the database: AKIRA
 * Hardcover Collection 1 showed a Powers grid this way (B9, 2026-12-14). The
 * page now shows only what is stored, so an audit sees everything shown.
 *
 * Both fetches hit endpoints that are cached server-side and at the CDN, so
 * calling the hook from more than one component on a page is cheap.
 */

import { useState, useEffect, useRef } from 'react'

export interface Issue {
  id:           number
  issue_number: string
  name:         string | null
  image:        { small_url: string; medium_url: string }
  cover_year:   string
}

interface UseIssueListResult {
  issues:  Issue[] | null   // null while loading, [] when none found
  loading: boolean
}

// The similarity scorer that used to be inlined here is gone. It guarded a
// public write from the browser, which is not a gate a client can hold: the
// server took the id on trust and never re-checked it. The one implementation
// now lives in lib/comicvine/title-similarity.ts and runs server-side, inside
// the route that performs the write.

/**
 * Ask the server to self-heal a product's missing volume id. Fire-and-forget.
 *
 * The server does NOT take the id from here: it reads the product's own title
 * and publisher, repeats the lookup itself and applies the title and
 * publisher gates server-side. The browser cannot choose what gets stored, so
 * nothing is sent but the slug. The search first is a cheap, CDN-cached
 * filter: no candidate, no PATCH.
 */
function requestSelfHeal(searchTitle: string, productSlug: string): void {
  fetch(`/api/comic/search?q=${encodeURIComponent(searchTitle)}`)
    .then(r => (r.ok ? r.json() as Promise<{ volumeId: string | null }> : null))
    .then(data => {
      if (!data?.volumeId) return
      return fetch(`/api/product/${productSlug}/comicvine-id`, { method: 'PATCH' })
    })
    .catch(() => { /* non-critical */ })
}

export function useIssueList(
  comicvineId: string | null | undefined,
  searchTitle: string | null | undefined,
  productSlug: string | null | undefined,
): UseIssueListResult {
  // No stored volume → nothing to show, from the first render (no skeleton).
  const [issues, setIssues]   = useState<Issue[] | null>(comicvineId ? null : [])
  const fetchedRef            = useRef(false)

  useEffect(() => {
    if (fetchedRef.current) return
    fetchedRef.current = true

    if (!comicvineId) {
      // Only rows the page marks as eligible pass a searchTitle.
      if (searchTitle && productSlug) requestSelfHeal(searchTitle, productSlug)
      return
    }

    async function load() {
      try {
        const r = await fetch(`/api/comic/${comicvineId}/issues`)
        if (r.ok) {
          const data = await r.json() as { issues?: unknown }
          setIssues(Array.isArray(data.issues) ? data.issues as Issue[] : [])
        } else {
          setIssues([])
        }
      } catch {
        setIssues([])
      }
    }

    load()
  }, [comicvineId, searchTitle, productSlug])

  return { issues, loading: issues === null }
}
