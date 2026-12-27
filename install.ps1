# Windows PowerShell 5.1 and PowerShell 7. Keep setup and the runtime inside Linux.
[CmdletBinding(DefaultParameterSetName = 'Setup')]
param(
    [Parameter(ParameterSetName = 'Setup')]
    [Parameter(ParameterSetName = 'Audio')]
    [Parameter(ParameterSetName = 'Check')]
    [Parameter(ParameterSetName = 'Verify')]
    [ValidateNotNullOrEmpty()][string]$Distribution,
    [Parameter(ParameterSetName = 'Audio', Mandatory)][switch]$SetupAudio,
    [Parameter(ParameterSetName = 'Setup')][switch]$SkipProbe,
    [Parameter(ParameterSetName = 'Check', Mandatory)][switch]$Check,
    [Parameter(ParameterSetName = 'Verify', Mandatory)][switch]$Verify,
    [Parameter(ParameterSetName = 'Install', Mandatory)][switch]$InstallWSL
)
$ErrorActionPreference = 'Stop'
if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64' -or $env:PROCESSOR_ARCHITEW6432 -eq 'ARM64') {
    $bios = Get-ItemProperty -LiteralPath 'HKLM:\HARDWARE\DESCRIPTION\System\BIOS' -ErrorAction SilentlyContinue
    if ("$($bios.SystemManufacturer) $($bios.SystemProductName)" -match 'Parallels') {
        throw 'WSL 2 needs nested virtualization, unavailable in Parallels on Apple silicon. Run NurelCode on the Mac or use SSH from Windows. See docs/guide/windows.md.'
    }
}
$system = if ([Environment]::Is64BitOperatingSystem -and -not [Environment]::Is64BitProcess) { 'Sysnative' } else { 'System32' }
$wsl = Join-Path $env:SystemRoot "$system\wsl.exe"
if (-not (Test-Path -LiteralPath $wsl -PathType Leaf)) {
    throw 'Windows Subsystem for Linux is missing. See https://learn.microsoft.com/windows/wsl/install'
}
if ($InstallWSL) {
    & $wsl --install --distribution Ubuntu --no-launch
    if ($LASTEXITCODE -notin @(0, 3010)) { throw 'WSL setup did not finish. Check the Windows message above and run from an administrator terminal if required.' }
    Write-Output 'Restart Windows if requested. Open Ubuntu to finish creating your Linux account, then run .\install.ps1 -Check.'
    return
}

# Older wsl.exe versions write UTF-16 to redirected output. Match the default
# marker and version columns without depending on translated state labels.
$rows = & $wsl --list --verbose
if ($LASTEXITCODE -ne 0) {
    throw 'WSL could not list distributions. Run wsl.exe --status. For a first install, use .\install.ps1 -InstallWSL.'
}
$selected = $null
foreach ($row in $rows) {
    if (($row -replace "\x00", '') -match '^\s*(\*)?\s*(.+?)\s{2,}.+?\s+([12])\s*$') {
        $name = $Matches[2].Trim()
        if (($Distribution -and $name -eq $Distribution) -or (-not $Distribution -and $Matches[1])) {
            $selected = $name
            $version = $Matches[3]
            break
        }
    }
}
if (-not $selected) {
    throw 'No matching WSL distribution. Run wsl.exe --list --verbose and pass -Distribution NAME. For a first install use .\install.ps1 -InstallWSL.'
}
if ($version -ne '2') {
    throw "Found WSL $version ($selected). Choose a WSL 2 distribution. See docs/guide/windows.md."
}
if ($selected -like 'docker-desktop*' -or $selected.StartsWith('-')) {
    throw 'Choose a regular Linux distribution such as Ubuntu with -Distribution Ubuntu.'
}
Write-Output "NurelCode on WSL 2 ($selected)"
if ($SetupAudio) {
    & $wsl --distribution $selected --cd $PSScriptRoot --exec /bin/sh ./packages/workflow/src/voice/setup-wsl.sh
    if ($LASTEXITCODE -ne 0) { throw 'Talk setup stopped. See the audio check above.' }
    return
}
$linux = @('--distribution', $selected, '--cd', $PSScriptRoot, '--exec', '/bin/sh', './bin/install-wsl')
if ($Check) { $linux += '--check' }
if ($Verify) { $linux += '--verify' }
if ($SkipProbe) { $linux += '--skip-probe' }
& $wsl @linux
if ($LASTEXITCODE -ne 0) {
    if ($Verify) { throw 'WSL verification failed. Check the Linux message above and the selected distribution. See docs/guide/windows.md.' }
    throw 'WSL setup stopped. Verify the distribution starts, virtualization is available and this folder is on a local drive. See docs/guide/windows.md.'
}
if (-not $Check -and -not $Verify) {
    Write-Output "Check the installed launcher with .\install.ps1 -Verify -Distribution `"$selected`""
    Write-Output "To open Linux, run wsl.exe --distribution `"$selected`" --cd ~"
    Write-Output 'From your project in Linux, run nurelcode.'
}
