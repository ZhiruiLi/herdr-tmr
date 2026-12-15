# TMR

Open a TMR tab in Herdr to see the Git and SVN checkouts that make up a workspace. Pick a repository to see its local changes or update it, pick a file to read its diff, or open **Branches…** to switch the selected Git checkout. Use **Current directory** to limit status and batch updates to the space's folder and its descendants.

![TMR](preview.png)

## What you see

- A 43 px header with **TMR**, the full path to the manifest, **All repositories** and **Current directory** buttons, the number of changed repositories out of the visible total, **Refresh**, and the batch update button. Show the active scope with the theme's selected background and accent text. Use a 13 px interface and an 11 px secondary label.
- A scrollable, 226 px repository column in manifest order. Each row shows the repository name and changed-file count, with its manifest-relative path and Git branch or SVN root revision below in 11 px text. Git shows nonzero ahead and behind counts against the locally known upstream. Errors get a red label. Use the theme's selected background for the selected repository.
- A 320 px file column with the selected repository's path, version, and **Update**. Git checkouts also show **Branches…**. Each changed file gets a 26 px row with a compact status code and its relative path. A clean checkout says **No local changes**.
- The rest of the tab shows a scrollable diff in a 12 px monospace font with 21 px rows. Use the theme's green and red for added and removed lines and its accent for hunk headers. The branch picker replaces this area when open. It has a search field and **Close** at the top, a scrollable list of 28 px rows, and the selected target and switch button at the bottom. The current branch is marked **Current**. Other rows are marked **Local** or **Remote-tracking**.
- Use the active Herdr theme's background, foreground, muted text, border, hover and selected colors. Flexible diff and branch panes fill the available width. There are no agent-status indicators.
- During an update, the right pane shows progress and a scrollable report with one row per attempted repository. Each row shows its result and any error details. **Close** returns to the diff after the update finishes.

## How it behaves

- Open **TMR** from the command palette in the desired space. The header shows the manifest that was found. A missing manifest, invalid manifest or failed checkout gets a message. One failed checkout leaves the others usable.
- Default to **All repositories** and remember the selected scope per space. **Current directory** keeps entries rooted at the starting directory or inside it. Rescan after a scope change, retain the selection if it is still visible, and show an empty message if no entries match.
- Start scanning on open. Schedule the next scan 30 seconds after the last one finishes and run it while the tab is selected and the window is focused and visible. **Refresh** starts a scan immediately. On first load pick the first changed repository, or the first repository if all are clean.
- Clicking a repository selects it and clears the previous file selection. Clicking a file opens its diff. Show Git's staged and working-tree diffs separately. Show untracked text as additions and give binary or unreadable files a text fallback. Hover highlights selectable rows and buttons.
- **Branches…** focuses the filter. Match names case-insensitively. Clicking a branch selects the target, then **Switch** applies a local branch or **Track and switch** creates and selects a local branch from an already-fetched remote-tracking branch. The current branch is informational. Close the picker following success. On failure keep it open and show Git's error. Refresh the status after either outcome.
- **Update** processes the selected checkout. The batch button says **Update all** or **Update in scope**. It rereads the manifest, applies the selected scope, and processes the matching entries in manifest order, continuing after failures and skips. Refresh the status when the job finishes. Disable scope changes, updates, switches, and refreshes while a write is in progress.
- Git updates the current branch against its configured upstream and reports divergence, missing upstreams, detached checkouts and overlapping changes. SVN updates the current working copy and reports conflicts for manual resolution.

## Built from

- Create `mods/tmr/mod.json` with `place: "none"`, title `TMR`, and a palette entry that calls `tab.new` with `{ "name": "TMR", "mod": "tmr" }`. A standard Herdr layout can host the pane. The build needs no extra layout, keybindings or custom art.
- Default-export a native GPUI `View` from `main.js`. Use `gpui-kit` and `gpui-base` flex elements, scrollbars, virtual diff rows, and `InputState`/`Input` for the branch filter. Use `theme()` for colors and `settings()` for the preview font.
- Use `props().pane`, `panes()` and `spaces()` to resolve the owning space and tab. Use an explicit `props().cwd` when supplied, then the space's folder, then `focused().cwd` if it belongs to that same space. Use `readTextFile` to search upward for the nearest `tmr.yml` and to preview untracked text.
- Store the scope choice in mod `localStorage` keyed by the Space ID. Filter by equality or a directory component boundary after normalizing Windows separators and case. Use the same filter for scans and update targets, with the full manifest available to the nested checkout safeguards.
- Parse YAML's `projects` list for `name`, `path` and `repoType` (default Git). Resolve paths relative to the manifest, skip an entry pointing to the manifest directory, reject absolute paths, traversal and duplicate checkout paths. Include separately declared project roots and nested checkouts. Bundle YAML and XML parsers that can run without Node, and include their licenses.
- Use Herdr's `exec(program, args, {cwd, timeout})` with executable names and argument arrays. For Git, validate the checkout root with `rev-parse --show-toplevel`, then parse `status --porcelain=v2 --branch --no-renames --untracked-files=all -z` and load file diffs on demand. For SVN, validate the working-copy root and revision with `svn info --xml`, parse `svn status --xml --ignore-externals`, and load `svn diff --internal-diff` for the selected path.
- Enumerate local and remote-tracking refs with `git for-each-ref`, marking the current branch and omitting symbolic aliases. Validate the Git root again before switching. Compare the target tree against the index and reject paths at, under, or above a registered nested checkout. Use `git switch --no-guess --no-overwrite-ignore --no-recurse-submodules`, adding `--track=direct` for the chosen remote ref. Let Git handle dirty worktrees and branches checked out in another worktree.
- For Git updates, fetch the configured upstream ref, resolve its commit, and use `git merge --ff-only --no-autostash --no-overwrite-ignore` with submodule recursion disabled. Reject updates that touch a nested checkout. For SVN, use `svn update --accept postpone --ignore-externals --non-interactive` and reread status to identify conflicts. Skip an SVN entry that contains a nested TMR checkout.
- Use `cx.spawn` for I/O, per-view state for selection and in-flight work, and `cx.timer` with `focused()` and `window()` to gate refreshes. Use `checking()` to keep Herdr's initial render check free of subprocess calls.

## Watch out

- The shipped build targets a local Windows workspace with Git and, for SVN entries, SVN available on Herdr's PATH. Compare normalized Windows paths case-insensitively. Git and SVN can discover an enclosing checkout, so a successful command alone does not prove that a manifest entry is its own repository.
- A Space's folder determines the workspace scope. Do not use the working directory of a terminal from another Space. TMR paths are relative to the manifest, regardless of which repository happens to contain the starting folder.
- Keep scans read-only and bounded to three repositories in parallel. Git's NUL-delimited output and SVN XML preserve spaces and punctuation in paths. Keep staged and unstaged Git diff requests distinct. Ignore SVN externals when reading the working copy.
- Branch discovery uses refs already available locally. Require an explicit switch button. Pass target paths and refs as arguments, keep Git's refusal on conflicts, and leave nested checkouts outside any update from their parent.
- Cap the rendered file list at 1,000 rows and the filtered branch list at 200 rows. Show the corresponding limit message. Truncate diff previews after 400,000 characters. Keep async results tied to the selection that requested them.
- Validate both the initial render and the live window. The Herdr check skips live data, later layouts and pointer interactions.

## Done when

- The mod passes Herdr's check and the **TMR** palette entry opens a tab showing the expected manifest path.
- A disposable fixture shows a clean Git checkout, a changed Git checkout, an independent nested checkout and an SVN working copy, with the outer shell excluded. Changing a file and pressing **Refresh** updates the count and diff.
- Switching to a local branch and tracking an already-fetched remote branch update the selected checkout's branch and refresh the tab.
- A switch blocked by conflicting staged or unstaged changes, an occupied worktree, or a nested checkout shows an error and preserves the existing files.
- **Update** fast-forwards a Git checkout or updates an SVN working copy. **Update all** continues past a failed checkout and reports the results independently.
- With a space at `Shell/Proj`, **Current directory** shows `Shell/Proj` and its nested entries while excluding `Shell/Engine` and `Shell/ProjOther`. **Update in scope** processes only the visible directory scope. Reopening the tab in that space restores its choice.
