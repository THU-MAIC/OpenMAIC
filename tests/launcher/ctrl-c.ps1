# Usage: ctrl-c.ps1 <process ID>
# Presses Ctrl-C in the console of that process. Every process of the console receives it.
param([Parameter(Mandatory)][uint32]$Id)
$ErrorActionPreference = 'Stop'
Add-Type -Namespace Native -Name Console -MemberDefinition @'
[DllImport("kernel32.dll")] public static extern bool FreeConsole();
[DllImport("kernel32.dll")] public static extern bool AttachConsole(uint id);
[DllImport("kernel32.dll")] public static extern bool SetConsoleCtrlHandler(IntPtr handler, bool add);
[DllImport("kernel32.dll")] public static extern bool GenerateConsoleCtrlEvent(uint type, uint group);
'@
[Native.Console]::FreeConsole() | Out-Null
if (-not [Native.Console]::AttachConsole($Id)) { exit 2 }
[Native.Console]::SetConsoleCtrlHandler([IntPtr]::Zero, $true) | Out-Null
if (-not [Native.Console]::GenerateConsoleCtrlEvent(0, 0)) { exit 3 }
Start-Sleep -Milliseconds 500
