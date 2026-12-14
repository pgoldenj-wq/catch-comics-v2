/**
 * lib/identity/releaseDate.ts — how a stored release date is shown to users.
 *
 * Release dates often arrive with only a year, which is stored as 1 January
 * of that year. On 2026-12-14, 29,832 of 50,974 dated products (58.5%) fell on
 * 1 January; a real spread puts about 0.3% there. Showing those dates as
 * "1 January 2018" invents a day and a month, so a 1 January date is shown as
 * its year alone. The odd genuine 1 January release loses its day and month,
 * which is less precise but never wrong.
 *
 * Dates are read in UTC because `release_date` is a calendar date with no
 * time zone, and Prisma returns it as midnight UTC.
 *
 * Pure function: safe in server components, client components and scripts.
 */
export function formatReleaseDate(d: Date | string | null | undefined): string | null {
  if (!d) return null
  const date = new Date(d)
  if (Number.isNaN(date.getTime())) return null
  if (date.getUTCMonth() === 0 && date.getUTCDate() === 1) return String(date.getUTCFullYear())
  return date.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })
}
