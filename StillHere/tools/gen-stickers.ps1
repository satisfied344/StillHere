<#
  gen-stickers.ps1
  Scans assets/stickers/ for image files and rewrites manifest.json with the
  list of filenames the sticker picker should show.

  Usage (from anywhere):
      pwsh  path\to\tools\gen-stickers.ps1
      powershell -File path\to\tools\gen-stickers.ps1
#>

$ErrorActionPreference = 'Stop'

# Resolve the stickers folder relative to this script (tools/ -> ../assets/stickers)
$root        = Split-Path -Parent $MyInvocation.MyCommand.Path
$stickersDir = Join-Path $root '..\assets\stickers'
$stickersDir = (Resolve-Path $stickersDir).Path
$manifest    = Join-Path $stickersDir 'manifest.json'

$exts  = @('.webp', '.png', '.gif', '.jpg', '.jpeg', '.svg', '.apng')
$files = Get-ChildItem -Path $stickersDir -File |
         Where-Object { $exts -contains $_.Extension.ToLower() } |
         Sort-Object Name |
         ForEach-Object { $_.Name }

# Build JSON manually so an empty list serializes as [] (not "")
if ($files.Count -eq 0) {
    $json = '[]'
} else {
    $items = ($files | ForEach-Object { '  ' + ($_ | ConvertTo-Json) }) -join ",`n"
    $json  = "[`n$items`n]"
}

# Write UTF-8 without BOM
[System.IO.File]::WriteAllText($manifest, $json + "`n", (New-Object System.Text.UTF8Encoding($false)))

Write-Host ("Wrote {0} sticker(s) to {1}" -f $files.Count, $manifest)
$files | ForEach-Object { Write-Host "  - $_" }
