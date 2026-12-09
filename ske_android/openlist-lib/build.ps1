# Builds the OpenList gomobile binding into app/libs/openlistlib.aar.
#
# The AAR is a ~32 MB binary and is deliberately not committed; this script
# reproduces it. It needs Go, gomobile, the Android SDK and an NDK:
#
#   go install golang.org/x/mobile/cmd/gomobile@latest
#   gomobile init
#
# The default target is upstream's newest release. A GitHub token in
# GITHUB_TOKEN raises the API limit from 60/h; CI passes one.
#
# Usage:  .\build.ps1                 # newest release, arm64 only (what phones need)
#         .\build.ps1 -Tag v4.2.9     # pin a release
#         .\build.ps1 -Targets "android/arm64,android/amd64"   # + emulator
#         .\build.ps1 -Force          # rebuild even if the tag is unchanged
#         .\build.ps1 -Reclone        # throw the source tree away first

param(
    # `latest` follows upstream's newest release; pass a tag to pin one.
    [string]$Tag = "latest",
    [string]$Targets = "android/arm64",
    [string]$AndroidApi = "26",
    # Re-clone even when the tag is unchanged (upstream rewrote a tag, say).
    [switch]$Reclone,
    # Rebuild the AAR even when the tag and wrapper are unchanged.
    [switch]$Force
)

$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$work = Join-Path $here ".work"
$src = Join-Path $work "OpenList"
$outDir = Join-Path $here "..\app\libs"
$aar = Join-Path $outDir "openlistlib.aar"
$tagFile = Join-Path $work "tag.txt"
$builtFile = Join-Path $work "built.txt"
$stampFile = Join-Path $work "wrapper.sha"
$failedFile = Join-Path $work "failed.txt"

try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch {}

<#
.SYNOPSIS
Resolve `latest` from GitHub, or keep an explicit tag.

An offline machine falls back to the tag of the last successful build: the app
can still be built with what is already there, and the warning says the version
may not be the newest. A machine with no cached tag gets an error instead of
silently producing an old APK.
#>
function Resolve-OpenListTag([string]$Requested) {
    if ($Requested -and $Requested -ne "latest") { return $Requested }

    $headers = @{ 'User-Agent' = 'Sakura-Encryptor-Android' }
    if ($env:GITHUB_TOKEN) { $headers['Authorization'] = "Bearer $($env:GITHUB_TOKEN)" }
    $reason = ''
    try {
        $release = Invoke-RestMethod `
            -Uri 'https://api.github.com/repos/OpenListTeam/OpenList/releases/latest' `
            -Headers $headers -TimeoutSec 30
        if ($release.tag_name) { return [string]$release.tag_name }
        $reason = 'the response had no tag_name'
    } catch {
        $reason = $_.Exception.Message
    }

    # Prefer the tag the AAR on disk was built from; tag.txt only records the
    # cloned tree, which may be a version that failed to build.
    $cached = if (Test-Path $builtFile) {
        (Get-Content $builtFile -Raw).Trim()
    } elseif (Test-Path $tagFile) {
        (Get-Content $tagFile -Raw).Trim()
    } else { '' }
    if ($cached) {
        Write-Warning "Could not read the latest OpenList release ($reason); reusing $cached."
        return $cached
    }
    throw "Could not read the latest OpenList release: $reason. Connect to the network, or pass -Tag vX.Y.Z."
}

# Fingerprint of the Go wrapper, so editing it forces a rebuild even on the same tag.
# Hashing happens through .NET rather than `Get-FileHash`: a Gradle-spawned
# PowerShell can lack the module that cmdlet lives in, even though an
# interactive one has it.
function Get-WrapperHash {
    $dir = Join-Path $here "openlistlib"
    $sha = [System.Security.Cryptography.SHA256]::Create()
    $buffer = [IO.MemoryStream]::new()
    try {
        foreach ($file in Get-ChildItem $dir -Recurse -File | Sort-Object FullName) {
            $relative = $file.FullName.Substring($here.Length).Replace('\', '/')
            $name = [Text.Encoding]::UTF8.GetBytes("$relative`n")
            $buffer.Write($name, 0, $name.Length)
            $bytes = [IO.File]::ReadAllBytes($file.FullName)
            $buffer.Write($bytes, 0, $bytes.Length)
        }
        $hash = $sha.ComputeHash($buffer.ToArray())
        (-join ($hash | ForEach-Object { $_.ToString('x2') }))
    } finally {
        $buffer.Dispose()
        $sha.Dispose()
    }
}

$Tag = Resolve-OpenListTag $Tag
Write-Host "OpenList target: $Tag"

$wrapperHash = Get-WrapperHash
# built.txt is the tag the AAR actually came from. tag.txt records the cloned
# tree and is updated before the build, so it must not be used here: a failed
# build would otherwise look "already built" on the next run.
$builtTag = if (Test-Path $builtFile) { (Get-Content $builtFile -Raw).Trim() } else { '' }
$stamp = if (Test-Path $stampFile) { (Get-Content $stampFile -Raw).Trim() } else { '' }

if (-not $Reclone -and -not $Force -and (Test-Path $aar) -and
    $builtTag -eq $Tag -and $stamp -eq $wrapperHash) {
    Write-Host "OpenList $Tag is already built ($aar); nothing to do."
    exit 0
}

# A tag that failed once is not retried on every build: upstream can publish a
# release that does not compile, and a multi-minute rebuild attempt on every
# launch helps nobody. `-Force` retries immediately.
if (-not $Reclone -and -not $Force -and (Test-Path $aar) -and (Test-Path $failedFile)) {
    $failed = (Get-Content $failedFile -Raw).Trim().Split('|')
    if ($failed.Length -ge 3) {
        $failedAt = 0
        [void][long]::TryParse($failed[1], [ref]$failedAt)
        $age = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds() - $failedAt
        if ($failed[0] -eq $Tag -and $failed[2] -eq $wrapperHash -and $age -lt 86400) {
            Write-Warning "OpenList $Tag failed to build earlier; keeping the existing AAR. Pass -Force to retry."
            exit 0
        }
    }
}

function Require($name) {
    if (-not (Get-Command $name -ErrorAction SilentlyContinue)) {
        throw "$name not found on PATH"
    }
}

Require "go"
Require "git"

$gomobile = Get-Command "gomobile" -ErrorAction SilentlyContinue
if (-not $gomobile) {
    $gomobilePath = Join-Path (go env GOPATH) "bin\gomobile.exe"
    if (-not (Test-Path $gomobilePath)) {
        throw "gomobile not found. Run: go install golang.org/x/mobile/cmd/gomobile@latest"
    }
    $gomobile = $gomobilePath
} else {
    $gomobile = $gomobile.Source
}

# gomobile reads both variables; the SDK path also lives in local.properties.
if (-not $env:ANDROID_HOME) { $env:ANDROID_HOME = "D:\Android\Sdk" }
if (-not (Test-Path $env:ANDROID_HOME)) { throw "ANDROID_HOME does not point at an SDK: $($env:ANDROID_HOME)" }
if (-not $env:ANDROID_NDK_HOME) {
    $ndk = Get-ChildItem (Join-Path $env:ANDROID_HOME "ndk") -Directory |
        Sort-Object Name -Descending | Select-Object -First 1
    if (-not $ndk) { throw "No NDK under $env:ANDROID_HOME\ndk" }
    $env:ANDROID_NDK_HOME = $ndk.FullName
}

if ($Reclone -and (Test-Path $src)) { Remove-Item $src -Recurse -Force }
if (-not (Test-Path (Join-Path $src "go.mod")) -or -not (Test-Path $tagFile) -or (Get-Content $tagFile -Raw).Trim() -ne $Tag) {
    New-Item -ItemType Directory -Force -Path $work | Out-Null
    if (Test-Path $src) { Remove-Item $src -Recurse -Force }
    Write-Host "Cloning OpenList $Tag ..."
    git clone --depth 1 --branch $Tag https://github.com/OpenListTeam/OpenList.git $src
    if ($LASTEXITCODE -ne 0) { throw "git clone failed" }
    Set-Content $tagFile $Tag
}

# The wrapper reaches internal packages, so it has to sit inside the module.
# Copy-Item onto an existing directory silently keeps the old files, so the
# previous wrapper is removed first; otherwise edits never reach the build.
$libDir = Join-Path $src "openlistlib"
if (Test-Path $libDir) { Remove-Item $libDir -Recurse -Force }
Copy-Item (Join-Path $here "openlistlib") $libDir -Recurse -Force

# Upstream embeds public/dist, but the source tree ships it empty and the
# server panics at startup without index.html and these four folders. The app
# only speaks HTTP to the API, so placeholders are enough.
$dist = Join-Path $src "public\dist"
New-Item -ItemType Directory -Force -Path $dist | Out-Null
foreach ($d in @("assets", "images", "streamer", "static")) {
    $sub = Join-Path $dist $d
    New-Item -ItemType Directory -Force -Path $sub | Out-Null
    $keep = Join-Path $sub ".keep"
    if (-not (Test-Path $keep)) { Set-Content $keep "" -NoNewline }
}
$index = Join-Path $dist "index.html"
if (-not (Test-Path $index)) {
    Set-Content $index "<!doctype html><html><head><title>OpenList</title></head><body>OpenList local server</body></html>" -NoNewline
}

Push-Location $src
try {
    # The stock times package uses a syscall Android does not expose.
    go mod edit -replace "github.com/djherbis/times@v1.6.0=github.com/jing332/times@latest"
    # gomobile refuses to bind a module that does not depend on gobind.
    go get -tool golang.org/x/mobile/cmd/gobind
    if ($LASTEXITCODE -ne 0) { throw "go get gobind failed" }

    # OpenList v4.2.10 pulls in go-highway v0.0.12, whose go.mod requires a
    # nested module at v0.0.0 behind a *relative* replace. Go ignores replaces
    # from dependencies, so `go list -m all` (which gomobile runs) fails with
    # "unknown revision". Pin that module to the commit inside the same release.
    $probe = go list -m all 2>&1
    if ($LASTEXITCODE -ne 0 -and (($probe | Out-String) -match 'ajroetker/go-highway/hwy/goat')) {
        Write-Host "Patching the broken go-highway nested module reference ..."
        go mod edit -replace "github.com/ajroetker/go-highway/hwy/goat=github.com/ajroetker/go-highway/hwy/goat@v0.0.0-20260309174716-222aa1999522"
        if ($LASTEXITCODE -ne 0) { throw "go mod edit (go-highway) failed" }
        go mod tidy
        if ($LASTEXITCODE -ne 0) { throw "go mod tidy failed" }
    }

    Push-Location (Join-Path $src "openlistlib")
    try {
        Write-Host "Binding $Targets (androidapi $AndroidApi) ..."
        try {
            & $gomobile bind "-androidapi" $AndroidApi "-target" $Targets "-ldflags" "-s -w" "-o" "openlistlib.aar"
            if ($LASTEXITCODE -ne 0) { throw "gomobile bind failed" }
        } catch {
            # Remember the failure so the next build does not spend minutes on
            # the same broken release. A successful build clears it below.
            Set-Content $failedFile "$Tag|$([DateTimeOffset]::UtcNow.ToUnixTimeSeconds())|$wrapperHash" -NoNewline
            throw
        }
    } finally {
        Pop-Location
    }
} finally {
    Pop-Location
}

New-Item -ItemType Directory -Force -Path $outDir | Out-Null
Copy-Item (Join-Path $src "openlistlib\openlistlib.aar") $aar -Force
Set-Content $builtFile $Tag -NoNewline
Set-Content $stampFile $wrapperHash -NoNewline
Remove-Item $failedFile -Force -ErrorAction SilentlyContinue
$mb = [math]::Round((Get-Item $aar).Length / 1MB, 1)
Write-Host "Wrote $aar ($mb MB)"
