$ErrorActionPreference = 'Stop'

$source = Split-Path -Parent $PSScriptRoot
$root = [IO.Path]::GetFullPath((Join-Path $source '../..'))
$output = Join-Path $root 'build/windows-agy-tests'
New-Item -ItemType Directory -Path $output -Force | Out-Null
$core = @('base', 'json', 'timeutil', 'store', 'procguard', 'switch', 'cred') | ForEach-Object {
    Join-Path $source "$_.c"
}
$tests = @(Get-ChildItem -LiteralPath $PSScriptRoot -Filter '*.c' | ForEach-Object { $_.FullName })
$suite = Join-Path $output 'core-tests.exe'
& gcc -std=c11 -g -Wall -Wextra -Werror -DAGY_TEST_ALLOC -fsanitize=undefined -fsanitize-trap=undefined -o $suite @core @tests -lkernel32 -ladvapi32
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
& $suite
exit $LASTEXITCODE
