// The controller that makes the Files panel and the tab's nvim pane one
// feature. It lives in an empty floating block (always on screen, no size),
// so it sees every change: a hidden block's mod is not rendered at all.
//
// With `tree = "native"` (tmr-nvim's config), one rule, applied to whatever
// changed last:
// - the shown tab changed (a tab or space switch, or the first look): the
//   panel follows the tab, open where the tab has its nvim pane, closed where
//   it has none. nvim panes are per tab, the panel is per window.
// - the panel opened or closed on the same tab (Files button, cmd-e): the
//   tab's nvim pane follows the panel. An opening counts even when the
//   look sees it only after a tab switch (the switch itself never opens it). Switching the panel to Changes leaves
//   nvim open (Changes opens files in it).
// - the tab's nvim pane appeared or went (gitview, `:q`, TMR's Open in
//   nvim): the panel follows the pane. Not the picker's `open` (cmd-o,
//   cmd-p): that one opens the pane alone and leaves the panel as it is
//   (`solo`, cleared when the person shows the panel or nvim goes).
// With `tree = "nvim"` the tab bar has no Files button (`filesButton`) and
// the panel never stays: cmd-e opens or closes the tab's nvim alone
// (`tmr-nvim.files`), with nvim's own explorer.
//
// The tree key (`<leader>e` in nvim, the same keys in the tree; both send
// `tmr-nvim.toggle`) is the one exception to "nvim follows the panel": it
// hides the tree and keeps nvim, and the tab remembers it: coming back to
// that tab leaves the tree hidden until the panel is shown there again
// (Files, cmd-e, the tree key, cmd-shift-e) or its nvim closes.
//
// It also takes `tmr-nvim.pick` (cmd-o: a file from the agent's output,
// pick.js), `tmr-nvim.find` (cmd-p: any file of the workspace), `tmr-nvim.scratch`
// (alt-m: the space's scratch notes in nvim; scratch.js), `tmr-nvim.scratches`
// (alt-shift-m: every space's scratch notes in one dialog; scratches.js),
// `tmr-nvim.compose` (alt-i: a message for an agent, written in a
// Neovim buffer of its own; compose.js), `tmr-nvim.reveal` (cmd-shift-e, `<leader>E` in nvim):
// open the pair if needed, then hand the tree the keyboard (`pane.go` right
// from the tab's nvim pane, once the tree has been laid out); and
// `tmr-nvim.toggle` (the tree key in nvim): that, or hide a tree that shows;
// and `tmr-nvim.welcome`: the welcome card again (its keys).
//
// Each action makes the other side agree, so the next look finds nothing to
// do: no loops. While an action runs nothing else is decided, and until the
// app's terminal list shows its result, the result is assumed (the list lags
// the command by a moment).
//
// Panes are made by tmr-nvim (Rust: `toggle`, `app-preview`); the
// controller only closes them, which needs no process. What it knows of each
// tab is one record (`tabState`).

import { focused, layout, nextCommand, notify, panes, readTextFile, run, setShared, shared, spaces, terminals } from "herdr";
import { makeCache } from "./host.js";
import { nvim, place } from "./lib.js";
import { open, readState, requestPath, terminalOf } from "./nvim.js";
import { appConfig, treeMode } from "./ops.js";
import { canonical, inside } from "./path.js";
import { find, pick } from "./pick.js";
import { nameScratchPane, scratch, scratchDir, toggleScratch } from "./scratch.js";
import { scratches } from "./scratches.js";
import { openCard, welcome } from "./card.js";
import { compose } from "./compose.js";
import { wanted } from "./sync-rule.js";
import { ended, filesButton, goToTree, hidePanel, nvimPanes, ownPanes, panelState, parkedNvim, previewPane, showFiles, unhideNvim } from "./panel.js";

// How long a preview that went may wait for nvim in its place.
const GRACE_MS = 1000;

// How long a Preview / Source click waits for another action to finish.
const WAIT_MS = 5000;

// How long our own open, close or panel change is assumed at most before
// the app shows it. The lists lag by a moment, and a pane closed meanwhile
// by something else shows only as ended; without an end its tab would look
// open for good. The tree key's hide is its own for as long.
const EXPECT_MS = 3000;

export class Sync {
  constructor(cx) {
    this.tabs = new Map(); // tab id -> tabState
    // nvim screens already running when this build loaded (an install, an
    // app restart): they may run an older tmr-nvim, so they are closed,
    // not parked, and the next Files makes a new one (`fresh`).
    this.before = new Set(terminals().filter((t) => t.labels?.["tmr-nvim.sidebar"]).map((t) => t.address));
    // The config read again each second (a file read; a process only when
    // it changed): an edit of `tree` turns the Files button off or on within
    // a second. Not after `tmr-nvim.uninstall`, which put it back.
    cx.spawn(async (cx) => {
      for (;;) {
        const mode = await treeMode().catch(() => null);
        if (mode && !this.leaving) filesButton(mode !== "nvim");
        await cx.sleep(1000);
      }
    });
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        // `reveal:<tab>` / `toggle:<tab>` come from that tab's nvim
        // (`app-reveal`): only for the tab on screen (the panel is the
        // window's), never for one the person has left meanwhile. A swap
        // names its tab and may be for any (`open --tab` of an image).
        const [verb, tab] = command.split(":");
        if (tab && verb !== "swap" && verb !== "open" && verb !== "scratch-toggle" && focused()?.tab !== tab) continue;
        if (verb === "pick") pick(place());
        // Any file of the workspace, without the agent's output.
        else if (verb === "find") find(place());
        // The space's scratch notes, in the tab's nvim.
        else if (verb === "scratch") scratch(place());
        // Every space's scratch notes, in one dialog.
        else if (verb === "scratches") scratches(place());
        // `scratch-toggle:<tab>:<path>`: the notes in a tab of their own, called
        // SCRATCH, opened or closed. The tab's nvim opens alone, as for a picked
        // file: the Files panel is left as it is.
        else if (verb === "scratch-toggle") {
          this.tabState(tab).solo = true;
          await toggleScratch(tab, decodeURIComponent(command.split(":").slice(2).join(":")), cx);
        }
        // A message for an agent, written in a Neovim buffer of its own.
        else if (verb === "compose") await compose(place(), cx);
        else if (verb === "swap") await this.startSwap(tab, decodeURIComponent(command.split(":").slice(2).join(":")), cx);
        else if (verb === "reveal") await this.reveal(cx);
        // The key: the Files button (the panel and the tab's nvim together).
        // Named by its tab, as the tree sends it: the tree key.
        else if (verb === "toggle") await (tab ? this.toggleTree(cx) : this.files(cx));
        else if (verb === "files") this.filesNvimOnly(cx);
        // The picker chose a file: `open:<tab>:<path>:<line>`.
        else if (verb === "open") await this.openFile(tab, command.split(":").slice(2), cx);
        else if (verb === "uninstall") { this.leaving = true; filesButton(true); }
        else if (verb === "welcome") await welcome({ again: true });
      }
    });
    // The tabs' nvims ask for the tree through a file each (nvim/lua/tmr-nvim
    // app.lua `reveal` / `toggle`: the tree key and <leader>E). The first
    // look only notes what is there; an answer that grew is acted on, for
    // the tab on screen (the panel is the window's).
    cx.spawn(async (cx) => {
      const seen = new Map(); // tab -> the last n read
      const tabs = () => [...new Set(terminals()
        .filter((t) => t.state === "live" && (t.labels?.["tmr-nvim.sidebar"] || t.labels?.["tmr-nvim.tab"]))
        .map((t) => t.labels?.["tmr-nvim.sidebar"] ?? t.labels?.["tmr-nvim.tab"]))];
      const ask = async (tab) => {
        const text = await readTextFile(requestPath(tab)).catch(() => null);
        let request = null;
        try { request = text && JSON.parse(text); } catch {}
        if (!request || typeof request.n !== "number") return;
        const was = seen.get(tab);
        seen.set(tab, request.n);
        if (was === undefined || request.n <= was || focused()?.tab !== tab) return;
        if (request.verb === "toggle") await this.toggleTree(cx);
        // The scratch notes opened or closed: look at what the nvim shows now.
        else if (request.verb === "scratch-opened" || request.verb === "scratch-gone") await this.namePane(tab);
        else await this.reveal(cx);
      };
      await makeCache();
      for (const tab of tabs()) { await ask(tab); await this.namePane(tab); }
      for (;;) {
        await cx.sleep(700);
        for (const tab of tabs()) { await ask(tab); await this.namePane(tab); }
      }
    });
  }

  // What the controller knows of a tab:
  // - expect: what our own open, close or swap will show, until the app's
  //   lists show it (`nvimOf`);
  // - kept: the tree key hid its tree, nvim kept (a switch back leaves it so);
  // - keepAt: when the tree key's hide was sent (the hide that follows is it);
  // - memory: the preview Files closed, which the next Files opens again.
  tabState(tab) {
    let t = this.tabs.get(tab);
    if (!t) this.tabs.set(tab, (t = { expect: null, kept: false, keepAt: 0, memory: null, solo: false }));
    return t;
  }

  // What our own action will show in `tab` (`toggle`'s or `app-preview`'s
  // answer: opened/closed terminal, preview made/closed).
  expect(tab, made) {
    this.tabState(tab).expect = {
      opened: made.terminal ?? null,
      closed: made.closed ?? null,
      preview: Boolean(made.preview),
      closedPreview: made.closed_preview ?? null,
      since: Date.now(),
    };
  }

  // Whether the tab's nvim pane is open (a preview in its place counts:
  // nvim keeps running behind it). Right after our own action the app's
  // lists may not show it yet: until they show its result (or EXPECT_MS),
  // that result is assumed, whatever tab is looked at meanwhile.
  nvimOf(tab) {
    const seen = nvimPanes(tab), t = this.tabState(tab), e = t.expect, preview = previewPane(tab);
    if (e && Date.now() - e.since > EXPECT_MS) t.expect = null;
    else if (e) {
      if (e.opened && !seen.includes(e.opened) && !ended(e.opened)) return true;
      if (e.preview && (!preview || preview === e.closedPreview)) return true;
      if (e.closed && seen.includes(e.closed)) return seen.length > 1 || Boolean(preview);
      if (e.closedPreview && preview === e.closedPreview) return seen.length > 0;
      t.expect = null;
    }
    return seen.length > 0 || Boolean(preview);
  }

  // Each render: what the tab looks like now, what that change asks for
  // (`wanted`), then make it so.
  look(cx) {
    this.focusTree();
    if (this.busy) return;
    const p = panelState(layout()), f = focused();
    // Nothing with a tab focused (an overlay such as cmd-e's, a dialog): no
    // decision, and the last look stays, so a change made meanwhile (cmd-e's
    // hide) is still read as one when the tab is back.
    if (!p || !f?.tab) return;
    // Our own show or hide, not on screen yet (the app applies it a moment
    // later): nothing to decide until it is, or it's EXPECT_MS old. Read
    // before then, it would look like the person's Files press.
    const to = this.panelWant;
    if (to && p.files !== to.files && Date.now() - to.since <= EXPECT_MS) return;
    this.panelWant = null;
    // `at`: the whole tab context, fixed now; actions on `cur` use it after
    // their awaits, whichever tab is focused by then.
    const cur = {
      tab: f.tab, at: place(f), files: p.files, other: p.other,
      nvim: this.nvimOf(f.tab), preview: Boolean(previewPane(f.tab)),
    };
    const t = this.tabState(f.tab);
    // nvim itself on screen (back by any way, cmd-o, open): no preview for
    // Files to bring back. Not the nvim pane we just closed, which the
    // app's list may still show.
    if (t.memory && nvimPanes(f.tab).some((x) => x !== t.expect?.closed)) t.memory = null;
    const prev = this.prev;
    if (prev && prev.tab !== cur.tab) this.forgetGoneTabs();
    // A preview gone with the tree shown, nvim not there: give nvim GRACE_MS
    // to show in its place (a file opened from the tree swaps it in, and the
    // app's list shows the new pane as nvim a moment after the preview
    // closes). Without the wait the panel hides and comes back: a flicker.
    if (prev?.tab === cur.tab && prev.preview && !cur.nvim && cur.files) {
      if (!this.grace) {
        this.grace = Date.now();
        cx.spawn(async (cx) => {
          await cx.sleep(GRACE_MS + 50);
          cx.notify();
        });
      }
      if (Date.now() - this.grace < GRACE_MS) return;
    }
    this.grace = null;
    this.prev = cur;
    const hidByTreeKey = prev?.tab === cur.tab && prev.files && !cur.files && Date.now() - t.keepAt < EXPECT_MS;
    if (prev?.files && !cur.files) t.keepAt = 0;
    const want = wanted(cur, prev, {
      native: shared("tmr-nvim.tree") !== "nvim",
      local: !spaces().find((s) => s.id === f.space)?.machine,
      kept: t.kept,
      hidByTreeKey,
      solo: t.solo,
    });
    if (want.kept !== undefined) t.kept = want.kept;
    // The person showed the panel, or nvim went: the pane follows the panel again.
    if (want.kept === false || want.panel === "show") t.solo = false;
    // Our own show or hide: nothing for the next look to follow.
    if (want.panel === "show") { this.panelTo(true, () => showFiles(p)); cur.files = true; }
    if (want.panel === "hide") { this.panelTo(false, () => hidePanel(p)); cur.files = false; }
    if (want.nvim) this.act(cur, p, cx);
  }

  // Shows (true) or hides the panel, and remembers that until the layout
  // shows it (`look`).
  panelTo(files, change) {
    this.panelWant = { files, since: Date.now() };
    change();
  }

  // The tree key's hide: the tree goes, nvim stays and gets the keyboard.
  hideTreeKeepNvim(p, tab) {
    this.tabState(tab).keepAt = Date.now();
    this.panelTo(false, () => hidePanel(p));
    const terminal = nvimPanes(tab)[0];
    if (terminal) run("pane.focus", { terminal });
  }

  // Tabs that are gone take their records with them.
  forgetGoneTabs() {
    const known = new Set(spaces().flatMap((s) => s.tabs.map((t) => t.id)));
    for (const tab of this.tabs.keys()) if (!known.has(tab)) this.tabs.delete(tab);
  }

  // `tmr-nvim.swap:<tab>:<file>` (the pane header's Preview, an image
  // opened any way): `file` rendered in the tab's nvim's place, or in the
  // preview's (`app-preview`). `tmr-nvim.swap:<tab>:` (Source): nvim back
  // in the preview's place (`toggle --state open`). Nothing else is decided
  // meanwhile, and the result is assumed until the lists show it, so the
  // moment with neither pane is not read as nvim closing.
  async startSwap(tab, file, cx) {
    // A click while another action runs waits its turn (a moment, usually).
    for (const until = Date.now() + WAIT_MS; this.busy && Date.now() < until; ) await cx.sleep(100);
    if (this.busy) {
      notify({ title: "tmr-nvim", body: "Still busy with the last action; try Preview / Source again.", level: "warning" });
      return;
    }
    // The tab the swap is for (it may not be the one on screen).
    const here = place();
    const at = here?.tab === tab ? here
      : { space: spaces().find((s) => s.tabs.some((t) => t.id === tab))?.id ?? null, tab, terminal: null, pane: null };
    if (!at.space || (!file && !previewPane(tab))) return;
    this.busy = true;
    try {
      if (!file) await this.toggle(at, "open", cx);
      else {
        let made = await this.previewFast(at, file, cx);
        if (!made) {
          const out = await nvim("app-preview", ["--file", file], at, { cx });
          try { made = out && JSON.parse(out); } catch {}
        }
        if (made) this.expect(tab, made);
      }
    } finally {
      this.busy = false;
      cx.notify();
    }
  }

  // The panel opened or closed: open or close the tab's nvim to match.
  act(cur, p, cx) {
    this.busy = true;
    cx.spawn(async (cx) => {
      // Whatever fails, the controller goes on: a stuck `busy` would stop
      // every later look (the Files button would do nothing).
      try {
        const state = cur.files ? "open" : "close";
        if (state === "open" ? !cur.nvim : cur.nvim) await this.toggle(cur.at, state, cx);
        cur.nvim = state === "open";
      } catch (e) {
        notify({ title: "tmr-nvim", body: `Could not open or close the tab's nvim: ${e?.message ?? e}`, level: "error" });
      } finally {
        this.busy = false;
        cx.notify();
      }
    });
  }

  // Opens or closes the nvim of the tab `at` (a `place()`), not whichever
  // tab is focused when the command runs. Closing is done here: the mod
  // knows the panes, so no process runs for it. A preview in nvim's place
  // closes too and is remembered for the tab (`memory`): the next open
  // shows it again (`toggle --preview`).
  async toggle(at, state, cx) {
    const t = this.tabState(at.tab);
    if (state === "close") {
      const terminal = nvimPanes(at.tab)[0] ?? null;
      const pane = terminal && panes().find((p) => p.terminal === terminal)?.pane;
      const preview = previewPane(at.tab);
      if (pane || preview) {
        // What Files closes now is what it opens next: the preview, or nvim.
        t.memory = preview ? (shared("tmr-nvim.previews") ?? {})[at.tab] ?? null : null;
        if (preview) run("pane.close", { pane: preview });
        // nvim's screen is parked, not ended: the next Files shows it again
        // at once (`openFast`).
        if (pane) run(this.fresh(terminal) ? "terminal.park" : "pane.close", this.fresh(terminal) ? { terminal } : { pane });
        this.expect(at.tab, { closed: terminal, closed_preview: preview });
        return { closed: terminal };
      }
    }
    const remembered = state === "open" ? t.memory : null;
    if (remembered) t.memory = null;
    const fast = state === "open" && (await this.openFast(at, remembered, cx));
    if (fast) {
      this.expect(at.tab, fast);
      return fast;
    }
    const out = await nvim("toggle", ["--state", state, ...(remembered ? ["--preview", remembered] : [])], at, { cx });
    if (out === null) return null;
    let made = {};
    try { made = JSON.parse(out || "{}"); } catch {}
    this.expect(at.tab, made);
    // The first nvim pane ever: the welcome, once its pane has the keyboard
    // (`toggle` gave it), so Esc hands it back there.
    if (made.terminal) welcome();
    return made;
  }

  // An nvim screen this build made or showed (not one from before it).
  fresh(terminal) {
    return Boolean(terminal) && !this.before.has(terminal);
  }

  // Waits (at most `ms`) until `ready()` holds: the app applies commands a
  // moment after they are sent.
  async until(ready, ms, cx) {
    for (const end = Date.now() + ms; !ready(); ) {
      if (Date.now() > end) return false;
      await cx.sleep(10);
    }
    return true;
  }

  // `pane` focused (`terminal.keep` puts a terminal beside the focused pane).
  async focusPane(pane, cx) {
    if (focused()?.pane !== pane) run("pane.focus", { pane });
    return this.until(() => focused()?.pane === pane, 500, cx);
  }

  // Files again, with no process to wait for: in a tab with one pane of its
  // own, the parked nvim back beside it (`terminal.keep`, focused), or the
  // preview Files closed, nvim aimed at where the person is as `toggle` does
  // (`tmr-nvim aim`, not waited for); in a preview's place (Source), the
  // parked nvim. Null: tmr-nvim makes the pane (`toggle`): the first time in a
  // tab, in a tab with several panes (`keep` can only go beside one), or
  // after an install or restart (`fresh`).
  async openFast(at, remembered, cx) {
    const own = ownPanes(at.tab), preview = previewPane(at.tab), parked = parkedNvim(at.tab);
    const { across, beside } = await appConfig();
    if (preview) {
      if (!this.fresh(parked) || !(await this.focusPane(preview, cx))) return null;
      run("terminal.keep", { terminal: parked, place: across });
      // Nested in the preview's slot: closing the preview leaves nvim its size.
      await this.until(() => nvimPanes(at.tab).includes(parked), 1000, cx);
      run("pane.close", { pane: preview });
      return { terminal: parked, closed_preview: preview };
    }
    if (own.length !== 1) return null;
    if (remembered) {
      nvim("aim", [], at, { quiet: true, cx });
      run("pane.split", { pane: own[0].pane, direction: beside, mod: "tmr-nvim", props: { preview: remembered, tab: at.tab } });
      return { preview: true };
    }
    if (!this.fresh(parked) || !(await this.focusPane(own[0].pane, cx))) return null;
    nvim("aim", [], at, { quiet: true, cx });
    run("terminal.keep", { terminal: parked, place: beside });
    return { terminal: parked };
  }

  // Preview with no process to start: `file` rendered in nvim's place (nvim
  // parked behind it) or in a preview's (that one closed), split across its
  // pane so the new one takes its exact slot; with neither shown, beside a
  // tab with one pane. Null: `app-preview` does it.
  async previewFast(at, file, cx) {
    const { across, beside } = await appConfig();
    const props = { preview: file, tab: at.tab };
    const nvimTerminal = nvimPanes(at.tab)[0] ?? null;
    const nvimPane = nvimTerminal && panes().find((p) => p.terminal === nvimTerminal)?.pane;
    const old = previewPane(at.tab), own = ownPanes(at.tab);
    const shown = () => panes().some((p) => p.tab === at.tab && p.mod === "tmr-nvim" && p.pane !== old);
    if (nvimPane) {
      if (!this.fresh(nvimTerminal)) return null;
      run("pane.split", { pane: nvimPane, direction: across, mod: "tmr-nvim", props });
      await this.until(shown, 1000, cx);
      run("terminal.park", { terminal: nvimTerminal });
      return { preview: true, closed: nvimTerminal };
    }
    if (old) {
      run("pane.split", { pane: old, direction: across, mod: "tmr-nvim", props });
      await this.until(shown, 1000, cx);
      run("pane.close", { pane: old });
      return { preview: true, closed_preview: old };
    }
    if (own.length !== 1) return null;
    run("pane.split", { pane: own[0].pane, direction: beside, mod: "tmr-nvim", props });
    return { preview: true };
  }

  // The Files button (alt-e): the panel and the tab's nvim open and close
  // together, whichever changed last. A tab whose nvim is behind another
  // pane's zoom shows nvim instead of closing a pane the person can't see.
  // With `tree = "nvim"`, or a layout without the Files slot, the tab's nvim
  // opens and closes alone.
  async files(cx) {
    const f = focused(), p = panelState(layout());
    if (!f?.tab || this.busy) return;
    if (!p || (await treeMode()) === "nvim") return this.filesNvimOnly(cx);
    if (unhideNvim(f.tab)) {
      if (!p.files) showFiles(p);
      return;
    }
    if (p.files) hidePanel(p);
    else showFiles(p);
    cx.notify();
  }

  // `open:<tab>:<path>:<line>:<column>` (the picker, cmd-o / cmd-p, and TMR's
  // Open in nvim): the file in the tab's nvim, at the line the agent touched.
  // The picker and the request's popup close themselves first, so the work is
  // done here, by a copy that stays.
  async openFile(tab, parts, cx) {
    const column = Number(parts.at(-1)) || null;
    const line = Number(parts.at(-2)) || null;
    const path = decodeURIComponent(parts.slice(0, -2).join(":"));
    if (!tab) return;
    // A file asked for by the picker or by TMR's Open in nvim: nvim opens beside
    // the tab and the Files panel is left as it is, so that such a file does not
    // bring the tree with it. The Files button shows the pair again.
    this.tabState(tab).solo = true;
    try {
      const made = await open(tab, { path: path || null, line, column }, cx);
      if (made?.missing) openCard({ kind: "nvim", ...made.missing });
    } catch (e) {
      notify({ title: "tmr-nvim", body: String(e?.message ?? e), level: "error" });
    }
  }

  // `tmr-nvim.files` (cmd-e with `tree = "nvim"`): the tab's nvim opened or
  // closed; no panel.
  filesNvimOnly(cx) {
    const f = focused();
    if (!f?.tab || this.busy) return;
    const nvimOpen = this.nvimOf(f.tab);
    this.act({ tab: f.tab, at: place(f), files: !nvimOpen, nvim: nvimOpen }, null, cx);
  }

  // The tree key in nvim: hide the tree when it shows (nvim stays and keeps
  // the keyboard), else reveal.
  async toggleTree(cx) {
    if ((await treeMode()) === "nvim") return;
    const f = focused(), p = panelState(layout());
    if (!f?.tab || !p || this.busy) return;
    if (!p.files) return this.reveal(cx);
    this.hideTreeKeepNvim(p, f.tab);
    cx.notify();
  }

  // cmd-shift-e / `<leader>E`: the tree, on the file nvim shows.
  async reveal(cx) {
    const f = focused(), p = panelState(layout());
    if (!f?.tab || !p || this.busy) return;
    const at = place(f);
    this.tabState(f.tab).kept = false;
    this.tabState(f.tab).solo = false;
    this.busy = true;
    try {
      const mode = await treeMode();
      let terminal = nvimPanes(f.tab)[0];
      // A preview in nvim's place: the tree beside it, the keyboard stays.
      if (!terminal && previewPane(f.tab)) {
        if (!p.files) this.panelTo(true, () => showFiles(p));
        this.prev = { tab: f.tab, files: true, other: false, nvim: true };
        return;
      }
      if (!terminal) terminal = (await this.toggle(at, "open", cx))?.terminal;
      if (!terminal) return;
      if (mode === "nvim") return run("pane.focus", { terminal });
      // On nvim's file, on purpose: the tree otherwise keeps the selection
      // where the person left it (an empty path: nvim's current file).
      setShared("tmr-nvim.reveal", { tab: f.tab, path: "", n: (shared("tmr-nvim.reveal")?.n ?? 0) + 1 });
      if (!p.files) this.panelTo(true, () => showFiles(p));
      this.prev = { tab: f.tab, files: true, other: false, nvim: true };
      this.pendingFocus = { terminal, since: shared("tmr-nvim.tree-laid-out") ?? 0, shown: p.files };
    } finally {
      this.busy = false;
      cx.notify();
    }
  }

  // The tree is reached with `pane.go` from the tab's nvim pane, so it must
  // have been laid out first: right away if the panel was already shown, else
  // once the tree reports its first size.
  focusTree() {
    const want = this.pendingFocus;
    if (!want) return;
    if (!want.shown && (shared("tmr-nvim.tree-laid-out") ?? 0) === want.since) return;
    this.pendingFocus = null;
    goToTree(want.terminal);
  }

  // The pane of the tab's nvim is named for the notes while its window shows
  // a pad of the scratch folder, whichever way that file was opened, and takes
  // the name back when it shows something else. The nvim's state file names
  // the file it has entered; an old request (`scratch-opened`,
  // `scratch-gone`) only says to look now.
  async namePane(tab) {
    if (focused()?.tab !== tab || !terminalOf(tab)) return;
    const state = await readState(tab).catch(() => null);
    const file = typeof state?.file === "string" && state.file ? canonical(state.file) : null;
    nameScratchPane(tab, Boolean(file) && inside(file, canonical(scratchDir())));
  }
}
