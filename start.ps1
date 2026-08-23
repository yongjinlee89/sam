# SAM: 서버 + Cloudflare 터널 통합 시작.
# 1) 기존에 떠 있던 node/cloudflared 프로세스를 모두 종료
# 2) node.exe 위치를 자동 탐색 → 서버를 백그라운드로 실행 (포트 3001)
# 3) 서버가 응답 시작할 때까지 짧게 대기
# 4) Cloudflare quick tunnel 띄우고 URL을 추출해 클립보드에 복사

$ErrorActionPreference = "Stop"
$projectDir = $PSScriptRoot
$serverLog  = "$env:TEMP\sam-server.log"
$serverErr  = "$env:TEMP\sam-server.err.log"
$tunnelLog  = "$env:TEMP\sam-cftunnel.log"
$port       = 3000

# --- 1) 이전 인스턴스 종료 ---
Get-Process node -ErrorAction SilentlyContinue | ForEach-Object {
  Write-Host "이전 node 프로세스 종료 (PID $($_.Id))" -ForegroundColor DarkGray
  Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue
}
Get-Process cloudflared -ErrorAction SilentlyContinue | ForEach-Object {
  Write-Host "이전 cloudflared 프로세스 종료 (PID $($_.Id))" -ForegroundColor DarkGray
  Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue
}
foreach ($p in @($serverLog, $serverErr, $tunnelLog)) {
  if (Test-Path $p) { Remove-Item $p -Force -ErrorAction SilentlyContinue }
}
Start-Sleep -Milliseconds 800

# --- 2) node.exe 탐색 ---
# 현재 셸의 PATH가 비었을 수 있어서 레지스트리 PATH를 다시 읽어옵니다.
$env:Path = [System.Environment]::GetEnvironmentVariable("Path", "Machine") + ";" +
            [System.Environment]::GetEnvironmentVariable("Path", "User")
$node = $null
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if ($nodeCmd) { $node = $nodeCmd.Source }
if (-not $node) {
  $candidates = @(
    "C:\Program Files\nodejs\node.exe",
    "C:\Program Files (x86)\nodejs\node.exe",
    "$env:LOCALAPPDATA\Programs\nodejs\node.exe"
  )
  foreach ($p in $candidates) { if (Test-Path $p) { $node = $p; break } }
}
if (-not $node) {
  # WinGet 설치 경로(버전 디렉터리 포함) 자동 탐색.
  $winget = Get-ChildItem "$env:LOCALAPPDATA\Microsoft\WinGet\Packages" `
            -Recurse -Depth 4 -Filter "node.exe" -ErrorAction SilentlyContinue |
            Select-Object -First 1
  if ($winget) { $node = $winget.FullName }
}
if (-not $node) {
  Write-Host "node.exe 를 찾지 못했습니다. winget install OpenJS.NodeJS.LTS 로 설치하세요." -ForegroundColor Red
  exit 1
}
Write-Host "node: $node" -ForegroundColor DarkGray

# --- 3) 서버 백그라운드 실행 ---
$serverProc = Start-Process -FilePath $node `
  -ArgumentList @("server/server.js") `
  -WorkingDirectory $projectDir `
  -RedirectStandardOutput $serverLog `
  -RedirectStandardError  $serverErr `
  -WindowStyle Hidden `
  -PassThru
Write-Host "서버 시작 (PID $($serverProc.Id), 포트 $port)" -ForegroundColor Cyan

# 서버가 포트에 응답할 때까지 최대 15초 대기.
$ready = $false
for ($i = 0; $i -lt 15; $i++) {
  Start-Sleep -Seconds 1
  try {
    $r = Invoke-WebRequest -Uri "http://localhost:$port/" -UseBasicParsing -TimeoutSec 1 -ErrorAction Stop
    if ($r.StatusCode -ge 200 -and $r.StatusCode -lt 500) { $ready = $true; break }
  } catch {}
}
if (-not $ready) {
  Write-Host "서버가 응답하지 않습니다. 로그 확인: $serverErr" -ForegroundColor Red
  exit 1
}
Write-Host "서버 응답 OK" -ForegroundColor Green

# --- 4) Cloudflare 터널 ---
$cfCandidates = @(
  "C:\Users\kvmkv\AppData\Local\Microsoft\WinGet\Packages\Cloudflare.cloudflared_Microsoft.Winget.Source_8wekyb3d8bbwe\cloudflared.exe",
  "C:\Program Files (x86)\cloudflared\cloudflared.exe",
  "C:\Program Files\cloudflared\cloudflared.exe"
)
$cf = $null
foreach ($p in $cfCandidates) { if (Test-Path $p) { $cf = $p; break } }
if (-not $cf) {
  $cfCmd = Get-Command cloudflared -ErrorAction SilentlyContinue
  if ($cfCmd) { $cf = $cfCmd.Source }
}
if (-not $cf) {
  Write-Host "cloudflared 미설치 — winget install Cloudflare.cloudflared" -ForegroundColor Red
  Write-Host "로컬 접속만 사용: http://localhost:$port" -ForegroundColor Yellow
  exit 0
}

$tunnelProc = Start-Process -FilePath $cf `
  -ArgumentList @("tunnel", "--url", "http://localhost:$port") `
  -RedirectStandardError $tunnelLog `
  -WindowStyle Hidden `
  -PassThru
Write-Host "Cloudflare 터널 시작 (PID $($tunnelProc.Id))" -ForegroundColor Cyan

$url = $null
for ($i = 0; $i -lt 25; $i++) {
  Start-Sleep -Seconds 1
  if (Test-Path $tunnelLog) {
    $line = Get-Content $tunnelLog -ErrorAction SilentlyContinue |
            Select-String -Pattern 'https://[a-z0-9\-]+\.trycloudflare\.com' |
            Select-Object -First 1
    if ($line -and $line.Line -match '(https://[a-z0-9\-]+\.trycloudflare\.com)') {
      $url = $matches[1]; break
    }
  }
}

Write-Host ""
if ($url) {
  Write-Host "==================================================" -ForegroundColor Green
  Write-Host " 공개 URL:" -ForegroundColor Green
  Write-Host "  $url" -ForegroundColor Yellow
  Write-Host "==================================================" -ForegroundColor Green
  try { Set-Clipboard -Value $url; Write-Host "(클립보드 복사 완료)" -ForegroundColor DarkGray } catch {}
} else {
  Write-Host "터널 URL 추출 실패. 로그 확인: $tunnelLog" -ForegroundColor Red
}
Write-Host ""
Write-Host "PID 기록 — 서버: $($serverProc.Id) / 터널: $($tunnelProc.Id)" -ForegroundColor DarkGray
Write-Host "끄기: stop.cmd 더블클릭" -ForegroundColor DarkGray
