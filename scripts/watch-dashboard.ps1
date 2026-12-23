$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$dataDir = Join-Path $root 'data'
$log = Join-Path $dataDir 'dashboard-watchdog.log'
$serverLog = Join-Path $dataDir 'dashboard-server.log'
$serverErrLog = Join-Path $dataDir 'dashboard-server-error.log'
$server = Join-Path $root 'server\index.js'
$dependency = Join-Path $root 'node_modules\react\package.json'
$desktopSyncDependency = Join-Path $root 'node_modules\classic-level\package.json'
$port = if ($env:PORT) { $env:PORT } else { '4777' }
$healthUrl = "http://127.0.0.1:$port/api/health"
$maxLogBytes = 1MB
$failuresBeforeRestart = 3
New-Item -ItemType Directory -Force -Path $dataDir | Out-Null

$created = $false
$mutex = [System.Threading.Mutex]::new($true, 'Local\ClaudeUsageDashboardWatchdog', [ref]$created)
if (-not $created) { $mutex.Dispose(); exit 0 }

function Write-WatchLog([string]$message) {
  Add-Content -LiteralPath $log -Value "$(Get-Date -Format o) $message"
}

# Keep the newest half of a log once it passes the size limit.
function Limit-Log([string]$path) {
  if ((Test-Path -LiteralPath $path) -and (Get-Item -LiteralPath $path).Length -gt $maxLogBytes) {
    $tail = Get-Content -LiteralPath $path -Tail 2000
    Set-Content -LiteralPath $path -Value $tail
  }
}

# PATH first (nvm-windows, Scoop, fnm, Volta, per-user installs), then Program Files.
function Resolve-Tool([string]$name, [string[]]$extensions) {
  foreach ($candidate in $extensions) {
    $found = Get-Command $candidate -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($found) { return $found.Source }
  }
  $fallback = Join-Path $env:ProgramFiles ('nodejs\' + $extensions[0])
  if (Test-Path -LiteralPath $fallback) { return $fallback }
  return $null
}

# After the project folder was moved, sign-in would still start the script at its old place. Point this
# dashboard's own autostart entries here again; entries that work are left alone.
function Repair-Autostart {
  $script = Join-Path $PSScriptRoot 'start-dashboard.ps1'
  $isLost = { param($text) $text -match '"([^"]+\\start-dashboard\.ps1)"' -and -not (Test-Path -LiteralPath $Matches[1]) }
  $run = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
  $entry = (Get-ItemProperty -Path $run -ErrorAction SilentlyContinue).ClaudeUsageDashboard
  if (. $isLost $entry) {
    Set-ItemProperty -Path $run -Name 'ClaudeUsageDashboard' -Value $entry.Replace($Matches[1], $script)
    Write-WatchLog "Autostart entry corrected: $($Matches[1]) no longer exists."
  }
  foreach ($task in @(Get-ScheduledTask -TaskPath '\' -ErrorAction SilentlyContinue)) {
    foreach ($action in @($task.Actions | Where-Object { $_.Arguments })) {
      if (-not (. $isLost $action.Arguments)) { continue }
      $action.Arguments = $action.Arguments.Replace($Matches[1], $script)
      $task | Set-ScheduledTask | Out-Null
      Write-WatchLog "Scheduled task '$($task.TaskName)' corrected: $($Matches[1]) no longer exists."
    }
  }
}

$child = $null
$failures = 0
try {
  $env:NO_OPEN = '1'
  # Started by the launcher of one account; the server must not take over that account's folder.
  Remove-Item Env:CLAUDE_CONFIG_DIR -ErrorAction SilentlyContinue
  try { Repair-Autostart } catch { Write-WatchLog "Autostart check: $($_.Exception.Message)" }
  while ($true) {
    try {
      $node = Resolve-Tool 'node' @('node.exe')
      $npm = Resolve-Tool 'npm' @('npm.cmd')
      if (-not $node -or -not $npm) { throw 'Node.js or npm not found on PATH or in Program Files.' }
      if (-not (Test-Path -LiteralPath $dependency) -or
          (($IsWindows -or $env:OS -eq 'Windows_NT') -and -not (Test-Path -LiteralPath $desktopSyncDependency))) {
        Write-WatchLog 'Installing dashboard dependencies.'
        $verb = if (Test-Path -LiteralPath (Join-Path $root 'package-lock.json')) { 'ci' } else { 'install' }
        $install = Start-Process -FilePath $npm -ArgumentList $verb, '--include=optional', '--prefer-offline', '--no-audit', '--no-fund' `
          -WorkingDirectory $root -WindowStyle Hidden -Wait -PassThru `
          -RedirectStandardOutput (Join-Path $dataDir 'dashboard-install.log') `
          -RedirectStandardError (Join-Path $dataDir 'dashboard-install-error.log')
        if ($install.ExitCode -ne 0 -or -not (Test-Path -LiteralPath $dependency) -or
            (($IsWindows -or $env:OS -eq 'Windows_NT') -and -not (Test-Path -LiteralPath $desktopSyncDependency))) {
          throw "npm $verb failed with exit code $($install.ExitCode)."
        }
      }
      # The built UI (dist) is regenerable and cleanup tools delete it; without it the server only shows "API is running".
      $dist = Join-Path $root 'dist\index.html'
      if (-not (Test-Path -LiteralPath $dist)) {
        Write-WatchLog 'Building the dashboard UI (dist is missing).'
        $build = Start-Process -FilePath $npm -ArgumentList 'run', 'build' -WorkingDirectory $root -WindowStyle Hidden -Wait -PassThru `
          -RedirectStandardOutput (Join-Path $dataDir 'dashboard-build.log') `
          -RedirectStandardError (Join-Path $dataDir 'dashboard-build-error.log')
        if ($build.ExitCode -ne 0 -or -not (Test-Path -LiteralPath $dist)) { Write-WatchLog "npm run build failed with exit code $($build.ExitCode); see data\dashboard-build-error.log." }
      }
      $healthy = $false
      try {
        $response = Invoke-WebRequest -UseBasicParsing $healthUrl -TimeoutSec 4
        $healthy = ($response.StatusCode -eq 200)
      } catch { $healthy = $false }

      if ($healthy) {
        $failures = 0
      } else {
        $failures++
        $alive = $child -and -not $child.HasExited
        if ($alive -and $failures -lt $failuresBeforeRestart) {
          # Server we started is still starting up or briefly slow; wait.
        } else {
          if ($alive) {
            Write-WatchLog "Server unresponsive for $failures checks; stopping pid $($child.Id)."
            try { $child.Kill() } catch { }
          }
          Limit-Log $serverLog
          Limit-Log $serverErrLog
          $child = Start-Process -FilePath $node -ArgumentList ('"' + $server + '"') -WorkingDirectory $root `
            -WindowStyle Hidden -PassThru `
            -RedirectStandardOutput $serverLog -RedirectStandardError $serverErrLog
          $failures = 0
          Write-WatchLog "Started dashboard server (pid $($child.Id))."
        }
      }
      Limit-Log $log
      Start-Sleep -Seconds 30
    } catch {
      Write-WatchLog $_.Exception.Message
      Start-Sleep -Seconds 60
    }
  }
} finally {
  $mutex.ReleaseMutex()
  $mutex.Dispose()
}
