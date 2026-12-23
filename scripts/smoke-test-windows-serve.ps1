# `openmaic serve` on Windows, stopped as a user stops it: with Ctrl-C in its
# console. Node cannot send one there (`kill` ends the process at once), so this
# is not a Vitest test. Needs DATABASE_URL; run from the checkout.
$ErrorActionPreference = 'Stop'

$directory = Join-Path ([IO.Path]::GetTempPath()) "openmaic-serve-$PID"
New-Item -ItemType Directory $directory | Out-Null
$file = Join-Path $directory 'connection.json'
$log = Join-Path $directory 'serve.log'
$env:OPENMAIC_RUNTIME_CONNECTION_FILE = $file

# Ctrl-C reaches every process on a console, so serve gets one of its own and
# a separate process joins it to press the key.
$pressCtrlC = @'
Add-Type -Name Console -Namespace Win32 -MemberDefinition '
[DllImport("kernel32")] public static extern bool FreeConsole();
[DllImport("kernel32")] public static extern bool AttachConsole(uint id);
[DllImport("kernel32")] public static extern bool SetConsoleCtrlHandler(IntPtr handler, bool add);
[DllImport("kernel32")] public static extern bool GenerateConsoleCtrlEvent(uint type, uint group);'
[void][Win32.Console]::FreeConsole()
if (-not [Win32.Console]::AttachConsole({0})) { exit 1 }
[void][Win32.Console]::SetConsoleCtrlHandler([IntPtr]::Zero, $true)
if (-not [Win32.Console]::GenerateConsoleCtrlEvent(0, 0)) { exit 1 }
Start-Sleep -Milliseconds 500
'@

$serve = Start-Process node -ArgumentList 'cli/openmaic.mjs', 'serve' -PassThru `
  -WindowStyle Hidden -RedirectStandardOutput "$log.out" -RedirectStandardError $log
try {
  $deadline = (Get-Date).AddSeconds(180)
  while (-not (Test-Path $file)) {
    if ($serve.HasExited -or (Get-Date) -gt $deadline) { throw 'The runtime did not start.' }
    Start-Sleep -Milliseconds 200
  }
  $runtime = Get-Process -Id (Get-Content $file -Raw | ConvertFrom-Json).pid

  node cli/openmaic.mjs courses list
  if ($LASTEXITCODE) { throw "courses list exited with $LASTEXITCODE." }

  $script = $pressCtrlC.Replace('{0}', "$($serve.Id)")
  $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($script))
  Start-Process powershell -ArgumentList '-NoProfile', '-EncodedCommand', $encoded -Wait -WindowStyle Hidden

  if (-not $serve.WaitForExit(30000)) { throw 'serve still runs 30 s after Ctrl-C.' }
  if (-not $runtime.WaitForExit(5000)) { throw 'The runtime outlived serve.' }
  if (Test-Path $file) { throw 'The runtime was ended without its shutdown: its connection file is still there.' }
  Write-Host 'serve started, answered and shut down on Ctrl-C.'
} catch {
  Get-Content $log -ErrorAction SilentlyContinue | Select-Object -Last 40
  throw
} finally {
  if (-not $serve.HasExited) { taskkill /f /t /pid $serve.Id | Out-Null }
  Remove-Item $directory -Recurse -Force -ErrorAction SilentlyContinue
}
