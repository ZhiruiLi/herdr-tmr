// TMR's built-in file viewer: what "Open file" shows when the tmr-nvim extension is not installed.
// A read-only code view of the file on disk with line numbers; no editing, no diff.

import { div } from "gpui-kit";
import { Editor, EditorState, h_flex, v_flex } from "gpui-base";
import { checking, closeOverlay, props, readTextFile, settings, theme } from "herdr";

const LANGUAGES = {
  c: "c", h: "c", cc: "cpp", cpp: "cpp", cxx: "cpp", hpp: "cpp",
  cs: "csharp", css: "css", go: "go", htm: "html", html: "html",
  java: "java", js: "javascript", json: "json", jsx: "javascript", lua: "lua",
  md: "markdown", markdown: "markdown", mjs: "javascript", ps1: "powershell",
  py: "python", rs: "rust", sh: "bash", sql: "sql", toml: "toml",
  ts: "typescript", tsx: "typescript", txt: "plaintext", xml: "xml", yaml: "yaml", yml: "yaml"
};

function languageOf(path) {
  const dot = path.lastIndexOf(".");
  return dot < 0 ? null : LANGUAGES[path.slice(dot + 1).toLowerCase()] ?? null;
}

function syntax(t) {
  return {
    keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi6,
    number: t.ansi3, constant: t.ansi3, variable: t.foreground, operator: t.muted,
    punctuation: t.muted, boolean: t.ansi5, "string.escape": t.ansi3
  };
}

// The offset where 1-based `line` starts, or the end of the text when the file has fewer lines.
function lineStart(text, line) {
  let offset = 0;
  for (let n = 1; n < line; n++) {
    const next = text.indexOf("\n", offset);
    if (next < 0) return text.length;
    offset = next + 1;
  }
  return offset;
}

export class Viewer {
  constructor(cx) {
    const viewer = props()?.viewer ?? {};
    this.path = viewer.path ?? "";
    this.title = viewer.title ?? this.path;
    this.line = viewer.line ?? null;
    this.note = null;
    this.state = null;
    if (checking()) return;
    cx.spawn(async cx => {
      const text = await readTextFile(this.path).catch(() => null);
      if (text === null) this.note = "The file is no longer on disk.";
      else if (text.includes("\u0000")) this.note = "This is a binary file; TMR cannot show it here.";
      else {
        const font = settings().font_family;
        this.state = EditorState.new({
          language: languageOf(this.path) ?? undefined,
          value: text,
          readonly: true,
          font_family: typeof font === "string" ? font : undefined,
          line_numbers: true,
          soft_wrap: false,
          tab_size: 4,
          syntax: syntax(theme())
        });
        if (Number.isInteger(this.line) && this.line > 0) {
          const at = lineStart(text, this.line);
          this.state.set_selected_range({ start: at, end: at });
        }
        this.state.focus();
      }
      cx.notify();
    });
  }

  close() {
    this.state?.release();
  }

  render() {
    const t = theme();
    return v_flex().id("tmr-viewer").size_full().min_h(0).min_w(0)
      .bg(t.background).text_color(t.foreground).text_size(13)
      .child(h_flex().flex_none().px(12).py(8).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().flex_1().min_w(0).truncate().font_semibold().tooltip(this.path).child(this.title))
        .child(div().flex_none().text_size(11).text_color(t.dim).child("Install the tmr-nvim mod to open files in Neovim"))
        .child(div().id("close-viewer").flex_none().px(9).py(4).rounded(5).text_size(12).bg(t.raised)
          .hover(style => style.bg(t.hover)).cursor_pointer()
          .on_click(() => closeOverlay(props().overlay)).child("Close")))
      .child(this.state
        ? div().flex_1().min_h(0).min_w(0).child(Editor.new(this.state))
        : div().p(14).text_color(t.muted).child(this.note ?? "Loading…"));
  }
}
