$ErrorActionPreference = 'Stop'

$project = 'C:\Users\Aoun\Desktop\Work\My Stuff\File-Converter'
$bun = 'C:\Users\Aoun\.bun\bin\bun.exe'
$port = 41783
$outLog = Join-Path $env:TEMP 'convertly.out.log'
$errLog = Join-Path $env:TEMP 'convertly.err.log'
$launchLog = Join-Path $env:TEMP 'convertly-launch.log'

function Write-Log($message) {
    Add-Content -LiteralPath $launchLog -Value "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] $message"
}

if (-not (Test-Path -LiteralPath $bun -PathType Leaf)) {
    Write-Log "Bun not found at $bun"
    exit 1
}

if (-not (Test-Path -LiteralPath (Join-Path $project 'server\index.js') -PathType Leaf)) {
    Write-Log "Project not found at $project"
    exit 1
}

$listener = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
if ($listener) {
    Write-Log "Port $port is already in use; skipping startup."
    exit 0
}

$env:PORT = "$port"

try {
    Start-Process -FilePath $bun -ArgumentList @('run', 'start') -WorkingDirectory $project -WindowStyle Hidden -RedirectStandardOutput $outLog -RedirectStandardError $errLog
} catch {
    Write-Log "Log redirection failed ($($_.Exception.Message)); starting without logs."
    Start-Process -FilePath $bun -ArgumentList @('run', 'start') -WorkingDirectory $project -WindowStyle Hidden
}
Write-Log "Convertly started on port $port."
