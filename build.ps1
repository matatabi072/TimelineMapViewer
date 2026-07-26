# Build script: inline worker.js into index.html
# Fixes file:// Worker load restriction in Chrome/Edge.
# Usage: powershell -ExecutionPolicy Bypass -File .\build.ps1
$ErrorActionPreference = 'Stop'
$root = if ($PSScriptRoot) { $PSScriptRoot } else { Split-Path -Parent $MyInvocation.MyCommand.Definition }
if (-not $root) { $root = 'C:\_ClaudCode\TimelineMapViewer' }

$workerPath = Join-Path $root 'js\worker.js'
$indexPath  = Join-Path $root 'index.html'

$worker = [System.IO.File]::ReadAllText($workerPath, [System.Text.Encoding]::UTF8)
$html   = [System.IO.File]::ReadAllText($indexPath,  [System.Text.Encoding]::UTF8)

$startMarker = '<!-- WORKER_INLINE_START -->'
$endMarker   = '<!-- WORKER_INLINE_END -->'
$block = "$startMarker`r`n<script id=`"worker-code`" type=`"text/js-worker`">`r`n$worker`r`n</script>`r`n$endMarker"

if ($html.IndexOf($startMarker) -ge 0) {
  $before = $html.Substring(0, $html.IndexOf($startMarker))
  $afterIdx = $html.IndexOf($endMarker) + $endMarker.Length
  $after = $html.Substring($afterIdx)
  $html = $before + $block + $after
} else {
  $marker = '<script src="js/main.js"></script>'
  if ($html.IndexOf($marker) -lt 0) { throw "marker not found in index.html" }
  $html = $html.Replace($marker, "$block`r`n$marker")
}

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($indexPath, $html, $utf8NoBom)
Write-Host "OK: worker inlined ($($worker.Length) chars)"
