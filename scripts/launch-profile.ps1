param(
  [Parameter(Mandatory)][ValidatePattern('^[A-Za-z][A-Za-z0-9]{0,31}$')][string]$Name
)
$ErrorActionPreference = 'Stop'
$logDir = Join-Path (Split-Path -Parent $PSScriptRoot) 'data'
function Write-LaunchLog([string]$message) {
  try {
    New-Item -ItemType Directory -Force -Path $logDir | Out-Null
    Add-Content -LiteralPath (Join-Path $logDir 'launcher.log') -Value "$(Get-Date -Format o) [$Name] $message"
  } catch { }
}
# True for a program that runs, and for a file another program holds open. Claude holds the lockfile of its profile;
# after a power cut that file can be left behind, unused.
function Test-InUse([string]$path) {
  if (-not (Test-Path -LiteralPath $path)) { return $false }
  try { [IO.File]::Open($path, 'Open', 'ReadWrite', 'None').Dispose(); return $false } catch { return $true }
}
# Drops the copies of other Claude versions. One that still runs stays: Windows would let most of its files be deleted.
function Remove-OtherCopies([string]$folder, [string]$keep) {
  foreach ($copy in @(Get-ChildItem -LiteralPath $folder -Directory | Where-Object { $_.FullName -ne $keep })) {
    $running = Get-ChildItem -LiteralPath $copy.FullName -Recurse -File -Filter '*.exe' | Where-Object { Test-InUse $_.FullName } | Select-Object -First 1
    if ($running) { Write-LaunchLog "Keeping the copy of Claude $($copy.Name): it is still running."; continue }
    try { Remove-Item -LiteralPath $copy.FullName -Recurse -Force } catch { Write-LaunchLog "Could not remove $($copy.Name): $($_.Exception.Message)" }
  }
}
# Run from inside a Claude Code session, everything started here would get the account, folder and server of that session.
if ($env:CLAUDECODE) { Get-ChildItem Env: | Where-Object { $_.Name -match '^(CLAUDE|ANTHROPIC_)' } | Remove-Item }
try {
  # One launcher per profile at a time: clicking again while the first run is still copying must not pile up.
  $created = $false
  $mutex = [System.Threading.Mutex]::new($true, "Local\ClaudeProfileLaunch$Name", [ref]$created)
  if (-not $created) { Write-LaunchLog 'Another launch for this profile is still running; ignoring this click.'; $mutex.Dispose(); exit 0 }

  $package = Get-AppxPackage -Name Claude | Select-Object -First 1
  if (-not $package) { throw 'Claude Desktop is not installed.' }
  $userDataDir = Join-Path $env:LOCALAPPDATA ('ClaudeProfiles\' + $Name)
  if ($Name -eq 'Work') {
    $legacy = Join-Path $env:LOCALAPPDATA ('Packages\' + $package.PackageFamilyName + '\LocalCache\Local\ClaudeProfiles\Work')
    if (Test-Path -LiteralPath (Join-Path $legacy 'claude-code-sessions')) { $userDataDir = $legacy }
  }
  New-Item -ItemType Directory -Force -Path $userDataDir | Out-Null
  $claudeArguments = '--user-data-dir=' + [char]34 + $userDataDir + [char]34

  # MSIX redirects direct launches to its running Personal instance. A copy
  # outside WindowsApps keeps Electron's --user-data-dir instance lock separate.
  $portableRoot = Join-Path $env:LOCALAPPDATA ('ClaudePortable' + $Name)
  $portable = Join-Path $portableRoot $package.Version
  $portableExe = Join-Path $portable 'Claude.exe'
  $marker = Join-Path $portable '.complete'

  # Starting any account also starts the dashboard sync service, even without its own shortcut.
  & (Join-Path $PSScriptRoot 'start-dashboard.ps1')

  # Already open: a second start only brings the window to the front. A Claude update waits until it is closed.
  if (Test-InUse (Join-Path $userDataDir 'lockfile')) {
    $ready = Get-ChildItem -LiteralPath $portableRoot -Directory -ErrorAction SilentlyContinue |
      Where-Object { Test-Path -LiteralPath (Join-Path $_.FullName '.complete') } | Sort-Object LastWriteTime | Select-Object -Last 1
    if ($ready) { Start-Process -FilePath (Join-Path $ready.FullName 'Claude.exe') -WindowStyle Normal -ArgumentList $claudeArguments; exit 0 }
  }

  $source = Join-Path $package.InstallLocation 'app'
  if (-not (Test-Path -LiteralPath (Join-Path $source 'Claude.exe'))) { throw "Claude executable missing: $source" }

  if (-not ((Test-Path -LiteralPath $portableExe) -and (Test-Path -LiteralPath $marker))) {
    Write-LaunchLog "Preparing a separate copy of Claude Desktop $($package.Version) (first launch after an update takes a minute or two)."
    if (Test-Path -LiteralPath $portable) { Remove-Item -LiteralPath $portable -Recurse -Force }
    New-Item -ItemType Directory -Force -Path $portable | Out-Null
    # /MT:4 keeps the copy quick without taking every core
    & robocopy $source $portable /E /MT:4 /R:2 /W:1 /NFL /NDL /NJH /NJS /NC /NS /NP | Out-Null
    if ($LASTEXITCODE -gt 7 -or -not (Test-Path -LiteralPath $portableExe)) {
      throw "Could not prepare portable Claude Desktop ($LASTEXITCODE)."
    }
    Set-Content -LiteralPath $marker -Value (Get-Date -Format o)
    Write-LaunchLog 'Copy finished.'
  }
  Remove-OtherCopies $portableRoot $portable

  # Existing profiles get the latest chats and sidebar before Claude reads them.
  # First sign-in has no account scope yet; background dashboard sync copies chats once it appears.
  $node = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($node) {
    # Node writes warnings to stderr; under Stop that would abort the launch before Claude starts.
    $ErrorActionPreference = 'Continue'
    & $node.Source (Join-Path $PSScriptRoot 'bootstrap-profile.mjs') 2>&1 |
      ForEach-Object { Write-LaunchLog "Bootstrap: $_" }
    if ($LASTEXITCODE -ne 0) { Write-LaunchLog "Bootstrap exited with code $LASTEXITCODE." }
    $ErrorActionPreference = 'Stop'
  }
  $mutex.ReleaseMutex()
  # Claude Code in this profile uses its own folder; Work shares ~/.claude with Personal. Set last, so that neither the
  # dashboard nor a profile it opens later inherits the folder of this one.
  if ($Name -eq 'Work') { Remove-Item Env:CLAUDE_CONFIG_DIR -ErrorAction SilentlyContinue }
  else {
    $env:CLAUDE_CONFIG_DIR = Join-Path $env:USERPROFILE ('.claude-' + $Name.ToLowerInvariant())
    New-Item -ItemType Directory -Force -Path $env:CLAUDE_CONFIG_DIR | Out-Null
  }
  # Hidden PowerShell launchers must not pass their hidden window state to Claude.
  $claude = Start-Process -FilePath $portableExe -WorkingDirectory $portable -WindowStyle Normal -PassThru -ArgumentList $claudeArguments
  Start-Sleep -Seconds 2
  $claude.Refresh()
  if ($claude.HasExited -and $claude.ExitCode -ne 0) {
    throw "Claude Desktop exited during launch with code $($claude.ExitCode)."
  }
  $python = Get-Command pythonw.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($python) {
    Start-Process -FilePath $python.Source -WindowStyle Hidden `
      -ArgumentList @('"' + (Join-Path $PSScriptRoot 'profile-taskbar-id.py') + '"', $Name)
  }
} catch {
  New-Item -ItemType Directory -Force -Path $logDir | Out-Null
  Add-Content -LiteralPath (Join-Path $logDir 'launcher.log') -Value "$(Get-Date -Format o) [$Name] $($_.Exception.Message)"
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
