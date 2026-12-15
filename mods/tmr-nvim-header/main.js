// tmr-nvim's pane header: the app's own pane header (pane-base.js, the
// shipped `mods/pane/main.js` as install found it; a mod can't import
// another mod's files) with one button on the tab's nvim and its preview:
// - on tmr-nvim's nvim pane, while nvim's file is markdown, an image or an
//   SVG: Preview (the file rendered in nvim's place);
// - on the preview pane: Source (nvim back as it was); for an
//   image or an SVG it reads "nvim", there being no source to show.
// Every other pane's header is the shipped one, unchanged.
//
// nvim's file comes from the state file the tab's nvim writes (nvim/lua/tmr-nvim
// app.lua `write_state`), watched for changes.
//
// The button only asks tmr-nvim's controller for the swap
// (`tmr-nvim.swap:<tab>:<file>`, mods/tmr-nvim sync.js `startSwap`).

import { div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { panes, props, readTextFile, run, shared, terminals, theme, watchFolder } from "herdr";
import Pane from "./pane-base.js";
import { basename, canonical, dirname, key, same, statePath } from "./path.js";

const KINDS = {
  md: "markdown", markdown: "markdown", mdx: "markdown",
  png: "image", jpg: "image", jpeg: "image", gif: "image", webp: "image", bmp: "image", ico: "image", svg: "image",
};
const kindOf = (path) => KINDS[/\.([^./]+)$/.exec(path ?? "")?.[1]?.toLowerCase()] ?? null;

// How long a failed first look waits before asking again.
const RETRY_MS = 2000;

export default class Header extends Pane {
  init() {
    super.init();
    this.file = null; // nvim's file, on tmr-nvim's nvim pane
    this.watching = null;
  }

  // The view is gone: its watch loop ends.
  async close(cx) {
    this.closed = true;
    await super.close?.(cx);
  }

  // What this pane is to tmr-nvim: {role: "nvim", tab} (the tab's nvim),
  // {role: "preview", tab, file}, or null.
  role() {
    const { pane, terminal } = props() ?? {};
    if (terminal) {
      const tab = terminals().find((t) => t.address === terminal)?.labels?.["tmr-nvim.sidebar"];
      return tab ? { role: "nvim", tab, terminal } : null;
    }
    const p = panes().find((x) => x.pane === pane);
    if (p?.terminal !== null || p?.mod !== "tmr-nvim") return null;
    return { role: "preview", tab: p.tab, file: (shared("tmr-nvim.previews") ?? {})[p.tab] ?? null };
  }

  // The preview's header names its file, as nvim's does.
  // (The shipped header's `me()`, if this app's version still has one: the
  // install copies whatever it ships as pane-base.js.)
  me() {
    const p = typeof super.me === "function" ? super.me() : null;
    const r = p && this.role();
    return r?.role === "preview" && r.file ? { ...p, title: `Preview · ${basename(r.file)}` } : p;
  }

  // nvim's file, followed: the header reads the state file the tab's nvim
  // writes and watches it. A folder that cannot be watched yet (nvim just
  // starting, the cache not made) is tried again a little later.
  follow(r, cx) {
    if (this.watching) return;
    const watch = canonical(statePath(r.tab));
    this.watching = watch;
    cx.spawn(async (cx) => {
      while (!this.closed) {
        const text = await readTextFile(watch).catch(() => null);
        let file = null;
        try { file = canonical((text && JSON.parse(text).file) || null); } catch {}
        if (file !== this.file) { this.file = file; cx.notify(); }
        // The folder holds every tab's file: only this tab's matters (a
        // batch naming the folder itself may be anything).
        let changed = null;
        try {
          changed = (await watchFolder(dirname(watch))).map(canonical);
        } catch {
          await cx.sleep(RETRY_MS);
          continue;
        }
        if (this.closed) return;
        if (changed.length && !changed.some((p) => key(p).startsWith(key(watch)) || same(p, dirname(watch)))) continue;
      }
    });
  }

  // tmr-nvim's controller (mods/tmr-nvim sync.js `startSwap`) does the
  // swap, so it knows the tab is mid-swap: Preview names the file, Source
  // names none.
  swap(r) {
    const file = r.role === "nvim" ? this.file : "";
    run(`tmr-nvim.swap:${r.tab}:${encodeURIComponent(file ?? "")}`);
  }

  render(cx) {
    const head = super.render(cx);
    const r = this.role();
    if (r?.role === "nvim") this.follow(r, cx);
    const label =
      r?.role === "nvim" ? (kindOf(this.file) ? "Preview" : null)
      : r?.role === "preview" ? (kindOf(r.file) === "image" ? "nvim" : "Source")
      : null;
    if (!label) return head;
    const t = theme();
    // Its own slot at the right end, outside the shipped header: that one's
    // hover buttons (split, zoom, close) and its truncation never cover or
    // push away the button.
    return h_flex()
      .size_full()
      .child(div().flex_1().min_w(0).h_full().child(head))
      .child(
        h_flex()
          .flex_none()
          .h_full()
          .pr(8)
          .pl(4)
          .items_center()
          .bg(t.background)
          .border_b(1)
          .border_color(t.border)
          .child(
            div()
              .id(`hn-swap-${props()?.pane}`)
              .px(8)
              .h(20)
              .flex()
              .items_center()
              .rounded(5)
              .border_1()
              .border_color(t.border)
              .text_size(11.5)
              .font_medium()
              .text_color(t.foreground)
              .hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => {
                cx.stop_propagation();
                this.swap(r);
              })
              .child(label),
          ),
      );
  }
}
