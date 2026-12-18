# TMR extensions

TMR is the host mod. An extension is another mod folder in this repository that TMR calls for one job. TMR works without any extension; installing one replaces the built-in fallback for that job.

## Why separate mods

Herdr loads each folder under `mods/` as its own mod, and a mod cannot import another mod's files. The two sides talk through overlay props, terminal labels and Herdr shared state. One repository can ship several mods: `mods/tmr`, `mods/tmr-nvim` and `mods/tmr-nvim-header` are copied side by side, and a person can leave the Neovim ones out.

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
| The tab's editor terminal | labels `tmr-nvim.tab=<tab id>` and `tmr-nvim.sidebar=<tab id>` |
| The address the editor listens on | label `tmr-nvim.addr=<address>` |

TMR reads `terminals()` and `panes()` for those labels. While the focused tab shows such a pane, the TMR panel narrows to 600 px and sets `shared("tmr.panel.compact")`; it takes the width back when the pane goes. The toolbar mod leaves the panel alone while that key is set.

## Key commands

An extension that needs key bindings keeps a copy in the layout with `{ role: "control" }` and listens with `nextCommand()`. The installer scripts add that floating block for `tmr-nvim`. `herdr-app do <mod>.<command>` and a keys.json binding reach a loaded copy the same way, which is how Neovim's own keys call in.

## tmr-nvim

The tab's Neovim and the Files panel's file tree. It is a port of [herdr-nvim](https://github.com/ChmaraX/herdr-nvim)'s mod (MIT) without its binary: what the launcher did is done by the mod in JavaScript and by a Lua plugin inside Neovim.

- **Requests** (the popup): `{ action: "open", tab, path, line?, column? }` opens a file, starting the tab's Neovim when it has none. `{ action: "toggle", tab }` does what the Files button does. `{ action: "close", tab }` ends it.
- **Key commands**: `toggle` opens or closes the Files panel and the tab's Neovim together; `pick` opens the file picker on what the agent worked on; `find` opens it on every file of the workspace; `scratch` opens the space's scratch notes in the tab's Neovim, or closes them when they are open; `scratches` opens a dialog with the scratch notes of every space; `reveal` gives the tree the keyboard on Neovim's file; `files` opens or closes the tab's Neovim alone; `swap:<tab>:<file>` shows a preview in Neovim's place; `open:<tab>:<path>:<line>:<column>` (the picker, TMR's Open in nvim and the scratch notes dialog) opens a file in the tab's Neovim alone, leaving the Files panel as it is; `welcome` shows the welcome card again; `compose` opens a Neovim buffer of its own for a message to a terminal of the tab, an agent or any other program, which `:wq` sends and `:q!` cancels. A command that names its tab is the tree's own: `toggle:<tab>` is the tree key, which hides the tree and keeps Neovim.
- **The pane**: one Neovim per tab, beside the whole tab. The mod splits the tab's root node, which it reads from herdr-core's layout document (`hc connect`, `doc.get`), so the editor runs full height next to every pane; without that document it splits the focused pane. The terminal is labelled, focused, and its left border moves `widen` px.
- **The editor**: started with `--listen <address>` (a named pipe on Windows, a socket in `/tmp` elsewhere) and `--cmd "lua require('tmr-nvim').start('<tab>', '<cache>')"`, which puts the mod's `nvim/` folder on `runtimepath` and starts the Lua side. Files open with `nvim --server <address> --remote-expr "execute('edit ' . fnameescape('…'))"`, so the running Neovim opens them in any mode. A parked Neovim (no pane) comes back with `terminal.keep`.
- **File operations** run in the tab's Neovim (`nvim/lua/tmr-nvim/fs.lua`), so buffers, unsaved edits and language servers follow. A terminal Neovim prints nothing for `--remote-expr`, so the mod writes the request to `<appHome>/mods/tmr-nvim/.cache/fs/<id>.json`, Neovim writes `<id>.json.out`, and the mod reads it.
- **The tree** (the Files panel's slot): the tab's folder with Git marks, LazyVim's explorer keys (`j`/`k`/`g`/`G`/`l`/`⏎`/`h`, `/` find, `a` new, `r` rename, `m` move, `c` copy, `d` delete, `y`/`p`, `o` system open, `H` hidden, `I` ignored, `Z` collapse, `u` reload, `?` key list, `.`/`⌫`/`~` root), multi-select with Tab, paths dragged into terminals, a row under the header for a file Neovim shows outside the root, and a confirmation for anything outside the tab's folder.
- **The controller** (a floating block): the panel and the tab's Neovim open and close together, whichever changed last; the tree key hides the tree and keeps Neovim; a preview swapped into Neovim's place is remembered per tab.
- **Preview**: on Neovim's pane header, **Preview** renders Markdown, images and SVGs in Neovim's place; **Source** brings Neovim back. Images are copied into `mods/tmr-nvim/.cache` because a mod's `fs` reads only inside the home folder. Mermaid blocks are drawn by the Mermaid CLI (`mmdc`, or the command `mermaid` names); without it a diagram shows its code and what went wrong.
- **The picker**: the files the focused agent and its sub-agents worked on, from the log the agent keeps (pi, Claude Code, Codex, agents started with `hc run`), then Git changes no log names, then the paths on the agent's screen. Each part is sent as soon as it is read (Git's changes first), so the dialog lists rows before the log has been mined. Typing fuzzy-searches the files in scope: the Git projects of the nearest `tmr.yml` that sit under the tab's folder, without the TMR shell and without SVN projects, else the Git repository the folder is in, else the folder's own files. ⏎ opens the file at the line the agent touched; alt-y copies its path, relative to the folder the agent works in, and closes the dialog. `find` is the same dialog over every file of the workspace. Opening a file from either shows nvim alone: the Files panel is left as it is (`solo` in the controller's rule).
- **The compose buffer** (`compose`): a Neovim of its own beside the tab, on a temporary Markdown file under `.cache`, never the tab's editor. Its Lua (`nvim/lua/tmr-nvim/compose.lua`) leaves the text in a `.out` file beside it when the buffer was written and is unmodified as Neovim exits; the mod sends that text with `hc send` to the terminal the key was pressed in, closes the pane and gives the keyboard back to it. Quitting with unsaved changes leaves nothing behind, which is a cancel.
- **Cards**: the welcome card with the person's own keys, and "Neovim is needed". tmr-nvim installs nothing: the card says what to install and where to set `nvim`.
- **Terminal links**: `link.js` opens a Ctrl/Cmd-clicked path in that tab's Neovim, at the line the click names or the newest line the terminal's text names for it. A layout takes these by naming the mod in `link_handlers`.
- **The Lua side** (`nvim/lua/tmr-nvim`, also loaded in a Neovim the person starts themselves): code annotations (`:Tmr comment|list|send|submit|ref`, with `:Herdr` kept as an alias; `<leader>ac`/`al`/`as`/`aS`/`ai` only after `require("tmr-nvim").setup()`), agent resolution and sending through `hc`, `toggle_tree()` and `reveal_tree()` for the person's own keymaps (the mod maps no key), `agents(filter)` and `send(agent, text, opts)` for a keymap that sends text to an agent, `scratch_file()`, the state file and the file operations.
- **Settings**: `~/.config/tmr-nvim/config.json`, all optional.

```json
{
  "nvim": "nvim",
  "nvim_env": ["NVIM_APPNAME=myapp"],
  "tree": "native",
  "tree_key": "<leader>e",
  "position": "right",
  "swap_direction": "down",
  "widen": 320,
  "max_files": 20,
  "mermaid": "mmdc"
}
```

`tree` is `"native"` (this tree) or `"nvim"` (Neovim's own explorer, no Files button). `position` is where Neovim opens beside the tab, `swap_direction` how a Preview / Source swap splits its pane, `widen` how far a new pane's left border moves, `max_files` how many rows the picker lists.

- **The scratch notes** (`scratch`): one Markdown file per space in `~/.config/tmr-nvim/scratch/`, named after the space and its id, so that a renamed space keeps its file and two spaces of one name do not share one; alt-m toggles it in the tab's Neovim as a buffer in the window Neovim has: the buffer is marked with `SCRATCH_VAR` and autosaved, the tab is not marked, and the pane is named `Neovim Scratch` while its window shows a file of the scratch folder, whichever way that file was opened (the mod reads that from the Neovim's state file); the same key writes the notes and gives that window back the buffer it showed before, and a Neovim that alt-m started for the notes ends with them when it shows nothing else. The folder is beside the mod's settings and never in the space's folder. In Lua: `scratch_file()` is the path (a Lua error outside Herdr), `scratch_open({ how })` opens it (`"tab"`, `"buffer"`, `"split"`, `"vsplit"`, `"float"` or a function) and marks the buffer and tab with `SCRATCH_VAR`, `scratch_toggle({ how })` closes it when it is open, `scratch_buffer_toggle(path, own)` is the buffer toggle alt-m asks for (`own`: the nvim was started for the notes), `scratch_mark()` marks one opened some other way, `is_scratch()`, `is_scratch_tab()`, `scratch_tab()` and `scratch_buffer()` answer what is scratch, and the buffer is autosaved. `how = "tab"` is still a tab of its own called SCRATCH, which the plugin's tabline names and `single` leaves alone the tabs that show something. No option but the tabline that names the tab is set.
- **All the scratch notes** (`scratches`, alt-shift-m): a dialog with every pad, one section each: the space's name, the file name and the counts of its open and done to-dos, then its lines with line numbers. Typing filters, alt-t or the Todos button leaves only the to-do lines, ↑ ↓ move, and ⏎ or a click opens that pad in the tab's Neovim at that line. It reads the files on disk and writes nothing; a pad whose space is gone, or one that cannot be read, is still listed.
- **Its own YAML parser** (`mods/tmr-nvim/vendor`): the same `yaml.js` TMR bundles, with its license, because a mod cannot import another mod's files. It reads `tmr.yml` for the picker.
- **Scripts** (`mods/tmr-nvim/scripts`): `fs.ps1` and `fs.sh` list a folder (links followed, Windows' Hidden attribute known), walk a folder for files, answer which paths exist, and copy a file the mod may not read into the cache. `Install-Panel.ps1` and `Install-Files.ps1` copy them with the mod.

It needs Neovim 0.10 or newer on the path Herdr sees, or a path in `nvim`. It does not use herdr-nvim or its launcher.

## tmr-nvim-header

The layout's pane header with one more button: **Preview** on the tab's Neovim pane while its file is Markdown, an image or an SVG, and **Source** on the preview pane. `Install-Files.ps1` points the layout's pane header at it and copies the header mod it replaces into `pane-base.js`, since a mod cannot import another mod's files. Every other pane's header is unchanged.

## Without an extension

**Open file** shows TMR's own viewer: a dialog with a read-only code view of the file on disk, with line numbers and syntax colors. It reports binary files and files that are gone. It has no editing and no diff; the diff is already in TMR.

## Credits

The tree, the controller, the preview, the cards and dialogs, the picker and the Lua plugin are ported from [herdr-nvim](https://github.com/ChmaraX/herdr-nvim) by Adam Chmara, MIT licensed; the notice is in [mods/tmr-nvim/LICENSE-herdr-nvim](mods/tmr-nvim/LICENSE-herdr-nvim).

## Next

- Send the clicked diff line with an open request so Neovim lands on the changed line.
- A TMR action that closes the tab's Neovim, so the panel can be restored without leaving the pane.
