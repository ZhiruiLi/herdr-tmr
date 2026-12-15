# tmr-nvim's file system helper on Windows, run by host.js:
#   powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File fs.ps1 <op> [args...]
# Every op prints one line of JSON on stdout.
#
#   list <dir>              {"entries":[{name, dir, hidden}]} (unsorted; .git left out)
#   files <dir> [limit]     {"files":["a/b.txt", ...]} (relative, .git left out)
#   exists <path>...        {"paths":["<the ones that exist>"]}
#   stage <src> <dest>      copies a file the mod may not read where it may
#   mkdir <dir>             creates a folder (and its parents)
param(
  [Parameter(Mandatory = $true)][string]$op,
  [Parameter(ValueFromRemainingArguments = $true)][string[]]$rest
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

function Emit($value) {
  $value | ConvertTo-Json -Compress -Depth 6
}

switch ($op) {
  'list' {
    $dir = $rest[0]
    if (-not [System.IO.Directory]::Exists($dir)) {
      Write-Error "not a folder: $dir"
      exit 1
    }
    $entries = New-Object System.Collections.ArrayList
    # -Force: hidden and system entries too; an entry that cannot be read is left out.
    foreach ($item in Get-ChildItem -LiteralPath $dir -Force -ErrorAction SilentlyContinue) {
      $name = $item.Name
      if ($name -eq '.git') { continue }
      # Follows a link: a link to a folder is a folder, a broken one a file.
      $isDir = [System.IO.Directory]::Exists($item.FullName)
      $hidden = $name.StartsWith('.')
      if (-not $hidden) {
        try {
          $hidden = (([System.IO.File]::GetAttributes($item.FullName)) -band [System.IO.FileAttributes]::Hidden) -ne 0
        } catch {}
      }
      [void]$entries.Add([pscustomobject]@{ name = $name; dir = $isDir; hidden = $hidden })
    }
    Emit @{ entries = @($entries) }
  }
  'files' {
    $dir = $rest[0]
    $limit = 20000
    if ($rest.Count -gt 1) { $limit = [int]$rest[1] }
    if (-not [System.IO.Directory]::Exists($dir)) {
      Write-Error "not a folder: $dir"
      exit 1
    }
    $prefix = $dir.TrimEnd('\', '/')
    $files = New-Object System.Collections.ArrayList
    $stack = New-Object System.Collections.Stack
    $stack.Push($prefix)
    while ($stack.Count -gt 0 -and $files.Count -lt $limit) {
      $current = $stack.Pop()
      foreach ($item in Get-ChildItem -LiteralPath $current -Force -ErrorAction SilentlyContinue) {
        if ($item.Name -eq '.git') { continue }
        if ([System.IO.Directory]::Exists($item.FullName)) {
          $stack.Push($item.FullName)
        } else {
          $rel = $item.FullName.Substring($prefix.Length).TrimStart('\', '/').Replace('\', '/')
          [void]$files.Add($rel)
          if ($files.Count -ge $limit) { break }
        }
      }
    }
    Emit @{ files = @($files) }
  }
  'exists' {
    $found = New-Object System.Collections.ArrayList
    foreach ($path in $rest) {
      if ([System.IO.File]::Exists($path) -or [System.IO.Directory]::Exists($path)) { [void]$found.Add($path) }
    }
    Emit @{ paths = @($found) }
  }
  'stage' {
    $source = $rest[0]
    $dest = $rest[1]
    if (-not [System.IO.File]::Exists($source)) {
      Write-Error "no such file: $source"
      exit 1
    }
    $parent = [System.IO.Path]::GetDirectoryName($dest)
    if ($parent) { [void][System.IO.Directory]::CreateDirectory($parent) }
    Copy-Item -LiteralPath $source -Destination $dest -Force
    Emit @{ path = $dest }
  }
  'mkdir' {
    [void][System.IO.Directory]::CreateDirectory($rest[0])
    Emit @{ path = $rest[0] }
  }
  default {
    Write-Error "unknown op: $op"
    exit 1
  }
}
