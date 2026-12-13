/**
 * readiness.ts — "the page has finished loading what it is going to load",
 * asked deterministically.
 *
 * Replaces `waitForLoadState('networkidle').catch(() => {})`. That wait could
 * never succeed against `next dev` on a product page: dev serves the API's raw
 * `stale-while-revalidate`, so Chrome fires its own background revalidation of
 * /api/comic/{id}/issues (no initiator, resource type "other") and holds it
 * open ~30s. networkidle waited for it, timed out at navigationTimeout, and the
 * `.catch` hid it — 30s of every product test spent waiting for a request no
 * code on the page made (Browser Trust incident, 2026-12-12). Production never
 * sees it: Vercel strips the directive and browsers get `Cache-Control: public`.
 *
 * What the layout tests actually need is narrower and checkable:
 *   1. the load event (initial images, fonts, scripts),
 *   2. every fetch/XHR the page itself started has finished, and has stayed
 *      finished for QUIET_MS (data-driven content — offers, covers, rails —
 *      arrives through these),
 *   3. optionally, the elements the test will measure are visible.
 *
 * Unlike the old wait this does not swallow anything. An app fetch that hangs
 * is a real defect, so it fails the test and names the URL.
 */
import { expect, type Locator, type Page, type Request } from '@playwright/test'

const QUIET_MS = 500
const SETTLE_TIMEOUT_MS = 15_000
const APP_TYPES = new Set(['fetch', 'xhr'])

export async function gotoSettled(page: Page, path: string, ready: Locator[] = []): Promise<void> {
  const inflight = new Set<Request>()
  let lastChange = Date.now()
  const onStart = (r: Request) => {
    let mine = false
    try { mine = r.frame() === page.mainFrame() } catch { /* service-worker request: not the page's */ }
    if (mine && APP_TYPES.has(r.resourceType())) { inflight.add(r); lastChange = Date.now() }
  }
  const onEnd = (r: Request) => { if (inflight.delete(r)) lastChange = Date.now() }
  page.on('request', onStart)
  page.on('requestfinished', onEnd)
  page.on('requestfailed', onEnd)
  try {
    await page.goto(path, { waitUntil: 'load' })
    for (const l of ready) await expect(l).toBeVisible({ timeout: SETTLE_TIMEOUT_MS })
    await expect
      .poll(
        () => (inflight.size === 0 && Date.now() - lastChange >= QUIET_MS)
          ? 'quiet'
          : `still loading: ${[...inflight].map(r => new URL(r.url()).pathname).join(', ') || '(settling)'}`,
        { timeout: SETTLE_TIMEOUT_MS, intervals: [100] },
      )
      .toBe('quiet')
  } finally {
    page.off('request', onStart)
    page.off('requestfinished', onEnd)
    page.off('requestfailed', onEnd)
  }
}
