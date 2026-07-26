# 開発用ローカル静的サーバー（動作確認用）
# 使い方: PowerShell で  .\serve.ps1  → http://localhost:8765/ を開く
$root = if ($PSScriptRoot) { $PSScriptRoot } else { Split-Path -Parent $MyInvocation.MyCommand.Definition }
if (-not $root) { $root = 'C:\_ClaudCode\TimelineMapViewer' }
$prefix = 'http://localhost:8765/'
$listener = New-Object System.Net.HttpListener
$listener.Prefixes.Add($prefix)
$listener.Start()
Write-Host "Serving $root at $prefix (Ctrl+C to stop)"

$mimeMap = @{
  '.html' = 'text/html; charset=utf-8'; '.htm' = 'text/html; charset=utf-8';
  '.css'  = 'text/css'; '.js' = 'application/javascript';
  '.json' = 'application/json'; '.png' = 'image/png'; '.jpg' = 'image/jpeg';
  '.gif' = 'image/gif'; '.svg' = 'image/svg+xml';
  '.gpx' = 'application/gpx+xml'; '.kml' = 'application/vnd.google-earth.kml+xml';
  '.kmz' = 'application/vnd.google-earth.kmz'; '.xlsx' = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
}

try {
  while ($listener.IsListening) {
    $ctx = $listener.GetContext()
    $req = $ctx.Request; $res = $ctx.Response
    $path = [System.Uri]::UnescapeDataString($req.Url.LocalPath.TrimStart('/'))
    if ([string]::IsNullOrEmpty($path)) { $path = 'index.html' }
    $file = Join-Path $root $path
    if (Test-Path $file -PathType Leaf) {
      try {
        $bytes = [System.IO.File]::ReadAllBytes($file)
        $ext = [System.IO.Path]::GetExtension($file).ToLower()
        $res.ContentType = if ($mimeMap.ContainsKey($ext)) { $mimeMap[$ext] } else { 'application/octet-stream' }
        $res.ContentLength64 = $bytes.Length
        $res.OutputStream.Write($bytes, 0, $bytes.Length)
      } catch { $res.StatusCode = 500 }
    } else {
      $res.StatusCode = 404
      $body = [System.Text.Encoding]::UTF8.GetBytes("404 Not Found: $path")
      $res.OutputStream.Write($body, 0, $body.Length)
    }
    $res.Close()
  }
} finally {
  $listener.Stop()
}
