// tmr-nvim: TMR's optional Neovim extension.
//
// It owns the tab's Neovim pane: one nvim per tab, started beside the tab's panes and labelled
// `tmr-nvim.tab` / `tmr-nvim.addr`, so every copy of TMR can see it in `terminals()` and make room
// for it.
//
// It appears in three places, chosen by props:
// - a one-pixel popup carrying a request (`openOverlay({ mod: "tmr-nvim", props: { request } })`):
//   the mod does the work and closes itself. TMR and tmr-files open files this way.
// - a floating block with `{ role: "control" }`: listens for its key commands.
// - a dialog with `{ pick }`: the file picker.
//
// Requests:
//   { action: "open", tab, path?, line?, column? }  open a file in the tab's nvim, starting it if needed
//   { action: "toggle", tab }                       show the tab's nvim and the Files panel, or park both
//   { action: "close", tab }                        end the tab's nvim
// Key commands (keys.json binds them as `tmr-nvim.<command>`):
//   toggle   the same as the toggle request, for the focused tab
//   pick     a dialog listing the file paths in the tab's terminal output and its Git changes
//   reveal   show the Files panel on the file nvim has open
//
// Nothing here depends on herdr-nvim: nvim runs in a Herdr terminal and is driven over its own RPC
// (`--listen` plus `--remote-expr`), so a file opens in the running nvim whatever mode it is in.

import { View, div } from "gpui-kit";
import { h_flex, v_flex, Input, InputState } from "gpui-base";
import { checking, closeOverlay, exec, focused, hc, home, layout, nextCommand, notify, openOverlay, panes, props, readTextFile, run, setShared, shared, terminals, theme, window } from "herdr";

const TAB_LABEL = "tmr-nvim.tab";
const ADDR_LABEL = "tmr-nvim.addr";
// How long a pane that was just made, or a parked nvim that was just kept, may take to show.
const SHOW_MS = 8000;
// How long a nvim that was just started may take to listen.
const LISTEN_MS = 8000;
// How long a pane may take to be on screen after it gets the keyboard (a pane of another tab
// is not on screen until then, and `pane.resize` fails on a pane that is not).
const SCREEN_MS = 2000;
// How many candidates the picker offers.
const PICK_LIMIT = 300;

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
  run("pane.split", { pane: anchor.pane, direction: "right", argv: path ? [nvim, "--listen", address, path] : [nvim, "--listen", address] });
  let made = null;
  // The pane shows first; the terminal list follows it a moment later, so wait for both.
  await until(() => (made = panes().find(pane => pane.tab === tab && !before.has(pane.pane) && pane.terminal) ?? null) && isLive(made.terminal), SHOW_MS, cx);
  if (!made || !isLive(made.terminal)) return fail("Neovim did not start.");
  await hc(["label", made.terminal, `${TAB_LABEL}=${tab}`, `${ADDR_LABEL}=${address}`]);
  await cx.sleep(200);
  if (!isLive(made.terminal)) return fail("Neovim exited as it started.");
  await show(made, cx);
  if (widen > 0) run("pane.resize", { direction: "left", pane: made.pane, px: widen });
  if (path && Number.isInteger(line) && line > 0) await send(nvim, address, cursorExpr(line, column), LISTEN_MS, cx);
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
  if (path) await send(nvim, address, openExpr(path, line, column), 0, cx);
}

function close(tab) {
  const terminal = nvimOf(tab);
  if (!terminal) return;
  const pane = paneOf(terminal.address);
  if (pane) run("pane.close", { pane: pane.pane });
  else run("terminal.kill", { terminal: terminal.address });
}

// The right panel's Files slot, as `layout()` describes it: { stack, slot, panel, files }, where
// `files` is true while the panel shows Files. Null in a layout without a tmr-files block.
function filesPanel() {
  const path = filesSlot(layout());
  if (!path) return null;
  const at = path.findLastIndex(node => node.type === "stack");
  const stack = path[at], slot = path[path.length - 1];
  const panel = at > 0 ? path[at - 1] : slot;
  const shown = path.slice(0, Math.max(at, 0) + 1).every(node => !node.hidden) && !slot.hidden;
  return { stack: stack?.id ?? null, slot: slot.id, panel: panel.id, files: shown && (!stack || stack.active === slot.id) };
}

function filesSlot(node, trail = []) {
  if (!node) return null;
  const here = [...trail, node];
  if (node.content?.mod === "tmr-files") return here;
  for (const child of node.children ?? []) {
    const found = filesSlot(child, here);
    if (found) return found;
  }
  return null;
}

function showFiles(p) {
  if (p.stack) run("layout.select", { stack: p.stack, child: p.slot });
  run("layout.show", { id: p.panel });
}

// Show the tab's nvim and the Files panel, or park both when the pane is already shown. A parked
// nvim keeps running, so its buffers come back with the next toggle.
async function toggle(tab, cx) {
  const p = filesPanel();
  const terminal = nvimOf(tab);
  if (terminal && paneOf(terminal.address)) {
    run("terminal.park", { terminal: terminal.address });
    if (p?.files) run("layout.hide", { id: p.panel });
    return;
  }
  if (p && !p.files) showFiles(p);
  await handle({ action: "open", tab }, cx);
}

// The file the tab's nvim has open. `--remote-expr` prints nothing when nvim runs in a terminal,
// so nvim writes the path to a file this reads.
async function nvimCurrentFile(nvim, address) {
  const file = `${home()}/.cache/tmr-nvim/current`;
  const expr = `execute('call writefile([expand(''%:p'')], ''${vimString(file)}'', ''p'')')`;
  const result = await exec(nvim, ["--server", address, "--remote-expr", expr]);
  if (result.code !== 0) throw new Error((result.stderr || result.stdout).trim() || "Neovim did not answer.");
  return (await readTextFile(file).catch(() => null))?.trim() ?? "";
}

// The Files panel on the file nvim has open: ask nvim for it and hand it to tmr-files.
async function reveal(tab) {
  const terminal = nvimOf(tab);
  if (!terminal) return fail("This tab has no Neovim. Toggle it first.");
  const config = await settings();
  const nvim = await nvimBinary(config.nvim);
  if (!nvim) return fail("Neovim was not found. Set \"nvim\" in ~/.config/tmr-nvim/config.json or add it to PATH.");
  const address = terminal.labels?.[ADDR_LABEL] ?? listenAddress(tab);
  const path = await nvimCurrentFile(nvim, address);
  if (!path) return fail("Neovim has no file open.");
  const p = filesPanel();
  if (p && !p.files) showFiles(p);
  setShared("tmr-files.reveal", { path, n: (shared("tmr-files.reveal")?.n ?? 0) + 1 });
}

const ANSI = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/g;

function join(dir, name) {
  return dir.replace(/[\\/]+$/, "") + "/" + name.replace(/\\/g, "/");
}

function keyOf(file) {
  return window()?.platform === "windows" ? file.toLowerCase() : file;
}

// The file paths a terminal printed, absolute where they can be resolved against `cwd`.
function pathsIn(text, cwd) {
  const out = [];
  for (const raw of text.replace(ANSI, "").split(/[\s"'`<>(){}\[\],;]+/)) {
    const token = raw.replace(/:\d+(?::\d+)?$/, "").replace(/[.:!?]+$/, "");
    if (!token || token.length > 260 || /^[a-z][a-z0-9+.-]*:\/\//i.test(token)) continue;
    const absolute = /^[A-Za-z]:[\\/]/.test(token) || token.startsWith("/") || token.startsWith("\\\\") || token.startsWith("~");
    if (!absolute && !/[\\/]/.test(token) && !/\.[A-Za-z0-9]{2,10}$/.test(token)) continue;
    if (!absolute && !cwd) continue;
    out.push(absolute ? token.replace(/\\/g, "/") : join(cwd, token));
  }
  return out;
}

async function gitChanges(cwd) {
  const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd }).catch(() => null);
  if (top?.code !== 0) return [];
  const status = await exec("git", ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all"], { cwd }).catch(() => null);
  if (status?.code !== 0) return [];
  const root = top.stdout.trim();
  return status.stdout.split("\0").filter(Boolean).map(entry => join(root, entry.slice(3).replace(/\/$/, "")));
}

// What the picker offers: the paths in the tab's terminal output first, then the Git changes in
// that terminal's folder.
async function candidates(tab) {
  const here = focused();
  const pane = panes().find(p => p.tab === tab && p.terminal && p.focused) ?? panes().find(p => p.tab === tab && p.terminal);
  const terminal = here?.tab === tab && here.terminal ? here.terminal : pane?.terminal;
  const cwd = (here?.tab === tab && here.cwd) || pane?.cwd || null;
  const seen = new Set(), out = [];
  const add = file => {
    const key = keyOf(file);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(file);
    }
  };
  if (terminal) {
    const screen = await hc(["read", terminal]).catch(() => null);
    if (screen?.code === 0) for (const file of pathsIn(screen.stdout, cwd)) add(file);
  }
  if (cwd) for (const file of await gitChanges(cwd)) add(file);
  return out.slice(0, PICK_LIMIT);
}

async function pick(tab) {
  const files = await candidates(tab);
  if (!files.length) return notify({ title: "TMR nvim", body: "No file paths in this tab's terminal output or its Git changes.", level: "warning" });
  openOverlay({ mod: "tmr-nvim", kind: "dialog", width: 680, height: 480, props: { pick: { tab, files } } });
}

async function command(name, cx) {
  const tab = focused()?.tab;
  if (!tab) return fail("Open a tab first.");
  if (name === "toggle") return toggle(tab, cx);
  if (name === "pick") return pick(tab);
  if (name === "reveal") return reveal(tab);
  fail(`Unknown command: ${name}`);
}

async function handle(request, cx) {
  const tab = request.tab;
  if (!tab) return fail("Open a tab first.");
  if (request.action === "close") return close(tab);
  if (request.action === "toggle") return toggle(tab, cx);
  if (request.action !== "open") return fail(`Unknown request: ${request.action}`);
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

// The file picker: filter the candidates, Enter or a click opens the file in the tab's nvim.
class Picker {
  constructor(pick, cx) {
    this.tab = pick.tab;
    this.files = pick.files;
    this.query = "";
    this.input = InputState.new({ placeholder: "Filter files…" });
    this.input.on("change", (_event, cx) => {
      this.query = this.input.value().toLowerCase().trim();
      cx.notify();
    });
    this.input.on("submit", (_event, cx) => this.open(this.shown[0], cx));
    cx.timer.after(30, () => this.input.focus());
  }

  get shown() {
    return this.query ? this.files.filter(file => file.toLowerCase().includes(this.query)) : this.files;
  }

  open(file, cx) {
    if (!file) return;
    closeOverlay(props().overlay);
    cx.spawn(async cx => {
      try {
        await handle({ action: "open", tab: this.tab, path: file }, cx);
      } catch (error) {
        fail(error?.message ?? String(error));
      }
    });
  }

  render() {
    const t = theme();
    const shown = this.shown.slice(0, 200);
    return v_flex().id("tmr-nvim-pick").size_full().min_h(0).bg(t.popover).text_color(t.foreground).text_size(13)
      .child(h_flex().flex_none().px(12).py(8).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().flex_none().font_semibold().child("Open in Neovim"))
        .child(div().flex_1().min_w(0).px(8).py(4).rounded(5).bg(t.background).border_1().border_color(t.input)
          .child(Input.new(this.input)))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(String(this.shown.length))))
      .child(v_flex().flex_1().min_h(0).overflow_y_scrollbar().p(4)
        .children(shown.map(file => h_flex().id("pick/" + file).flex_none().px(8).py(5).rounded(5).items_center()
          .hover(style => style.bg(t.hover)).cursor_pointer()
          .on_click((_event, cx) => this.open(file, cx))
          .child(div().flex_1().min_w(0).truncate().child(file)))))
      .when(!shown.length, el => el.child(div().p(12).text_color(t.muted).child("No file matches.")));
  }
}

export default class TmrNvim extends View {
  init(_props, cx) {
    const { request, overlay, role, pick } = props() ?? {};
    if (checking()) return;
    if (role === "control") {
      cx.spawn(async cx => {
        for (;;) {
          const name = await nextCommand();
          try {
            await command(name, cx);
          } catch (error) {
            fail(error?.message ?? String(error));
          }
        }
      });
      return;
    }
    if (pick) {
      this.picker = new Picker(pick, cx);
      return;
    }
    if (!request) return;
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
    return this.picker ? this.picker.render() : div();
  }
}
