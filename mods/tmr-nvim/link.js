// Ctrl/Cmd-click on a path in a terminal: it opens in that tab's nvim, at the
// line the click names, or at the newest line the terminal's own text names
// for it. A layout takes these clicks by naming this mod in its
// `link_handlers`; every other link passes.

import { hc } from "herdr";
import { openCard } from "./card.js";
import { existing } from "./host.js";
import { open } from "./nvim.js";
import { canonical, join, key } from "./path.js";

const ABSOLUTE = /^(?:[A-Za-z]:[\\/]|\/|\\\\)/;
const ANSI = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/g;

// The newest `path:line` the terminal's text names for `file` (its own
// mentions, newest first: the text is read from its end), or null.
async function mentionedLine(terminal, file, cwd) {
  const screen = await hc(["read", terminal]).catch(() => null);
  if (screen?.code !== 0) return null;
  const want = key(file);
  const lines = screen.stdout.replace(ANSI, "").split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    for (const token of lines[i].split(/[\s"'`<>(){}\[\],;]+/).reverse()) {
      const m = /^(.*):(\d+)(?::\d+)?$/.exec(token);
      if (!m) continue;
      const raw = m[1].replace(/^[.:!?]+|[.:!?]+$/g, "");
      if (!raw) continue;
      const named = ABSOLUTE.test(raw) ? canonical(raw) : canonical(join(cwd ?? "", raw));
      if (key(named) === want) return Number(m[2]);
    }
  }
  return null;
}

export async function handleLink(click) {
  const { link, source } = click ?? {};
  if (link?.kind !== "file" || !link.path || !source?.tab) return "pass";
  const file = ABSOLUTE.test(link.path) ? canonical(link.path) : canonical(join(source.cwd ?? "", link.path));
  const found = await existing([file]);
  if (!found.has(file)) return "pass";
  const line = link.line ?? (source.terminal ? await mentionedLine(source.terminal, file, source.cwd) : null);
  try {
    const made = await open(source.tab, { path: file, line: line ?? null }, null);
    if (made?.missing) openCard({ kind: "nvim", ...made.missing });
  } catch {}
  return "handled";
}
