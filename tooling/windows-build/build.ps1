# Builds 2DCADCAM-Windows\2DCAD.exe from app\ (run on the Windows PC):
#   powershell -ExecutionPolicy Bypass -File windows-build\build.ps1
# Needs nothing beyond Windows itself: the C# compiler of .NET Framework 4 and System.Drawing for the icon.
# -OutDir <folder>: write the installer there instead of 2DCADCAM-Windows (a test build that leaves the tagged one alone).
param([string]$OutDir = '')
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$root = Split-Path -Parent $here
$app = Join-Path $root 'app'
$work = Join-Path $env:TEMP '2dcadcam-winbuild'
$stage = Join-Path $work 'stage'
$outDir = $(if ($OutDir) { $OutDir } else { Join-Path $root '2DCADCAM-Windows' })
$fw = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319'
$csc = Join-Path $fw 'csc.exe'

if (Test-Path $work) { Remove-Item -Recurse -Force $work }
New-Item -ItemType Directory -Force (Join-Path $stage 'web') | Out-Null
New-Item -ItemType Directory -Force $outDir | Out-Null

# the app's own files: what the page loads, nothing else (no tests, notes or serve.py)
Copy-Item (Join-Path $app 'index.html') (Join-Path $stage 'web')
foreach ($d in 'css', 'src', 'vendor', 'samples') { Copy-Item -Recurse (Join-Path $app $d) (Join-Path $stage "web\$d") }
# Help > Build in Background (test): the page loads the bundled worker from beside index.html. It is generated (git-ignored)
# by mac-build/build-portable.mjs; refuse to build without it, or with one older than the code it is bundled from.
$bw = Join-Path $app 'build-worker.js'
if (-not (Test-Path $bw)) { throw "app\build-worker.js is missing: run mac-build/build-portable.mjs first (Build in Background needs it)" }
$newer = Get-ChildItem -Recurse -File (Join-Path $app 'src'), (Join-Path $app 'vendor') | Where-Object { $_.LastWriteTimeUtc -gt (Get-Item $bw).LastWriteTimeUtc } | Select-Object -First 3
if ($newer) { throw "app\build-worker.js is older than $($newer.FullName -join ', '): run mac-build/build-portable.mjs again" }
Copy-Item $bw (Join-Path $stage 'web')
# Agent Access: the MCP server an agent starts, and its tool list, beside 2DCAD.exe (not in web\, so the page cannot serve them)
Copy-Item -Recurse (Join-Path $app 'agent') (Join-Path $stage 'agent')
# the native engine's code (performance plan 6.1), beside 2DCAD.exe; its runtime is downloaded by the app (runtime.json)
New-Item -ItemType Directory -Force (Join-Path $stage 'engine') | Out-Null
foreach ($n in 'server.py', 'kernel_native.py') { Copy-Item (Join-Path $root "native-engine\engine\$n") (Join-Path $stage 'engine') }
$rt = Get-Content -Raw (Join-Path $here 'runtime.json') | ConvertFrom-Json
foreach ($k in 'id', 'url', 'sha256', 'folder') { if ($null -eq $rt.$k -or "$($rt.$k)" -match '["\\]') { throw "runtime.json: $k is missing or not plain text" } }
"static class RuntimeInfo { public const string ID = `"$($rt.id)`"; public const string URL = `"$($rt.url)`"; public const string SHA256 = `"$($rt.sha256.ToLower())`"; public const string FOLDER = `"$($rt.folder)`"; }" | Out-File -Encoding utf8 (Join-Path $work 'RuntimeInfo.cs')
# the icons File Explorer shows for parts and assemblies (drawn in icon-designs); Setup registers them
foreach ($n in 'file2dcad.ico', 'file2dasm.ico') { Copy-Item (Join-Path $app "icons\$n") $stage }

# version: the date and the git commit the files are at
$commit = ''
try { $commit = (& git --git-dir="$env:USERPROFILE\.2dcadcam-git" --work-tree="$app" rev-parse --short HEAD 2>$null) } catch {}
if (-not $commit) { try { Push-Location $app; $commit = (& git rev-parse --short HEAD 2>$null); Pop-Location } catch {} }
$dirty = ''
try { Push-Location $app; if (& git status --porcelain 2>$null) { $dirty = '+changes' }; Pop-Location } catch {}
$version = (Get-Date -Format 'yyyy.MM.dd') + $(if ($commit) { " ($commit$dirty)" } else { '' })
"static class BuildInfo { public const string Version = `"$version`"; }" | Out-File -Encoding utf8 (Join-Path $work 'BuildInfo.cs')
# the app's own version line (src/version.js): this copy also names the commit it was built from and Windows
$vjs = Join-Path $stage 'web\src\version.js'
$build = $(if ($commit) { "$commit$dirty, Windows" } else { 'Windows' })
$vtext = [System.IO.File]::ReadAllText($vjs) -replace "export const BUILD = '';", "export const BUILD = '$build';"
[System.IO.File]::WriteAllText($vjs, $vtext, (New-Object System.Text.UTF8Encoding $false))
$appVersion = ([regex]::Match($vtext, "VERSION = '([^']+)'")).Groups[1].Value
if ($appVersion) { $version = "$appVersion ($build)"; "static class BuildInfo { public const string Version = `"$version`"; }" | Out-File -Encoding utf8 (Join-Path $work 'BuildInfo.cs') }

# icon: the same artwork as the iPad and Mac apps, at the sizes Windows asks for, stored as PNG inside the .ico
Add-Type -AssemblyName System.Drawing
$src = [System.Drawing.Image]::FromFile((Join-Path $root '2DCADCAM-iPad\TwoDCADCAM\Assets.xcassets\AppIcon.appiconset\icon.png'))
$sizes = 16, 20, 24, 32, 40, 48, 64, 128, 256
$pngs = foreach ($s in $sizes) {
  $bmp = New-Object System.Drawing.Bitmap $s, $s
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.InterpolationMode = 'HighQualityBicubic'; $g.SmoothingMode = 'HighQuality'; $g.PixelOffsetMode = 'HighQuality'
  $g.DrawImage($src, 0, 0, $s, $s); $g.Dispose()
  $ms = New-Object System.IO.MemoryStream; $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png); $bmp.Dispose()
  , $ms.ToArray()
}
$src.Dispose()
$ico = Join-Path $stage '2DCAD.ico'
$fs = [System.IO.File]::Create($ico); $w = New-Object System.IO.BinaryWriter $fs
$w.Write([UInt16]0); $w.Write([UInt16]1); $w.Write([UInt16]$sizes.Count)
$offset = 6 + 16 * $sizes.Count
for ($i = 0; $i -lt $sizes.Count; $i++) {
  $s = $sizes[$i]; $b = if ($s -ge 256) { 0 } else { $s }
  $w.Write([byte]$b); $w.Write([byte]$b); $w.Write([byte]0); $w.Write([byte]0)
  $w.Write([UInt16]1); $w.Write([UInt16]32); $w.Write([UInt32]$pngs[$i].Length); $w.Write([UInt32]$offset)
  $offset += $pngs[$i].Length
}
foreach ($p in $pngs) { $w.Write($p) }
$w.Close()

# what Properties > Details shows for both programs: who it is from, its version, the licence
$fv = '1.0.0.0'
$m = [regex]::Match($appVersion, '^(\d+)\.(\d+)\.(\d+)([a-z]?)$')
if ($m.Success) { $letter = 0; if ($m.Groups[4].Value) { $letter = [int][char]$m.Groups[4].Value - 96 }; $fv = "$($m.Groups[1].Value).$([int]$m.Groups[2].Value).$([int]$m.Groups[3].Value).$letter" }
@"
[assembly: System.Reflection.AssemblyCompany("2DCAD")]
[assembly: System.Reflection.AssemblyCopyright("Copyright (c) 2026 igorcutoff. MIT licence. github.com/igorcutoff/2DCAD-app")]
[assembly: System.Reflection.AssemblyFileVersion("$fv")]
[assembly: System.Reflection.AssemblyInformationalVersion("$version")]
"@ | Out-File -Encoding utf8 (Join-Path $work 'Details.cs')

$refs = '/r:System.dll', '/r:System.Drawing.dll', '/r:System.Windows.Forms.dll', '/r:System.Web.Extensions.dll', '/r:System.Management.dll', "/r:$fw\System.IO.Compression.dll", "/r:$fw\System.IO.Compression.FileSystem.dll"
& $csc /nologo /target:winexe /optimize+ /platform:anycpu "/win32icon:$ico" $refs "/out:$stage\2DCAD.exe" (Join-Path $here 'Launcher.cs') (Join-Path $work 'RuntimeInfo.cs') (Join-Path $work 'Details.cs')
if ($LASTEXITCODE) { throw 'Launcher did not compile' }

Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = Join-Path $work 'payload.zip'
[System.IO.Compression.ZipFile]::CreateFromDirectory($stage, $zip, [System.IO.Compression.CompressionLevel]::Optimal, $false)

$setup = Join-Path $outDir '2DCAD.exe'
& $csc /nologo /target:winexe /optimize+ /platform:anycpu "/win32icon:$ico" $refs "/resource:$zip,payload.zip" "/out:$setup" (Join-Path $here 'Setup.cs') (Join-Path $work 'BuildInfo.cs') (Join-Path $work 'Details.cs')
if ($LASTEXITCODE) { throw 'Setup did not compile' }
"Built $setup  ($([math]::Round((Get-Item $setup).Length / 1MB, 1)) MB, version $version)"
