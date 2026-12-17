// alt-shift-m (`tmr-nvim.scratches`, taken by the controller, sync.js): every
// space's scratch notes in one dialog, to read them together and to see the
// to-dos of all of them. Each pad is a section: the space's name and the
// counts of its open and done to-dos, then its lines. ⏎ opens the pad in the
// tab's nvim at that line; alt-t leaves only the to-do lines; typing filters.
// Nothing is written here: a pad is edited in nvim, like any other file.

import { div } from "gpui-kit";
import { h_flex, v_flex, Input, InputState, Scrollbar, VirtualListScrollHandle, v_virtual_list } from "gpui-base";
import { closeOverlay, notify, openOverlay, props, readTextFile, run, settings, spaces, theme } from "herdr";
import * as fs from "fs/promises";
import { boundKey } from "./card.js";
import { filePattern, scratchDir } from "./scratch.js";

// How tall a row is.
const ROW = 24;

// A Markdown task list item: `- [ ]`, `* [x]`, `1. [X]`, indented or not.
const TODO = /^\s*(?:[-*+]|\d+[.)])\s+\[([ xX])\]/;

// What a line is: "open" or "done" for a to-do, null for anything else.
function todoOf(text) {
  const found = TODO.exec(text);
  return found ? (found[1] === " " ? "open" : "done") : null;
}

// The font the lines are drawn in: the person's monospace, as the terminals
// use it.
function mono() {
  const font = settings().font_family;
  return typeof font === "string" && font ? font : "JetBrains Mono";
}

// One space's notes file, as the dialog shows it. `text` is null when the
// file could not be read: the pad is still listed, and says so.
function makePad(name, path, text, all) {
  const space = all.find((s) => filePattern(s.id).test(name)) ?? null;
  // A file's last line ends with a newline; that empty line is not a line.
  const lines = text === null ? [] : text.replace(/\r\n?/g, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  const rows = lines.map((line, i) => ({ number: i + 1, text: line, todo: todoOf(line) }));
  return {
    name,
    path,
    space,
    // What the section is called: the space's name, else the file's own.
    title: space?.name?.trim() || name.replace(/\.md$/, ""),
    unreadable: text === null,
    lines: rows,
    open: rows.filter((line) => line.todo === "open").length,
    done: rows.filter((line) => line.todo === "done").length,
  };
}

// Every pad of this machine, by the name it is shown under. A file whose
// space is gone keeps its place: it is still something written.
export async function readPads() {
  const dir = scratchDir();
  const names = (await fs.readdir(dir).catch(() => [])).filter((name) => name.endsWith(".md"));
  const all = spaces();
  const pads = await Promise.all(names.map(async (name) => {
    const path = `${dir}/${name}`;
    return makePad(name, path, await readTextFile(path).catch(() => null), all);
  }));
  const byTitle = (a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: "base" }) || a.name.localeCompare(b.name);
  return pads.sort(byTitle);
}

// The rows the dialog lists: each pad's heading, then the lines it shows.
// `todos` leaves only the to-do lines; `query` leaves the lines that hold it,
// and every line of a pad whose name holds it. A pad with no line left is
// left out.
export function rowsOf(pads, { query = "", todos = false } = {}) {
  const needle = query.trim().toLowerCase();
  const rows = [];
  for (const pad of pads) {
    const named = Boolean(needle) && `${pad.title} ${pad.name}`.toLowerCase().includes(needle);
    const lines = pad.lines.filter((line) => (!todos || line.todo) && (!needle || named || line.text.toLowerCase().includes(needle)));
    if (!lines.length && (todos || needle)) continue;
    rows.push({ kind: "pad", pad, key: pad.name });
    for (const line of lines) rows.push({ kind: "line", pad, ...line, key: `${pad.name}:${line.number}` });
  }
  return rows;
}

// alt-shift-m: the dialog. `at`: the tab, as `place()` captured it when the
// key was pressed.
export async function scratches(at) {
  if (!at?.tab) return notify({ title: "tmr-nvim", body: "Open a tab first.", level: "warning" });
  openOverlay({
    mod: "tmr-nvim",
    kind: "dialog",
    // Shares of the window, as TMR's own dialogs take them: the notes get
    // what the window can give.
    width: 0.74,
    height: 0.82,
    props: { scratches: { tab: at.tab, space: at.space ?? null } },
  });
}

export class Scratches {
  constructor(spec, cx) {
    this.tab = spec.tab;
    this.space = spec.space ?? null;
    this.pads = [];
    this.rows = [];
    this.loading = true;
    this.error = null;
    this.hint = null;
    this.todos = false;
    this.query = "";
    this.selected = 0;
    this.scrolledTo = null; // the row last scrolled into view
    this.scroll = VirtualListScrollHandle.new();
    this.input = InputState.new({ placeholder: "Filter notes…" });
    this.input.on("change", (_event, cx) => this.typed(cx));
    this.input.on("submit", () => this.open(this.rows[this.selected]));
    cx.timer.after(30, () => this.input.focus());
    cx.spawn(async (cx) => {
      try {
        this.pads = await readPads();
      } catch (error) {
        this.error = String(error?.message ?? error);
      }
      this.loading = false;
      this.refilter();
      if (!this.pads.length) this.hint = await this.emptyText();
      cx.notify();
    });
  }

  // What the dialog says when there is no pad at all: the key that starts one.
  async emptyText() {
    const key = await boundKey("tmr-nvim.scratch");
    return key ? `No scratch notes yet. Press ${key} in a space to start one.` : "No scratch notes yet. Open a space's notes first.";
  }

  // The rows for the filter as it is now; the selection goes back to the top.
  refilter() {
    this.rows = rowsOf(this.pads, { query: this.query, todos: this.todos });
    this.selected = 0;
    this.scrolledTo = null;
  }

  typed(cx) {
    this.query = this.input.value().trim();
    this.refilter();
    cx.notify();
  }

  // alt-t, or the pill: only the to-do lines are left.
  toggleTodos(cx) {
    this.todos = !this.todos;
    this.refilter();
    cx.notify();
  }

  key(e, cx) {
    const k = e.keystroke;
    if (k === "escape") {
      closeOverlay(props().overlay);
    } else if (k === "down" || k === "ctrl-n") {
      this.selected = Math.min(Math.max(0, this.rows.length - 1), this.selected + 1);
    } else if (k === "up" || k === "ctrl-p") {
      this.selected = Math.max(0, this.selected - 1);
    } else if (k === "enter") {
      this.open(this.rows[this.selected]);
    } else if (k === "alt-t") {
      this.toggleTodos(cx);
    } else {
      return;
    }
    cx.stop_propagation();
    cx.notify();
  }

  // A click on a row (the list reports its key): open it.
  clicked(key) {
    const at = this.rows.findIndex((row) => row.key === key);
    if (at < 0) return;
    this.selected = at;
    this.scrolledTo = key; // already on screen: it was clicked
    this.open(this.rows[at]);
  }

  // The pad in the tab's nvim, at the line: the dialog closes first, then the
  // controller opens it (`tmr-nvim.open`), so the editor takes the keyboard
  // once the dialog is gone. A pad opened this way is a plain buffer: the
  // SCRATCH tab is what alt-m opens for the space's own notes.
  open(row) {
    if (!row) return;
    closeOverlay(props().overlay);
    run(`tmr-nvim.open:${this.tab}:${encodeURIComponent(row.pad.path)}:${row.kind === "line" ? row.number : ""}:`);
  }

  row(r, i, t, font) {
    const selected = i === this.selected;
    if (r.kind === "pad") {
      const pad = r.pad;
      return h_flex().id(`pad/${r.key}`).h(ROW).flex_none().px(10).gap(8).items_center().rounded(5)
        .when(selected, (el) => el.bg(t.selected))
        .child(div().flex_none().font_semibold().child(pad.title))
        .when(pad.space?.id === this.space, (el) => el.child(div().flex_none().text_size(10.5).text_color(t.accent).child("this space")))
        .when(!pad.space, (el) => el.child(div().flex_none().text_size(10.5).text_color(t.dim).child("no space")))
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(pad.name))
        .when(pad.unreadable, (el) => el.child(div().flex_none().text_size(11).text_color(t.ansi1).child("unreadable")))
        .when(pad.open > 0, (el) => el.child(div().flex_none().text_size(11).text_color(t.ansi3).child(`${pad.open} open`)))
        .when(pad.done > 0, (el) => el.child(div().flex_none().text_size(11).text_color(t.muted).child(`${pad.done} done`)));
    }
    const color = r.todo === "open" ? t.ansi3 : r.todo === "done" ? t.muted : t.foreground;
    return h_flex().id(`line/${r.key}`).h(ROW).flex_none().px(10).gap(8).items_center().rounded(5)
      .when(selected, (el) => el.bg(t.selected))
      .child(div().flex_none().w(34).text_right().text_size(11).text_color(t.dim).child(String(r.number)))
      .child(div().flex_1().min_w(0).truncate().whitespace_nowrap().font_family(font).text_color(color).child(r.text));
  }

  render() {
    const t = theme(), rows = this.rows, font = mono();
    const key = rows[this.selected]?.key ?? null;
    if (key && key !== this.scrolledTo) {
      this.scrolledTo = key;
      this.scroll.scroll_to_item(this.selected);
    }
    const open = this.pads.reduce((n, pad) => n + pad.open, 0);
    const done = this.pads.reduce((n, pad) => n + pad.done, 0);
    const nothing = this.loading ? "Reading the scratch notes…"
      : this.error ?? (this.pads.length ? "No line matches the filter." : this.hint ?? "No scratch notes yet.");
    return v_flex().id("tmr-nvim-scratches").size_full().min_h(0).bg(t.popover).text_color(t.foreground).text_size(13)
      .on_key_down((e, cx) => this.key(e, cx))
      .child(h_flex().flex_none().px(12).py(8).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().flex_none().font_semibold().child("Scratch notes"))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(this.loading ? "" : `${this.pads.length} ${this.pads.length === 1 ? "pad" : "pads"}`))
        .when(open > 0, (el) => el.child(div().flex_none().text_size(11).text_color(t.ansi3).child(`${open} open`)))
        .when(done > 0, (el) => el.child(div().flex_none().text_size(11).text_color(t.muted).child(`${done} done`)))
        .child(div().flex_1().min_w(0).px(8).py(4).rounded(5).bg(t.background).border_1().border_color(t.input)
          .child(Input.new(this.input)))
        .child(div().id("scratches-todos").flex_none().px(8).py(4).rounded(5).text_size(11).cursor_pointer()
          .bg(this.todos ? t.selected : t.background).border_1().border_color(this.todos ? t.accent : t.input)
          .text_color(this.todos ? t.foreground : t.dim)
          .on_click((_event, cx) => { this.toggleTodos(cx); this.input.focus(); })
          .child("Todos")))
      .child(rows.length === 0
        ? div().flex_1().p(12).text_color(t.muted).child(nothing)
        : div().relative().flex_1().min_h(0).p(4)
          .child(v_virtual_list("tmr-nvim-scratches-list", rows.length, ROW, (i) => rows[i].key,
            (range) => rows.slice(range.start, range.end).map((r, k) => this.row(r, range.start + k, t, font)))
            .track_scroll(this.scroll).size_full()
            .on_item_click((key) => this.clicked(key)))
          .child(Scrollbar.vertical("tmr-nvim-scratches-list").absolute().inset_0()))
      .child(h_flex().flex_none().px(12).py(6).gap(12).items_center().border_t(1).border_color(t.border).text_size(11).text_color(t.dim)
        .child(div().child("↑ ↓ move"))
        .child(div().child("⏎ open in nvim"))
        .child(div().child("alt-t todos only"))
        .child(div().child("esc close")));
  }
}
