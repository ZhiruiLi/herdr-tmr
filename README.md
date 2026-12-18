# TMR for Herdr Desktop

Inspect, update, rebase, and switch Git branches, and read a checkout's history, across a [UGIT](https://ugit.qq.com/) TMR workspace in one Herdr tab. Without a `tmr.yml` the tab manages the Git repository the space is in, and a folder that is in no repository is listed as its plain files.

The mod finds the nearest ancestor `tmr.yml` from the active Herdr space's folder and lists the entries in `projects`. Each path is resolved from the directory containing the manifest. The Git repository that holds the manifest is excluded. A project root declared in the manifest and an independently checked-out repository nested under that root are shown separately.

Select **All changes** at the top of the sidebar to see the changed files in the current scope, grouped by repository. File rows show their status and added and removed line counts. **Binary** marks detected binary changes, **Properties** marks SVN property-only edits, and **—** means counts are unavailable. Git counts combine staged and working-tree edits. Select a repository in the sidebar to see its own files, Git branch and ahead/behind counts against the locally known upstream, SVN working-copy root revision, or status error. Use **Refresh** for an immediate scan. The visible tab also refreshes while the Herdr window is focused.

Click a file to see its diff. Drag a divider between the repository list, the file list and the diff to change their widths; TMR keeps the widths and never lets the diff be squeezed out. The embedded preview defaults to **Unified**, which shows one column with old and new line numbers. The **Expand** dialog defaults to **Split**, which aligns old and new content in two columns. TMR remembers the mode separately for the embedded preview and the dialog. **Wrap** sits beside the mode buttons and is on by default: a line longer than the diff is wide becomes several rows, so nothing is cut off in a narrow panel. Turn it off to keep one row per line and scroll sideways. Git keeps the staged and working-tree patches in separate sections in both modes.

## Choose the repository scope

**All repositories** shows the full TMR manifest. Choose **Current directory** to show only repositories rooted at or below the space's folder. With the space at `Shell/Proj`, the scope includes `Shell/Proj` and its declared nested checkouts. A sibling such as `Shell/Engine` is outside that scope. TMR remembers the choice for each space and still finds the manifest by searching upward.

## Without a TMR workspace

TMR searches upward from the space's folder for the nearest `tmr.yml` and works in one of three modes.

- **TMR**: the manifest's projects, with the scope choice, the batch buttons and the nested-checkout safeguards.
- **Git**: no manifest, and the folder is inside a Git repository. The tab shows that repository with its branch, changes, diffs, **Branches…**, **Update**, **Rebase** and **History**. The scope choice and the manifest path are gone, and the header title reads **Git**.
- **Files**: no manifest and no repository. The tab lists the folder's files, leaving out `.git`, and a file opens as its own text without line counts. **Update** and **Rebase** are hidden, and the header title reads **Files**.

A `tmr.yml` that cannot be parsed is reported as an error instead of falling back.

## Branch changes

The file list has two scopes, switched with the **Working tree** and **Branch** buttons in its header, or with **All changes** and **Branch changes** in the sidebar for the whole workspace. **Working tree** lists what is not committed yet. **Branch** lists what each branch changed since it left its base, which is what a branch adds on top of the branch it started from, committed and not yet committed together.

The base is the project's `revision` in `tmr.yml` as its remote tracks it, for example `origin/master`, else the configured branch as the checkout has it. Without a manifest it is the current branch's upstream. Nothing is fetched, so a remote-tracking branch is as of the last fetch. The branch point is where the branch and its base diverged.

Each repository shows its branch, the base it is compared with and the number of commits it has on top of the branch point, then the files that differ between the branch point and the working tree with their added and removed line counts. Select a file to read one patch from the branch point to the working tree; untracked files are shown as additions. A repository with nothing to compare with, such as a detached HEAD, a branch without an upstream, a configured branch that is not in the checkout, or unrelated histories, says so in place of its files.

This is read when the scope is opened and again after each scan, not with every scan, so the normal refresh stays as fast as before.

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
- Without a configured branch, which is every repository outside a TMR workspace, the current branch is rebased onto its own upstream after fetching it. A branch with no upstream is skipped.

The report shows each repository's result. A repository with uncommitted changes to tracked files is skipped, and the rebase never stashes local changes. A rebase that stops on conflicts is reported with the commands to continue or abort, and the repository stays in that state until you resolve it. Other local branches are not moved. A rewritten branch needs a force-push to update its remote counterpart.

## History

Select a Git repository and click **History**. The view splits in two. The left list shows the commits reachable from the checkout's `HEAD`, newest first, with the subject, short hash, author and date; **Load more** fetches older commits. The right side shows the selected commit: its author, full message and the files it changed with their status and added and removed line counts, with the selected file's diff below.

Select a commit to load its details, and select a file to read its diff in **Unified** or **Split**, the same modes as the working-tree preview. The first file opens with its commit. A merge commit shows the files it brought in against its first parent. **Close** returns to the repository.

History reads the checkout as it is and never fetches. Opening branches, starting an update or rebase, or selecting a working-tree file closes the history.

## Open a file

The header of a changed file's diff shows **Open in nvim** or **Open file**, depending on whether the optional `tmr-nvim` mod is installed. The button is hidden for files that are not on disk, such as deletions.

- With `tmr-nvim`, the file opens in the tab's Neovim pane. The extension keeps one Neovim per tab, started beside the whole tab, and opens the file over Neovim's own RPC, so it works whatever mode Neovim is in. The pane gets the keyboard, its left border moves 320 px so the editor starts wider than a half split, and the TMR panel narrows to 600 px while the pane is shown. The panel takes its width back when Neovim closes. Opening a file shows Neovim alone, like the picker's does: the Files panel is left as it is, and **Files** (alt-e) shows the pair again.
- Without `tmr-nvim`, TMR opens its own viewer: a dialog with the file's text, line numbers and syntax colors, read-only. Binary files and files that are gone are reported instead.

`tmr-nvim` also fills the Files panel with its own file tree, and it is a port of [herdr-nvim](https://github.com/ChmaraX/herdr-nvim)'s mod without its binary: the tree, the panel controller, the preview, the picker, the cards and the Neovim-side Lua plugin. It reads `~/.config/tmr-nvim/config.json`, which is optional:

```json
{
  "nvim": "C:/Users/me/scoop/apps/neovim/current/bin/nvim.exe",
  "widen": 320,
  "tree": "native",
  "position": "right",
  "max_files": 20,
  "mermaid": "mmdc"
}
```

`nvim` defaults to `nvim` on the PATH visible to Herdr. `widen` is how far a new pane's left border moves; `0` leaves the split as it is. `tree` is `"native"` for this tree or `"nvim"` for Neovim's own explorer, `position` is where Neovim opens beside the tab, `max_files` how many rows the picker lists, `mermaid` the command that draws Mermaid diagrams. See [EXTENSIONS.md](EXTENSIONS.md) for the whole list and for the contract TMR and its extensions follow.

### Shortcuts

Both installer scripts add a floating block that keeps a copy of `tmr-nvim` listening for its key commands. Bind them in `keys.json`:

```json
"alt-e": "tmr-nvim.toggle",
"alt-o": "tmr-nvim.pick",
"alt-p": "tmr-nvim.find",
"alt-m": "tmr-nvim.scratch",
"alt-shift-m": "tmr-nvim.scratches",
"alt-i": "tmr-nvim.compose",
"alt-shift-e": "tmr-nvim.reveal"
```

- **toggle** opens or closes the Files panel and the tab's Neovim together. A parked Neovim keeps running, so its buffers come back with the next toggle.
- **pick** opens a dialog listing the files the tab's agent worked on, from the log the agent keeps, then the Git changes no log names, then the paths on its screen. Each part is shown as soon as it is read: Git's changes first, then the agent's own files. Typing searches the files in scope. In a TMR workspace that is the files of each Git project under the tab's folder, with the TMR shell repository left out and SVN projects not read yet. In a Git repository it is that repository, and in a folder that is in no repository it is the folder's files. The dialog's header says which of the three it is. Enter or a click opens the file in Neovim at the line the agent touched; **alt-y** copies its path. See [Find a file](#find-a-file).
- **find** opens the same dialog on every file of the workspace.
- **scratch** opens the space's scratch notes in the tab's Neovim, and closes them when they are open; see [Scratch notes](#scratch-notes).
- **scratches** opens a dialog with the scratch notes of every space, to read them together and to see all their to-dos; see [All scratch notes](#all-scratch-notes).
- **reveal** shows the Files panel and gives the tree the keyboard on the file Neovim has open.
- **compose** opens a Neovim buffer of its own to write a message for the terminal you are in, as [Compose a message](#compose-a-message) describes.

Inside Neovim, the mod maps no key of its own. Bind the Files tree in your configuration:

```lua
vim.keymap.set("n", "<leader>e", function() require("tmr-nvim").toggle_tree() end)
vim.keymap.set("n", "<leader>E", function() require("tmr-nvim").reveal_tree() end)
```

`tree_key` (default `<leader>e`) is the key the tree itself takes to hide it, so bind the same one. `require("tmr-nvim").setup()` adds the code-annotation keys: `<leader>ac` comment, `<leader>al` list, `<leader>as` paste into the agent, `<leader>aS` send and submit, `<leader>ai` reference a line at the agent's cursor. The `:Tmr comment|list|send|submit|ref` commands are always there. The tab's Neovim loads the plugin by itself. For a Neovim you start yourself, add `vim.opt.runtimepath:append(vim.fn.expand("~/.config/herdr-app/mods/tmr-nvim/nvim"))` to your configuration.

## Compose a message

**alt-i**, bound to `tmr-nvim.compose`, opens a Neovim buffer of its own beside the tab, to write a message for the terminal you are working in instead of typing it in that terminal's input line. The terminal can be an agent or any other program, such as a shell. The buffer's status line says how to finish it: `:wq` pastes what you wrote into that terminal and submits it with Enter, and `:q!` cancels. Quitting a buffer you never wrote cancels as well, and so does quitting one with unsaved changes. The pane closes when Neovim exits, and that terminal's pane gets the keyboard back.

The message goes to the terminal whose pane the key was pressed in. From the Files panel or the tab's Neovim it goes to the tab's only agent, or, with no agent there, to the tab's only terminal. With several and none of them focused, TMR asks you to focus the one you mean. The tab's own Neovim and a compose buffer are never the target.

Herdr will not answer a dialog for you. A program waiting on a prompt, such as an agent on a permission decision, refuses the send, and the message then stays in its file, whose path the error gives.

## Find a file

**alt-p**, bound to `tmr-nvim.find`, opens the picker's dialog on every file of the workspace: the files of each Git project the nearest `tmr.yml` declares under the tab's folder, with the TMR shell repository left out and SVN projects not read yet. Without a manifest it is the Git repository the folder is in, and in a folder that is in no repository it is the folder's own files. The header says which of the three it is and how many rows are listed; typing searches them all.

**alt-o**, bound to `tmr-nvim.pick`, lists what the agent worked on: Git's changes come first, then the agent's own files from its session log, then the paths on its screen. Each part is shown as soon as it is read, so the list is usable before the log has been mined; the footer says while the log is still being read.

Opening a file from either dialog shows the tab's Neovim pane alone. The Files panel is left as it is, open or closed, so a file from the agent's output does not bring the tree with it; **Files** (alt-e) shows the pair again.

In both, **alt-y** copies the selected file's path to the clipboard: relative to the folder the agent works in, or, for a file outside it, relative to the workspace, or its absolute path. A toast shows what was copied and the dialog closes. A copy that failed leaves the dialog open, so it can be tried again.

## Scratch notes

**alt-m**, bound to `tmr-nvim.scratch`, opens the space's scratch notes in the tab's Neovim, and closes them when they are open: one Markdown file per space, kept in `~/.config/tmr-nvim/scratch/` and never in the space's folder, so that it does not land in a project. The file is named after the space and its id, for example `CozyMain-sp3d58f72f320d10dd1fdc80846829389c.md`. The id is what tells the files apart, so two spaces that share a name each keep their own, a name no file name can hold (one in Chinese, say) leaves just the id, and a space that is renamed keeps the file it already had.

The notes open as a buffer in the window Neovim has, so nothing is opened or closed around them and the folder stays where it is. Pressing **alt-m** again writes them and gives that window back the buffer it showed before (the alternate buffer when the notes were opened some other way), or an empty one when there is none. When **alt-m** started that Neovim itself and the window showed nothing before the notes, closing them closes the window, and with it the Neovim and its pane. The buffer carries a variable, `SCRATCH_VAR` (`tmr_nvim_scratch`), whose value is the file's path, and it is written when you leave it, when insert mode ends, and a second after a change made outside it. The tab is not marked, because a buffer in a window is not a scratch tab. The pane of that Neovim is named **Neovim Scratch** while its window shows a file of the scratch folder, whichever way that file was opened, and takes the name back when it shows something else; the mod reads that from the Neovim's state file, which names the file it has entered. No option of the buffer, of the window or of Neovim is set.

A Neovim you started yourself in a Herdr terminal can open the notes in any way you like. `how = "tab"` is the scratch tab: a tab of its own, shown and called SCRATCH, which the plugin's tabline names while it is there (Neovim has no name for a tab page), and which marks the tab as well as the buffer; `single` closes the other tabs that show nothing.

```lua
local hn = require("tmr-nvim")

hn.scratch_file()                     -- the path; a Lua error when this nvim is in no Herdr space
hn.scratch_open({ how = "tab" })      -- "tab" (the default), "buffer", "split", "vsplit", "float", or a function(path)
hn.scratch_open({ how = "tab", single = true })  -- and close the other tabs that show nothing
hn.scratch_toggle({ how = "tab" })     -- open when they are closed, close when they are open
hn.scratch_buffer_toggle(path, own)    -- what alt-m does: a buffer in the window, closed by going back to what it showed; own: the nvim was started for the notes and ends with them
hn.scratch_mark()                     -- a buffer and tab opened some other way

hn.is_scratch(bufnr)                  -- whether a buffer (the current one by default) is a scratch
hn.is_scratch_tab(tabnr)              -- whether a tab is
hn.scratch_tab()                      -- the scratch tab and its path, or nil
hn.scratch_buffer()                   -- a loaded scratch buffer and its path, or nil
```

Every way marks the buffer, and the tab as well when the notes have one of their own, so what is scratch is asked the same way however it was opened. Add `~/.config/herdr-app/mods/tmr-nvim/nvim` to that Neovim's `runtimepath` first.

## All scratch notes

**alt-shift-m**, bound to `tmr-nvim.scratches`, opens a dialog with the scratch notes of every space. Each pad is a section: the space's name, its file name, and the number of its open and done to-dos, then its lines with their line numbers. Open to-dos are drawn in the theme's yellow and done ones are muted, and the header counts the pads and the to-dos. Typing filters the lines, and a pad whose name matches shows all of its lines. **alt-t**, or the **Todos** button, leaves only the to-do lines. **↑** and **↓** move the selection; **⏎**, or a click, opens that pad in the tab's Neovim at that line, showing Neovim alone as the picker does. **Esc** closes the dialog.

The dialog reads the files on disk and writes nothing. A pad is edited in Neovim, and one opened this way is a plain buffer like the one **alt-m** opens, without the mark and the autosave that the plugin's scratch API adds. A pad whose space is gone is still listed, marked **no space**, and one that cannot be read is marked **unreadable**.

## Send text to an agent

The Lua side offers the two pieces a keymap needs and decides nothing else: the agents this nvim could send to, and sending text to one of them.

```lua
local hn = require("tmr-nvim")

-- The agents, in herdr's order; nil and an error when herdr cannot be reached.
-- Each: { address, kind, status, cwd, title, where, same_tab, same_space }.
local list, err = hn.agents()                    -- every agent
local inTab = hn.agents({ same_tab = true })      -- only this nvim's tab
local inSpace = hn.agents({ same_space = true })  -- only this nvim's space
local working = hn.agents(function(a) return a.status == "working" end)

-- `text` to one agent (a record from agents(), or its address). opts.submit
-- types it and presses Enter; without it the text is only pasted at the
-- agent's prompt. Returns true when the delivery started, or false and an
-- error; opts.on_done(ok, err) is called when it has finished. Without
-- on_done a failure is reported with vim.notify.
hn.send(list[1], text, { submit = true, on_done = function(ok, err) end })
```

Which agent and which text are yours: ask for the tab's agents and fall back to all of them when there are none, take the first, or show a picker. A nvim that is in no Herdr terminal gets every agent, with `same_tab` and `same_space` false.

## The Files panel

`Install-Files.ps1` puts `tmr-nvim`'s file tree in the layout's Files slot and points the pane header at `tmr-nvim-header`, which is the layout's own header plus a **Preview** / **Source** button on the tab's Neovim pane.

```powershell
.\Install-Files.ps1
```

The tree is rooted at the tab's folder and follows the file Neovim shows. Opening a file shows it in the tab's Neovim, which takes the keyboard. It has LazyVim's explorer keys, and `?` lists them all. File operations go through the tab's Neovim, so a rename takes the open buffer with it and a delete closes it; anything outside the tab's folder asks first. **Preview** renders Markdown, images and SVGs in Neovim's place, and **Source** brings Neovim back.

The script checks the mod, backs the layout up, and writes the layout file it points at when the layout is a link into a dotfiles checkout. It replaces an earlier `tmr-files` copy of Herdr's Files mod in that slot and removes herdr-nvim's floating block when it finds one. Run it with `-KeepPaneHeader` to leave the pane header alone.

## Requirements

- Herdr Desktop with the Desktop mod API. Verified on version 0.1.21 for Windows.
- A local Windows Herdr space inside a TMR workspace. A space in a Git repository or in a plain folder works too, without the features that need a manifest or Git.
- `git` on the path visible to Herdr for Git checkouts. Branch switching uses `git switch`. Install `svn` as well for SVN checkouts.
- Neovim 0.10 or newer on the path visible to Herdr for the optional `tmr-nvim` mod. The mod installs nothing: without Neovim it says what to install and where to set `nvim`.

## Install

Run in PowerShell from a clone of this repository:

```powershell
$herdrHome = if ($env:HERDR_APP_HOME) {
    $env:HERDR_APP_HOME
} else {
    Join-Path $env:USERPROFILE '.config\herdr-app'
}
foreach ($mod in 'tmr', 'tmr-nvim', 'tmr-nvim-header') {
    $destination = Join-Path $herdrHome "mods\$mod"
    New-Item -ItemType Directory -Path $destination -Force | Out-Null
    Copy-Item -Path ".\mods\$mod\*" -Destination $destination -Recurse -Force
}
```

`tmr-nvim` is optional; without it **Open file** shows TMR's own viewer. Open a Herdr space in the workspace. Press **Ctrl+Shift+P**, search for **TMR**, and select it. Use the same copy command to update the mods after pulling.

### Add TMR to the top-right toolbar

Click **TMR** beside **Files** and **Changes** to open or close the right panel without switching tabs. The panel follows the active space and opens on **All changes**. Click a file to see its diff on the right of the full-height file list, and drag the divider between them to change how much each gets. Use **Expand** for a larger preview. A narrow panel opens the larger preview directly. Use **Repositories** to select an individual checkout and access **Branches…** and **Update**.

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

This mod is distributed under the [MIT License](LICENSE). The bundled YAML parser, [js-yaml](https://github.com/nodeca/js-yaml) 5.6.0, uses the [MIT License](mods/tmr/vendor/yaml.js-LICENSE), and is bundled again in `mods/tmr-nvim/vendor` under the same license because a mod cannot import another mod's files. The bundled XML parser, [@rgrove/parse-xml](https://github.com/rgrove/parse-xml) 5.2.0, uses the [ISC License](mods/tmr/vendor/xml.js-LICENSE). `mods/tmr-nvim` is ported from [herdr-nvim](https://github.com/ChmaraX/herdr-nvim) by Adam Chmara, which uses the [MIT License](mods/tmr-nvim/LICENSE-herdr-nvim).
