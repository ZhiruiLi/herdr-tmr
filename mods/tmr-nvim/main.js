// tmr-nvim: TMR's Neovim extension. One mod, several roles, chosen by where
// it is shown:
// - the side panel's `files` slot (the tab bar's Files button shows it): the
//   file tree (tree-view.js), with the keyboard when `pane.go` or alt-shift-e
//   gives it (mod.json "focusable");
// - an empty floating block, props {role: "sync"} (or "control"): the
//   controller that opens and closes the tab's nvim pane with the panel
//   (sync.js), and listens for the mod's key commands;
// - a pane with props {preview, tab}: the file rendered in the tab's nvim's
//   place (preview.js; the controller's swap puts it there);
// - a dialog with props {dialog}: the tree's new/rename/copy/delete prompts
//   (dialog.js); with props {help}: its key list (keys-help.js); with props
//   {card}: the welcome and "Neovim is needed" (card.js); with props {pick}:
//   the file picker (pick.js); with props {scratches}: every space's scratch
//   notes (scratches.js);
// - an overlay, `mod.open:tmr-nvim`: does what the Files button does, then
//   closes;
// - a one-pixel popup carrying a request (props {request}): another mod asks
//   for the tab's nvim. TMR opens a changed file this way.
//
// Requests:
//   { action: "open", tab, path?, line?, column? }  open a file in the tab's nvim, starting it if needed, alone
//   { action: "toggle", tab }                       what the Files button does for that tab
//   { action: "close", tab }                        end the tab's nvim

import { View, div } from "gpui-kit";
import { checking, closeOverlay, focused, layout, notify, props, run } from "herdr";
import { nvim, place } from "./lib.js";
import { close } from "./nvim.js";
import { treeMode } from "./ops.js";
import { hidePanel, panelState, showFiles, unhideNvim } from "./panel.js";
import { Card } from "./card.js";
import { Dialog } from "./dialog.js";
import { KeyHelp } from "./keys-help.js";
import { Picker } from "./pick.js";
import { Preview } from "./preview.js";
import { Scratches } from "./scratches.js";
import { Sync } from "./sync.js";
import { Tree } from "./tree-view.js";

// What the Files button does for the tab `at`: the panel and the tab's nvim
// open and close together. With `tree = "nvim"` there is no Files button:
// the tab's nvim opens and closes alone.
async function toggleFiles(at, cx) {
  const p = panelState(layout());
  // A tab whose nvim is behind another pane's zoom: show nvim instead of
  // closing a pane the person can't see.
  const unhidden = Boolean(at) && unhideNvim(at.tab);
  const nvimOnly = (await treeMode()) === "nvim";
  if (unhidden) {
    if (!nvimOnly && p && !p.files) showFiles(p);
  } else if (nvimOnly) {
    run("tmr-nvim.files");
  } else if (!p) {
    await nvim("toggle", [], at, { cx });
  } else if (p.files) {
    hidePanel(p);
  } else {
    showFiles(p);
  }
}

async function handle(request, cx) {
  const tab = request.tab ?? focused()?.tab;
  if (!tab) return notify({ title: "tmr-nvim", body: "Open a tab first.", level: "warning" });
  if (request.action === "close") return close(tab);
  if (request.action === "toggle") return toggleFiles({ space: focused()?.space ?? null, tab }, cx);
  if (request.action !== "open") return notify({ title: "tmr-nvim", body: `Unknown request: ${request.action}`, level: "error" });
  // The controller does it: the popup that carries the request closes at once,
  // and the control block, which stays, opens the file. Like a picked file it
  // shows nvim alone, leaving the Files panel as it is.
  run(`tmr-nvim.open:${tab}:${encodeURIComponent(request.path ?? "")}:${request.line ?? ""}:${request.column ?? ""}`);
}

export default class TmrNvim extends View {
  init(_props, cx) {
    const { overlay, role, dialog, help, preview, card, pick, request, scratches } = props() ?? {};
    // `herdr-app check` loads the mod for real: no pane, no nvim, no watch.
    if (checking()) return;
    if (preview) this.part = new Preview(props(), cx);
    else if (pick) this.part = new Picker(pick, cx);
    else if (scratches) this.part = new Scratches(scratches, cx);
    else if (help) this.part = new KeyHelp(cx);
    else if (dialog) this.part = new Dialog(cx);
    else if (card) this.part = new Card(cx);
    else if (request) {
      cx.spawn(async (cx) => {
        await handle(request, cx);
        if (overlay) closeOverlay(overlay);
      });
    } else if (overlay) {
      cx.spawn(async (cx) => {
        // The tab as pressed, before any await.
        const at = place();
        await toggleFiles(at, cx);
        closeOverlay(overlay);
      });
    } else if (role === "sync" || role === "control") {
      this.sync = new Sync(cx);
    } else {
      this.part = new Tree(cx);
    }
  }

  // The view is gone: its part's loops end (the tree's and the preview's).
  async close() {
    this.part?.close?.();
  }

  render(cx) {
    if (this.part) return this.part.render(cx);
    this.sync?.look(cx);
    return div();
  }
}
