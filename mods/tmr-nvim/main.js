// tmr-nvim: TMR's optional Neovim extension.
//
// TMR opens this mod as a one-pixel popup carrying a request
// (`openOverlay({ mod: "tmr-nvim", props: { request } })`); the mod does the work and closes itself.
// It owns the tab's Neovim pane: one nvim per tab, started beside the tab's panes and labelled
// `tmr-nvim.tab` / `tmr-nvim.addr`, so every copy of TMR can see it in `terminals()` and make room
// for it.
//
// Requests:
//   { action: "open", tab, path, line?, column? }  open a file in the tab's nvim, starting it if needed
//   { action: "close", tab }                       end the tab's nvim
//
// Nothing here depends on herdr-nvim: nvim runs in a Herdr terminal and is driven over its own RPC
// (`--listen` plus `--remote-expr`), so a file opens in the running nvim whatever mode it is in.

import { View, div } from "gpui-kit";
import { checking, closeOverlay, exec, focused, hc, home, notify, panes, props, readTextFile, run, terminals, window } from "herdr";

const TAB_LABEL = "tmr-nvim.tab";
const ADDR_LABEL = "tmr-nvim.addr";
// How long a pane that was just made, or a parked nvim that was just kept, may take to show.
const SHOW_MS = 8000;
// How long a nvim that was just started may take to listen.
const LISTEN_MS = 8000;
// How long a pane may take to be on screen after it gets the keyboard (a pane of another tab
// is not on screen until then, and `pane.resize` fails on a pane that is not).
const SCREEN_MS = 2000;

// Tabs whose nvim is being started right now (module state is shared by every copy of the mod).
const opening = new Set();

function fail(body) {
  notify({ title: "TMR nvim", body, level: "error" });
}

// The settings in ~/.config/tmr-nvim/config.json: `{ "nvim": "C:/path/nvim.exe", "widen": 320 }`.
// `nvim` defaults to the one on PATH; `widen` is how far a new nvim pane's left border moves so
// the editor starts wider than a half split (0 leaves the split as it is).
async function settings() {
  const text = await readTextFile(home() + "/.config/tmr-nvim/config.json").catch(() => null);
  try {
    const config = JSON.parse(text) ?? {};
    return {
      nvim: typeof config.nvim === "string" ? config.nvim : "nvim",
      widen: Number.isFinite(config.widen) ? config.widen : 320
    };
  } catch {
    return { nvim: "nvim", widen: 320 };
  }
}

// The nvim to run, or null when it does not answer.
async function nvimBinary(nvim) {
  for (const candidate of [nvim, "nvim"]) {
    const probe = await exec(candidate, ["--version"]).catch(() => null);
    if (probe?.code === 0) return candidate;
  }
  return null;
}

// Where the tab's nvim listens. A pipe on Windows, a socket in /tmp elsewhere.
function listenAddress(tab) {
  const name = "tmr-nvim-" + tab.replace(/[^A-Za-z0-9_-]/g, "-");
  return window()?.platform === "windows" ? `\\\\.\\pipe\\${name}` : `/tmp/${name}.sock`;
}

// The tab's live nvim terminal, shown in a pane or parked: by its label, or by the address it
// listens on, which finds a nvim again when its label was lost.
function nvimOf(tab) {
  const address = listenAddress(tab);
  return terminals().find(terminal => terminal.state === "live" &&
    (terminal.labels?.[TAB_LABEL] === tab || terminal.argv?.includes(address))) ?? null;
}

function isLive(address) {
  return terminals().some(terminal => terminal.address === address && terminal.state === "live");
}

function paneOf(terminal) {
  return panes().find(pane => pane.terminal === terminal) ?? null;
}

// The pane a new nvim splits from: TMR's own pane in a TMR tab, else the focused pane, else any.
function anchorPane(tab) {
  const own = panes().filter(pane => pane.tab === tab);
  return own.find(pane => pane.mod === "tmr") ?? own.find(pane => pane.focused) ?? own[0] ?? null;
}

// Waits (at most `ms`) until `ready()` holds: the app applies commands a moment after they are sent.
async function until(ready, ms, cx) {
  for (const end = Date.now() + ms; !ready(); ) {
    if (Date.now() > end) return false;
    await cx.sleep(50);
  }
  return true;
}

function vimString(text) {
  return text.replace(/\\/g, "/").replace(/'/g, "''");
}

function cursorExpr(line, column) {
  return `execute('call cursor(${line}, ${Number.isInteger(column) && column > 0 ? column : 1})')`;
}

function openExpr(path, line, column) {
  const expr = `execute('edit ' . fnameescape('${vimString(path)}'))`;
  return Number.isInteger(line) && line > 0 ? expr + " . " + cursorExpr(line, column) : expr;
}

// Runs one expression in the nvim listening at `address`. A nvim that was just started may not
// listen yet, so it is asked again for `retryMs`.
async function send(nvim, address, expr, retryMs, cx) {
  for (const end = Date.now() + retryMs; ; ) {
    const result = await exec(nvim, ["--server", address, "--remote-expr", expr])
      .catch(error => ({ code: -1, stdout: "", stderr: String(error) }));
    if (result.code === 0) return;
    if (Date.now() > end) throw new Error((result.stderr || result.stdout).trim() || "Neovim did not answer.");
    await cx.sleep(150);
  }
}

// Gives the pane the keyboard, and waits until it is on screen.
async function show(pane, cx) {
  run("pane.focus", { pane: pane.pane });
  await until(() => focused()?.pane === pane.pane, SCREEN_MS, cx);
}

// The tab has no nvim: start one beside its panes with the file, label it, widen it.
async function start(nvim, widen, tab, path, line, column, cx) {
  const anchor = anchorPane(tab);
  if (!anchor) return fail("The tab has no pane to open Neovim beside.");
  const address = listenAddress(tab);
  const before = new Set(panes().map(pane => pane.pane));
  run("pane.split", { pane: anchor.pane, direction: "right", argv: [nvim, "--listen", address, path] });
  let made = null;
  // The pane shows first; the terminal list follows it a moment later, so wait for both.
  await until(() => (made = panes().find(pane => pane.tab === tab && !before.has(pane.pane) && pane.terminal) ?? null) && isLive(made.terminal), SHOW_MS, cx);
  if (!made || !isLive(made.terminal)) return fail("Neovim did not start.");
  await hc(["label", made.terminal, `${TAB_LABEL}=${tab}`, `${ADDR_LABEL}=${address}`]);
  await cx.sleep(200);
  if (!isLive(made.terminal)) return fail("Neovim exited as it started.");
  await show(made, cx);
  if (widen > 0) run("pane.resize", { direction: "left", pane: made.pane, px: widen });
  if (Number.isInteger(line) && line > 0) await send(nvim, address, cursorExpr(line, column), LISTEN_MS, cx);
}

// The tab's nvim is running: bring it back into a pane if it was parked, then open the file in it.
async function reuse(nvim, widen, tab, terminal, path, line, column, cx) {
  const address = terminal.labels?.[ADDR_LABEL] ?? listenAddress(tab);
  await hc(["label", terminal.address, `${TAB_LABEL}=${tab}`, `${ADDR_LABEL}=${address}`]);
  let pane = paneOf(terminal.address);
  if (!pane) {
    run("terminal.keep", { terminal: terminal.address, place: "right" });
    await until(() => (pane = paneOf(terminal.address)), SHOW_MS, cx);
    if (!pane) return fail("Neovim is running but could not be shown in this tab.");
    await show(pane, cx);
    if (widen > 0) run("pane.resize", { direction: "left", pane: pane.pane, px: widen });
  } else {
    await show(pane, cx);
  }
  await send(nvim, address, openExpr(path, line, column), 0, cx);
}

function close(tab) {
  const terminal = nvimOf(tab);
  if (!terminal) return;
  const pane = paneOf(terminal.address);
  if (pane) run("pane.close", { pane: pane.pane });
  else run("terminal.kill", { terminal: terminal.address });
}

async function handle(request, cx) {
  const tab = request.tab;
  if (!tab) return fail("Open a tab first.");
  if (request.action === "close") return close(tab);
  if (request.action !== "open") return fail(`Unknown request: ${request.action}`);
  if (!request.path) return fail("The request has no file to open.");
  if (opening.has(tab)) return notify({ title: "TMR nvim", body: "Neovim is still starting in this tab.", level: "warning" });
  const config = await settings();
  const nvim = await nvimBinary(config.nvim);
  if (!nvim) return fail("Neovim was not found. Set \"nvim\" in ~/.config/tmr-nvim/config.json or add it to PATH.");
  const terminal = nvimOf(tab);
  if (terminal) return reuse(nvim, config.widen, tab, terminal, request.path, request.line, request.column, cx);
  opening.add(tab);
  try {
    await start(nvim, config.widen, tab, request.path, request.line, request.column, cx);
  } finally {
    opening.delete(tab);
  }
}

export default class TmrNvim extends View {
  init(_props, cx) {
    const { request, overlay } = props() ?? {};
    if (checking() || !request) return;
    cx.spawn(async cx => {
      try {
        await handle(request, cx);
      } catch (error) {
        fail(error?.message ?? String(error));
      }
      if (overlay) closeOverlay(overlay);
    });
  }

  render() {
    return div();
  }
}

