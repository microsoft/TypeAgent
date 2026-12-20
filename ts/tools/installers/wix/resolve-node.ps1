# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

<#
.SYNOPSIS
  Shared helper (dot-source it) that locates a usable node.exe from an MSI
  deferred custom-action context.

.DESCRIPTION
  MSI deferred custom actions run under the Windows Installer service, whose
  environment block is a stale snapshot captured when the service started. It
  therefore does NOT reflect a bare `node` on the user's interactive PATH —
  neither a Program Files\nodejs entry added to the machine PATH after the
  service started, nor (especially) a Node provided by a version manager such
  as fnm / nvm / Volta, which inject node into the *session* PATH only.

  Resolve-NodeExe fixes this by (1) refreshing $env:PATH and a few manager env
  vars from the registry (Machine + User) and (2) probing the well-known
  install locations of Node itself and the common version managers. On success
  it prepends the verified node.exe's directory to $env:PATH and returns its
  full path. Only an OpenJS-signed Node runtime is eligible. User tool paths
  must not be used by an elevated process or service account.
#>

function Resolve-TypeAgentUserDataDir(
    [string]$UserDataDir,
    [string]$LocalAppDataDir
) {
    if ($UserDataDir) {
        return [System.IO.Path]::GetFullPath($UserDataDir)
    }

    if ($LocalAppDataDir) {
        $localAppDataPath = [System.IO.Path]::GetFullPath($LocalAppDataDir)
        $appDataDirectory = [System.IO.Directory]::GetParent($localAppDataPath.TrimEnd('\'))
        if ($appDataDirectory -and $appDataDirectory.Parent) {
            return Join-Path $appDataDirectory.Parent.FullName ".typeagent"
        }
    }

    try {
        $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
        $profileKey = "Registry::HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\$sid"
        $profilePath = (Get-ItemProperty -LiteralPath $profileKey -Name ProfileImagePath -ErrorAction Stop).ProfileImagePath
        if ($profilePath) {
            $expandedProfilePath = [System.Environment]::ExpandEnvironmentVariables($profilePath)
            return Join-Path ([System.IO.Path]::GetFullPath($expandedProfilePath)) ".typeagent"
        }
    } catch {
        # No usable profile registry entry.
    }

    throw "Could not resolve the installing user's TypeAgent data directory."
}

function Update-PathFromRegistry {
    # Rebuild $env:PATH from the persisted Machine + User values so nodes
    # installed to Program Files\nodejs (official installer / winget) are seen
    # even if the installer service's environment predates them.
    try {
        $machine = [System.Environment]::GetEnvironmentVariable("Path", "Machine")
        $user = [System.Environment]::GetEnvironmentVariable("Path", "User")
        $combined = @($machine, $user) | Where-Object { $_ } | ForEach-Object { $_ }
        if ($combined) {
            $env:PATH = ($combined -join ';') + ';' + $env:PATH
        }
    } catch {
        # Best effort only.
    }
    # Version managers keep their root in a user env var; surface them too.
    foreach ($name in @("FNM_DIR", "NVM_HOME", "NVM_SYMLINK", "VOLTA_HOME")) {
        if (-not [System.Environment]::GetEnvironmentVariable($name, "Process")) {
            $val = [System.Environment]::GetEnvironmentVariable($name, "User")
            if (-not $val) { $val = [System.Environment]::GetEnvironmentVariable($name, "Machine") }
            if ($val) { Set-Item -Path "Env:$name" -Value $val -ErrorAction SilentlyContinue }
        }
    }
}

function Test-PrivilegedInstallerIdentity {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    try {
        $principal = [Security.Principal.WindowsPrincipal]::new($identity)
        return ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) -or
            $identity.IsSystem -or
            $identity.User.IsWellKnown([Security.Principal.WellKnownSidType]::LocalServiceSid) -or
            $identity.User.IsWellKnown([Security.Principal.WellKnownSidType]::NetworkServiceSid))
    } finally {
        $identity.Dispose()
    }
}

function Test-SupportedNode([string]$nodeExe) {
    try {
        $signature = Get-AuthenticodeSignature -LiteralPath $nodeExe -ErrorAction Stop
        if ($signature.Status -ne 'Valid' -or
            -not $signature.SignerCertificate -or
            $signature.SignerCertificate.GetNameInfo([Security.Cryptography.X509Certificates.X509NameType]::SimpleName, $false) -ne 'OpenJS Foundation' -or
            [Diagnostics.FileVersionInfo]::GetVersionInfo($nodeExe).OriginalFilename -ne 'node.exe') {
            Write-Warning "Skipping '$nodeExe': expected node.exe signed by OpenJS Foundation."
            return $false
        }
        & $nodeExe -e "const [major, minor, patch] = process.versions.node.split('.').map(Number); const minimum = {22: [23, 4], 24: [22, 1], 26: [14, 0]}[major]; process.exit(/^\d+\.\d+\.\d+$/.test(process.versions.node) && minimum && (minor > minimum[0] || (minor === minimum[0] && patch >= minimum[1])) ? 0 : 1);" 2>$null
        return ($LASTEXITCODE -eq 0)
    } catch {
        Write-Warning "Could not validate Node at '$nodeExe': $_"
        return $false
    }
}

function Resolve-NodeExe {
    if (Test-PrivilegedInstallerIdentity) {
        throw "Run TypeAgent per-user setup without elevation. An elevated or service process must not launch tools from the user's PATH."
    }
    Update-PathFromRegistry

    $found = @()

    # Official installer / winget: Program Files\nodejs.
    foreach ($base in @([Environment]::GetFolderPath('ProgramFiles'), [Environment]::GetFolderPath('ProgramFilesX86'))) {
        if ($base) { $found += (Join-Path $base "nodejs\node.exe") }
    }

    # fnm: default alias first, then the highest installed version.
    $fnmRoots = @($env:FNM_DIR, (Join-Path $env:APPDATA "fnm"), (Join-Path $env:LOCALAPPDATA "fnm")) |
        Where-Object { $_ } | Select-Object -Unique
    foreach ($root in $fnmRoots) {
        $found += (Join-Path $root "aliases\default\installation\node.exe")
        $versionsDir = Join-Path $root "node-versions"
        if (Test-Path $versionsDir) {
            Get-ChildItem $versionsDir -Directory -ErrorAction SilentlyContinue |
                Where-Object { $_.Name -match '^v?\d+\.' } |
                Sort-Object { [version]($_.Name -replace '^v', '') } -Descending |
                ForEach-Object { $found += (Join-Path $_.FullName "installation\node.exe") }
        }
    }

    # nvm-windows: symlink target or highest version under NVM_HOME.
    if ($env:NVM_SYMLINK) { $found += (Join-Path $env:NVM_SYMLINK "node.exe") }
    if ($env:NVM_HOME -and (Test-Path $env:NVM_HOME)) {
        Get-ChildItem $env:NVM_HOME -Directory -Filter "v*" -ErrorAction SilentlyContinue |
            Sort-Object { [version]($_.Name -replace '^v', '') } -Descending |
            ForEach-Object { $found += (Join-Path $_.FullName "node.exe") }
    }

    # Volta.
    $voltaHome = if ($env:VOLTA_HOME) { $env:VOLTA_HOME } else { Join-Path $env:LOCALAPPDATA "Volta" }
    $voltaImg = Join-Path $voltaHome "tools\image\node"
    if (Test-Path $voltaImg) {
        Get-ChildItem $voltaImg -Directory -ErrorAction SilentlyContinue |
            Sort-Object { [version]($_.Name -replace '^v', '') } -Descending |
            ForEach-Object { $found += (Join-Path $_.FullName "node.exe") }
    }

    # PATH may prefer one of the known installations, not introduce another.
    $preferred = foreach ($entry in $env:PATH -split ';') {
        $candidate = $entry.Trim().Trim('"').TrimEnd('\') + '\node.exe'
        if ($found -contains $candidate) { $candidate }
    }
    foreach ($candidate in (@($preferred) + $found | Where-Object { $_ } | Select-Object -Unique)) {
        if ($candidate -match '^[A-Za-z]:[\\/]' -and
            (Test-Path -LiteralPath $candidate -PathType Leaf) -and (Test-SupportedNode $candidate)) {
            $dir = Split-Path -Parent $candidate
            $env:PATH = "$dir;$env:PATH"
            return $candidate
        }
    }

    return $null
}
