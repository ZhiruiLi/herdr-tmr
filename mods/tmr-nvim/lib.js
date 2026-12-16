// tmr-nvim's mod helpers: the app's folder watch, where a key was pressed,
// and `nvim(command, args, tab)`: the one way the mod asks for the tab's
// Neovim (nvim.js). Every command answers with JSON text, which is what the
// callers parse.

import { focused, notify, watchFolder } from "herdr";
import { openCard } from "./card.js";
import {
  aim, currentState, folderOf, fsOp, makePreview, open, tabCwd, toggle,
} from "./nvim.js";
import { canonical } from "./path.js";

// The app's folder watch: the paths that changed in `dir`, canonical.
export async function changesIn(dir) {
  return (await watchFolder(dir)).map(canonical);
}

// Where a key was pressed: the space, tab, terminal, pane and folder. Capture
// it before any await: the person may switch tabs meanwhile.
export function place(f = focused()) {
  if (!f?.space || !f?.tab) return null;
  return { space: f.space, tab: f.tab, terminal: f.terminal ?? null, pane: f.pane ?? null, cwd: f.cwd ?? null };
}

export function context() {
  const p = place();
  return p && JSON.stringify(p);
}

function flag(args, name) {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] ?? null : null;
}

// One command of the tab's nvim, as the object its JSON answer names.
async function run(command, args, tab, cx) {
  switch (command) {
    // `toggle --state open|close [--preview <file>]`: the tab's nvim pane, or
    // a preview in its place.
    case "toggle":
      return toggle(tab, flag(args, "--state") ?? "open", { preview: flag(args, "--preview"), cx });
    // `open [--no-focus] <file>`: a file in the tab's nvim, starting it if the
    // tab has none.
    case "open":
      return open(tab, { path: args.filter((a) => !a.startsWith("--")).at(-1) ?? null }, cx);
    // `app-preview --file <file>`: the file rendered in the tab's nvim's place.
    case "app-preview":
      return makePreview(tab, flag(args, "--file"), cx);
    // `app-current`: what the tab's nvim shows, the file it rewrites, the
    // tab's folder.
    case "app-current":
      return currentState(tab);
    // `aim`: the running nvim aimed at where the person is now.
    case "aim":
      await aim(tab, await folderOf(tabCwd(tab)), cx);
      return {};
    // `fs '<request JSON>'`: one file operation in the tab's nvim.
    case "fs":
      return fsOp(tab, JSON.parse(args[0] ?? "{}"), cx);
    default:
      throw new Error(`unknown command: ${command}`);
  }
}

// Runs `nvim <command> [args]` for the focused tab unless `tab` is given;
// resolves with its JSON answer, or null after a toast saying what went
// wrong. No Neovim to start the tab's nvim with: the card that offers to
// install it instead, unless `quiet`. `opts.cx` is the caller's context (the
// waits need one).
export async function nvim(command, args = [], tab = null, opts = {}) {
  const at = tab ?? place();
  if (!at?.tab) {
    notify({ title: "tmr-nvim", body: "Open a tab first.", level: "warning" });
    return null;
  }
  try {
    const out = await run(command, args, at.tab, opts.cx);
    if (out?.missing) {
      if (!opts.quiet) openCard({ kind: "nvim", ...out.missing });
      return null;
    }
    return out === null ? null : JSON.stringify(out);
  } catch (e) {
    notify({ title: `tmr-nvim ${command} failed`, body: String(e?.message ?? e).slice(-400), level: "error" });
    return null;
  }
}
