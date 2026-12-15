[CmdletBinding()]
param(
    [ValidatePattern('^[A-Za-z0-9_-]*$')]
    [string]$Layout
)

# Puts a copy of Herdr's Files mod in the layout's Files slot that opens a file in the tab's
# Neovim pane through the optional tmr-nvim mod. A left click opens Neovim, a right click keeps
# Herdr's read-only preview, and without tmr-nvim a left click previews too.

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

$filesMod = 'tmr-files'
$stack = Find-Node $tree 'panel-body'
$entry = if ($stack) { Find-Node $stack 'files' } else { $null }
if (!$entry -or $entry.type -ne 'block' -or $entry.content.mod -notin 'files', $filesMod, 'herdr-nvim') {
    throw "Layout '$Layout' needs a Files block in its panel-body stack (mod files, $filesMod or herdr-nvim)."
}

$basePath = Join-Path $herdrHome 'mods/files/main.js'
$baseSource = [IO.File]::ReadAllText($basePath).Replace("`r`n", "`n")
$source = $baseSource

function Replace-Once([string]$code, [string]$before, [string]$after) {
    $index = $code.IndexOf($before, [StringComparison]::Ordinal)
    if ($index -lt 0 -or $index -ne $code.LastIndexOf($before, [StringComparison]::Ordinal)) {
        throw 'This version of Herdr files has a different structure. Nothing was changed.'
    }
    return $code.Remove($index, $before.Length).Insert($index, $after)
}

$source = Replace-Once $source 'import { spaces, panes, focused, exec, readTextFile, watchFolder, theme, settings, window, props } from "herdr";' 'import { spaces, panes, focused, exec, readTextFile, watchFolder, theme, settings, window, props, appHome, openOverlay } from "herdr";'
$source = Replace-Once $source "    this.refresh(cx);`n    cx.timer.every(500, cx => this.refreshIfDue(cx));" @'
    this.refresh(cx);
    // The optional tmr-nvim extension: its folder says whether a file click opens Neovim.
    cx.spawn(async cx => {
      this.nvim = await readTextFile(appHome() + "/mods/tmr-nvim/mod.json").then(text => text !== null, () => false);
      cx.notify();
    });
    cx.timer.every(500, cx => this.refreshIfDue(cx));
'@
$source = Replace-Once $source '.on_click((_e, cx) => entry.dir ? this.toggle(path, cx) : this.show(path, cx))' @'
.on_click((_e, cx) => entry.dir ? this.toggle(path, cx) : this.nvim ? this.openInNvim(path) : this.show(path, cx))
        .on_mouse_down("right", (_e, cx) => { if (!entry.dir) this.show(path, cx); })
'@
$source = Replace-Once $source '  show(path, cx) {' @'
  // The tmr-nvim extension: open the file in the focused tab's Neovim pane.
  openInNvim(path) {
    const tab = focused()?.tab;
    if (!tab) return;
    openOverlay({ mod: "tmr-nvim", kind: "popup", at: "pointer", frame: "none", width: 1, height: 1,
      props: { request: { action: "open", tab, path: under(this.root, path) } } });
  }

  show(path, cx) {
'@
$source = Replace-Once $source '.child((bare ? div().font_medium() : div().font_semibold()).child("Files"))' @'
.child((bare ? div().font_medium() : div().font_semibold()).child("Files"))
        .when(Boolean(this.file) && this.nvim, el => el.child(div().id("files-nvim").px(8).py(2).rounded(5).text_size(12).bg(t.raised).text_color(t.foreground)
          .hover(s => s.bg(t.hover)).cursor_pointer().on_click(() => this.openInNvim(this.file)).child("Open in nvim")))
'@
$source = Replace-Once $source 'import { v_flex, h_flex, Editor, EditorState } from "gpui-base";' 'import { v_flex, h_flex, Editor, EditorState, ScrollHandle } from "gpui-base";'
$source = Replace-Once $source 'import { spaces, panes, focused, exec, readTextFile, watchFolder, theme, settings, window, props, appHome, openOverlay } from "herdr";' 'import { spaces, panes, focused, exec, readTextFile, watchFolder, theme, settings, window, props, appHome, openOverlay, shared } from "herdr";'
$source = Replace-Once $source '    this.saved = new Map();' @'
    this.saved = new Map();
    this.scroll = ScrollHandle.new(); this.selected = null; this.revealSeen = 0; this.revealPending = false; this.rowIndex = new Map();
'@
$source = Replace-Once $source '  rows(prefix, depth, out, t) {' @'
  rows(prefix, depth, out, t) {
    if (depth === 0) this.rowIndex = new Map();
'@
$source = Replace-Once $source 'const path = prefix ? `${prefix}/${entry.name}` : entry.name, open = this.folders.has(path), mark = this.marks[under(this.root, path)];' 'const path = prefix ? `${prefix}/${entry.name}` : entry.name, open = this.folders.has(path), mark = this.marks[under(this.root, path)]; this.rowIndex.set(path, out.length);'
$source = Replace-Once $source "      if (entry.dir && open) this.rows(path, depth + 1, out, t);`n    }`n    return out;" @'
      if (entry.dir && open) this.rows(path, depth + 1, out, t);
    }
    // Stand on the revealed file once its row exists.
    if (depth === 0 && this.revealPending && !this.file && this.rowIndex.has(this.selected)) {
      this.scroll.scroll_to_item(this.rowIndex.get(this.selected));
      this.revealPending = false;
    }
    return out;
'@
$source = Replace-Once $source '.rounded(7).cursor_pointer().hover(s => s.bg(t.hover))' '.rounded(7).cursor_pointer().when(path === this.selected, el => el.bg(t.selected)).hover(s => s.bg(t.hover))'
$source = Replace-Once $source '    const t = theme();' @'
    const t = theme();
    this.followReveal(cx);
'@
$source = Replace-Once $source 'v_flex().id("files-tree").flex_1().min_h(0).overflow_y_scrollbar().p(6)' 'v_flex().id("files-tree").flex_1().min_h(0).overflow_y_scrollbar().track_scroll(this.scroll).p(6)'
$source = Replace-Once $source '  show(path, cx) {' @'
  // tmr-nvim's reveal (alt-shift-e): open the folders down to nvim's file and stand on its row.
  revealTo(path, cx) {
    this.revealPending = false;
    const root = this.root;
    if (!root || !path) return;
    const norm = value => value.replace(/\\/g, "/").replace(/\/+$/, "");
    const lower = value => window()?.platform === "windows" ? value.toLowerCase() : value;
    const from = norm(root), to = norm(path);
    if (lower(to) === lower(from) || !lower(to).startsWith(lower(from) + "/")) {
      this.error = "Neovim's file is outside this folder.";
      this.revealNote = true;
      return;
    }
    if (this.revealNote) {
      this.error = null;
      this.revealNote = false;
    }
    const parts = to.slice(from.length + 1).split("/");
    let at = "";
    for (const part of parts.slice(0, -1)) {
      at = at ? at + "/" + part : part;
      this.expand(at, cx);
    }
    this.selected = parts.join("/");
    this.revealPending = true;
  }

  expand(path, cx) {
    if (this.folders.has(path)) return;
    this.folders.add(path);
    if (this.entries.has(path) || this.pending.has(path)) return;
    const context = this.context;
    this.pending.add(path);
    cx.spawn(async cx => {
      try { await this.loadFolder(path, context); }
      catch (e) { if (this.current(context)) this.error = String(e); }
      finally { if (this.context === context) this.pending.delete(path); cx.notify(); }
    });
  }

  followReveal(cx) {
    const reveal = shared("tmr-files.reveal");
    if (reveal && reveal.n !== this.revealSeen) {
      this.revealSeen = reveal.n;
      this.revealTo(reveal.path, cx);
      // A render may not ask for the next one; the timer does.
      cx.timer.after(0, cx => cx.notify());
    }
  }

  show(path, cx) {
'@

$encoding = [Text.UTF8Encoding]::new($false)
$clone = Join-Path $herdrHome "mods/$filesMod"
$cloneEntry = Join-Path $clone 'main.js'
$marker = '// Generated by herdr-tmr Install-Files.ps1'
if (!(Test-Path -LiteralPath $clone)) {
    Invoke-Herdr do mod.clone --name files --as $filesMod
    $deadline = (Get-Date).AddSeconds(5)
    while (!(Test-Path -LiteralPath $cloneEntry) -and (Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 100
    }
}
$clonedSource = [IO.File]::ReadAllText($cloneEntry).Replace("`r`n", "`n")
$unmodified = $baseSource.Replace('mods/files/', "mods/$filesMod/")
if (!$clonedSource.StartsWith($marker, [StringComparison]::Ordinal) -and $clonedSource -cne $unmodified) {
    throw "Another mod already uses '$filesMod'."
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
$floats = @($tree.floating | Where-Object { $_.content.mod -eq 'herdr-nvim' })
if ($entry.content.mod -eq $filesMod -and !$floats -and !$controlAdded) {
    Write-Output "Files already opens Neovim in '$Layout'."
    return
}
$entry.content = [pscustomobject]@{ mod = $filesMod; props = [pscustomobject]@{ bare = $true } }
if ($floats) { $tree.floating = @($tree.floating | Where-Object { $_.content.mod -ne 'herdr-nvim' }) }
if ([IO.File]::ReadAllText($layoutPath) -ne $layoutText) {
    throw "Layout '$Layout' changed while installing. Run the script again."
}
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss-fff'
$backupDir = Join-Path $herdrHome 'layout-backups'
New-Item -ItemType Directory -Path $backupDir -Force | Out-Null
$backup = Join-Path $backupDir "$Layout.before-files-$stamp.json"
[IO.File]::Copy($layoutPath, $backup)
[IO.File]::WriteAllText($layoutPath, ($tree | ConvertTo-Json -Depth 100) + "`n", $encoding)
Write-Output "Files in '$Layout' now opens Neovim through tmr-nvim. Layout backup saved at $backup"
if ($floats) { Write-Output "Removed $($floats.Count) herdr-nvim floating block(s) from the layout." }
if ($controlAdded) { Write-Output 'Added the tmr-nvim control block that listens for its key commands.' }
