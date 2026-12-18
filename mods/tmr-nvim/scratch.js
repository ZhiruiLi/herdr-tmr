// alt-m (`tmr-nvim.scratch`): the space's scratch notes in the tab's Neovim.
// The notes are a Markdown file of their own, beside the mod's settings and
// never in the space's folder, so that they do not land in a project: one file
// per space, named after the space and its id.

import * as fs from "fs/promises";
import { home, notify, panes, run, spaces } from "herdr";
import { openCard } from "./card.js";
import { makeDir } from "./host.js";
import { listenAddress, luaString, open, send, settings, terminalOf, usableNvim } from "./nvim.js";
import { safeName } from "./path.js";

// The folder the files are in.
export const scratchDir = () => `${home()}/.config/tmr-nvim/scratch`;

// The name a space's file gets when it has none yet: the space's name when a
// file name can hold one, then its id, which is what tells the files apart.
function fileName(id, all) {
  const space = all.find((s) => s.id === id);
  const stem = String(space?.name ?? "").trim();
  const base = stem ? safeName(stem).replace(/^-+|-+$/g, "") : "";
  return `${base ? base + "-" : ""}${safeName(id)}.md`;
}

// What a file of the space `id` is called, by its name: `scratchFile` looks
// for one with it, and the notes panel (scratches.js) reads every file's space
// with it.
export const filePattern = (id) => new RegExp(`(?:^|-)${safeName(id)}\\.md$`);

// The file of the space `id`. A space keeps the file it has when it is
// renamed: its id is in the file's name, and a file that already carries it is
// the space's. A name no file name can hold (one in Chinese, say) leaves only
// the id, and two spaces of one name each get their own.
export async function scratchFile(id, all = spaces()) {
  const dir = scratchDir();
  const pattern = filePattern(id);
  const found = (await fs.readdir(dir).catch(() => [])).find((name) => pattern.test(name));
  return found ? `${dir}/${found}` : `${dir}/${fileName(id, all)}`;
}

// What the pane of the tab's nvim is called while it shows a pad of the
// scratch folder: the notes are a buffer among the others, so the pane header
// is what says so.
export const SCRATCH_PANE = "Neovim Scratch";

// The key (alt-m): the space's scratch notes are opened or closed by the
// controller (`toggleScratch`), as a buffer in the tab's nvim.
export async function scratch(at) {
  if (!at?.tab || !at.space) return notify({ title: "tmr-nvim", body: "Open a tab first.", level: "warning" });
  if (!spaces().some((s) => s.id === at.space)) {
    return notify({ title: "tmr-nvim", body: "This space is not known here.", level: "warning" });
  }
  await makeDir(scratchDir());
  const file = await scratchFile(at.space);
  run(`tmr-nvim.scratch-toggle:${at.tab}:${encodeURIComponent(file)}`);
}

// The controller's part of `tmr-nvim.scratch-toggle:<tab>:<path>` (alt-m): the
// tab's nvim, started when the tab has none, opens the notes in the window it
// has when they are not shown, and gives that window back what it showed when
// they are (the Lua side marks the buffer and autosaves it), and its pane
// takes the keyboard. A nvim this press started for the notes ends with them
// when they are closed and it shows nothing else.
export async function toggleScratch(tab, path, cx) {
  if (!tab || !path) return;
  const nvim = await usableNvim(await settings());
  if (nvim.missing) return openCard({ kind: "nvim", ...nvim.missing });
  try {
    const started = !terminalOf(tab);
    const made = await open(tab, { path: null }, cx);
    if (made?.missing) return openCard({ kind: "nvim", ...made.missing });
    const terminal = terminalOf(tab);
    // Closed while it was starting: there is no nvim to open the notes in.
    if (!terminal) return;
    const address = terminal.labels?.["tmr-nvim.addr"] ?? listenAddress(tab);
    // A Vimscript expression: its argument is a string, not a table.
    // Once, and the answer is not read: changing what is shown can lose it,
    // and asking again would toggle twice. The nvim tells the controller what
    // it did, through its request file.
    await send(nvim.bin, address, `v:lua.require('tmr-nvim').scratch_buffer_toggle(${luaString(path)}, ${started ? "v:true" : "v:false"})`, { once: true, cx });
  } catch (error) {
    const why = String(error?.message ?? error);
    // The nvim went while it was asked, or as it answered (it ends with the
    // notes it was started for): the app's list still shows it for a moment.
    // Not an error.
    if (/closed by the peer|connection closed|EOF/i.test(why)) {
      for (let waited = 0; waited < 1500 && terminalOf(tab); waited += 100) await cx.sleep(100);
    }
    if (!terminalOf(tab)) return;
    // A Neovim started before the plugin opened the notes as a buffer has no
    // such function. It is not asked for the old thing, which would close a
    // tab: restarting that Neovim is what brings the new one.
    if (why.includes("scratch_buffer_toggle")) {
      return notify({ title: "tmr-nvim", body: "This Neovim was started before tmr-nvim's last update. Restart it to open the notes as a buffer.", level: "warning" });
    }
    notify({ title: "tmr-nvim", body: why, level: "error" });
  }
}

// The pane of the tab's nvim is named for the notes while it shows a pad
// (`shown`), and takes the name back when it does not. A name that is not ours
// is the person's and is left alone. The controller says which, from what the
// nvim's state file says it shows (sync.js `namePane`); this is the side that
// can name a pane.
export function nameScratchPane(tab, shown) {
  const terminal = terminalOf(tab);
  const pane = terminal && panes().find((p) => p.terminal === terminal.address);
  if (!pane || (shown ? pane.name === SCRATCH_PANE : pane.name !== SCRATCH_PANE)) return;
  run("pane.rename", { pane: pane.pane, name: shown ? SCRATCH_PANE : "" });
}
