/**
 * lib/comicvine/suspect.ts — is this row's Comic Vine match flagged as wrong?
 *
 * `cv_metadata.cv_match_suspect` marks a row whose Comic Vine data belongs to
 * another comic. The product page shows nothing it derives from Comic Vine
 * for such a row: character tags, the issue grid and issue count, the live
 * CV cover fallback, and the CV synopsis and creators.
 *
 * The flag comes in more than one shape: boolean true, or a note such as
 * "classic-volume credits on a 2025 Absolute title (wrong comicvine_id 2839)
 * — re-match needed, 03 Jul 2026". This is the same rule as the counters in
 * scripts/launch-health.ts and scripts/audit-suspicious-metadata.ts
 * (`cv_metadata ? 'cv_match_suspect' AND ->> NOT IN ('false', 'null')`), so
 * the page hides exactly the rows those scripts count.
 *
 * Pure and import-free: safe in server and client components and scripts.
 */
export function isCvMatchSuspect(cvMetadata: unknown): boolean {
  if (!cvMetadata || typeof cvMetadata !== 'object' || Array.isArray(cvMetadata)) return false
  if (!('cv_match_suspect' in cvMetadata)) return false
  const flag = (cvMetadata as Record<string, unknown>).cv_match_suspect
  if (flag === null || flag === undefined || flag === false) return false
  if (flag === 'false' || flag === 'null') return false
  return true
}
