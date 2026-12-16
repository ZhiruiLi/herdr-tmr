// The tab's Neovim: one per tab, a real nvim in a Herdr terminal pane, driven
// over its own RPC (`--listen` plus `--remote-expr`), with tmr-nvim's Lua side
// (nvim/lua/tmr-nvim) on its runtimepath.
//
// What the mod needs from it:
// - a state file it writes (app.lua `write_state`): the file nvim shows, its
//   folder, the tree key's presses, the last FocusGained;
// - file operations run in nvim (fs.lua `serve`), so buffers and language
//   servers follow;
// - opening a file, and aiming nvim at another folder (aim.lua).
//
// Terminal labels: `tmr-nvim.sidebar` and `tmr-nvim.tab` name the tab (the
// tree and the controller read the first, the TMR host the second),
// `tmr-nvim.addr` where it listens.

import { appHome, exec, focused, hc, home, panes, readTextFile, run, terminals, window } from "herdr";
import * as fs from "fs/promises";
import { makeCache, rootNode } from "./host.js";
import { cacheDir, canonical, safeName, statePath } from "./path.js";

const SIDEBAR = "tmr-nvim.sidebar";
const TAB = "tmr-nvim.tab";
const ADDR = "tmr-nvim.addr";
// How long a pane that was just made, or a parked nvim that was just kept, may take to show.
const SHOW_MS = 8000;
// How long a nvim that was just started may take to listen.
const LISTEN_MS = 8000;
// How long one request to a running nvim may take.
const RPC_MS = 10000;
// How long a pane may take to be on screen after it gets the keyboard.
const SCREEN_MS = 2000;
// The oldest nvim tmr-nvim works with.
const NEED = "0.10";

export { cacheDir, statePath };
export const requestPath = (tab) => `${cacheDir()}/request-${safeName(tab)}.json`;
const nvimDir = () => `${appHome()}/mods/tmr-nvim/nvim`;

// The settings in ~/.config/tmr-nvim/config.json:
//   nvim            the Neovim to run (default: the one on PATH)
//   nvim_env        ["NVIM_APPNAME=myapp"] for a config in ~/.config/myapp
//   tree            "native" (the Files panel's tree) or "nvim" (nvim's own explorer)
//   tree_key        the tree's show/hide key in nvim ("" for none)
//   position        "right" or "bottom": where nvim opens beside the tab
//   swap_direction  "down" or "right": how a Preview / Source swap splits nvim's pane
//   widen           how far a new nvim pane's left border moves (0 leaves the split as it is)
//   max_files       how many rows the picker lists
//   mermaid         the command that draws Mermaid diagrams (default "mmdc")
const DEFAULTS = {
  nvim: "nvim", nvim_env: [], tree: "native", tree_key: "<leader>e",
  position: "right", swap_direction: "down", widen: 320, max_files: 20, mermaid: "mmdc",
};

export async function settings() {
  const text = await readTextFile(`${home()}/.config/tmr-nvim/config.json`).catch(() => null);
  let config = {};
  try { config = JSON.parse(text) ?? {}; } catch {}
  const text_ = (key, fallback) => (typeof config[key] === "string" ? config[key] : fallback);
  const oneOf = (key, choices, fallback) => (choices.includes(config[key]) ? config[key] : fallback);
  const number = (key, fallback) => (Number.isFinite(config[key]) ? config[key] : fallback);
  return {
    nvim: text_("nvim", DEFAULTS.nvim),
    nvim_env: Array.isArray(config.nvim_env) ? config.nvim_env.filter((v) => typeof v === "string") : DEFAULTS.nvim_env,
    tree: oneOf("tree", ["native", "nvim"], DEFAULTS.tree),
    tree_key: typeof config.tree_key === "string" ? config.tree_key : DEFAULTS.tree_key,
    position: oneOf("position", ["right", "bottom", "left", "top"], DEFAULTS.position),
    swap_direction: oneOf("swap_direction", ["down", "right"], DEFAULTS.swap_direction),
    widen: number("widen", DEFAULTS.widen),
    max_files: number("max_files", DEFAULTS.max_files),
    mermaid: text_("mermaid", DEFAULTS.mermaid),
    path: `${home()}/.config/tmr-nvim/config.json`,
  };
}

// The nvim to run and its version ("0.12"), or null when none answers.
export async function nvimBinary(config) {
  // The one the settings name, else the one on PATH. tmr-nvim installs
  // nothing: without a Neovim it says so and leaves installing it to the person.
  for (const candidate of [...new Set([config.nvim, "nvim"])]) {
    const probe = await exec(candidate, ["--version"], { timeout: 8000 }).catch(() => null);
    if (probe?.code !== 0) continue;
    const found = /NVIM v(\d+)\.(\d+)/.exec(probe.stdout ?? "");
    return { bin: candidate, version: found ? `${found[1]}.${found[2]}` : null };
  }
  return null;
}

// The nvim to run, or why there is none: { bin }, or { missing } as the
// "Neovim is needed" card shows it. A probe starts a process that costs more
// than everything else an open does, so a usable nvim is remembered for a
// while. A missing one is looked for again each time, so that one just
// installed is found.
const PROBE_MS = 5 * 60 * 1000;
let probed = null; // { at, key, bin }

export async function usableNvim(config) {
  if (probed && probed.key === config.nvim && Date.now() - probed.at < PROBE_MS) return { bin: probed.bin };
  const found = await nvimBinary(config);
  if (!found) return { missing: { bin: config.nvim, need: NEED, found: null } };
  if (found.version && found.version < NEED) return { missing: { bin: found.bin, need: NEED, found: found.version } };
  probed = { at: Date.now(), key: config.nvim, bin: found.bin };
  return { bin: found.bin };
}

// Why there is no usable nvim, as the "Neovim is needed" card shows it, or null.
export async function nvimMissing(config) {
  return (await usableNvim(config)).missing ?? null;
}

// Where the tab's nvim listens. A pipe on Windows, a socket in /tmp elsewhere.
export function listenAddress(tab) {
  const name = "tmr-nvim-" + String(tab).replace(/[^A-Za-z0-9_-]/g, "-");
  return window()?.platform === "windows" ? `\\\\.\\pipe\\${name}` : `/tmp/${name}.sock`;
}

// The tab's live nvim terminal, shown in a pane or parked: by its labels, or
// by the address it listens on, which finds a nvim again when a label was lost.
export function terminalOf(tab) {
  const address = listenAddress(tab);
  return terminals().find((t) => t.state === "live" &&
    (t.labels?.[SIDEBAR] === tab || t.labels?.[TAB] === tab || t.argv?.includes(address))) ?? null;
}

export function isLive(address) {
  return terminals().some((t) => t.address === address && t.state === "live");
}

function paneOf(address) {
  return panes().find((p) => p.terminal === address) ?? null;
}

// Waits (at most `ms`) until `ready()` holds: the app applies commands a moment after they are sent.
export async function until(ready, ms, cx) {
  for (const end = Date.now() + ms; !ready(); ) {
    if (Date.now() > end) return false;
    await sleep(cx, 50);
  }
  return true;
}

// A wait: the caller's context when it has one (a mod's `cx.sleep`), else the
// runtime's own timer (a link handler has no context).
function sleep(cx, ms) {
  if (cx?.sleep) return cx.sleep(ms);
  return new Promise((resolve) => {
    if (typeof setTimeout === "function") setTimeout(resolve, ms);
    else resolve();
  });
}

// A string as Lua reads it in a one-line expression.
export function luaString(text) {
  return `'${String(text).replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

// A path as Vim's own expression language reads it inside single quotes.
function vimString(text) {
  return String(text).replace(/\\/g, "/").replace(/'/g, "''");
}

function cursorExpr(line, column) {
  return `execute('call cursor(${line}, ${Number.isInteger(column) && column > 0 ? column : 1})')`;
}

function openExpr(path, line, column) {
  const expr = `execute('edit ' . fnameescape('${vimString(path)}'))`;
  return Number.isInteger(line) && line > 0 ? expr + " . " + cursorExpr(line, column) : expr;
}

// Whether an RPC address has a server: a named pipe or a socket file that
// exists. A client that finds none draws a terminal's control codes into its
// output instead of answering, so no client is started against an address
// that is not there.
async function listening(address) {
  return fs.stat(address).then(() => true, () => false);
}

// What a failed command printed, as something to show: control codes out,
// runs of space together, a length kept.
function readable(text) {
  const clean = String(text ?? "").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, " ").replace(/\s+/g, " ").trim();
  return clean.length > 300 ? clean.slice(0, 300) + "…" : clean;
}

// Runs one expression in the nvim listening at `address`. A nvim that was just
// started may not listen yet, so it is asked again for `retryMs`. A nvim that
// is only waiting for input (a half-typed command, a prompt) is sent
// <C-\><C-n> once and asked again. An address nothing listens at fails at
// once, with a plain message.
export async function send(nvim, address, expr, { retryMs = 0, cx } = {}) {
  const attempt = async () => {
    if (!(await listening(address))) return { code: -1, stdout: "", stderr: "Neovim is not listening any more." };
    return exec(nvim, ["--server", address, "--remote-expr", expr], { timeout: RPC_MS })
      .catch((error) => ({ code: -1, stdout: "", stderr: String(error) }));
  };
  const end = Date.now() + retryMs;
  let woken = false;
  for (;;) {
    const r = await attempt();
    if (r.code === 0) return r;
    const why = readable(r.stderr || r.stdout) || "Neovim did not answer.";
    // A running nvim that does not answer may only be waiting for input.
    if (retryMs === 0 && !woken && (await listening(address))) {
      woken = true;
      await exec(nvim, ["--server", address, "--remote-send", "<C-\\><C-n>"], { timeout: 3000 }).catch(() => null);
      continue;
    }
    if (Date.now() >= end) throw new Error(why);
    await sleep(cx, 150);
  }
}

// Gives the pane the keyboard, and waits until it is on screen.
async function show(pane, cx) {
  run("pane.focus", { pane: pane.pane });
  await until(() => focused()?.pane === pane.pane, SCREEN_MS, cx);
}

// The pane a new nvim splits from: the tab's root node, so that nvim runs
// beside every pane of the tab, full height; else the focused pane, else any.
export async function anchorPane(tab) {
  const own = panes().filter((p) => p.tab === tab);
  // A tab with one pane: splitting from it is the same as splitting from the
  // tab's root, and costs no read of the core's layout document.
  if (own.length === 1) return own[0].pane;
  const root = await rootNode(tab);
  if (root) return root;
  return (own.find((p) => p.focused) ?? own[0])?.pane ?? null;
}

function beside(config) {
  return config.position === "bottom" || config.position === "top" ? "down" : "right";
}

export function across(config) {
  return config.swap_direction === "right" ? "right" : "down";
}

// What every nvim the mod starts is given before its own arguments: the
// settings' environment, and tmr-nvim's Lua on its runtimepath.
function withLua(config, argv) {
  const env = config.nvim_env.filter((v) => v.includes("="));
  if (env.length) {
    argv.push("--cmd", `lua ${env.map((v) => `vim.env[${luaString(v.slice(0, v.indexOf("=")))}] = ${luaString(v.slice(v.indexOf("=") + 1))}`).join(" ")}`);
  }
  argv.push("--cmd", `lua vim.opt.runtimepath:append(${luaString(nvimDir())})`);
  return argv;
}

// The argv of a new nvim: its own address, tmr-nvim's Lua, the folder it
// opens in, the file it opens.
function argvOf(config, tab, address, folder, path) {
  const argv = withLua(config, [config.nvim, "--listen", address]);
  argv.push("--cmd", `lua require('tmr-nvim').start(${luaString(tab)}, ${luaString(cacheDir())})`);
  // `tree = "nvim"`: nvim's own explorer opens with the window.
  if (config.tree === "nvim") argv.push("--cmd", "lua require('tmr-nvim.app').explore_on_ui()");
  if (folder) argv.push("--cmd", `lua vim.fn.chdir(${luaString(folder)})`);
  if (path) argv.push(path);
  return argv;
}

// The argv of a Neovim of the mod's own that is not the tab's editor (the
// compose buffer): the settings' environment, tmr-nvim's Lua, the Lua
// `start` that sets it up, and the file it opens.
export function ownArgv(config, start, path) {
  return [...withLua(config, [config.nvim]), "--cmd", `lua ${start}`, path];
}

// The tab has no nvim: start one beside its panes, label it, widen it.
async function start(tab, { folder, path, line, column, focus = true, cx, config, nvim }) {
  const anchor = await anchorPane(tab);
  if (!anchor) throw new Error("The tab has no pane to open Neovim beside.");
  await makeCache();
  const address = listenAddress(tab);
  const before = new Set(panes().map((p) => p.pane));
  run("pane.split", { pane: anchor, direction: beside(config), argv: argvOf(config, tab, address, folder, path) });
  let made = null;
  // The pane shows first; the terminal list follows it a moment later, so wait for both.
  await until(() => (made = panes().find((p) => p.tab === tab && !before.has(p.pane) && p.terminal) ?? null) && isLive(made.terminal), SHOW_MS, cx);
  if (!made || !isLive(made.terminal)) throw new Error("Neovim did not start.");
  await hc(["label", made.terminal, `${SIDEBAR}=${tab}`, `${TAB}=${tab}`, `${ADDR}=${address}`]);
  await sleep(cx, 200);
  if (!isLive(made.terminal)) throw new Error("Neovim exited as it started.");
  if (focus) await show(made, cx);
  if (config.widen > 0) run("pane.resize", { direction: "left", pane: made.pane, px: config.widen });
  if (path && Number.isInteger(line) && line > 0) {
    await send(nvim, address, cursorExpr(line, column), { retryMs: LISTEN_MS, cx });
  }
  return { terminal: made.terminal, pane: made.pane };
}

// The tab's nvim is running: bring it back into a pane if it was parked, then
// open the file in it.
async function reuse(tab, terminal, { path, line, column, focus = true, cx, config, nvim }) {
  const address = terminal.labels?.[ADDR] ?? listenAddress(tab);
  await hc(["label", terminal.address, `${SIDEBAR}=${tab}`, `${TAB}=${tab}`, `${ADDR}=${address}`]);
  let pane = paneOf(terminal.address);
  if (!pane) {
    run("terminal.keep", { terminal: terminal.address, place: beside(config) });
    await until(() => (pane = paneOf(terminal.address)), SHOW_MS, cx);
    if (!pane) throw new Error("Neovim is running but could not be shown in this tab.");
    if (focus) await show(pane, cx);
    if (config.widen > 0) run("pane.resize", { direction: "left", pane: pane.pane, px: config.widen });
  } else {
    if (focus) await show(pane, cx);
  }
  if (path) await send(nvim, address, openExpr(path, line, column), { cx });
  return { terminal: terminal.address, pane: pane.pane };
}

// Where the person is in `tab`: the focused pane's folder, else the first
// pane's. Null without a pane that has one.
export function tabCwd(tab) {
  const own = panes().filter((p) => p.tab === tab && p.cwd);
  return (own.find((p) => p.focused) ?? own[0])?.cwd ?? null;
}

// The folder a tab's nvim opens in from `cwd`: its repo's top, else `cwd`
// itself. The repo, not the folder: a shell that did `cd src` would otherwise
// root the tab's nvim, which lives as long as the tab, in `src`.
const folders = new Map();
export async function folderOf(cwd) {
  if (!cwd) return null;
  if (!folders.has(cwd)) {
    const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, timeout: 8000 }).catch(() => null);
    folders.set(cwd, top?.code === 0 ? canonical(top.stdout.trim()) : canonical(cwd));
  }
  return folders.get(cwd);
}

// What the tab's nvim last wrote, or {} before it wrote.
export async function readState(tab) {
  const text = await readTextFile(statePath(tab)).catch(() => null);
  try {
    return (text && JSON.parse(text)) || {};
  } catch {
    return {};
  }
}

// The tab's nvim as the tree asks for it: the file it shows, the file it
// rewrites whenever that changes (for the tree to watch), and the tab's
// folder, as real paths. Before the tab's nvim runs: where it will start.
export async function currentState(tab) {
  await makeCache();
  const watch = canonical(statePath(tab));
  const state = await readState(tab);
  const running = Boolean(terminalOf(tab));
  const text = (key) => (running && typeof state[key] === "string" && state[key] ? canonical(state[key]) : null);
  return { file: text("file"), watch, tab_root: text("folder") ?? canonical(await folderOf(tabCwd(tab))) };
}

// Opens `path` (with a line and column) in the tab's nvim, starting it if the
// tab has none. Resolves with {terminal, pane}, or {missing} when there is no
// usable Neovim (the caller offers to install one). `focus: false` leaves the
// keyboard alone, for a caller that closes an overlay first and focuses the
// pane itself (a dialog hands the keyboard back to the pane it was opened
// over when it goes).
export async function open(tab, { path = null, line = null, column = null, focus = true } = {}, cx) {
  const config = await settings();
  const found = await usableNvim(config);
  if (found.missing) return { missing: found.missing };
  const nvim = found.bin;
  const terminal = terminalOf(tab);
  if (terminal) return reuse(tab, terminal, { path, line, column, focus, cx, config, nvim });
  return start(tab, { folder: await folderOf(tabCwd(tab)), path, line, column, focus, cx, config, nvim });
}

// Ends the tab's nvim.
export function close(tab) {
  const terminal = terminalOf(tab);
  if (!terminal) return null;
  const pane = paneOf(terminal.address);
  if (pane) run("pane.close", { pane: pane.pane });
  else run("terminal.kill", { terminal: terminal.address });
  return terminal.address;
}

// Aims the tab's running nvim at `folder` (aim.lua decides whether its cwd
// moves: a folder the person chose with `:cd` stays). Not waited for.
export async function aim(tab, folder, cx) {
  const terminal = terminalOf(tab);
  if (!terminal || !folder) return false;
  const config = await settings();
  const found = await usableNvim(config);
  if (found.missing) return false;
  const address = terminal.labels?.[ADDR] ?? listenAddress(tab);
  await send(found.bin, address, `v:lua.require('tmr-nvim.aim').aim('${vimString(folder)}')`, { cx }).catch(() => null);
  return true;
}

// Runs one file operation in the tab's nvim, which answers through a file
// beside the request (the mod cannot read what `--remote-expr` prints while
// nvim runs in a terminal). Resolves with nvim's JSON answer.
// `opts.start === false`: a request that only asks (the tree's defaults) does
// not start a Neovim for a tab that has none.
export async function fsOp(tab, request, cx, opts = {}) {
  const config = await settings();
  const found = await usableNvim(config);
  if (found.missing) return { missing: found.missing };
  const nvim = found.bin;
  if (!terminalOf(tab)) {
    if (opts.start === false) return null;
    await start(tab, { folder: await folderOf(tabCwd(tab)), cx, config, nvim });
  }
  const terminal = terminalOf(tab);
  if (!terminal) throw new Error("The tab's Neovim is not running.");
  const address = terminal.labels?.[ADDR] ?? listenAddress(tab);
  const dir = `${cacheDir()}/fs`;
  await fs.mkdir(dir, { recursive: true });
  const file = `${dir}/${Date.now()}-${Math.random().toString(36).slice(2)}.json`;
  const out = `${file}.out`;
  const done = () => Promise.all([fs.unlink(file).catch(() => {}), fs.unlink(out).catch(() => {})]);
  await fs.writeFile(file, JSON.stringify(request));
  try {
    try {
      await send(nvim, address, `v:lua.require('tmr-nvim.fs').serve('${vimString(file)}')`, { cx });
    } catch (error) {
      // The nvim went while the request was on its way: the tree goes with it.
      if (!terminalOf(tab)) return null;
      throw error;
    }
    let text = null;
    for (const end = Date.now() + RPC_MS; ; ) {
      text = await readTextFile(out).catch(() => null);
      if (text) break;
      if (Date.now() > end) throw new Error("the tab's nvim did not answer (is it waiting at a prompt?)");
      await sleep(cx, 50);
    }
    return JSON.parse(text);
  } finally {
    await done();
  }
}

// The general case of opening the tab's nvim pane or a preview in its place.
// The controller (sync.js) closes panes itself and takes the fast paths (a
// parked nvim kept beside the tab, a preview swapped into nvim's pane); this
// is what is left: a nvim beside the whole tab, or a preview where neither
// shows.
export async function toggle(tab, state, { preview = null, cx } = {}) {
  if (state === "close") return { closed: close(tab) };
  if (preview) return makePreview(tab, preview, cx);
  const config = await settings();
  const found = await usableNvim(config);
  if (found.missing) return { missing: found.missing };
  const nvim = found.bin;
  const terminal = terminalOf(tab);
  if (terminal) return reuse(tab, terminal, { cx, config, nvim });
  return start(tab, { folder: await folderOf(tabCwd(tab)), cx, config, nvim });
}

// Shows `file` rendered (the mod's preview role, props {preview, tab}) where
// the tab's nvim shows: split across nvim's pane or across a preview already
// there, so the new pane takes the exact slot, then the old one closes. nvim
// keeps running behind it. With neither on screen: beside the whole tab.
export async function makePreview(tab, file, cx) {
  if (!file) throw new Error("No file to preview.");
  const config = await settings();
  const nvimTerminal = terminalOf(tab);
  const nvimPane = nvimTerminal ? paneOf(nvimTerminal.address) : null;
  const old = panes().find((p) => p.tab === tab && p.terminal === null && p.mod === "tmr-nvim")?.pane ?? null;
  const anchor = nvimPane?.pane ?? old ?? (await anchorPane(tab));
  if (!anchor) throw new Error("The tab has no pane to show the preview beside.");
  const before = new Set(panes().map((p) => p.pane));
  run("pane.split", {
    pane: anchor,
    direction: nvimPane || old ? across(config) : beside(config),
    mod: "tmr-nvim",
    props: { preview: file, tab },
  });
  await until(() => panes().some((p) => p.tab === tab && p.mod === "tmr-nvim" && !before.has(p.pane)), 2000, cx);
  if (nvimPane) run("terminal.park", { terminal: nvimTerminal.address });
  else if (old) run("pane.close", { pane: old });
  return { preview: true, closed: nvimPane ? nvimTerminal.address : null, closed_preview: old };
}
