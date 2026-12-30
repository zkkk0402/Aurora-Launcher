$ErrorActionPreference = 'Stop'

$root = $PSScriptRoot
$pidFile = Join-Path $root 'logs\server.pid'

if (-not (Test-Path -LiteralPath $pidFile)) {
    Write-Host 'No logs\server.pid file was found. Nothing to stop.'
    exit 0
}

$pidText = (Get-Content -LiteralPath $pidFile -Raw).Trim()
if ($pidText -notmatch '^\d+$') {
    Write-Error 'logs\server.pid does not contain a valid process id.'
    exit 1
}

$serverPid = [int]$pidText
$proc = Get-Process -Id $serverPid -ErrorAction SilentlyContinue
if ($null -eq $proc) {
    Write-Host "Process $serverPid is not running. Removing the stale pid file."
    Remove-Item -LiteralPath $pidFile -Force
    exit 0
}
if ($proc.ProcessName -ne 'node') {
    Write-Error "Process $serverPid is '$($proc.ProcessName)', not node. Refusing to stop it."
    exit 1
}

Stop-Process -Id $serverPid -Force
Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
Write-Host "Aurora backend stopped (PID $serverPid)."
