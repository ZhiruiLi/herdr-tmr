// The tree's client for the tab's nvim (nvim.js): every file operation runs
// in nvim, so buffers and language servers follow; what nvim shows comes from
// the state file it writes; the settings live in ~/.config/tmr-nvim.
// The one place that knows the request shapes (nvim/lua/tmr-nvim/fs.lua,
// `ops`) and where a path may go.

import { exec, focused, notify, setShared, shared, window } from "herdr";
import { openCard } from "./card.js";
import { script } from "./host.js";
import { currentState, fsOp as runFs, settings } from "./nvim.js";
import { join, namesFolder, native, windows } from "./path.js";
import { fuzzy } from "./picker.js";

// The tab the tree works for.
export function tabOf(place) {
  return { space: place.space ?? focused()?.space, tab: place.tab, terminal: null, pane: null };
}

// Every request the tree makes, by op (fs.lua's `ops`).
export const request = {
  defaults: () => ({ op: "defaults" }),
  // A name ending in / (or \ on Windows) is a folder.
  create: (dir, name) => ({ op: "create", path: join(dir, name), folder: namesFolder(name) }),
  rename: (from, to) => ({ op: "rename", path: from, to }),
  copy: (from, to) => ({ op: "copy", path: from, to }),
  move: (paths, dir) => ({ op: "move", paths, dir }),
  copyInto: (paths, dir) => ({ op: "copy_into", paths, dir }),
  delete: (paths) => ({ op: "delete", paths }),
  yank: (paths) => ({ op: "yank", paths }),
  paste: (dir) => ({ op: "paste", dir }),
};

// The request a dialog's typed value makes, from the dialog's action:
// {type: "create", dir} / {type: "rename" | "copy", from, base} take the
// name typed; {type: "request", request} is ready.
export function requestFor(action, value) {
  const v = value.trim();
  if (action.type === "create") return request.create(action.dir, v);
  if (action.type === "rename") return request.rename(action.from, join(action.base, v));
  if (action.type === "copy") return request.copy(action.from, join(action.base, v));
  return action.request;
}

// Every path a request writes to or takes from.
export function pathsOf(r) {
  return [r.path, r.to, r.dir, ...(r.paths ?? [])].filter(Boolean);
}

// Runs one operation in the tab's nvim; resolves with its JSON answer, or
// null (a toast said why, or the "Neovim is needed" card opened). `opts.cx`
// is the caller's context (the waits need one); `opts.quiet` keeps the card
// from opening for a request that only asks.
export async function fsOp(place, request, opts = {}) {
  try {
    const out = await runFs(tabOf(place).tab, { root: place.cwd, ...request }, opts.cx, { start: !opts.quiet });
    if (out?.missing) {
      if (!opts.quiet) openCard({ kind: "nvim", ...out.missing });
      return null;
    }
    return out;
  } catch (e) {
    notify({ title: "tmr-nvim", body: String(e?.message ?? e), level: "error" });
    return null;
  }
}

// The files under `root`, relative to it: what git knows (tracked and
// untracked, `.gitignore` honoured), else a walk of the folder. Kept for a
// moment: typing in the tree's find asks again for every pause.
const WALK_LIMIT = 20000;
let files = null; // {root, at, list}

async function filesUnder(root) {
  if (files && files.root === root && Date.now() - files.at < 5000) return files.list;
  let list = [];
  const inRepo = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: root, timeout: 8000 }).catch(() => null);
  if (inRepo?.code === 0) {
    const r = await exec("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "."], { cwd: root, timeout: 20000 }).catch(() => null);
    if (r?.code === 0) list = r.stdout.split("\0").filter(Boolean);
  } else {
    const out = await script("files", [root, String(WALK_LIMIT)]).catch(() => null);
    list = out?.files ?? [];
  }
  files = { root, at: Date.now(), list };
  return list;
}

// Up to 100 paths under `root`, relative to it, best first.
export async function findFiles(root, query) {
  if (!query) return [];
  const list = await filesUnder(root).catch(() => []);
  return fuzzy(list, query, 100);
}

// The file the tab's nvim shows, the file it rewrites whenever that changes
// (for the tree to watch), and the tab folder's real path (nvim's names for
// files in it). Before the tab's nvim runs: where it will start.
export async function current(place) {
  return currentState(tabOf(place).tab);
}

// The settings the mod uses: {tree, tree_key, across, beside, max_files,
// path} (across: the direction a Preview / Source swap splits in; beside:
// the one nvim opens beside the tab in). `tree` is shared with every copy of
// the mod, so a change applies without reinstalling.
export async function appConfig() {
  const s = await settings();
  if (shared("tmr-nvim.tree") !== s.tree) setShared("tmr-nvim.tree", s.tree);
  return {
    path: s.path,
    tree: s.tree,
    tree_key: s.tree_key,
    across: s.swap_direction === "right" ? "right" : "down",
    beside: s.position === "bottom" || s.position === "top" ? "down" : "right",
    max_files: s.max_files,
    nvim: s.nvim,
  };
}

export async function treeMode() {
  return (await appConfig()).tree;
}

// The system's opener for each platform.
const OPENERS = { windows: "explorer.exe", linux: "xdg-open", macos: "open" };

export async function systemOpen(path) {
  const opener = OPENERS[window()?.platform] ?? OPENERS.macos;
  const r = await exec(opener, [native(path)]).catch((e) => ({ code: -1, stderr: String(e) }));
  // Explorer exits 1 when it did open the file: on Windows only a start
  // that failed is an error.
  if (windows() ? r.code === -1 : r.code !== 0) notify({ title: "Cannot open", body: r.stderr || path, level: "error" });
}
