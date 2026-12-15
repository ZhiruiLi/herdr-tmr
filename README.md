# TMR for Herdr Desktop

Inspect, update, rebase, and switch Git branches, and read a checkout's history, across a [UGIT](https://ugit.qq.com/) TMR workspace in one Herdr tab.

The mod finds the nearest ancestor `tmr.yml` from the active Herdr space's folder and lists the entries in `projects`. Each path is resolved from the directory containing the manifest. The Git repository that holds the manifest is excluded. A project root declared in the manifest and an independently checked-out repository nested under that root are shown separately.

Select **All changes** at the top of the sidebar to see the changed files in the current scope, grouped by repository. File rows show their status and added and removed line counts. **Binary** marks detected binary changes, **Properties** marks SVN property-only edits, and **—** means counts are unavailable. Git counts combine staged and working-tree edits. Select a repository in the sidebar to see its own files, Git branch and ahead/behind counts against the locally known upstream, SVN working-copy root revision, or status error. Use **Refresh** for an immediate scan. The visible tab also refreshes while the Herdr window is focused.

Click a file to see its diff. The embedded preview defaults to **Unified**, which shows one column with old and new line numbers. The **Expand** dialog defaults to **Split**, which aligns old and new content in two columns and wraps long lines. TMR remembers the mode separately for the embedded preview and the dialog. Git keeps the staged and working-tree patches in separate sections in both modes.

## Choose the repository scope

**All repositories** shows the full TMR manifest. Choose **Current directory** to show only repositories rooted at or below the space's folder. With the space at `Shell/Proj`, the scope includes `Shell/Proj` and its declared nested checkouts. A sibling such as `Shell/Engine` is outside that scope. TMR remembers the choice for each space and still finds the manifest by searching upward.

## Switch a branch

TMR compares the current Git branch with the corresponding project's `revision` in `tmr.yml`. A matching branch uses the normal text color. A different branch uses the Herdr theme's accent color in the repository list, the single-repository header, and the **All changes** group headings. Hover over the version line in the repository list or single-repository header to see the configured branch. For example, `revision: release/main` and `revision: refs/heads/release/main` both refer to the local branch `release/main`.

Select a Git repository, click **Branches…**, and filter by branch name. Choose a local branch and click **Switch**. For an already-fetched remote-tracking branch, **Track and switch** creates its local tracking branch. If that local branch already exists, select it in the list.

Switching applies to the selected Git checkout. Git preserves compatible local changes and reports conflicts or branches checked out in another worktree. The mod also checks whether the target would change paths belonging to a nested TMR checkout. The status view refreshes after each switch attempt. Remote-tracking branches reflect the last fetch.

## Update checkouts

Select a repository and click **Update**. Use **Update all** to update the whole manifest, or **Update in scope** to update the repositories in **Current directory**. The report shows progress and each repository's result. A failure or skip leaves the other repositories in the batch eligible to update. **Refresh** rereads local status.

- **Git** fetches the current branch's configured upstream and fast-forwards where possible. Branches without an upstream and detached checkouts are skipped. Divergence, overlapping local edits, and changes targeting nested TMR checkouts are reported.
- **SVN** updates the current working copy, excludes externals, and leaves conflicts for manual resolution. An SVN checkout containing another manifest checkout is skipped to protect the nested checkout.

Updates use the current checkout and its configured remote and credentials. The manifest supplies the repository list.

## Rebase onto the configured branch

Select a Git repository and click **Rebase**, or use **Rebase all** or **Rebase in scope** for the whole manifest or the current directory scope. TMR rereads `tmr.yml` and compares each repository's current branch with the project's `revision`.

- The same branch is updated like **Update**: fetch its upstream and fast-forward where possible.
- A different branch first fetches the configured branch from its remote, then rebases the current branch onto that fetched branch, for example `origin/master`. The local configured branch is left where it is.

The report shows each repository's result. A repository with uncommitted changes to tracked files is skipped, and the rebase never stashes local changes. A rebase that stops on conflicts is reported with the commands to continue or abort, and the repository stays in that state until you resolve it. Other local branches are not moved. A rewritten branch needs a force-push to update its remote counterpart.

## History

Select a Git repository and click **History**. The view splits in two. The left list shows the commits reachable from the checkout's `HEAD`, newest first, with the subject, short hash, author and date; **Load more** fetches older commits. The right side shows the selected commit: its author, full message and the files it changed with their status and added and removed line counts, with the selected file's diff below.

Select a commit to load its details, and select a file to read its diff in **Unified** or **Split**, the same modes as the working-tree preview. The first file opens with its commit. A merge commit shows the files it brought in against its first parent. **Close** returns to the repository.

History reads the checkout as it is and never fetches. Opening branches, starting an update or rebase, or selecting a working-tree file closes the history.

## Open a file

The header of a changed file's diff shows **Open in nvim** or **Open file**, depending on whether the optional `tmr-nvim` mod is installed. The button is hidden for files that are not on disk, such as deletions.

- With `tmr-nvim`, the file opens in the tab's Neovim pane. The extension keeps one Neovim per tab, started beside the tab's panes, and opens the file over Neovim's own RPC, so it works whatever mode Neovim is in. The pane gets the keyboard, its left border moves 320 px so the editor starts wider than a half split, and the TMR panel narrows to 600 px while the pane is shown. The panel takes its width back when Neovim closes. `tmr-nvim` needs Neovim only; it does not use herdr-nvim.
- Without `tmr-nvim`, TMR opens its own viewer: a dialog with the file's text, line numbers and syntax colors, read-only. Binary files and files that are gone are reported instead.

`tmr-nvim` reads `~/.config/tmr-nvim/config.json`, which is optional:

```json
{ "nvim": "C:/Users/me/scoop/apps/neovim/current/bin/nvim.exe", "widen": 320 }
```

`nvim` defaults to `nvim` on the PATH visible to Herdr. `widen` is how far a new pane's left border moves; `0` leaves the split as it is. See [EXTENSIONS.md](EXTENSIONS.md) for the contract TMR and its extensions follow.

### Shortcuts

Both installer scripts add a floating block that keeps a copy of `tmr-nvim` listening for its key commands. Bind them in `keys.json`:

```json
"alt-e": "tmr-nvim.toggle",
"alt-o": "tmr-nvim.pick",
"alt-shift-e": "tmr-nvim.reveal"
```

- **toggle** shows the tab's Neovim pane and the Files panel, or parks both when the pane is shown. A parked Neovim keeps running, so its buffers come back with the next toggle.
- **pick** opens a dialog listing the file paths in the tab's terminal output and its Git changes. Filter the list, then press Enter or click a file to open it in Neovim.
- **reveal** shows the Files panel with the file Neovim has open selected and scrolled into view.

`mods/tmr-nvim/nvim/tmr-nvim.lua` maps `<leader>e` and `<leader>E` to **toggle** and **reveal** from inside Neovim. Add `vim.opt.runtimepath:append(vim.fn.expand("~/.config/herdr-app/mods/tmr-nvim/nvim"))` to your Neovim configuration to load it.

## Open a file from the Files panel

`Install-Files.ps1` puts a copy of Herdr's Files mod in the layout's Files slot that opens files in Neovim through `tmr-nvim`. With `tmr-nvim` installed, a left click on a file opens it in the tab's Neovim pane, a right click shows Herdr's read-only preview, and the preview's header has **Open in nvim**. Without `tmr-nvim` a left click previews the file, as Herdr ships it.

```powershell
.\Install-Files.ps1
```

The script clones the shipped `files` mod as `tmr-files`, patches it, checks it, and points the active custom layout's Files block at it. When it finds herdr-nvim's floating block in the layout it removes that too, so herdr-nvim can be taken out afterwards: move `mods/herdr-nvim` and `mods/herdr-nvim-header` out of the mods folder and drop its key bindings. Run the script again after a Herdr update to regenerate the copy.

## Requirements

- Herdr Desktop with the Desktop mod API. Verified on version 0.1.21 for Windows.
- A local Windows Herdr space inside a TMR workspace.
- `git` on the path visible to Herdr for Git checkouts. Branch switching uses `git switch`. Install `svn` as well for SVN checkouts.
- Neovim on the path visible to Herdr for the optional `tmr-nvim` mod.

## Install

Run in PowerShell from a clone of this repository:

```powershell
$herdrHome = if ($env:HERDR_APP_HOME) {
    $env:HERDR_APP_HOME
} else {
    Join-Path $env:USERPROFILE '.config\herdr-app'
}
foreach ($mod in 'tmr', 'tmr-nvim') {
    $destination = Join-Path $herdrHome "mods\$mod"
    New-Item -ItemType Directory -Path $destination -Force | Out-Null
    Copy-Item -Path ".\mods\$mod\*" -Destination $destination -Recurse -Force
}
```

`tmr-nvim` is optional; without it **Open file** shows TMR's own viewer. Open a Herdr space in the workspace. Press **Ctrl+Shift+P**, search for **TMR**, and select it. Use the same copy command to update the mods after pulling.

### Add TMR to the top-right toolbar

Click **TMR** beside **Files** and **Changes** to open or close the right panel without switching tabs. The panel follows the active space and opens on **All changes**. Click a file to see its diff on the right of the full-height file list. Use **Expand** for a larger preview. A narrow panel opens the larger preview directly. Use **Repositories** to select an individual checkout and access **Branches…** and **Update**.

With the mod installed and Herdr running, run the following from the clone in PowerShell. If you are using the built-in **Herdr** layout, duplicate it first using **Duplicate layout** in the command palette.

```powershell
.\Install-Panel.ps1
```

The script adds TMR to the active custom Herdr layout using a copy of the built-in toolbar mod and prints the backup path for the original layout. Use `-Layout <name>` to choose another compatible custom layout. Run the script again after updating an existing toolbar installation to enable the wider TMR panel. The toolbar integration is verified on Herdr Desktop 0.1.21. Restore the layout from the printed backup to remove its TMR button.

If upgrading from **TMR Changes**, reopen its tabs through **TMR**, update any custom layout references to use `tmr`, and move the old `mods/tmr-changes` folder out of the mods directory.

You can validate the installation with `herdr-app check $destination`. If `herdr-app` is not on your path, run `herdr-app.exe` from its installation folder.

## Example manifest

In this example `app` and `app/scripts/game` are independent Git checkouts. `app/content` is an SVN working copy.

```yaml
projects:
  - name: App
    path: app
    repoType: git
  - name: Game Scripts
    path: app/scripts/game
    repoType: git
  - name: Content
    path: app/content
    repoType: svn
```

The repository count includes clean checkouts. **All changes** includes every changed path returned by the status scans. The single-repository view displays up to 1,000 changed paths. Large previews may be truncated.

See [RECIPE.md](RECIPE.md) for the build brief and a preview of the mod.

## License

This mod is distributed under the [MIT License](LICENSE). The bundled YAML parser, [js-yaml](https://github.com/nodeca/js-yaml) 5.6.0, uses the [MIT License](mods/tmr/vendor/yaml.js-LICENSE). The bundled XML parser, [@rgrove/parse-xml](https://github.com/rgrove/parse-xml) 5.2.0, uses the [ISC License](mods/tmr/vendor/xml.js-LICENSE).
