[CmdletBinding(PositionalBinding = $false)]
param(
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$Plugins = @(),
    [switch]$All,
    [switch]$List,
    [switch]$DryRun,
    [switch]$VerifyAttestation,
    [string]$MarketplaceUrl = $(if ($env:AGY_MARKETPLACE_URL) { $env:AGY_MARKETPLACE_URL } else { 'https://raw.githubusercontent.com/ankemp/agy-plugins/main/marketplace.json' }),
    [switch]$Help
)

& {
[CmdletBinding(PositionalBinding = $false)]
param(
    [string[]]$Plugins,
    [switch]$All,
    [switch]$List,
    [switch]$DryRun,
    [switch]$VerifyAttestation,
    [string]$MarketplaceUrl,
    [switch]$Help
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {
}

$RepoSlug = if ($env:AGY_PLUGINS_REPO) { $env:AGY_PLUGINS_REPO } else { 'ankemp/agy-plugins' }
$AgyBin = if ($env:AGY_BIN) { $env:AGY_BIN } else { 'agy' }
$AllowInsecureHttp = ($env:AGY_ALLOW_INSECURE_HTTP -eq '1')
$DefaultInstallerUrl = 'https://ankemp.github.io/agy-plugins/install.ps1'
$MinNodeMajor = 22
$MinNodeMinor = 20

function Show-Usage {
    @"
Install local Google Antigravity plugins from $RepoSlug.

Usage:
  irm $DefaultInstallerUrl | iex
  & ([scriptblock]::Create((irm $DefaultInstallerUrl))) [plugins...] [options]

Options:
  -All                  Install all plugins in the catalog without prompting
  -List                 List available plugins and installed status
  -DryRun               Print planned actions without downloading or installing
  -VerifyAttestation    Verify GitHub build attestation with gh before installing
  -MarketplaceUrl URL   Override catalog URL (default: AGY_MARKETPLACE_URL)
  -Help                 Show this help text

Environment:
  AGY_MARKETPLACE_URL   Override marketplace.json URL
  AGY_PLUGINS_REPO      Override GitHub repo slug for attestation checks
  AGY_BIN               Override agy CLI executable name or path
"@
}

function Assert-SafeUrl {
    param(
        [string]$Url,
        [string]$Label
    )
    if ($Url.StartsWith('https://', [System.StringComparison]::OrdinalIgnoreCase)) {
        return
    }
    if ($AllowInsecureHttp -and $Url.StartsWith('http://', [System.StringComparison]::OrdinalIgnoreCase)) {
        return
    }
    throw "$Label must use https:// (got: $Url)"
}

function Test-NodeVersion {
    $nodeCmd = Get-Command -Name 'node' -ErrorAction SilentlyContinue
    if (-not $nodeCmd) {
        throw "Required command not found: node. Install Node.js >=$MinNodeMajor.$MinNodeMinor.0."
    }
    $versionRaw = (& $nodeCmd.Source -v 2>&1 | Out-String).Trim()
    if ($versionRaw -notmatch '^v?(\d+)\.(\d+)\.(\d+)') {
        throw "Could not parse Node.js version: $versionRaw"
    }
    $major = [int]$Matches[1]
    $minor = [int]$Matches[2]
    if ($major -lt $MinNodeMajor -or ($major -eq $MinNodeMajor -and $minor -lt $MinNodeMinor)) {
        throw "Node.js >=$MinNodeMajor.$MinNodeMinor.0 is required (found $versionRaw)."
    }
}

function Get-InstalledPluginVersions {
    $versions = @{}
    $agyCmd = Get-Command -Name $AgyBin -ErrorAction SilentlyContinue
    if (-not $agyCmd) {
        return $versions
    }
    try {
        $raw = & $agyCmd.Source plugin list --json 2>$null
        if ($LASTEXITCODE -ne 0 -or -not $raw) {
            return $versions
        }
        $parsed = ($raw | Out-String) | ConvertFrom-Json
        foreach ($item in @($parsed)) {
            if ($null -ne $item -and $item.PSObject.Properties['name'] -and $item.name) {
                $ver = ''
                if ($item.PSObject.Properties['version'] -and $item.version) {
                    $ver = [string]$item.version
                }
                $versions[[string]$item.name] = $ver
            }
        }
    } catch {
        return @{}
    }
    return $versions
}

function Format-InstalledStatus {
    param(
        [hashtable]$InstalledMap,
        [string]$Name,
        [string]$LatestVersion
    )
    if (-not $InstalledMap.ContainsKey($Name)) {
        return ''
    }
    $current = [string]$InstalledMap[$Name]
    if ($current -and $current -ne $LatestVersion) {
        return " [installed v$current -> update v$LatestVersion]"
    }
    if ($current) {
        return " [installed v$current]"
    }
    return ' [installed]'
}

function Write-CatalogList {
    param(
        [object[]]$CatalogPlugins,
        [hashtable]$InstalledMap,
        [switch]$Numbered
    )
    for ($i = 0; $i -lt $CatalogPlugins.Count; $i++) {
        $plugin = $CatalogPlugins[$i]
        $status = Format-InstalledStatus -InstalledMap $InstalledMap -Name $plugin.Name -LatestVersion $plugin.Version
        if ($Numbered) {
            Write-Host "  $($i + 1)) $($plugin.Name) (v$($plugin.Version))$status"
            if ($plugin.Description) {
                Write-Host "     $($plugin.Description)"
            }
        } else {
            Write-Host "$($plugin.Name)  v$($plugin.Version)$status"
            if ($plugin.Description) {
                Write-Host "  $($plugin.Description)"
            }
        }
    }
}

if ($Help) {
    Show-Usage
    return
}

Assert-SafeUrl -Url $MarketplaceUrl -Label 'Marketplace URL'
Test-NodeVersion

$agyCmd = Get-Command -Name $AgyBin -ErrorAction SilentlyContinue
if (-not $List -and -not $agyCmd) {
    throw "Required command not found: $AgyBin. Install the Antigravity CLI (agy) and ensure it is on PATH."
}

$ghCmd = Get-Command -Name 'gh' -ErrorAction SilentlyContinue
if ($VerifyAttestation -and -not $DryRun -and -not $List -and -not $ghCmd) {
    throw 'Required command not found: gh. Install the GitHub CLI (gh) or omit -VerifyAttestation.'
}

Write-Host "Fetching catalog from $MarketplaceUrl..."
$rawCatalog = Invoke-RestMethod -Uri $MarketplaceUrl -UseBasicParsing
$catalogData = if ($rawCatalog -is [string]) { $rawCatalog | ConvertFrom-Json } else { $rawCatalog }
if ($null -eq $catalogData -or -not $catalogData.PSObject.Properties['plugins'] -or $null -eq $catalogData.plugins -or @($catalogData.plugins).Count -eq 0) {
    throw 'marketplace.json must define a non-empty plugins array.'
}

$catalogPlugins = @()
for ($i = 0; $i -lt @($catalogData.plugins).Count; $i++) {
    $entry = @($catalogData.plugins)[$i]
    if ($null -eq $entry) {
        throw "Invalid plugin entry at index $i."
    }
    $name = if ($entry.PSObject.Properties['name'] -and $entry.name) { ([string]$entry.name).Trim() } else { '' }
    if ($name -notmatch '^[a-z0-9-]+$') {
        throw "Invalid plugin name at index ${i}: '$name'"
    }
    $version = if ($entry.PSObject.Properties['version'] -and $entry.version) { ([string]$entry.version).Trim() } else { '' }
    if (-not $version) {
        throw "Missing version for plugin '$name'"
    }
    $url = if ($entry.PSObject.Properties['source'] -and $entry.source -and $entry.source.PSObject.Properties['url'] -and $entry.source.url) {
        ([string]$entry.source.url).Trim()
    } else {
        ''
    }
    Assert-SafeUrl -Url $url -Label "Plugin '$name' source.url"
    $uri = [System.Uri]$url
    $archive = [System.IO.Path]::GetFileName($uri.AbsolutePath)
    if (-not $archive.EndsWith('.zip', [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "Plugin '$name' source.url archive must end with .zip (got: $archive)"
    }
    $sha = if ($entry.PSObject.Properties['source'] -and $entry.source -and $entry.source.PSObject.Properties['sha256'] -and $entry.source.sha256) {
        ([string]$entry.source.sha256).Trim().ToLowerInvariant()
    } else {
        ''
    }
    if ($sha -notmatch '^[a-f0-9]{64}$') {
        throw "Plugin '$name' source.sha256 must be 64 hex characters."
    }
    $desc = if ($entry.PSObject.Properties['description'] -and $entry.description) {
        ([string]$entry.description).Trim()
    } else {
        ''
    }
    $catalogPlugins += [PSCustomObject]@{
        Name        = $name
        Version     = $version
        Url         = $url
        Sha256      = $sha
        ArchiveName = $archive
        Description = $desc
    }
}

$installedMap = Get-InstalledPluginVersions

if ($List) {
    Write-CatalogList -CatalogPlugins $catalogPlugins -InstalledMap $installedMap
    return
}

$selectedPlugins = @()
$normalizedRequested = @()
foreach ($raw in @($Plugins)) {
    if ($null -eq $raw) {
        continue
    }
    foreach ($part in ($raw -split ',')) {
        $trimmed = $part.Trim()
        if ($trimmed) {
            $normalizedRequested += $trimmed
        }
    }
}

if ($All) {
    $selectedPlugins = $catalogPlugins
} elseif ($normalizedRequested.Count -gt 0) {
    $byName = @{}
    foreach ($plugin in $catalogPlugins) {
        $byName[$plugin.Name] = $plugin
    }
    $seen = @{}
    foreach ($req in $normalizedRequested) {
        if (-not $byName.ContainsKey($req)) {
            $validNames = ($catalogPlugins | ForEach-Object { $_.Name }) -join ' '
            throw "Unknown plugin: $req. Available plugins: $validNames"
        }
        if (-not $seen.ContainsKey($req)) {
            $seen[$req] = $true
            $selectedPlugins += $byName[$req]
        }
    }
} else {
    if ([Console]::IsInputRedirected -or -not [Environment]::UserInteractive) {
        throw "No interactive terminal detected. Pass plugin names (e.g. & ([scriptblock]::Create((irm $DefaultInstallerUrl))) agy-todo) or -All."
    }

    Write-Host ''
    Write-Host 'Available Antigravity plugins:'
    Write-CatalogList -CatalogPlugins $catalogPlugins -InstalledMap $installedMap -Numbered
    Write-Host ''

    while ($true) {
        $rawSelection = Read-Host 'Select plugins (numbers like "1 2", "all", or "q" to quit) [all]'
        if ($null -eq $rawSelection) {
            throw 'No selection received. Aborting.'
        }
        $selection = $rawSelection.Trim()
        $lower = $selection.ToLowerInvariant()
        if (-not $lower -or $lower -eq 'a' -or $lower -eq 'all') {
            $selectedPlugins = $catalogPlugins
            break
        }
        if ($lower -eq 'q' -or $lower -eq 'quit') {
            Write-Host 'Canceled. No plugins were installed.'
            return
        }

        $tokens = $selection -split '[,\s]+' | Where-Object { $_ }
        $invalid = $false
        $picked = @()
        $seenIdx = @{}
        foreach ($token in $tokens) {
            if ($token -notmatch '^\d+$') {
                $invalid = $true
                break
            }
            $num = 0
            if (-not [int]::TryParse($token, [ref]$num)) {
                $invalid = $true
                break
            }
            if ($num -lt 1 -or $num -gt $catalogPlugins.Count) {
                $invalid = $true
                break
            }
            $idx = $num - 1
            if (-not $seenIdx.ContainsKey($idx)) {
                $seenIdx[$idx] = $true
                $picked += $catalogPlugins[$idx]
            }
        }
        if (-not $invalid -and $picked.Count -gt 0) {
            $selectedPlugins = $picked
            break
        }
        Write-Host "Invalid selection '$selection'. Enter numbers from 1 to $($catalogPlugins.Count), 'all', or 'q'."
    }
}

if ($selectedPlugins.Count -eq 0) {
    throw 'No plugins selected.'
}

$tmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("agy-plugins-" + [System.Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmpDir -Force | Out-Null

$summary = @()
try {
    foreach ($plugin in $selectedPlugins) {
        if ($DryRun) {
            Write-Host "[dry-run] Would download $($plugin.Name) (v$($plugin.Version)) from $($plugin.Url)"
            Write-Host "[dry-run] Would verify SHA-256 $($plugin.Sha256)"
            if ($VerifyAttestation) {
                Write-Host "[dry-run] Would verify attestation via gh for $RepoSlug"
            }
            Write-Host "[dry-run] Would extract and run: $AgyBin plugin install <tmp>\unpacked\$($plugin.Name)"
            $summary += "$($plugin.Name) v$($plugin.Version)"
            continue
        }

        $zipPath = Join-Path $tmpDir $plugin.ArchiveName
        $extractDir = Join-Path (Join-Path $tmpDir 'unpacked') $plugin.Name

        Write-Host ''
        Write-Host "Installing $($plugin.Name) v$($plugin.Version)..."
        Write-Host "  Downloading $($plugin.ArchiveName)"
        Invoke-WebRequest -Uri $plugin.Url -OutFile $zipPath -UseBasicParsing

        $actualSha = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($actualSha -ne $plugin.Sha256) {
            throw "SHA-256 mismatch for $($plugin.ArchiveName): expected $($plugin.Sha256), got $actualSha"
        }
        Write-Host '  Verified SHA-256 checksum'

        if ($VerifyAttestation) {
            Write-Host '  Verifying build attestation...'
            & $ghCmd.Source attestation verify $zipPath --repo $RepoSlug
            if ($LASTEXITCODE -ne 0) {
                throw "Attestation verification failed for $($plugin.ArchiveName)."
            }
        }

        if (Test-Path -LiteralPath $extractDir) {
            Remove-Item -LiteralPath $extractDir -Recurse -Force
        }
        New-Item -ItemType Directory -Path $extractDir -Force | Out-Null
        Expand-Archive -LiteralPath $zipPath -DestinationPath $extractDir -Force

        $manifestPath = Join-Path $extractDir 'plugin.json'
        if (-not (Test-Path -LiteralPath $manifestPath)) {
            throw "Extracted archive for $($plugin.Name) is missing plugin.json at archive root."
        }

        Write-Host "  Running $AgyBin plugin install..."
        & $agyCmd.Source plugin install $extractDir
        if ($LASTEXITCODE -ne 0) {
            throw "$AgyBin plugin install failed for $($plugin.Name) (exit code $LASTEXITCODE)."
        }
        $summary += "$($plugin.Name) v$($plugin.Version)"
    }
} finally {
    if (Test-Path -LiteralPath $tmpDir) {
        Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

Write-Host ''
Write-Host 'Done:'
foreach ($item in $summary) {
    Write-Host "  - $item"
}
} -Plugins $Plugins -All:$All -List:$List -DryRun:$DryRun -VerifyAttestation:$VerifyAttestation -MarketplaceUrl $MarketplaceUrl -Help:$Help
