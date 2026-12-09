#!/usr/bin/env node
// Claude Code status line -> Command Centre V2 "Claude usage" card.
//
// Claude Code pipes a JSON session snapshot to this script on every status
// line refresh. For Pro/Max subscribers it includes rate_limits.five_hour and
// rate_limits.seven_day ({ used_percentage, resets_at }) once the session has
// had a reply. We copy ONLY those fields plus a timestamp into
// launch/operations/claude-usage-latest.json (gitignored, local only).
// Nothing is sent anywhere; no prompt is made; context-window figures, token
// counts and costs are deliberately ignored.
//
// If a previous status line command existed, set it in CC_PREV_STATUSLINE and
// its output is printed instead of ours, so the existing line is preserved.
import { writeFileSync, renameSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execSync } from 'node:child_process'

const OUT = join(dirname(fileURLToPath(import.meta.url)), 'claude-usage-latest.json')
let raw = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', c => { raw += c })
process.stdin.on('end', () => {
  let j = {}
  try { j = JSON.parse(raw) } catch {}
  const rl = j.rate_limits
  const pick = w => (w && typeof w.used_percentage === 'number')
    ? { used_percentage: w.used_percentage, resets_at: w.resets_at ?? null } : null
  const five = pick(rl?.five_hour), week = pick(rl?.seven_day)
  if (five || week) {
    const rec = { capturedAt: new Date().toISOString(), source: 'claude-code-statusline', five_hour: five, seven_day: week }
    try { writeFileSync(OUT + '.tmp', JSON.stringify(rec, null, 2)); renameSync(OUT + '.tmp', OUT) } catch {}
  }
  const prev = process.env.CC_PREV_STATUSLINE
  if (prev) {
    try { process.stdout.write(execSync(prev, { input: raw, encoding: 'utf8', timeout: 4000 })); return } catch {}
  }
  const bits = [j.model?.display_name || 'Claude']
  if (five) bits.push(`5h ${Math.round(five.used_percentage)}% used`)
  if (week) bits.push(`week ${Math.round(week.used_percentage)}% used`)
  process.stdout.write(bits.join(' · '))
})
