import { View, div } from "gpui-kit";
import { h_flex, v_flex, Scrollbar, v_virtual_list } from "gpui-base";
import { checking, exec, focused, panes, props, readTextFile, settings, spaces, theme, window } from "herdr";
import { fileDiff, findManifest, repoStatus } from "./scan.js";

const REFRESH_INTERVAL = 30000;
const STATUS_WORKERS = 3;
const FILE_LIMIT = 1000;
const PREVIEW_LIMIT = 400000;
const EXACT_MOD_NAME = "tmr-changes";

function errorMessage(error) {
  return error?.message || String(error);
}

function action(id, label, t, onClick) {
  return div().id(id).flex_none().px(9).py(4).rounded(5).text_size(12)
    .bg(t.raised).text_color(t.foreground).hover(el => el.bg(t.hover))
    .cursor_pointer().on_click(onClick).child(label);
}

function scroll(id, content) {
  return div().relative().size_full().min_w(0).min_h(0)
    .child(v_flex().id(id).absolute().inset_0().overflow_y_scroll().child(content))
    .child(Scrollbar.vertical(id).absolute().inset_0());
}

function message(text, t) {
  return div().p(12).text_size(12).text_color(t.muted).child(text);
}

function previewLines(text) {
  if (!text) return ["No text diff available."];
  const lines = text.slice(0, PREVIEW_LIMIT).replace(/\r\n/g, "\n").replace(/\t/g, "    ").split("\n");
  if (text.length > PREVIEW_LIMIT) lines.push("Preview truncated.");
  return lines;
}

export default class TmrChanges extends View {
  init(_props, cx) {
    this.results = [];
    this.nextRefresh = 0;
    if (checking()) return;
    const active = spaces().find(space => space.active);
    this.spaceId = active?.id;
    this.tabId = focused()?.tab ?? active?.tabs.find(tab => tab.active)?.id;
    this.refresh(cx);
    cx.timer.every(2000, cx => {
      if (window()?.active === false || window()?.visible === false || !this.visible()) return;
      if (Date.now() >= this.nextRefresh) this.refresh(cx);
    });
  }

  visible() {
    const here = focused();
    const paneId = props()?.pane;
    const pane = paneId && panes().find(pane => pane.pane === paneId && pane.mod === EXACT_MOD_NAME);
    return here?.space === this.spaceId && here?.tab === (pane?.tab ?? this.tabId);
  }

  refresh(cx) {
    if (this.loading) return;
    const space = spaces().find(space => space.id === this.spaceId);
    const start = props()?.cwd || space?.folder || focused()?.cwd;
    this.nextRefresh = Date.now() + REFRESH_INTERVAL;
    if (!start) {
      this.note = "Open a Herdr workspace with a local folder.";
      cx.notify();
      return;
    }
    if (space?.machine || start.startsWith("/")) {
      this.note = "Open a local Windows workspace for TMR Changes.";
      cx.notify();
      return;
    }

    this.loading = true;
    this.note = "";
    cx.notify();
    cx.spawn(async cx => {
      try {
        const manifest = await findManifest(start, readTextFile);
        if (!manifest) {
          this.results = [];
          this.manifestPath = "";
          this.note = "No tmr.yml found above " + start;
          return;
        }
        this.manifestPath = manifest.path;
        const previous = new Map(this.results.map(repo => [repo.root, repo]));
        const repos = manifest.repos.map(repo => {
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
            const repo = repos[cursor++];
            try {
              Object.assign(repo, await repoStatus(exec, repo), { error: "" });
            } catch (error) {
              Object.assign(repo, { error: errorMessage(error), revision: "", tracking: "", files: [] });
            }
            repo.pending = false;
            cx.notify();
          }
        }));
        if (!this.repoRoot) this.selectRepo((repos.find(repo => repo.files?.length) ?? repos[0])?.root);
        const selected = repos.find(repo => repo.root === this.repoRoot);
        if (this.selectedFile) {
          const file = selected?.files?.find(file => file.path === this.selectedFile);
          if (file) this.selectFile(selected, file, cx);
          else this.selectRepo(this.repoRoot);
        }
      } catch (error) {
        this.results = [];
        this.manifestPath = "";
        this.selectRepo(null);
        this.note = errorMessage(error);
      } finally {
        this.loading = false;
        this.nextRefresh = Date.now() + REFRESH_INTERVAL;
        cx.notify();
      }
    });
  }

  selectRepo(root) {
    this.repoRoot = root;
    this.selectedFile = null;
    this.preview = null;
    this.previewJob = null;
  }

  selectFile(repo, file, cx) {
    const job = {};
    this.selectedFile = file.path;
    this.preview = null;
    this.previewJob = job;
    cx.notify();
    cx.spawn(async cx => {
      let text;
      try {
        text = await fileDiff(exec, readTextFile, repo, file);
      } catch (error) {
        text = errorMessage(error);
      }
      if (this.previewJob !== job) return;
      this.preview = previewLines(text);
      cx.notify();
    });
  }

  renderRepositoryList(t) {
    if (!this.results.length) return message(this.note || (this.loading ? "Reading tmr.yml…" : "No repositories in tmr.yml."), t);
    return v_flex().p(5).children(this.results.map(repo => {
      const count = repo.files?.length ?? 0;
      const state = repo.error ? "Error" : repo.files ? String(count) : repo.pending ? "…" : "—";
      return v_flex().id("repo/" + repo.root).px(8).py(6).gap(2).rounded(5)
        .when(repo.root === this.repoRoot, el => el.bg(t.selected))
        .hover(el => el.bg(t.hover)).cursor_pointer()
        .on_click((_event, cx) => { this.selectRepo(repo.root); cx.notify(); })
        .child(h_flex().gap(6).items_center()
          .child(div().flex_1().min_w(0).truncate().font_medium().child(repo.name))
          .child(div().flex_none().text_size(11).text_color(repo.error ? t.ansi1 : count ? t.accent : t.muted).child(state)))
        .child(div().text_size(11).text_color(t.muted).truncate().child(repo.label))
        .child(div().text_size(11).text_color(t.dim).truncate().child([repo.kind.toUpperCase(), repo.revision, repo.tracking].filter(Boolean).join(" · ")));
    }));
  }

  renderFiles(repo, t) {
    if (!repo) return div();
    const files = repo.files ?? [];
    const status = repo.error || (repo.pending ? "Reading repository status…" : "No local changes.");
    const list = files.length === 0 ? message(status, t)
      : v_flex().children(files.slice(0, FILE_LIMIT).map(file =>
        h_flex().id("file/" + file.path).w_full().h(26).flex_none().items_center().px(8).gap(7)
          .when(this.selectedFile === file.path, row => row.bg(t.selected))
          .hover(row => row.bg(t.hover)).cursor_pointer()
          .on_click((_event, cx) => this.selectFile(repo, file, cx))
          .child(div().flex_none().w(23).text_size(11).text_color(t.accent).child(file.code))
          .child(div().min_w(0).flex_1().truncate().child(file.path))));
    return v_flex().size_full().min_h(0)
      .child(v_flex().flex_none().px(10).py(7).gap(2).border_b(1).border_color(t.border)
        .child(div().truncate().font_semibold().child(repo.label))
        .child(div().truncate().text_color(t.muted).text_size(11)
          .child([repo.kind.toUpperCase(), repo.revision, repo.tracking].filter(Boolean).join(" · "))))
      .child(div().flex_1().min_h(0).relative()
        .child(scroll("tmr-files/" + repo.root, list)))
      .when(files.length > FILE_LIMIT, el => el.child(message("Showing the first " + FILE_LIMIT + " of " + files.length + " changed files.", t)));
  }

  renderPreview(t) {
    if (!this.selectedFile) return message("Select a changed file to view its diff.", t);
    const lines = this.preview;
    if (!lines) return message("Loading diff…", t);
    const fontSize = 12;
    const longLine = lines.reduce((max, line) => Math.max(max, line.length), 0);
    return v_flex().size_full().min_h(0).min_w(0)
      .child(div().flex_none().px(10).py(7).border_b(1).border_color(t.border)
        .font_semibold().truncate().child(this.selectedFile))
      .child(div().flex_1().min_h(0).min_w(0).relative().font_family(settings().font_family ?? "JetBrains Mono")
        .child(div().id("tmr-diff-x").size_full().overflow_x_scrollbar()
          .child(div().w_full().h_full().min_w(Math.max(240, Math.min(24000, longLine * fontSize + 24)))
            .child(v_virtual_list("tmr-diff", lines.length, 21, i => String(i),
              range => lines.slice(range.start, range.end).map(line => div().w_full().h(21).px(9)
                .text_size(fontSize)
                .text_color(line[0] === "+" ? t.ansi2 : line[0] === "-" ? t.ansi1 : line.startsWith("@@") ? t.accent : t.foreground)
                .child(line || " "))).size_full())))
        .child(Scrollbar.vertical("tmr-diff").viewport_from_layout().absolute().inset_0()));
  }

  render() {
    const t = theme();
    const repo = this.results.find(repo => repo.root === this.repoRoot);
    const changed = this.results.filter(repo => repo.files?.length).length;
    return v_flex().id("tmr-changes").size_full().min_h(0).min_w(0).overflow_hidden()
      .bg(t.background).text_color(t.foreground).text_size(13)
      .child(h_flex().flex_none().h(43).px(10).gap(12).items_center().border_b(1).border_color(t.border)
        .child(div().flex_none().font_semibold().child("TMR Changes"))
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.muted).child(this.manifestPath ?? ""))
        .when(this.results.length > 0, el => el.child(div().flex_none().text_size(11).text_color(t.muted)
          .child(changed + " changed / " + this.results.length + " repos")))
        .child(action("tmr-refresh", this.loading ? "Refreshing…" : "Refresh", t, (_event, cx) => this.refresh(cx))))
      .child(h_flex().flex_1().min_h(0).min_w(0)
        .child(div().w(226).flex_none().h_full().min_h(0).border_r(1).border_color(t.border)
          .child(scroll("tmr-repositories", this.renderRepositoryList(t))))
        .when(Boolean(repo), el => el
          .child(div().w(320).flex_none().h_full().min_h(0).border_r(1).border_color(t.border)
            .child(this.renderFiles(repo, t)))
          .child(div().flex_1().h_full().min_w(0).min_h(0).child(this.renderPreview(t)))));
  }
}
