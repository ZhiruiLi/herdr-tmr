import { View, div } from "gpui-kit";
import { h_flex, v_flex, Input, InputState, Scrollbar, v_virtual_list } from "gpui-base";
import { appHome, checking, closeOverlay, exec, focused, layout, notify, openOverlay, panes, props, readTextFile, run, setShared, settings, shared, spaces, terminals, theme, window } from "herdr";
import { previewRows, splitRows, wrapRows } from "./diff.js";
import { baseName, branchChanges, branchFileDiff, commitFileDiff, fileDiff, findManifest, gitBranches, gitCommit, gitHistory, gitToplevel, readProjects, rebaseRepository, repoLineStats, reposInDirectory, repoStatus, slashPath, switchGitBranch, updateRepository } from "./scan.js";
import { Viewer } from "./viewer.js";

const REFRESH_INTERVAL = 30000;
const STATUS_WORKERS = 6;
const SCAN_NOTIFY_MS = 120;
const FILE_LIMIT = 1000;
const FILE_ROW_HEIGHT = 26;
// A repository's heading in the branch scope: its name and branch, then the
// base it is compared with.
const GROUP_HEIGHT = 40;
const BRANCH_LIMIT = 200;
const PANEL_SPLIT_MIN = 540;
// The TMR panel's width while the tab's Neovim pane (the tmr-nvim extension) is shown.
const COMPACT_PANEL = 600;
// The columns beside the diff: the width each starts at, and as far as a drag may take it.
const COLUMNS = {
  sidebar: { key: "tmr/column/sidebar", width: 226, min: 150, max: 520 },
  files: { key: "tmr/column/files", width: 320, min: 200, max: 760 },
  // The panel's list takes a share of the panel's width until it is dragged.
  list: { key: "tmr/column/list", width: 0, min: 220, max: 100000 },
};
const LIST_SHARE = 0.39;
// What the diff keeps of the width, whatever the columns beside it are dragged to.
const DIFF_MIN = 300;
// A divider's hit area. The line it draws is one pixel of it.
const SPLIT_WIDTH = 7;
const DIFF_ROW_HEIGHT = 21;
const DIFF_FONT_SIZE = 12;
const DIFF_GUTTER_WIDTH = 39;
const HISTORY_PAGE = 200;
const HISTORY_ROW_HEIGHT = 46;
const FILE_STATUS_LABELS = {
  A: "Added", D: "Deleted", M: "Modified", R: "Replaced", C: "Conflict",
  U: "Unmerged", "!": "Missing", "~": "Obstructed", T: "Type changed", S: "Switched"
};
const RUNS = {
  update: { label: "Update", running: "Updating…", progress: "Updating repositories", results: "Update results", run: updateRepository },
  rebase: { label: "Rebase", running: "Rebasing…", progress: "Rebasing repositories", results: "Rebase results", run: rebaseRepository }
};
// Herdr shares module state between copies of a mod, including tabs for the same manifest.
const activeWrites = new Set();

function errorMessage(error) {
  return error?.message || String(error);
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function layoutNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const match = layoutNode(child, id);
    if (match) return match;
  }
}

// Whether the tmr-nvim extension's Neovim pane is shown in `tab`.
function editorPane(tab) {
  const shown = new Set(panes().map(pane => pane.terminal));
  return terminals().some(terminal =>
    terminal.state === "live" && terminal.labels?.["tmr-nvim.tab"] === tab && shown.has(terminal.address));
}

function action(id, label, t, onClick, enabled = true, selected = false) {
  return div().id(id).flex_none().px(9).py(4).rounded(5).text_size(12)
    .bg(selected ? t.selected : t.raised).text_color(selected ? t.accent : enabled ? t.foreground : t.dim)
    .when(enabled && !selected, el => el.hover(style => style.bg(t.hover)).cursor_pointer().on_click(onClick))
    .child(label);
}

function scroll(id, content) {
  return div().relative().size_full().min_w(0).min_h(0)
    .child(v_flex().id(id).absolute().inset_0().overflow_y_scroll().child(content))
    .child(Scrollbar.vertical(id).absolute().inset_0());
}

function message(text, t) {
  return div().p(12).text_size(12).text_color(t.muted).child(text);
}

function diffMode(expanded) {
  const preferred = shared(expanded ? "tmr.diffMode.expanded" : "tmr.diffMode.embedded");
  return preferred === "unified" || preferred === "split" ? preferred : expanded ? "split" : "unified";
}

// Long lines wrap to the width of the diff, unless that was turned off.
function diffWrap() {
  return shared("tmr.diffWrap") !== false;
}

// `state` keeps the measured width and the cached split rows of the view that shows the diff.
function diffLayout(preview, state, split, wrap) {
  const rows = preview ?? [];
  const width = state.diffWidth ?? 430;
  // The characters that fit in a line: half the width for a column of the
  // split, the rest of a unified row for its text. A character's width is
  // estimated a little over a monospace cell, so that nothing overflows.
  const fit = split ? width / 2 - DIFF_GUTTER_WIDTH - 42 : width - 2 * DIFF_GUTTER_WIDTH - 45;
  const columns = wrap ? Math.max(8, Math.floor(fit / (DIFF_FONT_SIZE * 0.64))) : Infinity;
  if (split && preview && state.splitPreview?.columns !== columns) {
    state.splitPreview = { columns, rows: splitRows(rows, columns) };
  }
  const shown = split ? state.splitPreview?.rows ?? [] : wrap ? wrapRows(rows, columns) : rows;
  const longLine = wrap ? 0 : rows.reduce((max, row) => Math.max(max, row.text.length), 0);
  return { shown, width: wrap ? 0 : Math.max(240, Math.min(24000, longLine * DIFF_FONT_SIZE * (split ? 2 : 1) + 140)) };
}

function diffRow(row, split, t) {
  if (split && ("left" in row || "right" in row)) {
    return h_flex().w_full().h(DIFF_ROW_HEIGHT).text_size(DIFF_FONT_SIZE)
      .child(div().flex_1().min_w(0).overflow_hidden().border_r(1).border_color(t.border)
        .child(diffLine(row.left, "old", t)))
      .child(div().flex_1().min_w(0).overflow_hidden().child(diffLine(row.right, "new", t)));
  }
  if (row.kind === "delete" || row.kind === "add" || row.kind === "context") {
    return diffLine(row, "both", t).text_size(DIFF_FONT_SIZE);
  }
  return div().w_full().h(DIFF_ROW_HEIGHT).px(9).text_size(DIFF_FONT_SIZE).whitespace_nowrap()
    .when(row.kind === "section", el => el.font_semibold().bg(t.raised))
    .when(row.kind === "hunk", el => el.bg(t.raised))
    .text_color(row.kind === "hunk" ? t.accent : t.muted).child(row.text || " ");
}

function diffRows(id, shown, width, split, t) {
  return div().flex_1().min_h(0).min_w(0).relative().font_family(settings().font_family ?? "JetBrains Mono")
    .child(div().id(id + "/horizontal").size_full().overflow_x_scrollbar()
      .child(div().w_full().h_full().min_w(width)
        .child(v_virtual_list(id, shown.length, DIFF_ROW_HEIGHT, i => String(i),
          range => shown.slice(range.start, range.end).map(row => diffRow(row, split, t))).size_full())))
    .child(Scrollbar.vertical(id).viewport_from_layout().absolute().inset_0());
}

function splitHeader(t) {
  return h_flex().flex_none().bg(t.raised).text_size(11).text_color(t.muted)
    .child(div().flex_1().px(10).py(4).border_r(1).border_color(t.border).child("Before"))
    .child(div().flex_1().px(10).py(4).child("After"));
}

function fileRow(file, stats, selected, empty, t) {
  const status = file.untracked ? "Untracked" :
    [...file.code].filter(code => code !== ".").map(code => FILE_STATUS_LABELS[code] ?? code).join(" / ");
  return h_flex().w_full().h(FILE_ROW_HEIGHT).flex_none().items_center().px(8).gap(7)
    .when(selected, row => row.bg(t.selected))
    .hover(row => row.bg(t.hover)).cursor_pointer()
    .child(div().flex_none().w(23).text_size(11).text_color(t.accent).tooltip(status).child(file.code))
    .child(div().min_w(0).flex_1().truncate().child(file.path))
    .child(h_flex().flex_none().gap(7).text_size(11)
      .when(Boolean(stats && !stats.binary), el => el
        .child(div().text_color(t.ansi2).child("+" + stats.added))
        .child(div().text_color(t.ansi1).child("−" + stats.removed)))
      .when(!stats || stats.binary, el => el.child(div().text_color(t.muted).child(stats?.binary ? "Binary" : empty))));
}

function revisionLabel(repo, t) {
  const mismatch = Boolean(repo.branchName && repo.expectedBranch && repo.branchName !== repo.expectedBranch);
  return div().min_w(0).truncate().text_color(mismatch ? t.accent : t.muted)
    .when(mismatch, el => el.font_semibold())
    .child(repo.revision);
}

function repositoryVersion(repo, t) {
  return h_flex().min_w(0).gap(5).items_center().text_size(11).text_color(t.dim)
    .child(div().flex_none().child(repo.kind === "files" ? "FOLDER" : repo.kind.toUpperCase()))
    .when(Boolean(repo.revision), el => el
      .child(div().flex_none().child("·"))
      .child(revisionLabel(repo, t).when(Boolean(repo.expectedBranch), label =>
        label.tooltip(repo.revision + "\nTMR branch: " + repo.expectedBranch))))
    .when(Boolean(repo.tracking), el => el.child(div().flex_none().child("· " + repo.tracking)));
}

function diffLine(row, side, t) {
  const mark = row?.new !== undefined && row.kind === "add" ? "+" :
    row?.old !== undefined && row.kind === "delete" ? "−" : "";
  const color = row?.kind === "add" ? t.ansi2 : row?.kind === "delete" ? t.ansi1 : t.foreground;
  const number = field => div().w(DIFF_GUTTER_WIDTH).flex_none().text_right().text_size(11).text_color(t.muted)
    .child(row?.[field] === undefined ? "" : String(row[field]));
  return h_flex().w_full().h(DIFF_ROW_HEIGHT).px(6).gap(8).items_center()
    .when(row?.kind === "add" || row?.kind === "delete", line => line.bg(color + "18"))
    .when(side !== "new", line => line.child(number("old")))
    .when(side !== "old", line => line.child(number("new")))
    .child(div().w(9).flex_none().text_color(color).child(mark))
    .child(div().flex_none().text_color(color).whitespace_nowrap().child(row?.text || " "));
}

export default class Tmr extends View {
  init(_props, cx) {
    if (props()?.viewer) {
      this.viewer = new Viewer(cx);
      return;
    }
    this.panel = props()?.panel === true;
    this.diffView = props()?.diffView;
    this.results = [];
    this.manifestRepos = [];
    // What the workspace is: "tmr" (a tmr.yml above it), "git" (the
    // repository it is in) or "files" (a folder that is no repository).
    this.mode = null;
    this.allChanges = this.panel;
    this.nextRefresh = 0;
    this.history = null;
    this.nvimAvailable = false;
    this.compacted = false;
    // The file list shows what the working tree has not committed, or
    // (`sinceBranch`) what each branch changed since it left its base.
    this.sinceBranch = false;
    this.branchJob = null;
    if (checking()) return;
    // The widths a drag left behind, kept as the scope choice is.
    this.columns = {};
    for (const [kind, column] of Object.entries(COLUMNS)) {
      const stored = Number(localStorage.getItem(column.key));
      if (Number.isFinite(stored) && stored >= column.min) this.columns[kind] = stored;
    }
    if (this.diffView) {
      const repo = this.diffView.repo;
      const file = this.diffView.file;
      this.sinceBranch = Boolean(this.diffView.sinceBranch);
      if (repo?.root && file?.path) this.selectFile(repo, file, cx);
      return;
    }
    if (!this.panel) {
      const paneId = props()?.pane;
      const pane = paneId && panes().find(pane => pane.pane === paneId);
      const space = spaces().find(space => pane ? space.tabs.some(tab => tab.id === pane.tab) : space.active);
      this.setSpace(space?.id);
      this.tabId = pane?.tab ?? space?.tabs.find(tab => tab.active)?.id;
      this.refresh(cx);
    }
    this.detectNvim(cx);
    cx.timer.every(2000, cx => {
      if (window()?.active === false || window()?.visible === false || !this.visible()) return;
      if (this.panel && !this.syncPanelSpace(cx)) return;
      this.syncEditorRoom();
      if (Date.now() >= this.nextRefresh) this.refresh(cx);
    });
  }

  setSpace(id) {
    this.spaceId = id;
    this.scopeStorageKey = id ? "repository-scope/" + id : null;
    this.currentDirectoryOnly = Boolean(this.scopeStorageKey && localStorage.getItem(this.scopeStorageKey) === "directory");
  }

  syncPanelSpace(cx) {
    const id = focused()?.space ?? null;
    if (this.panelReady && id === this.spaceId) return true;
    if (this.switching || this.updateReport?.running) return false;
    this.panelReady = true;
    this.setSpace(id);
    this.scanJob = null;
    this.loading = false;
    this.results = [];
    this.manifestRepos = [];
    this.manifestPath = "";
    this.mode = null;
    this.note = "";
    this.allChanges = true;
    this.showRepositories = false;
    this.showUpdateReport = false;
    this.updateReport = null;
    this.selectRepo(null);
    this.refresh(cx);
    return true;
  }

  visible() {
    if (this.panel) {
      const panel = layoutNode(layout(), "panel");
      return Boolean(panel && !panel.hidden && layoutNode(panel, "panel-body")?.active === "tmr");
    }
    const here = focused();
    return here?.space === this.spaceId && here?.tab === this.tabId;
  }

  // The width of each column beside the diff, in the pixels the layout uses:
  // what a drag left, else what it starts at, and never so far that the diff
  // is squeezed out of the width.
  columnWidths() {
    const total = this.width ?? 0;
    const fit = (kind, other) => {
      const column = COLUMNS[kind];
      const wanted = this.columns?.[kind] ?? (kind === "list" ? Math.round(total * LIST_SHARE) : column.width);
      const room = total ? total - other - DIFF_MIN : column.max;
      return Math.round(clamp(wanted, column.min, Math.max(column.min, Math.min(column.max, room))));
    };
    const sidebar = fit("sidebar", 0);
    return { sidebar, files: fit("files", sidebar), list: fit("list", 0) };
  }

  // The width of the whole view. The app reports sizes in window pixels; the
  // layout is described in the pixels before zoom.
  measure(width, cx) {
    const logical = width / (settings().zoom || 1);
    if (this.width === logical) return;
    this.width = logical;
    cx.notify();
  }

  // A divider takes the pointer's left button. From then on the root follows
  // the pointer across the window, and the width it reaches is kept when the
  // button is released.
  startDrag(kind, event, cx) {
    if (!this.columns) this.columns = {};
    this.drag = { kind, x: event.position.x, width: this.columnWidths()[kind] };
    cx.notify();
  }

  dragTo(event, cx) {
    const drag = this.drag;
    if (!drag) return;
    // A drag that ends outside the window has no release: the next move
    // reports no button, and that ends it.
    if (event.pressed_button !== "left") return this.endDrag(cx);
    const column = COLUMNS[drag.kind];
    const other = drag.kind === "files" ? this.columnWidths().sidebar : 0;
    const room = this.width ? this.width - other - DIFF_MIN : column.max;
    const width = drag.width + (event.position.x - drag.x) / (settings().zoom || 1);
    this.columns[drag.kind] = Math.round(clamp(width, column.min, Math.max(column.min, Math.min(column.max, room))));
    cx.notify();
  }

  endDrag(cx) {
    const drag = this.drag;
    if (!drag) return;
    this.drag = null;
    localStorage.setItem(COLUMNS[drag.kind].key, String(this.columnWidths()[drag.kind]));
    cx.notify();
  }

  // The divider between two columns: a one-pixel line with a hit area a few
  // pixels wide, which takes the pointer's left button to drag the column on
  // its left.
  divider(id, kind, t) {
    return div().id(id).w(SPLIT_WIDTH).flex_none().h_full().border_l(1).border_color(t.border)
      .cursor_col_resize().hover(style => style.bg(t.hover))
      .when(this.drag?.kind === kind, el => el.bg(t.selected))
      .on_mouse_down("left", (event, cx) => this.startDrag(kind, event, cx));
  }

  // While a divider is dragged, the root follows the pointer wherever it goes
  // in the window, and the button's release ends the drag.
  followDrag(el) {
    return el
      .on_window_mouse_move((event, cx) => this.dragTo(event, cx))
      .on_window_mouse_up("left", (_event, cx) => this.endDrag(cx));
  }

  // While the tab's Neovim pane is shown, the TMR panel gives up width so the editor has room;
  // it takes the width back when the pane goes. The tmr-sheet-tabs mod leaves the panel alone
  // while shared("tmr.panel.compact") is set.
  syncEditorRoom() {
    if (!this.panel) return;
    const node = layoutNode(layout(), "panel");
    const width = node?.size?.px;
    if (!width) return;
    const tab = focused()?.tab;
    const editing = Boolean(tab && editorPane(tab));
    if (editing === this.compacted) return;
    this.compacted = editing;
    setShared("tmr.panel.compact", editing);
    const key = "tmr/editor-panel-width";
    if (editing) {
      if (width > COMPACT_PANEL) {
        localStorage.setItem(key, String(width));
        run("layout.resize", { id: "panel", px: COMPACT_PANEL });
      }
    } else {
      const previous = Number(localStorage.getItem(key));
      localStorage.removeItem(key);
      if (previous > COMPACT_PANEL && width === COMPACT_PANEL) run("layout.resize", { id: "panel", px: previous });
    }
  }

  // What a write in this workspace is tracked by: its manifest, or its one repository.
  get writeKey() {
    if (this.manifestPath) return this.manifestPath.toLowerCase();
    const root = this.results[0]?.root;
    return root ? (this.mode ?? "git") + ":" + root.toLowerCase() : "";
  }

  get busy() {
    return this.switching || this.updateReport?.running || activeWrites.has(this.writeKey);
  }

  // What the workspace is, for the header.
  title() {
    return this.mode === "git" ? "Git" : this.mode === "files" ? "Files" : "TMR";
  }

  setDirectoryScope(currentDirectoryOnly, cx) {
    if (this.busy || this.loading || this.mode !== "tmr" || this.currentDirectoryOnly === currentDirectoryOnly) return;
    this.currentDirectoryOnly = currentDirectoryOnly;
    if (this.scopeStorageKey) localStorage.setItem(this.scopeStorageKey, currentDirectoryOnly ? "directory" : "all");
    this.showUpdateReport = false;
    this.refresh(cx);
  }

  // The file list shows what the working tree has not committed, or what each
  // branch changed since it left its base.
  setSinceBranch(sinceBranch, cx) {
    if (this.sinceBranch === sinceBranch || this.mode === "files") return;
    this.sinceBranch = sinceBranch;
    this.showUpdateReport = false;
    this.branchPicker = null;
    this.history = null;
    this.clearPreview();
    if (sinceBranch) this.loadBranch(cx);
    else this.branchJob = null;
    cx.notify();
  }

  // The files of a repository as the current scope lists them.
  filesOf(repo) {
    return this.sinceBranch && repo?.kind === "git" ? repo.branch?.files : repo?.files;
  }

  // What a repository says where the branch scope lists no file for it.
  branchNote(repo) {
    if (repo.kind !== "git") return "Branch changes need a Git checkout.";
    if (repo.error) return repo.error;
    if (!repo.branch || repo.branch.loading) return "Reading the branch…";
    return repo.branch.note ?? "No changes since the branch point.";
  }

  // What a repository's branch is compared with, and how far it has gone.
  branchSummary(repo) {
    const branch = repo.branch;
    if (!branch?.point) return "";
    return "vs " + branch.base + " · " + (branch.commits === 1 ? "1 commit" : (branch.commits ?? 0) + " commits");
  }

  // The file list's scope. Only a Git checkout has the second.
  renderChangesScope(t) {
    return h_flex().gap(3).flex_none()
      .child(action("tmr-changes-working", "Working tree", t, (_event, cx) => this.setSinceBranch(false, cx), true, !this.sinceBranch))
      .child(action("tmr-changes-branch", "Branch", t, (_event, cx) => this.setSinceBranch(true, cx), true, this.sinceBranch));
  }

  // What each Git checkout's branch changed since it left its base. It is read
  // while the branch scope is on, and again after every scan, not with every
  // scan: it is four more Git processes per repository.
  loadBranch(cx) {
    const repos = this.results.filter(repo => repo.kind === "git" && !repo.error);
    const job = {};
    this.branchJob = job;
    for (const repo of repos) repo.branch = { ...(repo.branch ?? {}), loading: true };
    cx.notify();
    cx.spawn(async cx => {
      let cursor = 0;
      await Promise.all(Array.from({ length: Math.min(STATUS_WORKERS, repos.length) }, async () => {
        while (cursor < repos.length) {
          if (this.branchJob !== job) return;
          const repo = repos[cursor++];
          try {
            repo.branch = await branchChanges(exec, repo);
          } catch (error) {
            repo.branch = { base: null, point: null, note: errorMessage(error), files: [], lineStats: new Map() };
          }
          this.notifySoon(cx);
        }
      }));
      if (this.branchJob !== job) return;
      this.branchJob = null;
      const selected = this.results.find(repo => repo.root === this.repoRoot);
      if (this.selectedFile) {
        const file = this.filesOf(selected)?.find(file => file.path === this.selectedFile);
        if (file) this.selectFile(selected, file, cx);
        else this.selectRepo(this.repoRoot);
      }
      cx.notify();
    });
  }

  // A redraw repaints the whole window, so progress inside a scan is coalesced.
  notifySoon(cx) {
    if (this.notifyPending) return;
    this.notifyPending = true;
    cx.timer.after(SCAN_NOTIFY_MS, cx => {
      this.notifyPending = false;
      cx.notify();
    });
  }

  // Line statistics are reused while a repository's changed files stay the same.
  async scanRepo(repo, isCurrent, cx) {
    const status = await repoStatus(exec, repo);
    const unchanged = Boolean(repo.lineStats) && status.files.length === repo.files?.length &&
      status.files.every((file, index) => file.path === repo.files[index].path && file.code === repo.files[index].code);
    Object.assign(repo, status, { error: "", lineStats: unchanged ? repo.lineStats : null });
    repo.pending = false;
    this.notifySoon(cx);
    if (repo.files.length && !unchanged && isCurrent()) {
      repo.lineStats = await repoLineStats(exec, readTextFile, repo, repo.files, isCurrent);
      this.notifySoon(cx);
    }
  }

  // Rescan only the repositories a write touched instead of the whole manifest.
  refreshRepos(roots, cx) {
    if (this.panel && (focused()?.space ?? null) !== this.spaceId) return;
    if (this.loading || this.busy || !this.results.length) return;
    const targets = this.results.filter(repo => roots.includes(repo.root));
    if (!targets.length) return this.refresh(cx);
    const job = {};
    this.scanJob = job;
    this.loading = true;
    for (const repo of targets) repo.pending = true;
    cx.notify();
    cx.spawn(async cx => {
      try {
        for (const repo of targets) {
          try {
            await this.scanRepo(repo, () => this.scanJob === job, cx);
          } catch (error) {
            Object.assign(repo, { error: errorMessage(error), revision: "", branchName: null, tracking: "", files: [], pending: false });
          }
        }
        const selected = this.results.find(repo => repo.root === this.repoRoot);
        // The branch scope's files are read after this scan (`loadBranch`).
        if (this.selectedFile && !this.sinceBranch) {
          const file = selected?.files?.find(file => file.path === this.selectedFile);
          if (file) this.selectFile(selected, file, cx);
          else this.selectRepo(this.repoRoot);
        }
      } finally {
        if (this.scanJob === job) {
          this.scanJob = null;
          this.loading = false;
          this.nextRefresh = Date.now() + REFRESH_INTERVAL;
          if (this.sinceBranch) this.loadBranch(cx);
          cx.notify();
        }
      }
    });
  }

  refresh(cx) {
    if (this.panel && (focused()?.space ?? null) !== this.spaceId) {
      cx.notify();
      return;
    }
    if (this.loading || this.busy) return;
    const space = spaces().find(space => space.id === this.spaceId);
    const here = focused();
    const start = props()?.cwd || space?.folder || (here?.space === this.spaceId ? here?.cwd : null);
    this.nextRefresh = Date.now() + REFRESH_INTERVAL;
    if (!start) {
      this.note = "Open a Herdr workspace with a local folder.";
      cx.notify();
      return;
    }
    if (space?.machine) {
      this.note = "Open a local workspace for TMR.";
      cx.notify();
      return;
    }

    const job = {};
    this.scanJob = job;
    this.loading = true;
    this.note = "";
    cx.notify();
    cx.spawn(async cx => {
      this.detectNvim(cx);
      try {
        // A TMR workspace; else the Git repository the folder is in; else the
        // folder itself, as a plain list of its files.
        const manifest = await findManifest(start, readTextFile);
        if (this.scanJob !== job) return;
        let scoped;
        if (manifest) {
          this.mode = "tmr";
          this.manifestPath = manifest.path;
          this.manifestDirectory = manifest.directory;
          this.manifestRepos = manifest.repos;
          scoped = this.currentDirectoryOnly ? reposInDirectory(manifest.repos, start) : manifest.repos;
        } else {
          const top = await gitToplevel(exec, start);
          if (this.scanJob !== job) return;
          const root = slashPath(top ?? start);
          const name = baseName(root);
          this.mode = top ? "git" : "files";
          this.manifestPath = "";
          this.manifestDirectory = "";
          this.manifestRepos = [];
          scoped = [{ root, label: name, kind: top ? "git" : "files", name, expectedBranch: null }];
        }
        this.workspaceDirectory = start;
        if (this.mode === "files") this.sinceBranch = false;
        const previous = new Map(this.results.map(repo => [repo.root, repo]));
        const repos = scoped.map(repo => {
          const old = previous.get(repo.root);
          return { ...(old?.kind === repo.kind ? old : {}), ...repo, pending: true };
        });
        this.results = repos;
        const firstLoad = !this.repoRoot;
        if (!repos.some(repo => repo.root === this.repoRoot)) {
          this.selectRepo(null);
          if (!firstLoad && repos.length) this.selectRepo(repos[0].root);
        }
        let cursor = 0;
        cx.notify();
        await Promise.all(Array.from({ length: Math.min(STATUS_WORKERS, repos.length) }, async () => {
          while (cursor < repos.length) {
            if (this.scanJob !== job) return;
            const repo = repos[cursor++];
            try {
              await this.scanRepo(repo, () => this.scanJob === job, cx);
            } catch (error) {
              Object.assign(repo, { error: errorMessage(error), revision: "", branchName: null, tracking: "", files: [], pending: false });
            }
            if (this.scanJob !== job) return;
            this.notifySoon(cx);
          }
        }));
        if (this.scanJob !== job) return;
        if (!this.repoRoot) this.selectRepo((repos.find(repo => repo.files?.length) ?? repos[0])?.root);
        const selected = repos.find(repo => repo.root === this.repoRoot);
        // The branch scope's files are read after this scan (`loadBranch`).
        if (this.selectedFile && !this.sinceBranch) {
          const file = selected?.files?.find(file => file.path === this.selectedFile);
          if (file) this.selectFile(selected, file, cx);
          else this.selectRepo(this.repoRoot);
        }
      } catch (error) {
        if (this.scanJob !== job) return;
        this.results = [];
        this.manifestRepos = [];
        this.manifestPath = "";
        this.mode = null;
        this.selectRepo(null);
        this.note = errorMessage(error);
      } finally {
        if (this.scanJob === job) {
          this.scanJob = null;
          this.loading = false;
          this.nextRefresh = Date.now() + REFRESH_INTERVAL;
          if (this.sinceBranch) this.loadBranch(cx);
          cx.notify();
        }
      }
    });
  }

  selectRepo(root) {
    if (this.switching) return;
    this.repoRoot = root;
    this.clearPreview();
    this.branchPicker = null;
    this.history = null;
  }

  clearPreview() {
    this.selectedFile = null;
    this.preview = null;
    this.splitPreview = null;
    this.previewJob = null;
  }

  openBranches(repo, cx) {
    if (this.busy) return;
    this.showUpdateReport = false;
    this.history = null;
    const input = InputState.new({ placeholder: "Filter branches…" });
    const picker = { input, query: "", branches: null };
    this.branchPicker = picker;
    input.on("change", (_event, cx) => {
      if (this.branchPicker !== picker) return;
      picker.query = input.value().toLowerCase().trim();
      cx.notify();
    });
    cx.notify();
    cx.timer.after(30, () => {
      if (this.branchPicker === picker) input.focus();
    });
    cx.spawn(async cx => {
      try {
        picker.branches = await gitBranches(exec, repo);
      } catch (error) {
        picker.loadError = errorMessage(error);
      }
      if (this.branchPicker === picker) cx.notify();
    });
  }

  switchBranch(repo, picker, cx) {
    const branch = picker.target;
    if (this.panel && focused()?.space !== this.spaceId) return;
    if (this.branchPicker !== picker || !branch || branch.current || this.busy || this.loading || repo.error) return;
    const key = this.writeKey;
    activeWrites.add(key);
    this.switching = true;
    picker.switchError = "";
    cx.notify();
    cx.spawn(async cx => {
      try {
        await switchGitBranch(exec, repo, branch, this.manifestRepos).finally(() => activeWrites.delete(key));
      } catch (error) {
        picker.switchError = errorMessage(error);
      } finally {
        this.switching = false;
        if (!picker.switchError) this.selectRepo(repo.root);
        this.refreshRepos([repo.root], cx);
      }
    });
  }

  runRepos(kind, repoRoot, cx) {
    if (this.panel && focused()?.space !== this.spaceId) return;
    if (this.loading || this.busy || !this.mode || this.mode === "files" || !this.results.length) return;
    const run = RUNS[kind];
    const manifestDirectory = this.manifestDirectory;
    const scopeDirectory = this.currentDirectoryOnly ? this.workspaceDirectory : null;
    const key = this.writeKey;
    const report = { kind, running: true, rows: [], total: 0 };
    this.updateReport = report;
    this.showUpdateReport = true;
    this.branchPicker = null;
    this.history = null;
    activeWrites.add(key);
    cx.notify();
    cx.spawn(async cx => {
      try {
        let repos;
        let scope;
        if (this.mode === "tmr") {
          const text = await readTextFile(this.manifestPath);
          if (text === null) throw new Error("The TMR manifest is missing.");
          repos = readProjects(manifestDirectory, text);
          scope = scopeDirectory ? reposInDirectory(repos, scopeDirectory) : repos;
        } else {
          // One repository, and no manifest to read again.
          repos = this.results.map(repo => ({
            root: repo.root, label: repo.label, kind: repo.kind, name: repo.name,
            expectedBranch: repo.expectedBranch ?? null
          }));
          scope = repos;
        }
        const targets = repoRoot ? scope.filter(repo => repo.root === repoRoot) : scope;
        if (!targets.length) throw new Error(repoRoot ? "The selected repository is no longer in scope."
          : scopeDirectory ? "No TMR repositories in the current directory." : "No repositories in tmr.yml.");
        report.total = targets.length;
        for (const repo of targets) {
          const row = { root: repo.root, label: repo.label, state: run.running, detail: "" };
          report.rows.push(row);
          cx.notify();
          try {
            Object.assign(row, await run.run(exec, repo, repos));
          } catch (error) {
            Object.assign(row, { state: "Failed", detail: errorMessage(error) });
          }
          cx.notify();
        }
      } catch (error) {
        report.error = errorMessage(error);
      } finally {
        activeWrites.delete(key);
        report.running = false;
        this.refreshRepos(report.rows.map(row => row.root), cx);
      }
    });
  }

  renderUpdateReport(t) {
    const report = this.updateReport;
    const run = RUNS[report.kind] ?? RUNS.update;
    const finished = report.rows.filter(row => row.state !== run.running).length;
    const issues = report.rows.filter(row => ["Failed", "Skipped", "Conflicts"].includes(row.state)).length;
    const summary = report.running
      ? run.progress + " · " + finished + " / " + report.total
      : run.results + " · " + finished + " processed" + (issues ? " · " + issues + " need attention" : "");
    const rows = v_flex().p(10).gap(8)
      .when(Boolean(report.error), el => el.child(div().text_color(t.ansi1).child(report.error)))
      .children(report.rows.map(row => v_flex().id("update/" + row.root).gap(4).px(9).py(7).rounded(5).bg(t.raised)
        .child(h_flex().gap(8).items_center()
          .child(div().flex_1().min_w(0).truncate().child(row.label))
          .child(div().flex_none().text_size(11).text_color(
            ["Failed", "Conflicts"].includes(row.state) ? t.ansi1 : row.state === "Skipped" ? t.muted : t.accent
          ).child(row.state)))
        .when(Boolean(row.detail), el => el.child(v_flex().text_size(12).text_color(t.muted)
          .children(row.detail.split(/\r?\n/).map(line => div().child(line || " ")))))));
    return v_flex().size_full().min_h(0)
      .child(h_flex().flex_none().px(10).py(7).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().flex_1().min_w(0).truncate().font_semibold().child(summary))
        .child(action("close-update-results", "Close", t, (_event, cx) => {
          this.showUpdateReport = false;
          cx.notify();
        }, !report.running)))
      .child(div().flex_1().min_h(0).child(scroll("tmr-update-report", rows)));
  }

  renderBranchPicker(repo, t) {
    const picker = this.branchPicker;
    const matches = picker.branches?.filter(branch => branch.name.toLowerCase().includes(picker.query));
    const list = matches?.length
      ? v_flex().p(5).children(matches.slice(0, BRANCH_LIMIT).map(branch =>
        h_flex().id("branch/" + branch.ref).flex_none().h(28).px(8).gap(12).items_center().rounded(5)
          .when(picker.target?.ref === branch.ref, row => row.bg(t.selected))
          .when(!this.switching && !branch.current, row => row.hover(style => style.bg(t.hover)).cursor_pointer()
            .on_click((_event, cx) => { picker.target = branch; picker.switchError = ""; cx.notify(); }))
          .child(div().flex_1().min_w(0).truncate().child(branch.name))
          .child(div().text_size(11).text_color(branch.current ? t.accent : t.muted)
            .child(branch.current ? "Current" : branch.remote ? "Remote-tracking" : "Local"))))
      : message(picker.loadError || (matches ? "No matching branches." : "Reading branches…"), t);
    const enabled = Boolean(picker.target && !this.busy && !this.loading && !repo.error);
    return v_flex().size_full().min_h(0).min_w(0)
      .child(h_flex().flex_none().px(10).py(7).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().flex_1().h(32).min_w(0).px(8).rounded(5).border_1().border_color(t.input)
          .child(Input.new(picker.input).h_full().text_size(12).text_color(t.foreground)))
        .child(action("close-branches", "Close", t, (_event, cx) => {
          this.branchPicker = null;
          cx.notify();
        }, !this.switching)))
      .child(div().flex_1().min_h(0).child(scroll("tmr-branches", list)))
      .when(matches?.length > BRANCH_LIMIT, el => el.child(message("Filter the list to find more branches.", t)))
      .when(Boolean(picker.switchError), el => el.child(div().px(10).py(6).text_size(12).text_color(t.ansi1)
        .children(picker.switchError.split(/\r?\n/).map(line => div().child(line)))))
      .child(h_flex().flex_none().px(10).py(7).gap(8).items_center().border_t(1).border_color(t.border)
        .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(picker.target?.name ?? "Select a branch"))
        .child(action("switch-branch", this.switching ? "Switching…" : picker.target?.remote ? "Track and switch" : "Switch",
          t, (_event, cx) => this.switchBranch(repo, picker, cx), enabled)));
  }

  openHistory(repo, cx) {
    if (this.busy || repo.kind !== "git" || repo.error) return;
    this.showUpdateReport = false;
    this.branchPicker = null;
    const history = {
      repo: { root: repo.root, kind: "git" }, label: repo.label, commits: null, loading: true, error: "", more: false, loadingMore: false,
      commit: null, detail: null, detailLoading: false, detailError: "", file: null, preview: null, splitPreview: null, previewJob: null
    };
    this.history = history;
    cx.notify();
    cx.spawn(async cx => {
      try {
        history.commits = await gitHistory(exec, history.repo, { limit: HISTORY_PAGE });
        history.more = history.commits.length === HISTORY_PAGE;
      } catch (error) {
        history.error = errorMessage(error);
      } finally {
        history.loading = false;
        if (this.history === history) cx.notify();
      }
    });
  }

  loadMoreHistory(history, cx) {
    if (history.loadingMore || !history.more) return;
    history.loadingMore = true;
    cx.notify();
    cx.spawn(async cx => {
      try {
        const more = await gitHistory(exec, history.repo, { skip: history.commits.length, limit: HISTORY_PAGE });
        history.commits = [...history.commits, ...more];
        history.more = more.length === HISTORY_PAGE;
      } catch (error) {
        history.error = errorMessage(error);
      } finally {
        history.loadingMore = false;
        if (this.history === history) cx.notify();
      }
    });
  }

  selectCommit(history, commit, cx) {
    const job = {};
    history.commit = commit;
    history.detail = null;
    history.detailError = "";
    history.detailLoading = true;
    history.detailJob = job;
    history.file = null;
    history.preview = null;
    history.splitPreview = null;
    history.previewJob = null;
    cx.notify();
    cx.spawn(async cx => {
      try {
        history.detail = await gitCommit(exec, history.repo, commit.hash);
        if (this.history === history && history.detailJob === job && history.detail.files.length) {
          this.selectHistoryFile(history, history.detail.files[0], cx);
        }
      } catch (error) {
        history.detailError = errorMessage(error);
      } finally {
        history.detailLoading = false;
        if (this.history === history && history.detailJob === job) cx.notify();
      }
    });
  }

  selectHistoryFile(history, file, cx) {
    const job = {};
    history.file = file.path;
    history.preview = null;
    history.splitPreview = null;
    history.previewJob = job;
    cx.notify();
    cx.spawn(async cx => {
      let text;
      try {
        text = await commitFileDiff(exec, history.repo, history.commit.hash, file.path);
      } catch (error) {
        text = errorMessage(error);
      }
      if (this.history !== history || history.previewJob !== job) return;
      history.preview = previewRows(text);
      history.splitPreview = null;
      cx.notify();
    });
  }

  renderHistory(t) {
    const history = this.history;
    return v_flex().size_full().min_h(0).min_w(0)
      .child(h_flex().flex_none().px(10).py(7).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().flex_1().min_w(0).truncate().font_semibold().child("History · " + history.label))
        .child(action("close-history", "Close", t, (_event, cx) => {
          this.history = null;
          cx.notify();
        })))
      .child(h_flex().flex_1().min_h(0).min_w(0)
        .child(div().w("38%").max_w(360).flex_none().h_full().min_h(0).border_r(1).border_color(t.border)
          .child(this.renderHistoryList(history, t)))
        .child(div().flex_1().h_full().min_w(0).min_h(0).child(this.renderHistoryCommit(history, t))));
  }

  renderHistoryList(history, t) {
    if (history.loading) return message("Reading history…", t);
    if (!history.commits) return message(history.error || "No history available.", t);
    const id = "tmr-history";
    return v_flex().size_full().min_h(0)
      .child(div().flex_1().min_h(0).relative()
        .child(v_virtual_list(id, history.commits.length, HISTORY_ROW_HEIGHT, i => history.commits[i].hash,
          range => history.commits.slice(range.start, range.end).map(commit =>
            v_flex().h(HISTORY_ROW_HEIGHT).flex_none().justify_center().px(10).gap(2)
              .when(history.commit?.hash === commit.hash, row => row.bg(t.selected))
              .child(div().min_w(0).truncate().font_medium().child(commit.subject))
              .child(div().min_w(0).truncate().text_size(11).text_color(t.muted)
                .child(commit.short + " · " + commit.author + " · " + commit.date))))
          .size_full().on_item_click((key, cx) => {
            const commit = history.commits.find(commit => commit.hash === key);
            if (commit) this.selectCommit(history, commit, cx);
          }))
        .child(Scrollbar.vertical(id).viewport_from_layout().absolute().inset_0()))
      .when(history.more || Boolean(history.error), el => el.child(
        h_flex().flex_none().px(10).py(7).gap(8).items_center().border_t(1).border_color(t.border)
          .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.muted)
            .child(history.error || "Showing the most recent " + history.commits.length + " commits."))
          .when(history.more, row => row.child(action("history-more", history.loadingMore ? "Loading…" : "Load more", t,
            (_event, cx) => this.loadMoreHistory(history, cx), !history.loadingMore)))));
  }

  renderHistoryCommit(history, t) {
    const commit = history.commit;
    const detail = history.detail;
    if (!commit) return message("Select a commit to see its details.", t);
    if (history.detailLoading) return message("Reading commit…", t);
    if (!detail) return message(history.detailError || "No commit details.", t);
    const body = detail.message.startsWith(commit.subject) ? detail.message.slice(commit.subject.length).replace(/^\n+/, "") : detail.message;
    const files = detail.files;
    const content = v_flex()
      .child(v_flex().flex_none().px(10).py(8).gap(3).border_b(1).border_color(t.border)
        .child(div().font_semibold().child(commit.subject))
        .child(div().text_size(11).text_color(t.muted).child(detail.author + " <" + detail.email + ">"))
        .child(div().text_size(11).text_color(t.muted).child(detail.date.replace("T", " ") + " · " + commit.short))
        .when(Boolean(body), el => el.child(v_flex().pt(4).gap(1).text_size(12)
          .children(body.split(/\r?\n/).map(line => div().child(line || " "))))))
      .child(div().flex_none().px(10).py(6).text_size(11).text_color(t.muted)
        .child(files.length + (files.length === 1 ? " changed file" : " changed files")))
      .children(files.slice(0, FILE_LIMIT).map(file =>
        fileRow(file, detail.lineStats.get(file.path), history.file === file.path, "—", t).id("history-file/" + file.path)
          .on_click((_event, cx) => this.selectHistoryFile(history, file, cx))))
      .when(files.length > FILE_LIMIT, el => el.child(message("Showing the first " + FILE_LIMIT + " of " + files.length + " changed files.", t)));
    return v_flex().size_full().min_h(0).min_w(0)
      .child(div().h("45%").flex_none().min_h(0).child(scroll("tmr-history-commit", content)))
      .child(div().flex_1().min_h(0).min_w(0).child(this.renderHistoryDiff(history, t)));
  }

  renderHistoryDiff(history, t) {
    if (!history.file) return message("Select a file to view its diff.", t);
    const mode = diffMode(false);
    const split = mode === "split";
    const wrap = diffWrap();
    const { shown, width } = diffLayout(history.preview, history, split, wrap);
    return v_flex().id("tmr-history-diff").size_full().min_h(0).min_w(0)
      .on_size_change(({ width }, cx) => {
        const logicalWidth = width / settings().zoom;
        if (history.diffWidth === logicalWidth) return;
        history.diffWidth = logicalWidth;
        cx.notify();
      })
      .child(h_flex().flex_none().min_w(0).px(10).py(6).gap(6).border_b(1).border_color(t.border)
        .children([["unified", "Unified"], ["split", "Split"]].map(([value, label]) =>
          action("history-diff-" + value, label, t, () => setShared("tmr.diffMode.embedded", value), true, mode === value)))
        .child(action("history-diff-wrap", "Wrap", t, () => setShared("tmr.diffWrap", !wrap), true, wrap)))
      .when(split, el => el.child(splitHeader(t)))
      .child(!history.preview ? message("Loading diff…", t) : diffRows("tmr-history-diff/" + mode, shown, width, split, t));
  }

  selectFile(repo, file, cx) {
    const job = {};
    this.repoRoot = repo.root;
    this.selectedFile = file.path;
    this.preview = null;
    this.previewJob = job;
    cx.notify();
    cx.spawn(async cx => {
      let text;
      try {
        // The branch scope shows one patch, from the commit the branch
        // started at; the working tree keeps its staged and unstaged sections.
        const point = this.sinceBranch ? (repo.branch?.point ?? this.diffView?.point ?? null) : null;
        text = point ? await branchFileDiff(exec, readTextFile, repo, point, file) : await fileDiff(exec, readTextFile, repo, file);
      } catch (error) {
        text = errorMessage(error);
      }
      if (this.previewJob !== job) return;
      this.preview = previewRows(text);
      this.splitPreview = null;
      cx.notify();
    });
  }

  emptyScopeMessage() {
    if (this.mode === "git") return "No local changes.";
    if (this.mode === "files") return "This folder has no files.";
    return this.currentDirectoryOnly && this.manifestPath
      ? "No TMR repositories in the current directory." : "No repositories in tmr.yml.";
  }

  renderRepositoryList(t, fileCount) {
    if (!this.mode) return message(this.note || (this.loading ? "Reading the workspace…" : "Open a Herdr workspace with a local folder."), t);

    const branch = this.sinceBranch && this.mode !== "files";
    const git = this.results.filter(repo => repo.kind === "git");
    const branchCount = git.reduce((total, repo) => total + (repo.branch?.files?.length ?? 0), 0);
    // "…" while it is read, "—" until the scope has been opened once.
    const branchState = git.some(repo => repo.branch?.loading) ? "…" : git.some(repo => repo.branch) ? String(branchCount) : "—";

    return v_flex().p(5)
      .child(h_flex().id("all-changes").px(8).py(7).gap(6).items_center().rounded(5)
        .when(this.allChanges && !this.sinceBranch, row => row.bg(t.selected))
        .hover(row => row.bg(t.hover)).cursor_pointer()
        .on_click((_event, cx) => {
          if (this.switching) return;
          this.allChanges = true;
          this.showRepositories = false;
          this.branchPicker = null;
          this.history = null;
          this.setSinceBranch(false, cx);
          cx.notify();
        })
        .child(div().flex_1().font_medium().child(this.mode === "files" ? "All files" : "All changes"))
        .child(div().flex_none().text_size(11).text_color(fileCount ? t.accent : t.muted).child(String(fileCount))))
      .when(this.mode !== "files", el => el.child(h_flex().id("branch-changes").px(8).py(7).gap(6).items_center().rounded(5)
        .when(this.allChanges && this.sinceBranch, row => row.bg(t.selected))
        .hover(row => row.bg(t.hover)).cursor_pointer()
        .on_click((_event, cx) => {
          if (this.switching) return;
          this.allChanges = true;
          this.showRepositories = false;
          this.branchPicker = null;
          this.history = null;
          this.setSinceBranch(true, cx);
          cx.notify();
        })
        .child(div().flex_1().font_medium().child("Branch changes"))
        .child(div().flex_none().text_size(11).text_color(branchCount ? t.accent : t.muted).child(branchState))))
      .when(!this.results.length && !this.allChanges, el => el.child(message(this.emptyScopeMessage(), t)))
      .children(this.results.map(repo => {
        const files = this.filesOf(repo);
        const count = files?.length ?? 0;
        const reading = branch ? repo.kind === "git" && Boolean(repo.branch?.loading) : repo.pending;
        const state = repo.error ? "Error" : reading ? "…" : files ? String(count) : "—";
        return v_flex().id("repo/" + repo.root).px(8).py(6).gap(2).rounded(5)
          .when(!this.allChanges && repo.root === this.repoRoot, el => el.bg(t.selected))
          .hover(el => el.bg(t.hover)).cursor_pointer()
          .on_click((_event, cx) => {
            if (this.switching) return;
            this.allChanges = false;
            this.showRepositories = false;
            this.selectRepo(repo.root);
            cx.notify();
          })
          .child(h_flex().gap(6).items_center()
            .child(div().flex_1().min_w(0).truncate().font_medium().child(repo.name))
            .child(div().flex_none().text_size(11).text_color(repo.error ? t.ansi1 : count ? t.accent : t.muted).child(state)))
          .child(div().text_size(11).text_color(t.muted).truncate().child(repo.label))
          .child(repositoryVersion(repo, t));
      }));
  }

  openFile(repo, file, cx) {
    if (this.switching || this.updateReport?.running) return;
    this.branchPicker = null;
    this.showUpdateReport = false;
    this.history = null;
    if (this.panel) {
      const panelWidth = layoutNode(layout(), "panel")?.size?.px;
      if ((this.panelWidth ?? panelWidth ?? 0) < PANEL_SPLIT_MIN) {
        this.openDiffDialog(repo, file);
        cx.notify();
        return;
      }
    }
    this.selectFile(repo, file, cx);
  }

  // The tmr-nvim extension is optional. Its folder says whether it is installed; without it TMR
  // opens files in its own viewer.
  async detectNvim(cx) {
    if (checking()) return;
    const installed = await readTextFile(appHome() + "/mods/tmr-nvim/mod.json").then(text => text !== null, () => false);
    if (installed === this.nvimAvailable) return;
    this.nvimAvailable = installed;
    cx.notify();
  }

  // With the tmr-nvim extension: hand the file to it and it opens the tab's Neovim pane.
  // Without it: TMR's own viewer shows the file.
  openFileInEditor(repo, file) {
    const target = repo.root.replace(/\/+$/, "") + "/" + file.path.replaceAll("\\", "/");
    if (!this.nvimAvailable) {
      const title = this.allChanges || this.diffView ? repo.label + " / " + file.path : file.path;
      openOverlay({ mod: "tmr", kind: "dialog", width: 0.8, height: 0.84, props: { viewer: { path: target, title } } });
      return;
    }
    const here = focused();
    const tab = this.panel ? here?.tab : this.tabId;
    if (!tab) {
      notify({ title: "TMR", body: "Open a tab first.", level: "warning" });
      return;
    }
    openOverlay({ mod: "tmr-nvim", kind: "popup", at: "pointer", frame: "none", width: 1, height: 1,
      props: { request: { action: "open", tab, path: target } } });
  }

  openDiffDialog(repo, file) {
    openOverlay({ mod: "tmr", kind: "dialog", width: 0.84, height: 0.82,
      props: { diffView: { repo: { root: repo.root, label: repo.label, kind: repo.kind }, file,
        sinceBranch: this.sinceBranch && Boolean(repo.branch?.point), point: repo.branch?.point ?? null } } });
  }

  renderFileRow(repo, file, t) {
    const stats = (this.sinceBranch ? repo.branch?.lineStats : repo.lineStats)
      ?.get(repo.kind === "svn" ? file.path.replaceAll("\\", "/") : file.path);
    const empty = repo.kind === "svn" && file.code[0] === "." && file.code[1] !== "S" ? "Properties" : "—";
    return fileRow(file, stats, this.repoRoot === repo.root && this.selectedFile === file.path, empty, t);
  }

  renderAllChanges(t) {
    const rows = [];
    let errors = 0;
    const branch = this.sinceBranch && this.mode !== "files";
    for (const repo of this.results) {
      if (repo.error) errors++;
      const files = this.filesOf(repo) ?? [];
      if (!branch && !files.length) continue;
      rows.push({ key: JSON.stringify([repo.root]), repo, count: files.length });
      if (branch && !files.length) rows.push({ key: JSON.stringify([repo.root, "note"]), repo, note: this.branchNote(repo) });
      for (const file of files) {
        rows.push({ key: JSON.stringify([repo.root, file.path]), repo, file });
      }
    }
    const statusWarning = errors ? `Status unavailable for ${errors} ${errors === 1 ? "repository" : "repositories"}.` : "";
    const plain = this.mode === "files";
    const empty = this.loading ? (plain ? "Reading the folder…" : "Reading repository status…") : this.results.length
      ? statusWarning || (plain ? "This folder has no files." : "No local changes.") : this.emptyScopeMessage();
    const id = "tmr-all-files";

    return v_flex().size_full().min_h(0)
      .child(h_flex().flex_none().px(10).py(7).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().flex_1().min_w(0).truncate().font_semibold().child(plain ? "All files" : branch ? "Branch changes" : "All changes"))
        .when(this.mode !== "files", el => el.child(this.renderChangesScope(t))))
      .child(rows.length === 0 ? message(empty, t) : div().flex_1().min_h(0).relative()
        .child(v_virtual_list(id, rows.length, branch ? rows.map(row => row.file || row.note ? FILE_ROW_HEIGHT : GROUP_HEIGHT) : FILE_ROW_HEIGHT,
          i => rows[i].key,
          range => rows.slice(range.start, range.end).map(({ repo, file, note, count }) => file
            ? this.renderFileRow(repo, file, t)
            : note
              ? h_flex().h(FILE_ROW_HEIGHT).px(8).items_center().text_size(11).text_color(t.muted)
                .child(div().min_w(0).truncate().child(note))
              : branch
                ? v_flex().h(GROUP_HEIGHT).flex_none().justify_center().px(8).gap(1).bg(t.raised)
                  .child(h_flex().gap(6).items_center()
                    .child(div().flex_1().min_w(0).truncate().font_medium().child(repo.label))
                    .when(Boolean(repo.branchName), el => el.child(revisionLabel(repo, t).text_size(11).max_w("55%")))
                    .child(div().flex_none().text_size(11).text_color(t.muted).child(String(count))))
                  .when(Boolean(this.branchSummary(repo)), el => el.child(div().text_size(11).text_color(t.dim).truncate().child(this.branchSummary(repo))))
                : h_flex().h(FILE_ROW_HEIGHT).px(8).gap(6).items_center().bg(t.raised)
                  .child(div().flex_1().min_w(0).truncate().font_medium().child(repo.label))
                  .when(Boolean(repo.branchName), el => el.child(revisionLabel(repo, t).text_size(11).max_w("55%")))
                  .child(div().flex_none().text_size(11).text_color(t.muted).child(String(count)))))
          .size_full().on_item_click((key, cx) => {
            const row = rows.find(row => row.key === key);
            if (row?.file) this.openFile(row.repo, row.file, cx);
          }))
        .child(Scrollbar.vertical(id).viewport_from_layout().absolute().inset_0()))
      .when(rows.length > 0 && errors > 0, el => el.child(message(statusWarning, t)));
  }

  renderFiles(repo, t) {
    const branch = this.sinceBranch && repo.kind === "git";
    const files = this.filesOf(repo) ?? [];
    const plain = repo.kind === "files";
    const status = branch ? this.branchNote(repo)
      : repo.error || (repo.pending ? (plain ? "Reading the folder…" : "Reading repository status…")
        : plain ? "This folder has no files." : "No local changes.");
    const list = files.length === 0 ? message(status, t)
      : v_flex().children(files.slice(0, FILE_LIMIT).map(file =>
        this.renderFileRow(repo, file, t).id("file/" + file.path)
          .on_click((_event, cx) => this.openFile(repo, file, cx))));
    return v_flex().size_full().min_h(0)
      .child(v_flex().flex_none().px(10).py(7).gap(2).border_b(1).border_color(t.border)
        .child(h_flex().gap(8).items_center()
          .child(div().flex_1().min_w(0).truncate().font_semibold().child(repo.label))
          .when(repo.kind === "git" && !repo.error && Boolean(repo.revision), el => el.child(
            action("open-branches", "Branches…", t, (_event, cx) => this.openBranches(repo, cx), !this.busy)))
          .when(repo.kind === "git" || repo.kind === "svn", el => el.child(
            action("update-repository", "Update", t, (_event, cx) => this.runRepos("update", repo.root, cx),
              !this.busy && !this.loading))))
        .child(h_flex().flex_wrap().gap(6).items_center()
          .child(div().flex_1().min_w(0).child(repositoryVersion(repo, t)))
          .when(repo.kind === "git", el => el.child(
            action("rebase-repository", "Rebase", t, (_event, cx) => this.runRepos("rebase", repo.root, cx),
              !this.busy && !this.loading)))
          .when(repo.kind === "git" && !repo.error, el => el.child(
            action("open-history", "History", t, (_event, cx) => this.openHistory(repo, cx), !this.busy))))
          .when(repo.kind === "git", el => el.child(this.renderChangesScope(t)))
        .when(branch, el => el.child(div().text_size(11).text_color(t.muted).truncate().child(this.branchSummary(repo)))))
      .child(div().flex_1().min_h(0).relative()
        .child(scroll("tmr-files/" + repo.root, list)))
      .when(files.length > FILE_LIMIT, el => el.child(message("Showing the first " + FILE_LIMIT + " of " + files.length + " changed files.", t)));
  }

  renderPreview(repo, t) {
    if (!this.selectedFile) return message("Select a changed file to view its diff.", t);
    const modeKey = this.diffView ? "tmr.diffMode.expanded" : "tmr.diffMode.embedded";
    const mode = diffMode(Boolean(this.diffView));
    const split = mode === "split";
    const wrap = diffWrap();
    const { shown, width } = diffLayout(this.preview, this, split, wrap);
    const id = "tmr-diff/" + mode;
    const file = this.filesOf(repo)?.find(file => file.path === this.selectedFile);
    const selected = this.panel && file;
    const openable = file && !/[D!~]/.test(file.code);
    return v_flex().id("tmr-diff-preview").size_full().min_h(0).min_w(0)
      .on_size_change(({ width }, cx) => {
        const logicalWidth = width / settings().zoom;
        if (this.diffWidth === logicalWidth) return;
        this.diffWidth = logicalWidth;
        cx.notify();
      })
      .child(v_flex().flex_none().min_w(0).px(10).py(6).gap(6).border_b(1).border_color(t.border)
        .child(div().font_semibold().truncate().child(this.allChanges || this.diffView ? repo.label + " / " + this.selectedFile : this.selectedFile))
        .when(this.sinceBranch && !this.diffView && Boolean(repo.branch?.point), el => el.child(
          div().text_size(11).text_color(t.muted).truncate().child(this.branchSummary(repo))))
        .child(h_flex().gap(4).items_center()
          .children([["unified", "Unified"], ["split", "Split"]].map(([value, label]) =>
            action("diff-" + value, label, t, () => setShared(modeKey, value), true, mode === value)))
          .child(action("diff-wrap", "Wrap", t, () => setShared("tmr.diffWrap", !wrap), true, wrap))
          .child(div().flex_1())
          .when(Boolean(openable), el => el.child(action(this.nvimAvailable ? "open-in-nvim" : "open-file",
            this.nvimAvailable ? "Open in nvim" : "Open file", t, () => this.openFileInEditor(repo, file))))
          .when(Boolean(selected), el => el.child(action("expand-diff", "Expand", t, () => this.openDiffDialog(repo, selected))))
          .when(Boolean(this.diffView), el => el.child(action("close-diff", "Close", t, () => closeOverlay(props().overlay))))
          .when(this.panel, el => el.child(action("close-diff", "Close", t, (_event, cx) => {
            this.clearPreview();
            cx.notify();
          })))))
      .when(split, el => el.child(splitHeader(t)))
      .child(!this.preview ? message("Loading diff…", t) : diffRows(id, shown, width, split, t));
  }

  renderScope(t, enabled) {
    return h_flex().gap(3).flex_none()
      .child(action("tmr-scope-all", "All repositories", t, (_event, cx) => this.setDirectoryScope(false, cx),
        enabled, !this.currentDirectoryOnly))
      .child(action("tmr-scope-directory", "Current directory", t, (_event, cx) => this.setDirectoryScope(true, cx),
        enabled, this.currentDirectoryOnly));
  }

  renderRefresh(t) {
    return action("tmr-refresh", this.loading ? "Refreshing…" : "Refresh", t,
      (_event, cx) => this.refresh(cx), !this.loading && !this.busy);
  }

  renderRun(kind, t) {
    const run = RUNS[kind];
    const label = this.updateReport?.running && this.updateReport.kind === kind
      ? run.running : this.currentDirectoryOnly ? run.label + " in scope" : run.label + " all";
    return action("tmr-" + kind + "-all", label, t,
      (_event, cx) => this.runRepos(kind, null, cx), !this.loading && !this.busy && this.results.length > 0);
  }

  renderPanel(cx, t) {
    const root = v_flex().id("tmr-panel").size_full().min_h(0).min_w(0).overflow_hidden()
      .bg(t.background).text_color(t.foreground).text_size(13)
      .on_size_change(({ width }, cx) => {
        const logicalWidth = width / (settings().zoom || 1);
        if (this.panelWidth === logicalWidth) return;
        this.panelWidth = this.width = logicalWidth;
        cx.notify();
      })
      .when(Boolean(this.drag), el => this.followDrag(el));
    if (!checking() && (!this.panelReady || (focused()?.space ?? null) !== this.spaceId)) {
      const writing = this.switching || this.updateReport?.running;
      if (!writing && !this.panelSync) {
        this.panelSync = cx.timer.after(0, cx => {
          this.panelSync = null;
          if (this.visible()) this.syncPanelSpace(cx);
        });
      }
      return root.child(message(writing ? "Finishing work in the previous space…" : "Reading the workspace…", t));
    }

    const repo = this.results.find(repo => repo.root === this.repoRoot);
    const fileCount = this.results.reduce((total, repo) => total + (repo.files?.length ?? 0), 0);
    const scopeEnabled = Boolean(this.mode === "tmr" && !this.loading && !this.busy);
    const showDiff = Boolean(repo && this.selectedFile);
    const where = this.manifestPath || this.results[0]?.root || "";
    root.child(v_flex().flex_none().min_w(0).px(10).py(7).gap(6).border_b(1).border_color(t.border)
      .child(h_flex().gap(5).items_center()
        .child(div().flex_1().font_semibold().child(this.title()))
        .child(this.renderRefresh(t))
        .when(this.mode !== "files", el => el
          .child(this.renderRun("update", t))
          .child(this.renderRun("rebase", t))))
      .child(div().truncate().text_size(11).text_color(t.muted).tooltip(where).child(where))
      .when(this.mode === "tmr", el => el
        .child(this.renderScope(t, scopeEnabled))
        .child(h_flex().items_center().gap(6)
          .child(action("tmr-panel-repositories", this.showRepositories ? "Back to changes" : "Repositories", t, (_event, cx) => {
            this.showRepositories = !this.showRepositories;
            this.branchPicker = null;
            this.showUpdateReport = false;
            this.history = null;
            cx.notify();
          }, !this.switching && !this.updateReport?.running))
          .child(div().flex_1().text_right().text_size(11).text_color(t.muted)
            .child(fileCount + (fileCount === 1 ? " changed file" : " changed files"))))));

    const body = v_flex().flex_1().min_h(0).min_w(0);
    if (this.showUpdateReport) body.child(this.renderUpdateReport(t));
    else if (this.branchPicker && repo) body.child(this.renderBranchPicker(repo, t));
    else if (this.history) body.child(this.renderHistory(t));
    else if (this.showRepositories || !this.mode) {
      body.child(scroll("tmr-panel-repositories", this.renderRepositoryList(t, fileCount)));
    } else {
      const widths = this.columnWidths();
      body.child(h_flex().flex_1().min_h(0).min_w(0)
        .child(div().h_full().min_h(0).min_w(0)
          .when(showDiff, el => el.w(widths.list).flex_none())
          .when(!showDiff, el => el.flex_1())
          .child(this.allChanges || !repo ? this.renderAllChanges(t) : this.renderFiles(repo, t)))
        .when(showDiff, el => el
          .child(this.divider("tmr-split-list", "list", t))
          .child(div().flex_1().h_full().min_h(0).min_w(0).child(this.renderPreview(repo, t)))));
    }
    return root.child(body);
  }

  render(cx) {
    const t = theme();
    if (this.viewer) return this.viewer.render(cx);
    if (this.panel) return this.renderPanel(cx, t);
    if (this.diffView) return v_flex().size_full().min_h(0).min_w(0).bg(t.background).text_color(t.foreground).text_size(13)
      .child(this.renderPreview(this.diffView.repo, t));
    const repo = this.results.find(repo => repo.root === this.repoRoot);
    const changed = this.results.filter(repo => repo.files?.length).length;
    const fileCount = this.results.reduce((total, repo) => total + (repo.files?.length ?? 0), 0);
    const showAllChanges = Boolean(this.allChanges && this.mode === "tmr");
    const scopeEnabled = Boolean(this.mode === "tmr" && !this.loading && !this.busy);
    const where = this.manifestPath || this.results[0]?.root || "";
    const widths = this.columnWidths();
    return v_flex().id("tmr").size_full().min_h(0).min_w(0).overflow_hidden()
      .bg(t.background).text_color(t.foreground).text_size(13)
      .on_size_change(({ width }, cx) => this.measure(width, cx))
      .when(Boolean(this.drag), el => this.followDrag(el))
      .child(h_flex().flex_none().h(43).px(10).gap(12).items_center().border_b(1).border_color(t.border)
        .child(div().flex_none().font_semibold().child(this.title()))
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.muted).child(where))
        .when(this.mode === "tmr", el => el.child(this.renderScope(t, scopeEnabled)))
        .when(this.mode === "tmr", el => el.child(div().flex_none().text_size(11).text_color(t.muted)
          .child(changed + " changed / " + this.results.length + " repos")))
        .child(this.renderRefresh(t))
        .when(this.mode !== "files", el => el
          .child(this.renderRun("update", t))
          .child(this.renderRun("rebase", t))))
      .child(h_flex().flex_1().min_h(0).min_w(0)
        .child(div().w(widths.sidebar).flex_none().h_full().min_h(0)
          .child(scroll("tmr-repositories", this.renderRepositoryList(t, fileCount))))
        .child(this.divider("tmr-split-repositories", "sidebar", t))
        .when(showAllChanges || Boolean(repo), el => el
          .child(div().w(widths.files).flex_none().h_full().min_h(0)
            .child(showAllChanges ? this.renderAllChanges(t) : this.renderFiles(repo, t)))
          .child(this.divider("tmr-split-files", "files", t)))
        .child(div().flex_1().h_full().min_w(0).min_h(0)
          .child(this.showUpdateReport ? this.renderUpdateReport(t)
            : this.branchPicker && repo ? this.renderBranchPicker(repo, t)
              : this.history ? this.renderHistory(t)
              : repo || showAllChanges ? this.renderPreview(repo, t) : div())));
  }

  async close() {
    this.viewer?.close?.();
  }
}

