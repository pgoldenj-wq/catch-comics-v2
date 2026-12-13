# Catch Comics - Command Centre launcher (Wave 3 follow-up, 2026-07-13)
#
# One click: run launch:health + launch:smoke, ensure the Mission Control
# static server is up (reusing it if already running), open Mission Control.
#
# Safety: runs ONLY the two read-only launch commands. Never syncs retailers,
# never runs enrichment/backfills, never calls paid APIs, never writes to the
# production database. Failures stay on screen - the window pauses on any
# failure instead of closing.
#
# Usage (normally via open-command-centre.cmd / the desktop shortcut):
#   open-command-centre.ps1                                # full daily run
#   open-command-centre.ps1 -SkipChecks -Page smoke-test-v4.html
#   open-command-centre.ps1 -NonInteractive -NoBrowser     # automated testing
param(
  [switch]$SkipChecks,      # skip health+smoke (just ensure server + open page)
  [switch]$NoBrowser,       # don't open the browser (testing)
  [switch]$NonInteractive,  # never prompt (testing / scripted runs)
  [string]$Page = 'launch-control.html'
)

$ErrorActionPreference = 'Continue'
$Port = 8317
$BridgePort = 8319          # Local action bridge (127.0.0.1 only)
$BaseUrl = "http://localhost:$Port"

function Say($msg, $color) { if ($color) { Write-Host $msg -ForegroundColor $color } else { Write-Host $msg } }

# -- Locate the repo dynamically: this script lives at <repo>\launch\operations --
$RepoRoot = $null
try { $RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path } catch {}
$pkg = if ($RepoRoot) { Join-Path $RepoRoot 'package.json' } else { $null }
if (-not $RepoRoot -or -not (Test-Path $pkg) -or -not ((Get-Content $pkg -Raw) -match '"name":\s*"catch-comics"')) {
  Say "ERROR: Could not locate the catch-comics repository from $PSScriptRoot" Red
  Say "This script must stay inside <repo>\launch\operations\." Red
  if (-not $NonInteractive) { Read-Host 'Press Enter to close' }
  exit 1
}
Set-Location $RepoRoot

$npm = Get-Command npm -ErrorAction SilentlyContinue
if (-not $npm) {
  Say 'ERROR: npm not found on PATH. Install Node.js (nodejs.org) and reopen.' Red
  if (-not $NonInteractive) { Read-Host 'Press Enter to close' }
  exit 1
}

Say ''
Say '  CATCH COMICS - COMMAND CENTRE' Cyan
Say "  Repo: $RepoRoot"
Say ''

# Pricing coverage is reported separately from technical availability: the
# site can be fully up while price comparison is not working at all. On
# 2026-11-25 the launcher printed "All good" with zero priced listings.
$pricingStatus = 'UNKNOWN'
$pricingDegraded = $false
$healthStatus = 'SKIPPED'
$smokeStatus  = 'SKIPPED'
$anyFailure   = $false

if (-not $SkipChecks) {
  # -- 1. Data & trust health (read-only DB snapshot) ------------------------
  Say '-- 1/3 . launch:health (read-only data snapshot, ~30s) --------------' DarkGray
  if (-not (Test-Path (Join-Path $RepoRoot '.env.local'))) {
    Say '  FAILED - .env.local not found (database credentials needed for health check)' Red
    $healthStatus = 'FAILED'; $anyFailure = $true
  } else {
    # Mark the boundary BEFORE the run: a report left over from an earlier
    # launch must never be mistaken for this run's output.
    $healthJson  = Join-Path $RepoRoot 'launch\operations\launch-health-latest.json'
    $runStartedAt = (Get-Date).ToUniversalTime()

    & npm run launch:health
    $healthExit = $LASTEXITCODE

    # The exit code alone is not sufficient evidence in either direction.
    # Observed 2026-08-09: the runner returned -1073740791 (0xC0000409,
    # STATUS_STACK_BUFFER_OVERRUN - a native teardown crash) *after* writing a
    # complete, valid report. The reverse is also possible: a clean exit that
    # wrote nothing. So verdict on the artefact, not just the code.
    $healthReport = $null
    try { $healthReport = Get-Content $healthJson -Raw -ErrorAction Stop | ConvertFrom-Json } catch { $healthReport = $null }

    $reportIsCurrent = $false
    if ($healthReport -and $healthReport.generatedAt -and $healthReport.catalogue -and $healthReport.pricing) {
      try {
        $styles = [Globalization.DateTimeStyles]::AdjustToUniversal -bor [Globalization.DateTimeStyles]::AssumeUniversal
        $gen = [datetime]::Parse($healthReport.generatedAt, [Globalization.CultureInfo]::InvariantCulture, $styles)
        # 5s slack absorbs clock granularity between this shell and the script.
        $reportIsCurrent = $gen -ge $runStartedAt.AddSeconds(-5)
      } catch { $reportIsCurrent = $false }
    }

    if ($healthExit -eq 0 -and $reportIsCurrent) {
      $healthStatus = 'PASSED'
      Say '  launch:health PASSED' Green
    } elseif ($reportIsCurrent) {
      # Data is trustworthy; the runner is not. Surface the code, never hide it.
      $healthStatus = "PASSED (report complete; runner exited $healthExit)"
      Say "  launch:health report is COMPLETE and CURRENT, but the runner exited $healthExit" Yellow
      Say '    Native crash after the work finished - the data above is trustworthy.' Yellow
    } elseif ($healthExit -eq 0) {
      $healthStatus = 'FAILED (exited 0 but wrote no current report)'
      $anyFailure = $true
      Say '  launch:health FAILED - exited cleanly but produced no current report' Red
    } else {
      $healthStatus = "FAILED (exit $healthExit)"
      $anyFailure = $true
      Say "  launch:health FAILED (exit $healthExit) - read the output above" Red
    }

    # Read pricing coverage from the same current report the status above is
    # verdicted on, so the two can never disagree.
    if ($reportIsCurrent -and $healthReport.pricing) {
      $pl = [int]$healthReport.pricing.pricedListings
      $pp = [int]$healthReport.pricing.productsPriced
      $tp = [int]$healthReport.pricing.comparisonDepth.twoPlusRetailers
      if ($pl -eq 0) {
        $pricingStatus = 'NONE - 0 priced listings, price comparison is DOWN'
        $pricingDegraded = $true
      } elseif ($tp -eq 0) {
        $pricingStatus = "SINGLE - $pp priced, 0 at 2+ retailers (no comparison)"
        $pricingDegraded = $true
      } else {
        $pricingStatus = "COMPARING - $pp priced, $tp at 2+ retailers"
      }
    }

    if (-not $reportIsCurrent) {
      if ($healthReport -and $healthReport.generatedAt) {
        Say "    Ignoring stale report from $($healthReport.generatedAt) - NOT this run." DarkYellow
      } elseif ($healthReport) {
        Say '    launch-health-latest.json is present but incomplete or unparseable.' DarkYellow
      }
    }
  }

  # -- 2. Production smoke (20 public checks) --------------------------------
  Say ''
  Say '-- 2/3 . launch:smoke (production checks, ~15s) ---------------------' DarkGray
  & npm run launch:smoke
  $smokeExit = $LASTEXITCODE
  # The script writes its verdict JSON - use it to distinguish warnings.
  $smokeJson = Join-Path $RepoRoot 'launch\operations\launch-smoke-latest.json'
  $verdict = $null
  try { $verdict = (Get-Content $smokeJson -Raw | ConvertFrom-Json).verdict } catch {}
  if ($smokeExit -eq 0 -and $verdict -eq 'PASS') { $smokeStatus = 'PASSED'; Say '  launch:smoke PASSED' Green }
  elseif ($smokeExit -eq 0) { $smokeStatus = 'PASSED WITH WARNINGS'; Say '  launch:smoke PASSED WITH WARNINGS - review above' Yellow }
  else { $smokeStatus = 'FAILED'; $anyFailure = $true; Say "  launch:smoke FAILED (exit $smokeExit) - production needs attention. See launch/operations/incident-response.md" Red }
}

# -- 3. Mission Control server: reuse if healthy, start if absent ------------
Say ''
Say '-- 3/3 . Mission Control server -------------------------------------' DarkGray
function Test-McServer {
  # 10s timeout, not 3s: a cold first request against a freshly-started (or
  # idle) http-server legitimately takes ~3.4s to respond. A 3s limit misreported
  # that cold start as "port busy / not Mission Control". A genuinely-down server
  # still fails fast (connection refused), so this only tolerates slow-but-alive.
  try {
    $r = Invoke-WebRequest -Uri "$BaseUrl/mission-control.html" -UseBasicParsing -TimeoutSec 10
    return ($r.StatusCode -eq 200 -and $r.Content -match 'Mission Control')
  } catch { return $false }
}

$serverStatus = ''
if (Test-McServer) {
  $serverStatus = "already running on port $Port (reused - no duplicate started)"
  Say "  Server $serverStatus" Green
} else {
  $portBusy = $false
  try { $portBusy = [bool](Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction Stop) } catch {}
  if ($portBusy) {
    $serverStatus = "PORT $Port IS BUSY with something that is not Mission Control"
    Say "  $serverStatus - close whatever holds port $Port and rerun" Red
    $anyFailure = $true
  } else {
    Say "  Starting static server on port $Port (npx http-server launch/)..."
    Start-Process -FilePath 'npx.cmd' `
      -ArgumentList '--yes','http-server',(Join-Path $RepoRoot 'launch'),'-p',"$Port",'-c-1','--silent' `
      -WorkingDirectory $RepoRoot -WindowStyle Minimized
    $up = $false
    foreach ($i in 1..30) { Start-Sleep -Milliseconds 500; if (Test-McServer) { $up = $true; break } }
    if ($up) { $serverStatus = "started on port $Port"; Say "  Server $serverStatus" Green }
    else { $serverStatus = 'FAILED TO START within 15s'; Say "  Server $serverStatus" Red; $anyFailure = $true }
  }
}

# -- Local action bridge: gives the Command Centre's buttons real actions ------
# Local-only (127.0.0.1:8319), fixed actions, no command input. It backs
# "Run Browser Trust", "Refresh Retailer Prices", the AWIN key "Check now" /
# "Fix it" buttons, and the Smoke Test V4 "Send <page> to Claude" handoff -
# which is also how the Smoke Test knows where the repo is without asking the
# founder to pick a folder.
# Without it those buttons degrade honestly to a manual fallback. Starting it
# never runs anything - it only makes the buttons able to.
$bridgeStatus = ''
function Test-Bridge {
  try {
    $r = Invoke-WebRequest -Uri "http://127.0.0.1:$BridgePort/status" -UseBasicParsing -TimeoutSec 5
    return ($r.StatusCode -eq 200)
  } catch { return $false }
}
function Get-BridgeJson($path) {
  try { return (Invoke-WebRequest -Uri "http://127.0.0.1:$BridgePort$path" -UseBasicParsing -TimeoutSec 5).Content | ConvertFrom-Json } catch { return $null }
}
# A bridge left running from before a `git pull` keeps serving the old code, so
# new buttons (e.g. the AWIN key card) would get 404s. Every bridge from now on
# lists what it can do in /status; one without 'awin-key' is older than this
# launcher. Replace it only when it is idle by every measure an old bridge
# reports - never mid-test, mid-refresh or mid-repair.
$RequiredCapability = 'awin-key'
if (Test-Bridge) {
  $bs = Get-BridgeJson '/status'
  $caps = @(); if ($bs -and $bs.capabilities) { $caps = @($bs.capabilities) }
  if ($caps -notcontains $RequiredCapability) {
    $rs = Get-BridgeJson '/retailer/status'
    $rh = Get-BridgeJson '/review/health'
    $busy = @()
    if (-not $bs -or $bs.state -eq 'running') { $busy += 'Browser Trust run' }
    if (-not $rs -or $rs.state -eq 'running') { $busy += 'retailer refresh' }
    if ($rh -and $rh.active) { $busy += 'founder review repair' }
    $owner = $null
    try {
      $conn = Get-NetTCPConnection -LocalPort $BridgePort -State Listen -ErrorAction Stop | Select-Object -First 1
      $owner = Get-Process -Id $conn.OwningProcess -ErrorAction Stop
    } catch { $owner = $null }
    if ($busy.Count -eq 0 -and $owner -and $owner.ProcessName -eq 'node') {
      Say "  Local action bridge is an older version - restarting it (it was idle)" DarkYellow
      try { Stop-Process -Id $owner.Id -ErrorAction Stop } catch {}
      foreach ($i in 1..10) { Start-Sleep -Milliseconds 300; if (-not (Test-Bridge)) { break } }
    } elseif ($busy.Count -gt 0) {
      Say "  Local action bridge is an older version but busy ($($busy -join ', ')) - left running." DarkYellow
      Say '    The AWIN key buttons need the newer bridge: run this again when it has finished.' DarkYellow
    } else {
      Say "  Something older than this launcher holds port $BridgePort - left alone. The AWIN key buttons will fall back to terminal commands." DarkYellow
    }
  }
}
if (Test-Bridge) {
  $bridgeStatus = "already running on port $BridgePort (reused)"
  Say "  Local action bridge $bridgeStatus" Green
} else {
  Start-Process -FilePath 'node' `
    -ArgumentList (Join-Path $RepoRoot 'launch\operations\browser-trust-bridge.mjs') `
    -WorkingDirectory $RepoRoot -WindowStyle Minimized
  $bridgeUp = $false
  foreach ($i in 1..10) { Start-Sleep -Milliseconds 400; if (Test-Bridge) { $bridgeUp = $true; break } }
  if ($bridgeUp) { $bridgeStatus = "started on port $BridgePort"; Say "  Local action bridge $bridgeStatus" Green }
  else {
    # Not a failure: every button that uses it falls back honestly.
    $bridgeStatus = 'not available (buttons fall back to manual steps)'
    Say "  Local action bridge $bridgeStatus" DarkYellow
  }
}

# -- Claude Code readiness -----------------------------------------------------
# Read-only. Asks the bridge, which asks the CLI's own `claude auth status`.
# Printed here as well as in Mission Control so the founder learns about an
# expired sign-in at the START of the session, not at the moment they press
# "Send to Claude" after finishing a whole page review.
$claudeStatus = 'not checked (bridge unavailable)'
if ($bridgeStatus -notlike '*not available*') {
  try {
    $cr = Invoke-WebRequest -Uri "http://127.0.0.1:$BridgePort/claude/status" -UseBasicParsing -TimeoutSec 20
    $cj = $cr.Content | ConvertFrom-Json
    switch ($cj.state) {
      'connected'        { $claudeStatus = "CONNECTED - $($cj.claude.version)"; Say "  Claude Code CONNECTED ($($cj.claude.version))" Green }
      'signin-required'  { $claudeStatus = 'SIGN-IN REQUIRED'; Say '  Claude Code SIGN-IN REQUIRED - press "Sign in to Claude Code" in Mission Control' Yellow }
      'not-installed'    { $claudeStatus = 'NOT INSTALLED'; Say "  Claude Code NOT INSTALLED - install with $($cj.installCommand)" Red }
      'repo-unavailable' { $claudeStatus = 'REPO NOT FOUND'; Say "  Claude Code is signed in, but $($cj.repo.reason)" Red }
      default            { $claudeStatus = "unknown ($($cj.state))"; Say "  Claude Code state unknown: $($cj.state)" DarkYellow }
    }
  } catch {
    # Not a launcher failure: the card in Mission Control reports it honestly.
    $claudeStatus = 'not checked (status call failed)'
    Say '  Claude Code readiness could not be read - Mission Control will show why' DarkYellow
  }
}

# -- Open the browser only once the server actually responds ----------------
$targetUrl = "$BaseUrl/$Page"
if (-not $NoBrowser -and (Test-McServer)) {
  Start-Process $targetUrl
  Say "  Opened $targetUrl" Green
} elseif (-not $NoBrowser) {
  Say "  NOT opening the browser - server is not responding" Red
}

# -- Summary -----------------------------------------------------------------
Say ''
Say '  -- SUMMARY ----------------------------------------------' Cyan
$hc = 'Yellow'; if ($healthStatus -eq 'PASSED') { $hc = 'Green' } elseif ($healthStatus -eq 'FAILED') { $hc = 'Red' }
$sc = 'Yellow'; if ($smokeStatus  -eq 'PASSED') { $sc = 'Green' } elseif ($smokeStatus  -eq 'FAILED') { $sc = 'Red' }
$pc = 'Yellow'; if ($pricingStatus -like 'COMPARING*') { $pc = 'Green' } elseif ($pricingStatus -like 'NONE*') { $pc = 'Red' }
Say "  Data health   : $healthStatus" $hc
Say "  Prod smoke    : $smokeStatus" $sc
Say "  Price compare : $pricingStatus" $pc
Say "  Server        : $serverStatus"
Say "  Action bridge : $bridgeStatus"
$cc = 'Yellow'; if ($claudeStatus -like 'CONNECTED*') { $cc = 'Green' } elseif ($claudeStatus -like 'NOT INSTALLED*' -or $claudeStatus -like 'REPO*') { $cc = 'Red' }
Say "  Claude Code   : $claudeStatus" $cc
Say "  Mission Control: $targetUrl"
Say ''

if ($anyFailure) {
  Say '  Something FAILED above - the window stays open so you can read it.' Red
  Say '  Playbook: launch/operations/incident-response.md' Red
  if (-not $NonInteractive) { Read-Host 'Press Enter to close' }
  exit 1
}
# Nothing FAILED. That is not the same as "all good": a degraded customer
# journey (no prices, or prices at only one retailer) leaves the site up and
# the product promise broken, and the launcher must say so rather than sign
# off. Still exit 0 — this is a degraded state, not a broken build.
if ($pricingDegraded -or $smokeStatus -eq 'PASSED WITH WARNINGS') {
  Say '  DEGRADED - nothing failed, but the customer journey is not whole.' Yellow
  if ($pricingDegraded) { Say "  Price comparison: $pricingStatus" Yellow }
  if ($smokeStatus -eq 'PASSED WITH WARNINGS') { Say '  Smoke warnings above are checks that could NOT be exercised, not passes.' Yellow }
  Say '  Playbook: launch/operations/incident-response.md' Yellow
  if (-not $SkipChecks -and -not $NonInteractive) { Read-Host 'Press Enter to close' }
  exit 0
}
if (-not $SkipChecks -and -not $NonInteractive) { Read-Host 'All good. Press Enter to close' }
exit 0
