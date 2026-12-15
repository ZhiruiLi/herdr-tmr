import { View, div } from "gpui-kit";
import { h_flex, v_flex, Input, InputState, Scrollbar, v_virtual_list } from "gpui-base";
import { checking, exec, focused, panes, props, readTextFile, settings, spaces, theme, window } from "herdr";
import { fileDiff, findManifest, gitBranches, readProjects, reposInDirectory, repoStatus, switchGitBranch, updateRepository } from "./scan.js";

const REFRESH_INTERVAL = 30000;
const STATUS_WORKERS = 3;
const FILE_LIMIT = 1000;
const FILE_ROW_HEIGHT = 26;
const BRANCH_LIMIT = 200;
const PREVIEW_LIMIT = 400000;
// Herdr shares module state between copies of a mod, including tabs for the same manifest.
const activeWrites = new Set();

function errorMessage(error) {
  return error?.message || String(error);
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

function previewLines(text) {
  if (!text) return ["No text diff available."];
  const lines = text.slice(0, PREVIEW_LIMIT).replace(/\r\n/g, "\n").replace(/\t/g, "    ").split("\n");
  if (text.length > PREVIEW_LIMIT) lines.push("Preview truncated.");
  return lines;
}

export default class Tmr extends View {
  init(_props, cx) {
    this.results = [];
    this.manifestRepos = [];
    this.allChanges = false;
    this.nextRefresh = 0;
    if (checking()) return;
    const paneId = props()?.pane;
    const pane = paneId && panes().find(pane => pane.pane === paneId);
    const space = spaces().find(space => pane ? space.tabs.some(tab => tab.id === pane.tab) : space.active);
    this.spaceId = space?.id;
    this.tabId = pane?.tab ?? space?.tabs.find(tab => tab.active)?.id;
    this.scopeStorageKey = this.spaceId ? "repository-scope/" + this.spaceId : null;
    this.currentDirectoryOnly = Boolean(this.scopeStorageKey && localStorage.getItem(this.scopeStorageKey) === "directory");
    this.refresh(cx);
    cx.timer.every(2000, cx => {
      if (window()?.active === false || window()?.visible === false || !this.visible()) return;
      if (Date.now() >= this.nextRefresh) this.refresh(cx);
    });
  }

  visible() {
    const here = focused();
    return here?.space === this.spaceId && here?.tab === this.tabId;
  }

  get busy() {
    return this.switching || this.updateReport?.running || activeWrites.has(this.manifestPath?.toLowerCase());
  }

  setDirectoryScope(currentDirectoryOnly, cx) {
    if (this.busy || this.loading || !this.manifestPath || this.currentDirectoryOnly === currentDirectoryOnly) return;
    this.currentDirectoryOnly = currentDirectoryOnly;
    if (this.scopeStorageKey) localStorage.setItem(this.scopeStorageKey, currentDirectoryOnly ? "directory" : "all");
    this.showUpdateReport = false;
    this.refresh(cx);
  }

  refresh(cx) {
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
    if (space?.machine || start.startsWith("/")) {
      this.note = "Open a local Windows workspace for TMR.";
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
          this.manifestRepos = [];
          this.manifestPath = "";
          this.selectRepo(null);
          this.note = "No tmr.yml found above " + start;
          return;
        }
        this.manifestPath = manifest.path;
        this.manifestDirectory = manifest.directory;
        this.workspaceDirectory = start;
        this.manifestRepos = manifest.repos;
        const previous = new Map(this.results.map(repo => [repo.root, repo]));
        const scoped = this.currentDirectoryOnly ? reposInDirectory(manifest.repos, start) : manifest.repos;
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
        this.manifestRepos = [];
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
    if (this.switching) return;
    this.repoRoot = root;
    this.selectedFile = null;
    this.preview = null;
    this.previewJob = null;
    this.branchPicker = null;
  }

  openBranches(repo, cx) {
    if (this.busy) return;
    this.showUpdateReport = false;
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
    if (this.branchPicker !== picker || !branch || branch.current || this.busy || this.loading || repo.error) return;
    const key = this.manifestPath.toLowerCase();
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
        this.refresh(cx);
      }
    });
  }

  updateRepos(repoRoot, cx) {
    if (this.loading || this.busy || !this.manifestPath || !this.results.length) return;
    const manifestPath = this.manifestPath;
    const manifestDirectory = this.manifestDirectory;
    const scopeDirectory = this.currentDirectoryOnly ? this.workspaceDirectory : null;
    const key = manifestPath.toLowerCase();
    const report = { running: true, rows: [], total: 0 };
    this.updateReport = report;
    this.showUpdateReport = true;
    this.branchPicker = null;
    activeWrites.add(key);
    cx.notify();
    cx.spawn(async cx => {
      try {
        const text = await readTextFile(manifestPath);
        if (text === null) throw new Error("The TMR manifest is missing.");
        const repos = readProjects(manifestDirectory, text);
        const scope = scopeDirectory ? reposInDirectory(repos, scopeDirectory) : repos;
        const targets = repoRoot ? scope.filter(repo => repo.root === repoRoot) : scope;
        if (!targets.length) throw new Error(repoRoot ? "The selected repository is no longer in scope."
          : scopeDirectory ? "No TMR repositories in the current directory." : "No repositories in tmr.yml.");
        report.total = targets.length;
        for (const repo of targets) {
          const row = { root: repo.root, label: repo.label, state: "Updating…", detail: "" };
          report.rows.push(row);
          cx.notify();
          try {
            Object.assign(row, await updateRepository(exec, repo, repos));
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
        this.refresh(cx);
      }
    });
  }

  renderUpdateReport(t) {
    const report = this.updateReport;
    const finished = report.rows.filter(row => row.state !== "Updating…").length;
    const issues = report.rows.filter(row => ["Failed", "Skipped", "Conflicts"].includes(row.state)).length;
    const summary = report.running
      ? "Updating repositories · " + finished + " / " + report.total
      : "Update results · " + finished + " processed" + (issues ? " · " + issues + " need attention" : "");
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
        text = await fileDiff(exec, readTextFile, repo, file);
      } catch (error) {
        text = errorMessage(error);
      }
      if (this.previewJob !== job) return;
      this.preview = previewLines(text);
      cx.notify();
    });
  }

  emptyScopeMessage() {
    return this.currentDirectoryOnly && this.manifestPath
      ? "No TMR repositories in the current directory." : "No repositories in tmr.yml.";
  }

  renderRepositoryList(t, fileCount) {
    if (!this.manifestPath) return message(this.note || (this.loading ? "Reading tmr.yml…" : this.emptyScopeMessage()), t);

    return v_flex().p(5)
      .child(h_flex().id("all-changes").px(8).py(7).gap(6).items_center().rounded(5)
        .when(this.allChanges, row => row.bg(t.selected))
        .hover(row => row.bg(t.hover)).cursor_pointer()
        .on_click((_event, cx) => {
          if (this.switching) return;
          this.allChanges = true;
          this.branchPicker = null;
          cx.notify();
        })
        .child(div().flex_1().font_medium().child("All changes"))
        .child(div().flex_none().text_size(11).text_color(fileCount ? t.accent : t.muted).child(String(fileCount))))
      .when(!this.results.length && !this.allChanges, el => el.child(message(this.emptyScopeMessage(), t)))
      .children(this.results.map(repo => {
        const count = repo.files?.length ?? 0;
        const state = repo.error ? "Error" : repo.files ? String(count) : repo.pending ? "…" : "—";
        return v_flex().id("repo/" + repo.root).px(8).py(6).gap(2).rounded(5)
          .when(!this.allChanges && repo.root === this.repoRoot, el => el.bg(t.selected))
          .hover(el => el.bg(t.hover)).cursor_pointer()
          .on_click((_event, cx) => {
            if (this.switching) return;
            this.allChanges = false;
            this.selectRepo(repo.root);
            cx.notify();
          })
          .child(h_flex().gap(6).items_center()
            .child(div().flex_1().min_w(0).truncate().font_medium().child(repo.name))
            .child(div().flex_none().text_size(11).text_color(repo.error ? t.ansi1 : count ? t.accent : t.muted).child(state)))
          .child(div().text_size(11).text_color(t.muted).truncate().child(repo.label))
          .child(div().text_size(11).text_color(t.dim).truncate().child([repo.kind.toUpperCase(), repo.revision, repo.tracking].filter(Boolean).join(" · ")));
      }));
  }

  openFile(repo, file, cx) {
    if (this.switching || this.updateReport?.running) return;
    this.branchPicker = null;
    this.showUpdateReport = false;
    this.selectFile(repo, file, cx);
  }

  renderFileRow(repo, file, t) {
    return h_flex().w_full().h(FILE_ROW_HEIGHT).flex_none().items_center().px(8).gap(7)
      .when(this.repoRoot === repo.root && this.selectedFile === file.path, row => row.bg(t.selected))
      .hover(row => row.bg(t.hover)).cursor_pointer()
      .child(div().flex_none().w(23).text_size(11).text_color(t.accent).child(file.code))
      .child(div().min_w(0).flex_1().truncate().child(file.path));
  }

  renderAllChanges(t) {
    const rows = [];
    let errors = 0;
    for (const repo of this.results) {
      if (repo.error) errors++;
      if (!repo.files?.length) continue;
      rows.push({ key: JSON.stringify([repo.root]), repo });
      for (const file of repo.files) {
        rows.push({ key: JSON.stringify([repo.root, file.path]), repo, file });
      }
    }
    const statusWarning = errors ? `Status unavailable for ${errors} ${errors === 1 ? "repository" : "repositories"}.` : "";
    const empty = this.loading ? "Reading repository status…" : this.results.length
      ? statusWarning || "No local changes." : this.emptyScopeMessage();
    const id = "tmr-all-files";

    return v_flex().size_full().min_h(0)
      .child(div().flex_none().px(10).py(7).border_b(1).border_color(t.border).font_semibold().child("All changes"))
      .child(rows.length === 0 ? message(empty, t) : div().flex_1().min_h(0).relative()
        .child(v_virtual_list(id, rows.length, FILE_ROW_HEIGHT, i => rows[i].key,
          range => rows.slice(range.start, range.end).map(({ repo, file }) => file
            ? this.renderFileRow(repo, file, t)
            : h_flex().h(FILE_ROW_HEIGHT).px(8).gap(6).items_center().bg(t.raised)
              .child(div().flex_1().min_w(0).truncate().font_medium().child(repo.label))
              .child(div().flex_none().text_size(11).text_color(t.muted).child(String(repo.files.length)))))
          .size_full().on_item_click((key, cx) => {
            const row = rows.find(row => row.key === key);
            if (row?.file) this.openFile(row.repo, row.file, cx);
          }))
        .child(Scrollbar.vertical(id).viewport_from_layout().absolute().inset_0()))
      .when(rows.length > 0 && errors > 0, el => el.child(message(statusWarning, t)));
  }

  renderFiles(repo, t) {
    const files = repo.files ?? [];
    const status = repo.error || (repo.pending ? "Reading repository status…" : "No local changes.");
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
            action("update-repository", "Update", t, (_event, cx) => this.updateRepos(repo.root, cx),
              !this.busy && !this.loading))))
        .child(div().truncate().text_color(t.muted).text_size(11)
          .child([repo.kind.toUpperCase(), repo.revision, repo.tracking].filter(Boolean).join(" · "))))
      .child(div().flex_1().min_h(0).relative()
        .child(scroll("tmr-files/" + repo.root, list)))
      .when(files.length > FILE_LIMIT, el => el.child(message("Showing the first " + FILE_LIMIT + " of " + files.length + " changed files.", t)));
  }

  renderPreview(repo, t) {
    if (!this.selectedFile) return message("Select a changed file to view its diff.", t);
    const lines = this.preview;
    if (!lines) return message("Loading diff…", t);
    const fontSize = 12;
    const longLine = lines.reduce((max, line) => Math.max(max, line.length), 0);
    return v_flex().size_full().min_h(0).min_w(0)
      .child(div().flex_none().px(10).py(7).border_b(1).border_color(t.border)
        .font_semibold().truncate().child(this.allChanges ? repo.label + " / " + this.selectedFile : this.selectedFile))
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
    const fileCount = this.results.reduce((total, repo) => total + (repo.files?.length ?? 0), 0);
    const showAllChanges = Boolean(this.allChanges && this.manifestPath);
    const scopeEnabled = Boolean(this.manifestPath && !this.loading && !this.busy);
    return v_flex().id("tmr").size_full().min_h(0).min_w(0).overflow_hidden()
      .bg(t.background).text_color(t.foreground).text_size(13)
      .child(h_flex().flex_none().h(43).px(10).gap(12).items_center().border_b(1).border_color(t.border)
        .child(div().flex_none().font_semibold().child("TMR"))
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.muted).child(this.manifestPath ?? ""))
        .when(Boolean(this.manifestPath), el => el.child(h_flex().gap(3).flex_none()
          .child(action("tmr-scope-all", "All repositories", t, (_event, cx) => this.setDirectoryScope(false, cx),
            scopeEnabled, !this.currentDirectoryOnly))
          .child(action("tmr-scope-directory", "Current directory", t, (_event, cx) => this.setDirectoryScope(true, cx),
            scopeEnabled, this.currentDirectoryOnly))))
        .when(Boolean(this.manifestPath), el => el.child(div().flex_none().text_size(11).text_color(t.muted)
          .child(changed + " changed / " + this.results.length + " repos")))
        .child(action("tmr-refresh", this.loading ? "Refreshing…" : "Refresh", t,
          (_event, cx) => this.refresh(cx), !this.loading && !this.busy))
        .child(action("tmr-update-all", this.updateReport?.running ? "Updating…" : this.currentDirectoryOnly ? "Update in scope" : "Update all", t,
          (_event, cx) => this.updateRepos(null, cx), !this.loading && !this.busy && this.results.length > 0)))
      .child(h_flex().flex_1().min_h(0).min_w(0)
        .child(div().w(226).flex_none().h_full().min_h(0).border_r(1).border_color(t.border)
          .child(scroll("tmr-repositories", this.renderRepositoryList(t, fileCount))))
        .when(showAllChanges || Boolean(repo), el => el
          .child(div().w(320).flex_none().h_full().min_h(0).border_r(1).border_color(t.border)
            .child(showAllChanges ? this.renderAllChanges(t) : this.renderFiles(repo, t))))
        .child(div().flex_1().h_full().min_w(0).min_h(0)
          .child(this.showUpdateReport ? this.renderUpdateReport(t)
            : this.branchPicker && repo ? this.renderBranchPicker(repo, t)
              : repo || showAllChanges ? this.renderPreview(repo, t) : div())));
  }
}
