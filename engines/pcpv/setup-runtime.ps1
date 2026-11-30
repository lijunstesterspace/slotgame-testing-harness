# Installs the runtime of the PCPV engine (PlayCheck & Portugal verification) next to its sources:
#   runtime\node.exe      portable Node, copied from the Node on PATH (same as the tool's build-release.ps1)
#   node_modules\         npm ci from package-lock.json (playwright 1.49.1)
#   browsers\             Playwright's Chromium (chromium-1148) + ffmpeg for that Playwright version
# None of these are committed (see .gitignore). The engine is always started with
# PLAYWRIGHT_BROWSERS_PATH = engines\pcpv\browsers (server/infra/pcpv_runtime.py), so it never shares
# browsers with the harness's Python Playwright, and the harness's own process environment is not changed.
#
#   .\engines\pcpv\setup-runtime.ps1
#   .\engines\pcpv\setup-runtime.ps1 -ReuseBrowsers C:\...\playcheck-portugal-verification-tool-web\browsers
#   .\engines\pcpv\setup-runtime.ps1 -Force          # reinstall everything
param(
  [string]$ReuseBrowsers = '',   # an existing Playwright browsers folder with chromium-1148 (copied instead of downloaded)
  [switch]$Force
)
$ErrorActionPreference = 'Stop'
$engine = $PSScriptRoot
$runtime = Join-Path $engine 'runtime'
$browsers = Join-Path $engine 'browsers'
$node = Join-Path $runtime 'node.exe'

# 1. portable node.exe
if ($Force -or -not (Test-Path $node)) {
  $src = (Get-Command node -ErrorAction SilentlyContinue).Source
  if (-not $src) { throw 'Node.js (18 or newer) must be on PATH to set up the engine runtime: https://nodejs.org' }
  New-Item -ItemType Directory -Force $runtime | Out-Null
  Copy-Item $src $node -Force
}
$version = (& $node --version).Trim()
if ([int]($version.TrimStart('v').Split('.')[0]) -lt 18) { throw "runtime\node.exe is $version; the engine needs Node 18 or newer" }
Write-Host "node      $version  ($node)"

# 2. node_modules from the lockfile (npm from PATH; the engine itself only needs node.exe at run time)
if ($Force -or -not (Test-Path (Join-Path $engine 'node_modules\playwright\package.json'))) {
  Push-Location $engine
  try { npm ci --omit=dev --no-audit --no-fund | Out-Host; if ($LASTEXITCODE) { throw "npm ci failed ($LASTEXITCODE)" } } finally { Pop-Location }
}
$pw = (Get-Content (Join-Path $engine 'node_modules\playwright\package.json') -Raw | ConvertFrom-Json).version
Write-Host "playwright $pw"

# 3. browsers for exactly this Playwright version, in the engine's own folder
$want = (Get-Content (Join-Path $engine 'node_modules\playwright-core\browsers.json') -Raw | ConvertFrom-Json).browsers |
  Where-Object { $_.name -in 'chromium', 'ffmpeg' } | ForEach-Object { "$($_.name)-$($_.revision)" }
New-Item -ItemType Directory -Force $browsers | Out-Null
foreach ($dir in $want) {
  $dst = Join-Path $browsers $dir
  if ($Force -and (Test-Path $dst)) { Remove-Item -Recurse -Force $dst }
  if (Test-Path (Join-Path $dst 'INSTALLATION_COMPLETE')) { continue }
  $from = if ($ReuseBrowsers) { Join-Path $ReuseBrowsers $dir } else { '' }
  if ($from -and (Test-Path (Join-Path $from 'INSTALLATION_COMPLETE'))) {
    Copy-Item $from $browsers -Recurse -Force
  } else {
    $env:PLAYWRIGHT_BROWSERS_PATH = $browsers   # this setup process only
    & $node (Join-Path $engine 'node_modules\playwright\cli.js') install chromium ffmpeg | Out-Host
    if ($LASTEXITCODE) { throw "playwright install failed ($LASTEXITCODE)" }
    break
  }
}
Write-Host "browsers  $($want -join ', ')  ($browsers)"
Write-Host 'PCPV engine runtime is ready.'
