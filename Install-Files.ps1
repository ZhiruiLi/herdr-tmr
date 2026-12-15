[CmdletBinding()]
param(
    [ValidatePattern('^[A-Za-z0-9_-]*$')]
    [string]$Layout,
    # Leave the layout's pane header as it is (no Preview / Source button on nvim's pane).
    [switch]$KeepPaneHeader
)

# Puts tmr-nvim's file tree in the layout's Files slot, adds the floating block that listens for
# tmr-nvim's key commands, and points the pane header at tmr-nvim-header, which is the layout's own
# header plus a Preview / Source button on the tab's nvim pane.
#
# Earlier versions of this script put a patched copy of Herdr's Files mod (tmr-files) in that slot;
# the tree replaces it. The mod itself is left where it is: nothing in the layout uses it any more.

$ErrorActionPreference = 'Stop'
$herdrHome = if ($env:HERDR_APP_HOME) {
    $env:HERDR_APP_HOME
} else {
    Join-Path $env:USERPROFILE '.config/herdr-app'
}
$command = Get-Command herdr-app -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
$app = if ($command) { $command.Source } else { Join-Path $env:LOCALAPPDATA 'Programs/herdr-app/herdr-app.exe' }

function Invoke-Herdr {
    & $app @args
    if ($LASTEXITCODE -ne 0) { throw "Herdr command failed ($LASTEXITCODE) $args" }
}

# The shown layout's name, as Herdr stores it in shared.json.
if (!$Layout) {
    $sharedPath = Join-Path $herdrHome 'shared.json'
    $Layout = if (Test-Path -LiteralPath $sharedPath) { (Get-Content -LiteralPath $sharedPath -Raw | ConvertFrom-Json -AsHashtable)['layout'] } else { $null }
}
if (!$Layout) { throw 'Pass -Layout <name> with the custom layout that has the TMR panel.' }
if ($Layout -in 'main', 'terminals', 'win98') {
    throw "Duplicate the shipped layout first with 'herdr-app do layout.clone --name $Layout --as my-tmr-layout', then run this script with -Layout my-tmr-layout."
}

$layoutPath = Join-Path $herdrHome "layouts/$Layout.json"
# A layout can be a link into a dotfiles checkout: write the file it points at, not the link.
$layoutItem = Get-Item -LiteralPath $layoutPath
if ($layoutItem.LinkType -eq 'SymbolicLink' -and $layoutItem.Target) {
    $layoutPath = if ([IO.Path]::IsPathRooted($layoutItem.Target)) { $layoutItem.Target } else { Join-Path $layoutItem.DirectoryName $layoutItem.Target }
}
$layoutText = [IO.File]::ReadAllText($layoutPath)
$tree = ConvertFrom-Json -InputObject $layoutText

function Find-Node($node, $id) {
    if ($node.id -eq $id) { return $node }
    foreach ($child in $node.children) {
        $found = Find-Node $child $id
        if ($found) { return $found }
    }
}

# The first node with a pane header (the block the tabs' panes are drawn in).
function Find-PaneHeader($node) {
    if ($node.content -is [pscustomobject] -and $node.content.pane -is [pscustomobject] -and
        $node.content.pane.header -is [pscustomobject] -and $node.content.pane.header.content -is [pscustomobject] -and
        $node.content.pane.header.content.mod) {
        return $node.content.pane.header.content
    }
    foreach ($child in $node.children) {
        if ($child -is [pscustomobject]) {
            $found = Find-PaneHeader $child
            if ($found) { return $found }
        }
    }
}

$stack = Find-Node $tree 'panel-body'
$entry = if ($stack) { Find-Node $stack 'files' } else { $null }
if (!$entry -or $entry.type -ne 'block' -or $entry.content.mod -notin 'files', 'tmr-files', 'herdr-nvim', 'tmr-nvim') {
    throw "Layout '$Layout' needs a Files block in its panel-body stack (mod files, tmr-files, herdr-nvim or tmr-nvim)."
}

$nvimMod = Join-Path $herdrHome 'mods/tmr-nvim'
if (!(Test-Path -LiteralPath (Join-Path $nvimMod 'mod.json'))) {
    throw "Install the tmr-nvim mod first (copy mods/tmr-nvim into $herdrHome\mods)."
}
Invoke-Herdr check $nvimMod

# The floating block that keeps a copy of tmr-nvim listening for its key commands.
$controlAdded = $false
if (!@($tree.floating | Where-Object { $_.id -eq 'tmr-nvim' })) {
    $tree.floating = @($tree.floating) + [pscustomobject]@{
        id = 'tmr-nvim'
        content = [pscustomobject]@{ mod = 'tmr-nvim'; props = [pscustomobject]@{ role = 'control' } }
        edge = 'bottom'
        align = 'end'
    }
    $controlAdded = $true
}
$floats = @($tree.floating | Where-Object { $_.content.mod -eq 'herdr-nvim' })
if ($floats) { $tree.floating = @($tree.floating | Where-Object { $_.content.mod -ne 'herdr-nvim' }) }

# The pane header: the layout's own header mod, with tmr-nvim's button added. A mod cannot import
# another mod's files, so the header mod keeps a copy of the one it extends (pane-base.js).
$headerMod = Join-Path $herdrHome 'mods/tmr-nvim-header'
$headerChanged = $false
$header = if ($KeepPaneHeader) { $null } else { Find-PaneHeader $tree }
if ($header -and $header.mod -ne 'tmr-nvim-header') {
    if (!(Test-Path -LiteralPath (Join-Path $herdrHome "mods/$($header.mod)/main.js"))) {
        throw "The layout's pane header mod '$($header.mod)' was not found; run again with -KeepPaneHeader."
    }
    New-Item -ItemType Directory -Path $headerMod -Force | Out-Null
    [IO.File]::Copy((Join-Path $herdrHome "mods/$($header.mod)/main.js"), (Join-Path $headerMod 'pane-base.js'), $true)
    $header.mod = 'tmr-nvim-header'
    $headerChanged = $true
    Invoke-Herdr check $headerMod
}

if ($entry.content.mod -eq 'tmr-nvim' -and !$floats -and !$controlAdded -and !$headerChanged) {
    Write-Output "Files already shows tmr-nvim's tree in '$Layout'."
    return
}
$entry.content = [pscustomobject]@{ mod = 'tmr-nvim' }
if ([IO.File]::ReadAllText($layoutPath) -ne $layoutText) {
    throw "Layout '$Layout' changed while installing. Run the script again."
}
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss-fff'
$backupDir = Join-Path $herdrHome 'layout-backups'
New-Item -ItemType Directory -Path $backupDir -Force | Out-Null
$backup = Join-Path $backupDir "$Layout.before-files-$stamp.json"
[IO.File]::Copy($layoutPath, $backup)
$encoding = [Text.UTF8Encoding]::new($false)
[IO.File]::WriteAllText($layoutPath, ($tree | ConvertTo-Json -Depth 100) + "`n", $encoding)
Write-Output "Files in '$Layout' now shows tmr-nvim's file tree. Layout backup saved at $backup"
if ($headerChanged) { Write-Output "The pane header is now tmr-nvim-header (Preview / Source on the tab's nvim pane)." }
if ($floats) { Write-Output "Removed $($floats.Count) herdr-nvim floating block(s) from the layout." }
if ($controlAdded) { Write-Output 'Added the tmr-nvim control block that listens for its key commands.' }
