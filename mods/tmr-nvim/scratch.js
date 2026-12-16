// alt-m (`tmr-nvim.scratch`): the space's scratch notes in the tab's Neovim.
// The notes are a Markdown file of their own, beside the mod's settings and
// never in the space's folder, so that they do not land in a project: one file
// per space, named after it.

import { home, notify, run, spaces } from "herdr";
import { makeDir } from "./host.js";
import { safeName } from "./path.js";

// The folder the files are in.
export const scratchDir = () => `${home()}/.config/tmr-nvim/scratch`;

// The file of the space `id`: its name, or its id when it has no name a file
// name can hold; two spaces of one name each get the id added.
export function scratchFile(id, all = spaces()) {
  const space = all.find((s) => s.id === id);
  const name = String(space?.name ?? "").trim();
  const stem = name ? safeName(name).replace(/^-+|-+$/g, "") : "";
  const twins = name ? all.filter((s) => s.id !== id && String(s.name ?? "").trim() === name) : [];
  const base = stem && !twins.length ? stem : `${stem ? stem + "-" : ""}${safeName(id)}`;
  return `${scratchDir()}/${base}.md`;
}

// Opens the space's scratch file in the tab's nvim; `at` is where the key was
// pressed. The controller opens it, as it does a picked file: nvim alone, the
// Files panel as it is. The file is made when it is first written.
export async function scratch(at) {
  if (!at?.tab || !at.space) return notify({ title: "tmr-nvim", body: "Open a tab first.", level: "warning" });
  if (!spaces().some((s) => s.id === at.space)) {
    return notify({ title: "tmr-nvim", body: "This space is not known here.", level: "warning" });
  }
  const file = scratchFile(at.space);
  await makeDir(scratchDir());
  run(`tmr-nvim.open:${at.tab}:${encodeURIComponent(file)}::`);
}
