# Idempotent keep-alive for the humanchat AMD replacement farm.
# Ensures Tor (127.0.0.1:9050) and amd_farm.py (GPU, 4 seeds) are running. Safe to run repeatedly.
$ErrorActionPreference = 'SilentlyContinue'
$root   = 'C:\Users\User\humanchat'
$forks  = Join-Path $root 'lanes\gate\forks'
$torExe = 'C:\Users\User\tools\tor-bundle\tor.exe'
$torrc  = Join-Path $root '.tor-data\torrc'
$py     = 'C:\Users\User\uvpy\cpython-3.12.15-windows-x86_64-none\python.exe'
$log    = Join-Path $forks 'ops.log'

function Log($m) { Add-Content -Path $log -Value ("[{0}] {1}" -f (Get-Date -Format s), $m) }

# 1. Tor
$torUp = Test-NetConnection -ComputerName 127.0.0.1 -Port 9050 -InformationLevel Quiet -WarningAction SilentlyContinue
if (-not $torUp) {
    if (Test-Path $torExe -and Test-Path $torrc) {
        Start-Process -FilePath $torExe -ArgumentList '-f', $torrc -WindowStyle Hidden | Out-Null
        Log 'started tor'
    }
}

# 2. Farm (GPU, 4 seeds)
$running = Get-CimInstance Win32_Process -Filter "Name='python.exe'" | Where-Object { $_.CommandLine -match 'amd_farm\.py' }
if (-not $running) {
    $env:PATH = 'C:\Program Files\AMD\ROCm\7.2\bin;' + $env:PATH
    Start-Process -FilePath $py -ArgumentList (Join-Path $forks 'amd_farm.py'), '--amd-seeds', '4', '--workers', '8', '--poll-seconds', '30' `
        -WorkingDirectory $forks -WindowStyle Hidden | Out-Null
    Log 'started amd_farm.py (gpu, 4 seeds)'
}
