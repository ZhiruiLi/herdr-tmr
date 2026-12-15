# TMR extensions

TMR is the host mod. An extension is another mod folder in this repository that TMR calls for one job. TMR works without any extension; installing one replaces the built-in fallback for that job.

## Why separate mods

Herdr loads each folder under `mods/` as its own mod, and a mod cannot import another mod's files. The two sides talk through overlay props, terminal labels and Herdr shared state. One repository can ship several mods: `mods/tmr` and `mods/tmr-nvim` are copied side by side, and a person can leave `tmr-nvim` out.

## The contract

TMR discovers an extension by reading `<appHome>/mods/<name>/mod.json`. It calls one with a one-pixel popup that carries a request:

```js
openOverlay({ mod: "tmr-nvim", kind: "popup", at: "pointer", frame: "none", width: 1, height: 1,
  props: { request: { action: "open", tab, path } } });
```

The extension's view handles the request in `init` and closes the overlay when the work is done. It reports failures with `notify`. It keeps no state in the overlay: the overlay is gone when the work is.

State that TMR reads back is published on the terminal instead of in shared keys, so it survives a reload of either mod:

| What | Where |
|---|
| The tab's editor terminal | label `tmr-nvim.tab=<tab id>` |
| The address the editor listens on | label `tmr-nvim.addr=<address>` |

TMR reads `terminals()` and `panes()` for those labels. While the focused tab shows such a pane, the TMR panel narrows to 600 px and sets `shared("tmr.panel.compact")`; it takes the width back when the pane goes. The toolbar mod leaves the panel alone while that key is set.

## tmr-nvim

Opens a TMR file in a Neovim pane of the tab.

- Requests: `{ action: "open", tab, path, line?, column? }` opens a file, starting the tab's Neovim when it has none. `{ action: "close", tab }` ends it.
- The pane: one Neovim per tab, split to the right of TMR's own pane in a TMR tab and of the focused pane otherwise, labelled, focused, and widened by `widen` px.
- The editor: started with `--listen <address>`, a named pipe on Windows and a socket in `/tmp` elsewhere. Files open with `nvim --server <address> --remote-expr "execute('edit ' . fnameescape('…'))"`, so the running Neovim opens them in any mode.
- Finding it again: by the labels, or by the address in its argv when a label was lost. A parked Neovim (no pane) is brought back with `terminal.keep`.
- Settings: `~/.config/tmr-nvim/config.json` with `nvim` (default: `nvim` on PATH) and `widen` (default: `320`, `0` leaves the split alone).

It depends on Neovim only. It does not use herdr-nvim or its launcher.

## tmr-files

Herdr's Files mod, cloned and patched by `Install-Files.ps1`, so that the Files panel opens files through `tmr-nvim`. It is the same caller as TMR: a left click on a file sends the same `open` request with the focused tab and the file's absolute path, and a right click keeps Herdr's read-only preview. It finds the extension the same way, by reading `mods/tmr-nvim/mod.json`, and previews files when the extension is missing. Because it is generated from the shipped mod, the repository holds the patch script and not the copy.

## Without an extension

**Open file** shows TMR's own viewer: a dialog with a read-only code view of the file on disk, with line numbers and syntax colors. It reports binary files and files that are gone. It has no editing and no diff; the diff is already in TMR.

## What is not here

herdr-nvim has a file tree with file operations, a preview pane, a file picker from agent output, a key-help dialog and an nvim-side Lua plugin. TMR already lists files, shows diffs and browses history, so `tmr-nvim` covers opening files in Neovim and the pane Neovim lives in. Copying the rest would mean a second file tree and a second set of nvim commands inside TMR, both of which would drift from herdr-nvim.

## Next

- Send the clicked diff line with an open request so Neovim lands on the changed line.
- A TMR action that closes the tab's Neovim, so the panel can be restored without leaving the pane.
