// cmd-o / alt-o (`tmr-nvim.pick`, taken by the controller, sync.js): a file
// from the agent's output. The dialog opens at once; picker.js gathers the
// candidates (the agent's own log first, then git changes, the paths on its
// screen and the repo) and hands them over as they come. ⏎ opens the file in
// the tab's nvim, at the line the agent touched.

import { div } from "gpui-kit";
import { h_flex, v_flex, Input, InputState } from "gpui-base";
import { closeOverlay, home, notify, openOverlay, props, run, theme } from "herdr";
import { appConfig } from "./ops.js";
import { canonical, relative, tilde } from "./path.js";
import { fuzzy, gather, repoFiles } from "./picker.js";

// How many rows a search shows.
const SHOWN = 200;

// One picker at a time: a second cmd-o while one opens does nothing.
let starting = false;

// `at`: the tab, as `place()` captured it when the key was pressed.
export async function pick(at) {
  if (starting || !at?.tab) return;
  starting = true;
  try {
    const { max_files } = await appConfig();
    openOverlay({
      mod: "tmr-nvim",
      kind: "dialog",
      width: 820,
      height: 470,
      props: { pick: { tab: at.tab, space: at.space, terminal: at.terminal, maxFiles: max_files } },
    });
  } finally {
    starting = false;
  }
}

// What each kind of row says, and the colour of its badge.
const KINDS = {
  created: "new",
  edited: "edited",
  undone: "undone",
  read: "read",
  git: "git",
  screen: "screen",
  repo: "",
};

export class Picker {
  constructor(pick, cx) {
    this.tab = pick.tab;
    this.rows = []; // the listed rows: the agent's files, git's, the screen's
    this.repo = null; // the workspace's root: what a path is shown relative to
    this.scope = null; // its repositories, and what kind of workspace it is
    this.note = null;
    this.guessed = false;
    this.shown = [];
    this.loading = true;
    this.selected = 0;
    this.query = "";
    this.seq = 0;
    this.files = null; // the repo's files, asked for on the first search
    this.input = InputState.new({ placeholder: "Filter files…" });
    this.input.on("change", (_event, cx) => this.typed(cx));
    this.input.on("submit", (_event, cx) => this.open(this.shown[this.selected], cx));
    cx.timer.after(30, () => this.input.focus());
    cx.spawn(async (cx) => {
      try {
        const result = await gather({
          tab: pick.tab,
          space: pick.space,
          terminal: pick.terminal,
          maxFiles: pick.maxFiles,
          // The repo's files are searched here, when the person types.
          repoRows: false,
          // The agent's own rows come before git answers.
          send: (partial) => { this.take(partial); cx.notify(); },
        });
        this.take(result);
        this.loading = false;
        if (result.empty && !this.rows.length) {
          closeOverlay(props().overlay);
          notify({ title: "tmr-nvim: nothing to pick", body: result.empty, level: "warning", timeout: 8000 });
        }
      } catch (error) {
        this.loading = false;
        this.note = String(error?.message ?? error);
      }
      cx.notify();
    });
  }

  // What the gatherer answered so far. The repo's own rows are for the
  // search only (they are every file of the repo).
  take(result) {
    this.rows = (result?.rows ?? []).filter((row) => row.kind !== "repo");
    this.repo = result?.repo ?? this.repo;
    this.scope = result?.scope ?? this.scope;
    this.note = result?.note ?? this.note;
    this.guessed = result?.guessed === true;
    if (!this.query) {
      this.shown = this.rows;
      this.selected = 0;
    }
  }

  // The path as the list shows it: relative to the workspace, else to the
  // home folder as "~".
  label(path) {
    const rel = this.repo ? relative(path, this.repo) : null;
    if (rel) return rel;
    return tilde(path, canonical(home()));
  }

  // Typing: the listed rows that match keep their order (the agent's files
  // first), then the repo's files that match.
  async typed(cx) {
    const query = this.input.value().trim();
    const seq = ++this.seq;
    this.query = query;
    if (!query) {
      this.shown = this.rows;
      this.selected = 0;
      return cx.notify();
    }
    const listed = new Set(fuzzy(this.rows.map((r) => r.path), query, this.rows.length));
    const head = this.rows.filter((r) => listed.has(r.path));
    if (!this.files) {
      this.files = await repoFiles(this.scope ?? this.repo).catch(() => []);
      if (this.seq !== seq) return;
    }
    const rest = this.repo
      ? fuzzy(this.files ?? [], query, SHOWN).filter((path) => !this.rows.some((r) => r.path === path))
      : [];
    if (this.seq !== seq) return;
    this.shown = [...head, ...rest.map((path) => ({ path, kind: "repo", line: null, by: null, diff_stat: null }))].slice(0, SHOWN);
    this.selected = 0;
    cx.notify();
  }

  open(row, cx) {
    if (!row) return;
    // The dialog closes first, then the controller opens the file in the
    // tab's nvim: a copy that stays does the work, and the editor takes the
    // keyboard once the dialog is gone.
    closeOverlay(props().overlay);
    run(`tmr-nvim.open:${this.tab}:${encodeURIComponent(row.path)}:${row.line ?? ""}`);
  }

  key(e, cx) {
    const k = e.keystroke;
    if (k === "escape") {
      closeOverlay(props().overlay);
    } else if (k === "down" || k === "ctrl-n") {
      this.selected = Math.min(this.shown.length - 1, this.selected + 1);
    } else if (k === "up" || k === "ctrl-p") {
      this.selected = Math.max(0, this.selected - 1);
    } else if (k === "enter") {
      this.open(this.shown[this.selected], cx);
    } else {
      return;
    }
    cx.stop_propagation();
    cx.notify();
  }

  // What the search covers, for the header.
  scopeText() {
    const scope = this.scope;
    if (!scope) return "";
    if (scope.mode === "tmr") {
      return scope.repos.length + (scope.repos.length === 1 ? " TMR repository" : " TMR repositories");
    }
    return scope.mode === "git" ? "Git repository" : "Folder";
  }

  row(r, i, t) {
    const kind = KINDS[r.kind] ?? "";
    const color = r.kind === "created" ? t.ansi2 : r.kind === "edited" ? t.ansi3 : r.kind === "git" ? t.accent : t.dim;
    const dim = r.kind === "undone" || r.kind === "read" || r.kind === "repo";
    return h_flex().id(`pick/${r.path}`).flex_none().px(8).py(5).gap(8).rounded(5).items_center()
      .when(i === this.selected, (el) => el.bg(t.selected))
      .hover((style) => style.bg(t.hover)).cursor_pointer()
      .on_click((_event, cx) => this.open(r, cx))
      .when(Boolean(kind), (el) => el.child(div().flex_none().w(52).text_size(10.5).font_semibold().text_color(color).child(kind)))
      .child(div().flex_1().min_w(0).truncate().text_color(dim ? t.muted : t.foreground).child(this.label(r.path)))
      .when(Boolean(r.by), (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(`↳${r.by}`)))
      .when(Boolean(r.diff_stat), (el) => el.child(h_flex().flex_none().gap(4).text_size(11)
        .child(div().text_color(t.ansi2).child(`+${r.diff_stat[0]}`))
        .child(div().text_color(t.ansi1).child(`-${r.diff_stat[1]}`))))
      .when(Number.isInteger(r.line) && r.line > 0, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(`:${r.line}`)));
  }

  render(cx) {
    const t = theme();
    const shown = this.shown.slice(0, SHOWN);
    return v_flex().id("tmr-nvim-pick").size_full().min_h(0).bg(t.popover).text_color(t.foreground).text_size(13)
      .on_key_down((e, cx) => this.key(e, cx))
      .child(h_flex().flex_none().px(12).py(8).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().flex_none().font_semibold().child("Open file from agent output"))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(this.scopeText()))
        .child(div().flex_1().min_w(0).px(8).py(4).rounded(5).bg(t.background).border_1().border_color(t.input)
          .child(Input.new(this.input)))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(String(this.shown.length))))
      .when(Boolean(this.note || this.guessed), (el) => el.child(div().flex_none().px(12).py(4).text_size(11).text_color(t.dim)
        .child(this.note ?? "The agent's session was guessed: two Codex agents started in one folder.")))
      .child(v_flex().flex_1().min_h(0).overflow_y_scrollbar().p(4)
        .children(shown.map((r, i) => this.row(r, i, t))))
      .when(!shown.length, (el) => el.child(div().p(12).text_color(t.muted).child(
        this.query ? "No file matches." : this.loading ? "Reading what the agent worked on…" : "Nothing to pick.")))
      .child(h_flex().flex_none().px(12).py(6).gap(12).items_center().border_t(1).border_color(t.border).text_size(11).text_color(t.dim)
        .child(div().child("↑ ↓ move"))
        .child(div().child("⏎ open in nvim"))
        .child(div().child("esc close")));
  }
}
