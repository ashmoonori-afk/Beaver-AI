param(
  [Parameter(ValueFromRemainingArguments = $true)]
  [string[]]$BeaverArgs
)

$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new()
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new()
$OutputEncoding = [System.Text.UTF8Encoding]::new()

Set-Location $PSScriptRoot

if (-not (Get-Command pnpm -ErrorAction SilentlyContinue)) {
  Write-Error 'pnpm not found. Install it from https://pnpm.io and run again.'
  exit 1
}

if (-not (Test-Path node_modules)) {
  & pnpm install --frozen-lockfile
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

if (-not $BeaverArgs -or $BeaverArgs.Count -eq 0) {
  $goal = Read-Host 'What should Beaver do?'
  if ([string]::IsNullOrWhiteSpace($goal)) {
    Write-Error 'No goal provided.'
    exit 2
  }
  $BeaverArgs = @('run', $goal)
}

& pnpm beaver @BeaverArgs
exit $LASTEXITCODE
