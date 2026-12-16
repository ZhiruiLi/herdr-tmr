// What the mod asks of the machine beside Herdr: its own file system scripts
// (scripts/fs.ps1 on Windows, scripts/fs.sh elsewhere) and herdr-core's layout
// document (`hc connect`), which names each tab's root node.
//
// A mod's own `fs` reads only inside the home folder and writes only under
// the app home, so folders and files elsewhere go through the scripts.

import { appHome, exec } from "herdr";
import * as fs from "fs/promises";
import { windows } from "./path.js";

const SCRIPTS = () => `${appHome()}/mods/tmr-nvim/scripts`;
const CACHE = () => `${appHome()}/mods/tmr-nvim/.cache`;

// `fs.ps1` / `fs.sh` with an op and its arguments; its answer as JSON, or it
// throws with what the script said.
export async function script(op, args = [], opts = {}) {
  const argv = windows()
    ? ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", `${SCRIPTS()}/fs.ps1`, op, ...args]
    : [`${SCRIPTS()}/fs.sh`, op, ...args];
  const r = await exec(windows() ? "powershell" : "bash", argv, opts);
  if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || `${op} failed`);
  try {
    return JSON.parse(r.stdout);
  } catch {
    throw new Error(`${op}: the script answered nothing readable`);
  }
}

// The paths (of `paths`) that exist, in one process.
export async function existing(paths) {
  if (!paths.length) return new Set();
  const out = await script("exists", paths).catch(() => null);
  return new Set((out?.paths ?? []).map((p) => p));
}

// A copy of `file` where the mod may read it (under the app home): its path.
export async function stage(file) {
  const name = `.stage-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const dest = `${CACHE()}/${name}`;
  const out = await script("stage", [file, dest]);
  return out.path ?? dest;
}

// A folder of the mod's own, wherever it is: the mod's fs may refuse one
// outside the app home, and the script makes it then.
export async function makeDir(dir) {
  try {
    await fs.mkdir(dir, { recursive: true });
  } catch {
    await script("mkdir", [dir]).catch(() => {});
  }
  return dir;
}

export async function makeCache() {
  try {
    await fs.mkdir(CACHE(), { recursive: true });
  } catch {
    // The mod's own fs may refuse a folder it did not make; the script does not.
    await script("mkdir", [CACHE()]).catch(() => {});
  }
  return CACHE();
}

// herdr-core's layout document: every space, its tabs and each tab's split
// tree. The mod reads one thing from it: the id of a tab's root node, so that
// `pane.split` on it makes a pane beside the whole tab, full height (the app
// takes any node of a tab there, and the root is not among `panes()`).
// Read through a shell, which is the only way to feed `hc connect` its stdin.
let docAt = 0, docValue = null;

// The document in `stdout`, or null when the reply does not hold one.
function documentIn(stdout) {
  let doc = null;
  for (const line of (stdout ?? "").split("\n")) {
    try {
      const message = JSON.parse(line);
      if (message?.id === 2 && message.result) doc = message.result;
    } catch {}
  }
  return doc;
}

export async function coreDoc() {
  if (docValue && Date.now() - docAt < 1000) return docValue;
  const dir = await makeCache();
  const file = `${dir}/hc-request.json`;
  const request = [
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "hello", params: {} }),
    JSON.stringify({ jsonrpc: "2.0", id: 2, method: "doc.get", params: { name: "herdr-app" } }),
    "",
  ].join("\n");
  await fs.writeFile(file, request);
  // The shells that can feed `hc connect` its stdin, fastest first: `cmd`
  // starts in a fraction of the time PowerShell does. A reply that holds no
  // document falls through to the next one.
  const attempts = windows()
    ? [
        () => exec("cmd", ["/d", "/s", "/c", `hc connect < "${file.replace(/\//g, "\\")}"`], { timeout: 8000 }),
        () => exec("powershell", ["-NoProfile", "-NonInteractive", "-Command", `Get-Content -Raw -LiteralPath '${file.replace(/'/g, "''")}' | hc connect`], { timeout: 8000 }),
      ]
    : [() => exec("bash", ["-c", `hc connect < '${file.replace(/'/g, "'\\''")}'`], { timeout: 8000 })];
  let doc = null;
  for (const attempt of attempts) {
    const r = await attempt().catch(() => ({ code: -1, stdout: "", stderr: "" }));
    doc = documentIn(r.stdout);
    if (doc) break;
  }
  // A document that could not be read stays the last one read, not "no tabs".
  if (doc) {
    docValue = doc;
    docAt = Date.now();
  }
  return docValue;
}

// The id of the root node of `tab`, or null when the document does not say.
export async function rootNode(tab) {
  const doc = await coreDoc();
  for (const space of doc?.value?.spaces ?? []) {
    for (const t of space.tabs ?? []) {
      if (t.id === tab) return t.root?.id ?? null;
    }
  }
  return null;
}
