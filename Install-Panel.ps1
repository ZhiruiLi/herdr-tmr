[CmdletBinding()]
param(
    [ValidatePattern('^[A-Za-z0-9_-]*$')]
    [string]$Layout
)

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

$tabs = Find-Node $tree 'tabs'
$panel = Find-Node $tree 'panel'
$stack = Find-Node $panel 'panel-body'
$tabsMod = 'tmr-sheet-tabs'
if ($tabs.content.mod -notin 'sheet-tabs', $tabsMod -or $stack.type -ne 'stack') {
    throw "Layout '$Layout' needs the Herdr sheet-tabs block and right-side panel-body stack."
}
$entry = Find-Node $stack 'tmr'
if (($entry -and ($entry.content.mod -ne 'tmr' -or $entry.content.props.panel -ne $true)) -or
    (!$entry -and (Find-Node $tree 'tmr'))) {
    throw "Layout '$Layout' already has another node named tmr."
}
$tmrPath = Join-Path $herdrHome 'mods/tmr'
if (!(Select-String -LiteralPath (Join-Path $tmrPath 'main.js') -Pattern 'renderPanel\(' -Quiet)) {
    throw 'Install the TMR version with panel support before running this script.'
}
Invoke-Herdr check $tmrPath

$basePath = Join-Path $herdrHome 'mods/sheet-tabs/main.js'
$baseSource = [IO.File]::ReadAllText($basePath).Replace("`r`n", "`n")
$source = $baseSource

function Replace-Once([string]$code, [string]$before, [string]$after) {
    $index = $code.IndexOf($before, [StringComparison]::Ordinal)
    if ($index -lt 0 -or $index -ne $code.LastIndexOf($before, [StringComparison]::Ordinal)) {
        throw 'This version of Herdr sheet-tabs has a different structure. The layout was not changed.'
    }
    return $code.Remove($index, $before.Length).Insert($index, $after)
}

$source = Replace-Once $source 'const enabled = shared("workspace.panels") ?? ["files", "changes"];' @'
const enabled = [...(shared("workspace.panels") ?? ["files", "changes"])];
    if (findNode(root, "panel-body")?.children?.some(child => child.id === "tmr") && !enabled.includes("tmr")) enabled.push("tmr");
'@
$source = Replace-Once $source '(enabled.includes("changes") ? 86 : 0);' '(enabled.includes("changes") ? 86 : 0) + (enabled.includes("tmr") ? 62 : 0);'
$source = Replace-Once $source 'panel === "files" || panel === "changes"' 'panel === "files" || panel === "changes" || panel === "tmr"'
$source = Replace-Once $source '  showPanel(value, cx) {' @'
  resizeTmrPanel(value, panel) {
    // TMR narrows the panel itself while the tab's Neovim pane (tmr-nvim) is shown.
    if (!panel || shared("tmr.panel.compact") === true) return;
    const width = panel.size?.px;
    const key = "tmr/previous-panel-width/" + shared("layout");
    const previous = Number(localStorage.getItem(key));
    if (value === "tmr" && width > 0 && width < 720 && (panel.max ?? 720) >= 720 && !previous) {
      localStorage.setItem(key, String(width));
      run("layout.resize", { id: "panel", px: 720 });
    } else if (value !== "tmr" && previous > 0) {
      localStorage.removeItem(key);
      if (width !== previous) run("layout.resize", { id: "panel", px: previous });
    }
  }

  showPanel(value, cx) {
    this.resizeTmrPanel(value, findNode(layout(), "panel"));
'@
$source = Replace-Once $source '    this.pending = null;
    // Keep choices for panels available in a different composition.' '    this.pending = null;
    if (!checking() && (now === "tmr") !== this.tmrPanelShown) this.resizeTmrPanel(now, panel);
    this.tmrPanelShown = now === "tmr";
    // Keep choices for panels available in a different composition.'
$changesButton = '.when(panelIcons && enabled.includes("changes"), el => el.child(panelButton("changes", "Changes", "mods/changes/changes.svg")))'
$tmrButton = '.when(panelIcons && enabled.includes("tmr"), el => el.child(panelButton("tmr", "TMR", "mods/workspace-chrome/layers.svg")))'
$source = Replace-Once $source $changesButton "$changesButton`n        $tmrButton"
$source = Replace-Once $source 'mod: "sheet-tabs", kind: "popup"' "mod: `"$tabsMod`", kind: `"popup`""

$encoding = [Text.UTF8Encoding]::new($false)
$clone = Join-Path $herdrHome "mods/$tabsMod"
$cloneEntry = Join-Path $clone 'main.js'
$marker = '// Generated by herdr-tmr Install-Panel.ps1'
if (!(Test-Path -LiteralPath $clone)) {
    Invoke-Herdr do mod.clone --name sheet-tabs --as $tabsMod
    $deadline = (Get-Date).AddSeconds(5)
    while (!(Test-Path -LiteralPath $cloneEntry) -and (Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 100
    }
}
$clonedSource = [IO.File]::ReadAllText($cloneEntry).Replace("`r`n", "`n")
$unmodified = $baseSource.Replace('mods/sheet-tabs/', "mods/$tabsMod/").Replace('mod: "sheet-tabs", kind: "popup"', "mod: `"$tabsMod`", kind: `"popup`"")
if (!$clonedSource.StartsWith($marker, [StringComparison]::Ordinal) -and $clonedSource -cne $unmodified) {
    throw "Another mod already uses '$tabsMod'."
}
$generated = "$marker`n$source"
if ($clonedSource -cne $generated) {
    [IO.File]::WriteAllText($cloneEntry, $generated, $encoding)
}
Invoke-Herdr check $clone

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
if ($tabs.content.mod -eq $tabsMod -and $entry -and !$controlAdded) {
    Write-Output "TMR panel is already installed in '$Layout'."
    return
}
$tabs.content.mod = $tabsMod
if (!$entry) {
    $stack.children = @($stack.children) + [pscustomobject]@{
        id = 'tmr'
        type = 'block'
        content = @{ mod = 'tmr'; props = @{ panel = $true } }
    }
}
if ([IO.File]::ReadAllText($layoutPath) -ne $layoutText) {
    throw "Layout '$Layout' changed while installing. Run the script again."
}
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss-fff'
$backupDir = Join-Path $herdrHome 'layout-backups'
New-Item -ItemType Directory -Path $backupDir -Force | Out-Null
$backup = Join-Path $backupDir "$Layout.before-tmr-$stamp.json"
[IO.File]::Copy($layoutPath, $backup)
[IO.File]::WriteAllText($layoutPath, ($tree | ConvertTo-Json -Depth 100) + "`n", $encoding)
Write-Output "TMR panel added to '$Layout'. Layout backup saved at $backup"
if ($controlAdded) { Write-Output 'Added the tmr-nvim control block that listens for its key commands.' }
