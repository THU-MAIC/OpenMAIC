# Usage: pwsh -File account.ps1 <package> <bin directory of a complete PostgreSQL 16>
# Runs the crash check as a new standard user whose name is outside the system code page.
# It creates that user and does not remove it. Only run it on a throwaway CI machine.
param([Parameter(Mandatory)][string]$Package, [Parameter(Mandatory)][string]$Client)
$ErrorActionPreference = 'Stop'
$user = -join [char[]](0x6D4B, 0x8BD5) # two Chinese characters
$secret = ConvertTo-SecureString "T!$([guid]::NewGuid())" -AsPlainText -Force
New-LocalUser -Name $user -Password $secret | Out-Null
Add-LocalGroupMember -SID S-1-5-32-545 -Member $user -ErrorAction SilentlyContinue

# Directories here are readable by every user, unlike the runner's own temporary directory.
$shared = "$env:SystemDrive\pg-account"
New-Item -ItemType Directory $shared | Out-Null
Copy-Item $Package "$shared\package" -Recurse
Copy-Item $Client "$shared\client" -Recurse
Copy-Item $PSScriptRoot "$shared\tools" -Recurse
@'
set -euo pipefail
profile=$(cygpath -F 40) # CSIDL_PROFILE, C:\Users\<name>
[[ $profile == */"$(id -un)"* && $(id -un) == *[!a-zA-Z0-9]* ]]
source /c/pg-account/tools/server.sh
PSQL=/c/pg-account/client/psql bash /c/pg-account/tools/cluster.sh /c/pg-account/package "$profile/with space $cjk" /c/pg-account/tools/crash.sh
'@ -replace "`r" | Set-Content "$shared\run.sh" -NoNewline

$process = @{
  FilePath               = "$env:ProgramFiles\Git\bin\bash.exe"
  ArgumentList           = 'C:/pg-account/run.sh'
  Credential             = [pscredential]::new($user, $secret)
  WorkingDirectory       = $shared
  RedirectStandardOutput = "$shared\out.txt"
  RedirectStandardError  = "$shared\err.txt"
}
$run = Start-Process @process -LoadUserProfile -UseNewEnvironment -PassThru
$run.Handle | Out-Null
if (-not $run.WaitForExit(300000)) { $run.Kill($true) }
Get-Content "$shared\out.txt", "$shared\err.txt" -Encoding utf8
if ($run.ExitCode -ne 0) { throw "The check failed for a standard user: $($run.ExitCode)" }
