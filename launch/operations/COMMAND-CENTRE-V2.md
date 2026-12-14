# Command Centre V2 — launch path, inventory, parity

## Launch path
| | Original (unchanged) | V2 |
|---|---|---|
| Desktop shortcut | `Catch Comics Command Centre.lnk` (shell32 icon 137) | `Catch Comics Command Centre V2.lnk` (`operations/command-centre-v2.ico`) |
| Target | `operations/open-command-centre.cmd` | `operations/open-command-centre-v2.cmd` |
| Script | `open-command-centre.ps1` | same script, `-Page command-centre-v2.html` |
| Startup | `npm run launch:health`, `npm run launch:smoke`, reuse-or-start `http-server launch/` on 8317, reuse-or-start action bridge on 8319, `GET /claude/status`, "Press Enter" pause | identical (same code path) |
| Page | `http://localhost:8317/launch-control.html` | `http://localhost:8317/command-centre-v2.html` |

Rebuild: `create-desktop-shortcut-v2.ps1`, icon: `make-v2-icon.ps1`.

## Inventory (source → V2 location)
**Launch Control (the page the shortcut opens)**
- Strip: Soft launch / Public launch date + "in N days" (`launch-plan.json targets`) → Key figures tiles
- Status READY/NOT READY + blocker count (open blockers) → tiles, board
- Production HEALTHY/DEGRADED/FAILING/UNKNOWN + passed·warnings·failed·age (`launch-smoke-latest.json`) → tiles, Health
- Price comparison COMPARING/SINGLE/NONE/UNKNOWN + priced·2+·age (`launch-health-latest.json`) → tiles
- Amazon value/of + founder estimate/verified → tiles, Amazon
- Next action (first open blocker, else first open Today) + why/note/done + actions + owner → Needs your attention
- Blockers (open), Today (open, max 3), Waiting (with W2 live rows) → Work board + card drawer
- Retailers panel (added to Launch Control on main in 65edf29): one row per retailer with state, priced, last source check, last observation, next due, earliest expiry; "N need attention" / "all sources accounted for" + reading age; stale-after note (`operations/retailer-health-latest.json`, written by `npm run retailers:health`) → Retailers section, after Health & reports. Same nine states, wording and fault rule (only STALE / FAILED / NO DATA are faults)
- Item actions: link / copy / command (copies) / claude (copies prompt + opens claude.ai/new?q=) / run (bridge) → drawer, identical handlers
- Quick actions: Refresh retailer prices (`/retailer/run`), Run Browser Trust (`/run`), state text, failure line, Full report link, 4s/20s polling → Run a check
- Launch gates (13, state dot) → Launch gates, with a word per state
- Amazon Creators API block (sales, confidence, window, code, probe date, API, status, problem, after-eligibility, probe) → Amazon
- Soft launch (signal line, cohort, ask, measure, do-not) → Amazon & soft launch
- After launch (collapsed, count) → After launch (open state remembered)
- Scope freeze + P0/P1 → After launch
- Footer: Smoke Test, Mission Control (archive), Cost Guard, catchcomics.com, plan/smoke/health ages → All tools & links

**Mission Control (linked)**
- Operational verdict READY / WITH CONDITIONS / NOT READY + failures/conditions/unknowns → Needs your attention (same function)
- Launch checklist % (Testing 50 / Trust 30 / Ops 20) and parts → Key figures + Details drawer (same `derive()`)
- Cost Guard state, since, data age, totals, burn, per-provider budget %, restrictions, events, action line → Health + Cost Guard drawer + figures rows
- Data health (products, covers %, stale %, 2+ retailers, Amazon, Wave 4, deltas) → Health + Data health drawer
- Browser Trust verdict/failures/report → Health + drawer
- Claude Code readiness (`/claude/status`) → Health (sign-in stays in Mission Control)
- Ops checklist (8 items, saved in `cc-mission-control`) → read-only list in Tools, ticking stays in Mission Control
- Go deeper links (Smoke Test, Cost Guard, production, Vercel, GitHub, runbook, incident, rollback, health md, Browser Trust guide, Claude readiness, product-excellence audit, dashboard, war-room) → All tools & links
- Smoke deep link `smoke-test-v4.html#<page>` → Smoke Test section (14 cards)

**Smoke Test V4 / founder review**: per-page status (`founder-review.json`), checkpoint ticks (`cc-smoke-test-v4`), totals read from Smoke Test's own PAGES list → Smoke Test section. Send to Claude / `/founder-review` stay inside Smoke Test.

## Known differences (deliberate)
- Cost Guard: Mission Control prints "data 0.2h old" for a snapshot written 24 Aug; V2 shows the same figures but labels the snapshot STALE because it is older than 48h.
- V2 adds a Done column (done blockers/today) — Launch Control hides them.
- Retailers: V2 adds a Fresh/Stale word for the reading itself (stale after 48h, like its other readings), formats priced counts with thousands separators and shows "—" for empty cells. If the file is missing, V2 shows the section as Unknown with the command that writes it; Launch Control hides the panel.
- Claude usage card: `operations/claude-usage-latest.json`, written only by `claude-usage-statusline.mjs` (Claude Code status line). Local, gitignored.

## Incident inbox (section `#incidents`) and acceptance gates (`#acceptance`)
- **Where the data comes from**: the bridge on 8319 (`incident-collector.mjs`) reads GitHub Actions runs/jobs/logs and the GitHub deployments Vercel posts, via the founder's own `gh` login: 7-day window, ETag conditional requests, at most 3 pages, saved cursors, jittered backoff, a pause when the rate limit runs low. Plus the Cost Guard run's `Cost Guard state:` line and warnings, and the local Browser Trust, AWIN key, retailer health and launch smoke files. Read only when a V2 tab asks, at most once a minute, one sync at a time. No timer, no tunnel, no Vercel credential, no Neon.
- **History**: `<repo>/.command-centre/incidents/state.json`, gitignored and outside `launch/` (which 8317 serves). Written atomically and signed with a local key; a file that fails its signature is refused and rebuilt, never rendered. Logs are never stored: only sanitised, redacted excerpt lines.
- **Cards**: one per cause (alarms such as the retailer monitor or AWIN-feed retailers fold under their root, listed inside it). Acknowledge is not resolve; only a newer success from the same source closes a card, a late older success never does, and a recurrence reopens it as a new generation.
- **Send to Claude**: `POST /incidents/send {id}` with the page token (`X-CC-CSRF`), loopback Host and Command Centre Origin. The server builds the evidence and the fixed per-class instruction; the page sends only the id. It reuses the founder-review runner: one visible session in its own worktree, the same lock and allow/deny lists (plus the class's offline checks). Refused unless Claude Code is signed in with the Claude subscription, no Anthropic API key is in the bridge's environment, included usage is under 95% and the source was read recently. **Copy repair prompt** always works and is never counted as sent. States: preparing → launched → awaiting evidence → verified (only after the source recovers), or blocked / failed.
- **Coverage table**: source, class, connection, transport, last successful read, delay (median/p95/worst/n, live), received, gaps. Vercel runtime/domain/billing/rollbacks, GitHub billing and email-only notices are listed as **Not covered**; email parity is not claimed. An unread source shows Unknown, never healthy.
- **Acceptance gates**: the brief's 12-gate scorecard from `launch-plan.json` `acceptance`, separate from the 13-item launch-gates checklist and never added to it. The score shown is counted from PASS rows; a missing record reads "Not recorded".
- **Drill**: `npm run test:incidents` replays fixtures through collector → cache → routes → the page's own render functions → the real runner with a fake launcher.
