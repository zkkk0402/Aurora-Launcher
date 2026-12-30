$ErrorActionPreference = 'Stop'

$root = $PSScriptRoot
Set-Location -LiteralPath $root
$port = if ($env:AURORA_PORT) { $env:AURORA_PORT } else { '8787' }
$healthUrl = "http://127.0.0.1:$port/healthz"
$adminUrl = "http://127.0.0.1:$port/admin/"

function Test-AuroraHealth {
    try {
        $r = Invoke-WebRequest -Uri $healthUrl -UseBasicParsing -TimeoutSec 2
        return $r.StatusCode -eq 200
    } catch {
        return $false
    }
}

if (Test-AuroraHealth) {
    Write-Host "Aurora backend is already running."
    Write-Host "Admin: $adminUrl"
    exit 0
}

$node = (Get-Command node -ErrorAction Stop).Source
$logs = Join-Path $root 'logs'
if (-not (Test-Path -LiteralPath $logs)) {
    [void][IO.Directory]::CreateDirectory($logs)
}
$outLog = Join-Path $logs 'server.out.log'
$errLog = Join-Path $logs 'server.err.log'

$proc = Start-Process -FilePath $node -ArgumentList @('server/server.mjs') -WorkingDirectory $root -RedirectStandardOutput $outLog -RedirectStandardError $errLog -WindowStyle Hidden -PassThru
[IO.File]::WriteAllText((Join-Path $logs 'server.pid'), [string]$proc.Id)

for ($i = 0; $i -lt 40; $i++) {
    Start-Sleep -Milliseconds 500
    if (Test-AuroraHealth) {
        Write-Host "Aurora backend started."
        Write-Host "Admin:   $adminUrl"
        Write-Host "Health:  $healthUrl"
        Write-Host "PID:     $($proc.Id)"
        exit 0
    }
    if ($proc.HasExited) {
        break
    }
}

Write-Error "Aurora backend did not become healthy. Check logs\server.err.log and logs\server.out.log."
exit 1
