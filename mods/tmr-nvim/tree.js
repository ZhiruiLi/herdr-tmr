// The folder data behind the file tree: one folder's entries, and what git
// says about a repo (its marks and its ignored paths). Paths are the mod's
// (path.js).
//
// A mod's own `fs` reads only inside the home folder, so a folder is listed by
// a script (scripts/fs.ps1, scripts/fs.sh): it follows links (a link to a
// folder is a folder, a broken one a file) and knows Windows' Hidden
// attribute. Entries come back unsorted; the order and the cap are here.

import { exec } from "herdr";
import { script } from "./host.js";
import { canonical, child, dirname, key } from "./path.js";

// How many entries one folder lists. The rows are drawn in a virtual list, so
// a big folder costs no more to show; the cap only bounds one listing (and
// keeps every entry of a folder reachable by the tree's reveal).
export const LIMIT = 5000;

// Folders first, then by name, case aside (a tie by case decides last).
function order(a, b) {
  if (a.dir !== b.dir) return a.dir ? -1 : 1;
  const x = a.name.toLowerCase(), y = b.name.toLowerCase();
  if (x !== y) return x < y ? -1 : 1;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

// One folder's entries as the tree shows them: [{name, dir, hidden}], `.git`
// left out, folders first, at most LIMIT. What git ignores is not part of an
// entry: it changes with the repo's status (`isIgnored`).
export async function listFolder(path) {
  const out = await script("list", [path]);
  const entries = (out.entries ?? []).map((e) => ({
    name: String(e.name),
    dir: e.dir === true,
    hidden: e.hidden === true,
  }));
  entries.sort(order);
  return entries.slice(0, LIMIT);
}

// A folder's repo top (null outside one).
const tops = new Map();
// Only a repo found is kept: a folder may become one (`git init`).
export async function topOf(cwd) {
  if (!tops.has(cwd)) {
    const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd }).catch(() => null);
    if (top?.code !== 0) return null;
    tops.set(cwd, canonical(top.stdout.trim()));
  }
  return tops.get(cwd);
}

// What git says about the repo `cwd` is in, in one call:
// - marks: path key (path.js `key`) -> "M" | "A" | "D" | "U" for files git
//   reports as changed;
// - ignored: the keys of the paths git ignores (a folder stands for all in
//   it, as `git status --ignored=traditional` lists it).
// {} and an empty set outside a repo.
export async function gitState(cwd) {
  const top = await topOf(cwd);
  const marks = {}, ignored = new Set();
  if (!top) return { marks, ignored, top };
  // Writes nothing under .git, so the folder watch doesn't fire again.
  const status = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z", "--ignored=traditional", "--no-renames", "--untracked-files=normal"], { cwd }).catch(() => null);
  if (status?.code !== 0) return { marks, ignored, top };
  for (const entry of status.stdout.split("\0").filter(Boolean)) {
    const xy = entry.slice(0, 2);
    // An untracked folder comes once, as `dir/`: its row gets the mark.
    const abs = child(top, entry.slice(3).replace(/\/$/, ""));
    if (xy === "!!") ignored.add(key(abs));
    else marks[key(abs)] = xy === "??" || xy.includes("A") ? "A" : xy.includes("U") ? "U" : xy.includes("D") ? "D" : "M";
  }
  return { marks, ignored, top };
}

// Whether `abs` is ignored: itself, or a folder above it that is (git lists
// an ignored folder alone, not the files in it).
export function isIgnored(ignored, abs) {
  if (!ignored?.size) return false;
  if (ignored.has(key(abs))) return true;
  for (let up = dirname(abs), prev = abs; up !== prev; prev = up, up = dirname(up)) {
    if (ignored.has(key(up))) return true;
  }
  return false;
}

// A row's mark: its own, else "A" inside a new folder (git lists that
// folder alone, not the files in it).
export function markOf(marks, abs) {
  const own = marks[key(abs)];
  if (own) return own;
  for (let dir = abs, up = dirname(abs); up !== dir; dir = up, up = dirname(up)) {
    if (marks[key(up)] === "A") return "A";
  }
  return null;
}
