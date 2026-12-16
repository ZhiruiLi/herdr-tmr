// Compose a message for an agent in a temporary Neovim buffer, the way git
// opens an editor for a commit message: `:wq` sends what you wrote to the
// agent, and quitting with unsaved changes (`:q!`) sends nothing.
//
// The buffer runs in a Neovim of its own, beside the tab, never in the tab's
// editor. Its Lua side (nvim/lua/tmr-nvim/compose.lua) leaves the text in a
// file under the mod's cache when the buffer was written and is unmodified as
// Neovim exits; nothing is left behind when it was not, which is the cancel.
// This side watches for that file, sends what it holds with `hc send`, closes
// the pane and gives the keyboard back to the agent.

import { agents, focused, hc, notify, panes, readTextFile, run, terminals } from "herdr";
import * as fs from "fs/promises";
import { makeCache } from "./host.js";
import { anchorPane, isLive, luaString, ownArgv, settings, until, usableNvim } from "./nvim.js";
import { safeName } from "./path.js";

// How long the pane may take to show its Neovim.
const SHOW_MS = 8000;
// How often the answer is looked for.
const POLL_MS = 150;
// How long a compose buffer may stay open before the mod stops watching it.
const WATCH_MS = 60 * 60 * 1000;
// The label the compose terminal carries, which no other part of the mod reads.
const LABEL = "tmr-nvim.compose";

// The compose buffer open in each tab.
const sessions = new Map();

// The terminals the mod runs itself: the tab's editor and a compose buffer
// are never the one a message goes to.
const OURS = ["tmr-nvim.sidebar", "tmr-nvim.tab", "tmr-nvim.compose"];

// The terminal a message goes to, an agent or any other program: the one whose
// pane the key was pressed in, else the one the focused pane shows, else the
// tab's only agent, else the tab's only terminal. A tab with several of them
// and none focused is ambiguous, and nothing is sent.
function targetOf(at) {
  const live = terminals().filter((t) => t.state === "live" && !OURS.some((label) => t.labels?.[label]));
  const isLive = (address) => Boolean(address) && live.some((t) => t.address === address);
  const here = focused();
  for (const address of [at?.terminal, here?.agent, here?.terminal, here?.shown]) {
    if (isLive(address)) return address;
  }
  const inTab = live.filter((t) => t.labels?.["herdr.tab"] === at?.tab
    || panes().some((p) => p.tab === at?.tab && p.terminal === t.address));
  const agentsInTab = inTab.filter((t) => agents().some((agent) => agent.address === t.address));
  if (agentsInTab.length === 1) return agentsInTab[0].address;
  return inTab.length === 1 ? inTab[0].address : null;
}

// The pane and the Neovim in it: both end, whatever is left of them.
function closePane(session) {
  const pane = panes().find((p) => p.pane === session.pane)?.pane ?? null;
  if (pane) run("pane.close", { pane });
  if (session.terminal && isLive(session.terminal)) run("terminal.kill", { terminal: session.terminal });
}

// The temporary files of a session.
function remove(session) {
  return Promise.all([
    fs.rm(session.file, { force: true }).catch(() => {}),
    fs.rm(session.out, { force: true }).catch(() => {}),
  ]);
}

// The buffer is gone: the text goes to the agent, the pane closes, and the
// agent's pane gets the keyboard back. A cancel is silent.
async function finish(session, text) {
  closePane(session);
  const message = text === null ? "" : text.replace(/\r\n/g, "\n").replace(/\s+$/, "");
  const agentPane = panes().find((p) => p.terminal === session.target)?.pane;
  if (message) {
    // `hc send` pastes the text and presses Enter. It will not answer a dialog
    // (an agent that is blocked), and a send that fails says why: the text
    // then stays in its file, so that nothing written is lost.
    const sent = await hc(["send", session.target, message]);
    if (sent.code === 0) await remove(session);
    else {
      notify({
        title: "tmr-nvim",
        body: "The message was not sent: " + (sent.stderr || sent.stdout).trim() + " It is still in " + session.file,
        level: "error",
      });
    }
  } else {
    await remove(session);
    if (text !== null) notify({ title: "tmr-nvim", body: "Nothing to send.", level: "info" });
  }
  if (agentPane) run("pane.focus", { pane: agentPane });
}

// A Neovim buffer for a message to the agent (alt-i). `at` is where the key
// was pressed, `cx` the controller's context for the waits. It returns once
// the buffer is open; the answer is watched for in a task of its own, so the
// controller keeps taking commands meanwhile.
export async function compose(at, cx) {
  const tab = at?.tab ?? focused()?.tab;
  if (!tab) return notify({ title: "tmr-nvim", body: "Open a tab first.", level: "warning" });
  if (sessions.has(tab)) return notify({ title: "tmr-nvim", body: "A compose buffer is already open in this tab.", level: "warning" });

  const target = targetOf(at);
  if (!target) return notify({ title: "tmr-nvim", body: "Focus the terminal you want to write to.", level: "warning" });

  const config = await settings();
  const nvim = await usableNvim(config);
  if (nvim.missing) {
    const why = nvim.missing.found
      ? `Neovim ${nvim.missing.need} or newer is needed (${nvim.missing.bin} is ${nvim.missing.found}).`
      : `Neovim is needed to compose a message: install it, or set "nvim" in ${config.path}.`;
    return notify({ title: "tmr-nvim", body: why, level: "warning" });
  }

  const anchor = await anchorPane(tab);
  if (!anchor) return notify({ title: "tmr-nvim", body: "The tab has no pane to open the buffer beside.", level: "warning" });

  const dir = await makeCache();
  const stamp = Date.now().toString(36);
  const file = `${dir}/compose-${safeName(tab)}-${stamp}.md`;
  const out = `${file}.out`;
  const before = new Set(panes().map((p) => p.pane));
  const fresh = () => panes().find((p) => p.tab === tab && !before.has(p.pane)) ?? null;
  run("pane.split", {
    pane: anchor,
    direction: "right",
    argv: ownArgv(config, `require('tmr-nvim.compose').start(${luaString(out)})`, file),
  });

  let made = null;
  await until(() => (made = fresh()) && made.terminal && isLive(made.terminal), SHOW_MS, cx);
  if (!made || !isLive(made.terminal)) {
    const stale = fresh();
    if (stale) run("pane.close", { pane: stale.pane });
    return notify({ title: "tmr-nvim", body: "Neovim did not start.", level: "error" });
  }
  await hc(["label", made.terminal, `${LABEL}=${stamp}`]);
  run("pane.focus", { pane: made.pane });
  if (config.widen > 0) run("pane.resize", { direction: "left", pane: made.pane, px: config.widen });

  const session = { tab, target, file, out, pane: made.pane, terminal: made.terminal, started: Date.now() };
  sessions.set(tab, session);
  cx.spawn(async (cx) => {
    let text = null;
    for (;;) {
      await cx.sleep(POLL_MS);
      text = await readTextFile(out).catch(() => null);
      if (text !== null || !isLive(session.terminal) || !panes().some((p) => p.pane === session.pane)) break;
      // A buffer still open after that long is the person's own: leave it be.
      if (Date.now() - session.started > WATCH_MS) {
        sessions.delete(tab);
        return;
      }
    }
    sessions.delete(tab);
    await finish(session, text);
  });
}
