# Usage: powershell -File compile.ps1 <staging directory>. The Windows counterpart of compile.sh.
# Needs Visual Studio 2022 with the C++ workload, and Strawberry Perl.
param([Parameter(Mandatory)][string]$Stage)
$ErrorActionPreference = 'Stop'
$source = Join-Path $Stage 'postgresql-16.16'
$full = Join-Path $Stage 'full'
$package = Join-Path $Stage 'package'

# Start from a plain PATH, so no other Perl, linker or archiver can take part.
$env:PATH = "$env:SystemRoot\System32;$env:SystemRoot;$env:SystemDrive\Strawberry\perl\bin"
$vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
$vs = & $vswhere -latest -version '[17,18)' -property installationPath
cmd /c "`"$vs\VC\Auxiliary\Build\vcvars64.bat`" >nul && set" | ForEach-Object {
  $name, $value = $_ -split '=', 2
  if ($name) { Set-Item "env:$name" $value }
}
"Visual C++ $env:VCToolsVersion, Windows SDK $env:WindowsSDKVersion"
Set-Content (Join-Path $Stage 'msvc-version') $env:VCToolsVersion -Encoding ascii -NoNewline

# Link the small compiler runtime in, and use the Universal C Runtime of Windows 10 and later.
# The package then needs no Visual C++ redistributable.
# Keep the build directory out of __FILE__, and out of the names of the symbol files.
$env:_CL_ = "/MT /d1trimfile:$Stage\"
$env:_LINK_ = '/NODEFAULTLIB:libucrt.lib /DEFAULTLIB:ucrt.lib /PDBALTPATH:%_PDB%'
$env:MSBFLAGS = '/m /v:m'

function Invoke-Perl([string]$Command, [string]$Log) {
  cmd /c "perl $Command > `"$Log`" 2>&1"
  if ($LASTEXITCODE) {
    Get-Content $Log -Tail 60
    throw "$Command failed"
  }
}
# PostgreSQL's own scripts for release archives. config.pl is their file for local settings.
Set-Location "$source\src\tools\msvc"
Set-Content config.pl "our `$config = { ldap => 0 };`n1;" -Encoding ascii
Invoke-Perl 'build.pl' (Join-Path $Stage 'build.log')
Invoke-Perl "install.pl `"$full`"" (Join-Path $Stage 'install.log')
$optional = '^#define (USE_(ICU|OPENSSL|LIBXML|LIBXSLT|LDAP|LZ4|ZSTD)|HAVE_LIBZ|ENABLE_(NLS|GSS)) '
if (Select-String -Path "$source\src\include\pg_config.h" -Pattern $optional) {
  throw 'An optional library is enabled'
}

# Keep server support, initdb, pg_ctl and the modules initdb provisions, as on other platforms.
New-Item -ItemType Directory "$package\bin", "$package\lib" | Out-Null
foreach ($file in 'postgres.exe', 'initdb.exe', 'pg_ctl.exe', 'libpq.dll') {
  Copy-Item "$full\bin\$file" "$package\bin"
}
$modules = (Get-ChildItem "$source\src\backend\utils\mb\conversion_procs" -Directory).Name
foreach ($module in @($modules) + 'dict_snowball', 'plpgsql') {
  # We do not use this conversion module. The source and the catalogs stay stock.
  if ($module -ne 'euc_tw_and_big5') { Copy-Item "$full\lib\$module.dll" "$package\lib" }
}
Copy-Item "$full\share" "$package\share" -Recurse
Remove-Item "$package\share\contrib" -Recurse
Remove-Item "$package\share\psqlrc.sample", "$package\share\pg_service.conf.sample"
Remove-Item "$package\share\tsearch_data\unaccent.rules", "$package\share\tsearch_data\xsyn_sample.rules"
Get-ChildItem "$package\share\extension" -Exclude 'plpgsql*' | Remove-Item

# Windows passes file names to these programs in the system code page. Select UTF-8 instead,
# or a user name or directory outside that code page cannot be opened.
foreach ($program in 'postgres', 'initdb', 'pg_ctl') {
  mt.exe -nologo -manifest "$PSScriptRoot\utf8.manifest" "-outputresource:$package\bin\$program.exe;#1"
  if ($LASTEXITCODE) { throw "Cannot set the manifest of $program" }
}
