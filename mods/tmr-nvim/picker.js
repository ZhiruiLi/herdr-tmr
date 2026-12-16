// tmr-nvim's file picker candidates: the files an agent and its sub-agents
// worked on, from the log the agent itself keeps, plus what git says.
//
// A port of herdr-nvim's candidate gathering (MIT, Copyright (c) 2026 Adam
// Chmara, https://github.com/ChmaraX/herdr-nvim): src/agentfiles/{mod,pi,claude,
// codex,agy,scan,rows}.rs, src/extract.rs, src/gitscan.rs, src/pathkey.rs and
// src/picker.rs's fuzzy_match. Upstream reads the filesystem directly; a mod
// reads the home folder with its own fs (the session logs live there) and
// goes through one batched shell call (PowerShell on Windows, sh elsewhere)
// for everything else: paths outside the home folder, the environment, the
// core's state and the process table.
//
// What git says is read from every repository of the workspace, not from one:
// the TMR projects under the folder the agent works in (tmr.yml above it),
// else the Git repository that folder is in, else nothing (a plain folder,
// whose files are listed as they are).
//
// The picker UI calls:
//   gather(ctx)            -> { rows, repo, scope, guessed, empty, note }
//     ctx.repoRows === false leaves the repositories' own rows out (they are
//     for fuzzy search, which the UI does with repoFiles when the person
//     types).
//   repoFiles(scope)       -> the workspace's files, absolute, for fuzzy search
//   fuzzy(paths, query, n) -> the best matching paths, best first
// The pure parts (rows, the log readers, extract, the parsers) are exported so
// the mod's test harness can hold them against upstream's own cases.

import { agents, exec, focused, hc, home, panes, readTextFile, spaces, terminalRows, terminals } from "herdr";
import * as fs from "fs/promises";
import { script } from "./host.js";
import { canonical, basename, child, dirname, inside, join, key, same, statePath, windows } from "./path.js";
import { findManifest, reposInDirectory } from "./tmr.js";

const NOTHING_TO_PICK = "nothing yet: no session log, no git changes, no paths on the agent's screen";
const NO_AGENT = "No agent in this space";
const DEFAULT_MAX_FILES = 20;
const DEFAULT_FUZZY_LIMIT = 100;
// How many files a folder that is no repository lists for the search.
const FOLDER_FILES = 20000;
// The environment the agent log roots come from (herdr-nvim's `Env::from_os`).
const ENV_NAMES = ["PI_CODING_AGENT_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME"];
// A batch's script, encoded for PowerShell, has to fit one command line.
const MAX_SCRIPT = { windows: 9000, unix: 200000 };

// ---------------------------------------------------------------------------
// Bytes
// ---------------------------------------------------------------------------

function utf8Bytes(text) {
  const out = [];
  for (const ch of text) {
    const c = ch.codePointAt(0);
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
    else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 0x3f), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
  }
  return out;
}

// Rust orders strings by their UTF-8 bytes (`BTreeMap<String, _>`); JS orders
// them by UTF-16 code units, which differs past the BMP.
function compareText(a, b) {
  const x = utf8Bytes(a), y = utf8Bytes(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i] - y[i];
  return x.length - y.length;
}

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function base64(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i], b1 = bytes[i + 1], b2 = bytes[i + 2];
    out += BASE64[b0 >> 2] + BASE64[((b0 & 3) << 4) | ((b1 ?? 0) >> 4)];
    out += i + 1 < bytes.length ? BASE64[((b1 & 15) << 2) | ((b2 ?? 0) >> 6)] : "=";
    out += i + 2 < bytes.length ? BASE64[b2 & 63] : "=";
  }
  return out;
}

// PowerShell's -EncodedCommand takes UTF-16LE base64: no quoting to get wrong,
// whatever the paths hold.
function encodedCommand(script) {
  const bytes = [];
  for (let i = 0; i < script.length; i++) {
    const unit = script.charCodeAt(i);
    bytes.push(unit & 0xff, unit >> 8);
  }
  return base64(bytes);
}

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isString = (value) => typeof value === "string";
// An optional string field: absent or null is fine, anything else fails the
// whole record, as it does for serde.
const optionalString = (value) => value === undefined || value === null || isString(value);

function parseUint(text) {
  if (!isString(text) || !/^\d+$/.test(text)) return null;
  const n = Number(text);
  return Number.isSafeInteger(n) ? n : null;
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

function homeDir() {
  try {
    return home() || "";
  } catch {
    return "";
  }
}

// Upstream's `Path::is_absolute() || path.starts_with('/')`.
function isAbsolute(path) {
  if (path.startsWith("/")) return true;
  if (!windows()) return false;
  return /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\");
}

// `.` and `..` resolved without touching the filesystem.
function normalize(path) {
  const win = windows();
  const p = win ? path.replace(/\\/g, "/") : path;
  const root = win
    ? (/^(?:[A-Za-z]:|\/\/[^/]+\/[^/]+)?\//.exec(p)?.[0] ?? "")
    : (p.startsWith("/") ? "/" : "");
  const parts = [];
  for (const part of p.slice(root.length).split("/")) {
    if (part === "..") parts.pop();
    else if (part && part !== ".") parts.push(part);
  }
  return root + parts.join("/");
}

// `path` as the agent wrote it, made absolute against `cwd` (`~` expanded).
// Null for a relative path with no folder to put it in.
function absoluteOf(path, cwd) {
  if (path.startsWith("~")) return normalize(homeDir() + path.slice(1));
  if (isAbsolute(path)) return normalize(path);
  return cwd ? join(cwd, path) : null;
}

// Where a path may be, in the order the picker resolves it: the tab's nvim
// folder, the agent's own folder, the repo, the tab's folder. Absolute paths
// are kept as they are.
function candidatesOf(raw, bases) {
  if (!raw) return [];
  if (raw.startsWith("~") || isAbsolute(raw)) {
    const abs = absoluteOf(raw, null);
    return abs ? [canonical(abs)] : [];
  }
  const out = [];
  const seen = new Set();
  for (const base of bases) {
    if (!base) continue;
    const candidate = canonical(join(base, raw));
    if (!candidate || seen.has(key(candidate))) continue;
    seen.add(key(candidate));
    out.push(candidate);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Batched IO: one shell call for many reads, listings and existence checks.
// ---------------------------------------------------------------------------

const shellQuote = (text) => `'${String(text).replace(/'/g, `'\\''`)}'`;
const psQuote = (text) => `'${String(text).replace(/'/g, "''")}'`;

function shScript(ops, nonce) {
  const head = (index, op, status) => `printf '%s\\n' ${shellQuote(`@@${nonce} ${index} ${op.kind} ${status}`)}`;
  const lines = [];
  ops.forEach((op, index) => {
    switch (op.kind) {
      case "env":
        lines.push(head(index, op, "ok"));
        for (const name of ENV_NAMES) lines.push(`printf '%s=%s\\n' ${shellQuote(name)} "$${name}"`);
        break;
      case "coreState":
        lines.push(head(index, op, "ok"));
        lines.push(
          'for f in "$XDG_STATE_HOME/herdr-core/${HC_SESSION:-default}/terminals.json"' +
          ' "$HOME/.local/state/herdr-core/${HC_SESSION:-default}/terminals.json"; do' +
          ' if [ -f "$f" ]; then cat -- "$f"; break; fi; done'
        );
        break;
      case "procs":
        lines.push(head(index, op, "ok"));
        lines.push("ps -A -ww -o pid=,ppid=,etime= 2>/dev/null");
        break;
      case "read":
        lines.push(`if [ -f ${shellQuote(op.path)} ]; then ${head(index, op, "ok")}; cat -- ${shellQuote(op.path)}; else ${head(index, op, "missing")}; fi`);
        break;
      case "head":
        lines.push(`if [ -f ${shellQuote(op.path)} ]; then ${head(index, op, "ok")}; head -n ${Number(op.lines) || 1} -- ${shellQuote(op.path)}; else ${head(index, op, "missing")}; fi`);
        break;
      case "list":
        lines.push(
          `if [ -d ${shellQuote(op.path)} ]; then ${head(index, op, "ok")};` +
          ` for e in ${shellQuote(op.path)}/* ${shellQuote(op.path)}/.[!.]* ${shellQuote(op.path)}/..?*; do` +
          ' [ -e "$e" ] || continue; if [ -d "$e" ]; then k=d; else k=f; fi;' +
          ' m=$(stat -c %Y "$e" 2>/dev/null || stat -f %m "$e" 2>/dev/null || echo -);' +
          ' printf \'%s\\t%s\\t%s\\n\' "${e##*/}" "$m" "$k"; done;' +
          ` else ${head(index, op, "missing")}; fi`
        );
        break;
      case "stat":
        lines.push(head(index, op, "ok"));
        for (const path of op.paths) {
          lines.push(
            `p=${shellQuote(path)}; if [ -f "$p" ]; then k=f; elif [ -d "$p" ]; then k=d; else k=-; fi;` +
            ' m=-; if [ "$k" != - ]; then m=$(stat -c %Y "$p" 2>/dev/null || stat -f %m "$p" 2>/dev/null || echo -); fi;' +
            ' printf \'%s\\t%s\\n\' "$k" "$m"'
          );
        }
        break;
      default:
        lines.push(head(index, op, "missing"));
    }
  });
  return lines.join("\n");
}

function psScript(ops, nonce) {
  const head = (index, op, status) => `[Console]::Out.WriteLine(${psQuote(`@@${nonce} ${index} ${op.kind} ${status}`)})`;
  const lines = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
    "$epoch = [datetime]::new(1970, 1, 1, 0, 0, 0, [System.DateTimeKind]::Utc)",
    "$tab = [char]9",
  ];
  const stamp = (item) => {
    const m = `[int64][Math]::Floor((${item}.LastWriteTimeUtc - $epoch).TotalSeconds)`;
    return `try { $m = ${m} } catch { $m = '-' }`;
  };
  ops.forEach((op, index) => {
    switch (op.kind) {
      case "env":
        lines.push(head(index, op, "ok"));
        for (const name of ENV_NAMES) lines.push(`[Console]::Out.WriteLine(${psQuote(`${name}=`)} + $env:${name})`);
        break;
      case "coreState":
        lines.push(
          "$session = $env:HC_SESSION; if (-not $session) { $session = 'default' }",
          "$core = $null",
          "foreach ($base in @($env:LOCALAPPDATA, (Join-Path $env:HOME '.local\\state'))) {",
          "  if (-not $base) { continue }",
          '  $candidate = Join-Path $base ("herdr-core\\" + $session + "\\terminals.json")',
          "  if (Test-Path -LiteralPath $candidate -PathType Leaf) { $core = $candidate; break }",
          "}",
          `if ($core) { ${head(index, op, "ok")}; [Console]::Out.Write([System.IO.File]::ReadAllText($core, [System.Text.Encoding]::UTF8)) } else { ${head(index, op, "missing")} }`
        );
        break;
      case "procs":
        lines.push(head(index, op, "ok"));
        lines.push(
          "$now = Get-Date",
          "Get-CimInstance Win32_Process | ForEach-Object {",
          "  $up = if ($_.CreationDate) { [int64][Math]::Floor(($now - $_.CreationDate).TotalSeconds) } else { 0 }",
          "  if ($up -lt 0) { $up = 0 }",
          '  [Console]::Out.WriteLine("$($_.ProcessId) $($_.ParentProcessId) $up")',
          "}"
        );
        break;
      case "read":
        lines.push(
          `if (Test-Path -LiteralPath ${psQuote(op.path)} -PathType Leaf) { ${head(index, op, "ok")};` +
          ` try { [Console]::Out.Write([System.IO.File]::ReadAllText(${psQuote(op.path)}, [System.Text.Encoding]::UTF8)) } catch { } }` +
          ` else { ${head(index, op, "missing")} }`
        );
        break;
      case "head":
        lines.push(
          `if (Test-Path -LiteralPath ${psQuote(op.path)} -PathType Leaf) { ${head(index, op, "ok")};` +
          ` $reader = [System.IO.File]::OpenText(${psQuote(op.path)}); try {` +
          ` for ($i = 0; $i -lt ${Number(op.lines) || 1}; $i++) { $line = $reader.ReadLine(); if ($null -eq $line) { break }; [Console]::Out.WriteLine($line) }` +
          " } finally { $reader.Close() } }" +
          ` else { ${head(index, op, "missing")} }`
        );
        break;
      case "list":
        lines.push(
          `if (Test-Path -LiteralPath ${psQuote(op.path)} -PathType Container) { ${head(index, op, "ok")};` +
          ` Get-ChildItem -LiteralPath ${psQuote(op.path)} -Force | ForEach-Object {` +
          "   $kind = if ($_.PSIsContainer) { 'd' } else { 'f' }",
          "   $m = '-'",
          `   ${stamp("$_")}`,
          '   [Console]::Out.WriteLine($_.Name + $tab + $m + $tab + $kind)',
          " } }" +
          ` else { ${head(index, op, "missing")} }`
        );
        break;
      case "stat":
        lines.push(head(index, op, "ok"));
        lines.push(`foreach ($p in @(${op.paths.map(psQuote).join(", ")})) {`);
        lines.push("  $kind = if (Test-Path -LiteralPath $p -PathType Leaf) { 'f' } elseif (Test-Path -LiteralPath $p -PathType Container) { 'd' } else { '-' }");
        lines.push("  $m = '-'");
        lines.push(`  if ($kind -ne '-') { ${stamp("(Get-Item -LiteralPath $p -Force)")} }`);
        lines.push("  [Console]::Out.WriteLine($kind + $tab + $m)");
        lines.push("}");
        break;
      default:
        lines.push(head(index, op, "missing"));
    }
  });
  return lines.join("\n");
}

// The sections the script printed, by op index: its status and its body. A
// marker is found wherever it sits, so a file that ends without a newline
// cannot swallow the next one.
function parseBatch(stdout, nonce, ops) {
  const sections = ops.map(() => null);
  const text = String(stdout ?? "");
  const marker = new RegExp(`@@${nonce} (\\d+) (\\w+) (\\w+)\\r?\\n`, "g");
  const found = [];
  for (let match = marker.exec(text); match !== null; match = marker.exec(text)) {
    found.push({ index: Number(match[1]), status: match[3], at: match.index, body: match.index + match[0].length });
  }
  found.forEach((entry, i) => {
    const end = i + 1 < found.length ? found[i + 1].at : text.length;
    sections[entry.index] = { status: entry.status, text: text.slice(entry.body, end) };
  });
  return sections.map((section, i) => sectionOf(section, ops[i]));
}

function sectionOf(section, op) {
  if (!section) return null;
  const text = section.text;
  switch (op.kind) {
    case "env": {
      const env = {};
      for (const line of text.split("\n")) {
        const at = line.indexOf("=");
        if (at > 0) env[line.slice(0, at)] = line.slice(at + 1).replace(/\r$/, "");
      }
      return env;
    }
    case "coreState":
      if (section.status !== "ok") return null;
      try {
        return JSON.parse(text);
      } catch {
        return null;
      }
    case "procs": {
      if (section.status !== "ok") return null;
      const procs = [];
      for (const line of text.split("\n")) {
        const fields = line.trim().split(/\s+/);
        if (fields.length < 3) continue;
        const pid = parseUint(fields[0]);
        const ppid = parseUint(fields[1]);
        const uptime = parseEtime(fields[2]);
        if (pid === null || ppid === null || uptime === null) continue;
        procs.push({ pid, ppid, uptime });
      }
      return procs;
    }
    case "read":
    case "head":
      return { ok: section.status === "ok", text };
    case "list": {
      if (section.status !== "ok") return [];
      const entries = [];
      for (const line of text.split("\n")) {
        const clean = line.replace(/\r$/, "");
        if (!clean) continue;
        const [name, mtime, kind] = clean.split("\t");
        if (!name) continue;
        entries.push({ name, mtime: parseUint(mtime), dir: kind === "d" });
      }
      return entries;
    }
    case "stat": {
      if (section.status !== "ok") return op.paths.map(() => ({ kind: "-", mtime: null }));
      const stats = text.split("\n").map((line) => line.replace(/\r$/, "")).filter((line) => line.length > 0);
      return op.paths.map((_, i) => {
        const [kind, mtime] = (stats[i] ?? "-").split("\t");
        return { kind: kind === "f" || kind === "d" ? kind : "-", mtime: parseUint(mtime) };
      });
    }
    default:
      return null;
  }
}

// `ps` elapsed time `[[dd-]hh:]mm:ss` in seconds.
function parseEtime(etime) {
  if (!isString(etime)) return null;
  const dash = etime.indexOf("-");
  const days = dash >= 0 ? parseUint(etime.slice(0, dash)) : 0;
  if (days === null) return null;
  let seconds = 0;
  for (const part of etime.slice(dash + 1).split(":")) {
    const n = parseUint(part);
    if (n === null) return null;
    seconds = seconds * 60 + n;
  }
  return days * 86400 + seconds;
}

function statUnits(paths) {
  const units = [];
  let group = [];
  let size = 0;
  for (const path of paths) {
    if (group.length && (group.length >= 64 || size + path.length > 2000)) {
      units.push(group);
      group = [];
      size = 0;
    }
    group.push(path);
    size += path.length + 8;
  }
  if (group.length) units.push(group);
  return units;
}

// Runs `ops` in as few shell calls as their size allows, and answers one
// result per op, in order. A call that fails answers null for its ops.
// What the mod's own fs can answer (a file or folder inside the home folder,
// where the session logs are) is answered here, with no process at all.
async function io(ops) {
  const results = new Array(ops.length).fill(null);
  const rest = [];
  for (let index = 0; index < ops.length; index++) {
    const here = await local(ops[index]);
    if (here === undefined) rest.push({ op: ops[index], index });
    else results[index] = here;
  }
  const units = [];
  rest.forEach(({ op, index }) => {
    if (op.kind === "stat") {
      for (const paths of statUnits(op.paths)) units.push({ op: { kind: "stat", paths }, index, part: true });
    } else units.push({ op, index, part: false });
  });
  const limit = windows() ? MAX_SCRIPT.windows : MAX_SCRIPT.unix;
  const sizeOf = (op) => (windows() ? psScript([op], "n") : shScript([op], "n")).length;
  const chunks = [];
  let chunk = [];
  let size = 0;
  for (const unit of units) {
    const cost = sizeOf(unit.op);
    if (chunk.length && size + cost > limit) {
      chunks.push(chunk);
      chunk = [];
      size = 0;
    }
    chunk.push(unit);
    size += cost;
  }
  if (chunk.length) chunks.push(chunk);

  for (const group of chunks) {
    const nonce = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
    const groupOps = group.map((unit) => unit.op);
    const script = windows() ? psScript(groupOps, nonce) : shScript(groupOps, nonce);
    const run = windows()
      ? exec("powershell", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encodedCommand(script)], { timeout: 60000 })
      : exec("sh", ["-c", script], { timeout: 60000 });
    const result = await run.catch(() => null);
    const parsed = result && result.code === 0 ? parseBatch(result.stdout, nonce, groupOps) : groupOps.map(() => null);
    group.forEach((unit, i) => {
      const value = parsed[i];
      if (!unit.part) {
        results[unit.index] = value;
        return;
      }
      if (!Array.isArray(results[unit.index])) results[unit.index] = [];
      if (Array.isArray(value)) results[unit.index].push(...value);
    });
  }
  return results;
}

// The home folder, as the mod's own fs reads it.
const HOME = canonical(home() ?? "") || null;
const isMissing = (error) => error?.code === "ENOENT" || error?.code === "ENOTDIR";

// One op answered by the mod's own fs, or undefined when it cannot answer
// it: a path outside the home folder (its fs reads only there) or a read it
// refuses. The shell batch takes those.
async function local(op) {
  const paths = op.kind === "stat" ? op.paths : [op.path];
  if (!HOME || !Array.isArray(paths) || !paths.length) return undefined;
  if (!paths.every((path) => typeof path === "string" && path !== "" && inside(canonical(path), HOME))) return undefined;
  try {
    if (op.kind === "read") {
      if (await tooBig(op.path)) return undefined;
      return { ok: true, text: await fs.readFile(op.path, "utf8") };
    }
    if (op.kind === "head") {
      if (await tooBig(op.path)) return undefined;
      const text = await fs.readFile(op.path, "utf8");
      const head = text.split("\n").slice(0, Number(op.lines) || 1).join("\n");
      return { ok: true, text: head ? `${head}\n` : "" };
    }
    if (op.kind === "list") {
      const names = await fs.readdir(op.path);
      if (names.length > 5000) return undefined;
      const entries = [];
      for (const name of names) {
        const stat = await fs.stat(child(op.path, name)).catch(() => null);
        entries.push({ name, mtime: stat ? Math.floor(stat.mtimeMs / 1000) : null, dir: Boolean(stat?.isDirectory?.()) });
      }
      return entries;
    }
    if (op.kind === "stat") {
      return Promise.all(op.paths.map(async (path) => {
        const stat = await fs.stat(path).catch(() => null);
        if (!stat) return { kind: "-", mtime: null };
        return { kind: stat.isDirectory() ? "d" : "f", mtime: Math.floor(stat.mtimeMs / 1000) };
      }));
    }
  } catch (error) {
    if (isMissing(error)) {
      if (op.kind === "list") return [];
      if (op.kind === "stat") return op.paths.map(() => ({ kind: "-", mtime: null }));
      return { ok: false, text: "" };
    }
    return undefined;
  }
  return undefined;
}

// A file the mod should not read whole (the shell batch streams it, and caps
// what it prints): a session log can be very large.
async function tooBig(path) {
  const stat = await fs.stat(path).catch(() => null);
  return Boolean(stat && stat.size > 8 * 1024 * 1024);
}

// ---------------------------------------------------------------------------
// Timestamps
// ---------------------------------------------------------------------------

// Seconds since the epoch of a UTC date and time of day (Howard Hinnant's
// days_from_civil).
function unixFromCivil(year, month, day, seconds) {
  const y = month <= 2 ? year - 1 : year;
  const era = Math.trunc((y >= 0 ? y : y - 399) / 400);
  const yoe = y - era * 400;
  const mp = (month + 9) % 12;
  const doy = Math.trunc((153 * mp + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.trunc(yoe / 4) - Math.trunc(yoe / 100) + doy;
  const total = (era * 146097 + doe - 719468) * 86400 + seconds;
  return total < 0 ? null : total;
}

// `YYYY-MM-DDTHH:MM:SS[.fff]Z` (UTC only) as unix seconds.
export function parseIso8601Unix(text) {
  if (!isString(text)) return null;
  const bytes = utf8Bytes(text);
  if (bytes.length < 20 || bytes[bytes.length - 1] !== 0x5a || bytes[10] !== 0x54) return null;
  const digits = (from, to) => {
    let n = 0;
    for (let i = from; i < to; i++) {
      const d = bytes[i] - 48;
      if (d < 0 || d > 9) return null;
      n = n * 10 + d;
    }
    return n;
  };
  const year = digits(0, 4), month = digits(5, 7), day = digits(8, 10);
  const hour = digits(11, 13), minute = digits(14, 16), second = digits(17, 19);
  if ([year, month, day, hour, minute, second].some((n) => n === null)) return null;
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) return null;
  return unixFromCivil(year, month, day, hour * 3600 + minute * 60 + second);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// `ps -o lstart` text in UTC (`Sat Dec  5 22:34:05 2026`) as unix seconds.
export function parseLstartUtc(text) {
  const words = String(text ?? "").split(/\s+/).filter(Boolean).slice(1);
  const month = MONTHS.indexOf(words[0]) + 1;
  if (!month) return null;
  const day = parseUint(words[1]);
  const clock = (words[2] ?? "").split(":");
  const [hour, minute, second] = [parseUint(clock[0]), parseUint(clock[1]), parseUint(clock[2])];
  const year = parseUint(words[3]);
  if ([day, hour, minute, second, year].some((n) => n === null)) return null;
  return unixFromCivil(year, month, day, hour * 3600 + minute * 60 + second);
}

// ---------------------------------------------------------------------------
// The log readers (src/agentfiles/{scan,pi,claude,codex,agy}.rs)
// ---------------------------------------------------------------------------

// Tool calls waiting for their result, by call id: a call counts only once
// its result says it worked.
class Calls {
  constructor() {
    this.pending = new Map();
    this.done = [];
  }

  call(id, path, op, at) {
    this.pending.set(id, { path, op, at, by: null });
  }

  result(id, ok) {
    const touch = this.pending.get(id);
    if (!touch) return;
    this.pending.delete(id);
    if (ok) this.done.push(touch);
  }
}

const jsonLines = (text) => String(text ?? "").split("\n").filter((line) => line.length > 0);

const pathArg = (args) => {
  if (!isObject(args)) return null;
  const path = args.path ?? args.file_path;
  return isString(path) ? path : null;
};

const OP_PI = { read: "read", edit: "edit", write: "write" };
const OP_CLAUDE = { Read: "read", Edit: "edit", MultiEdit: "edit", NotebookEdit: "edit", Write: "write" };
const OP_AGY = { write_to_file: "write", replace_file_content: "edit", view_file: "read", read_file: "read" };

// pi resolves a path after dropping one leading `@`.
const piPath = (args) => {
  const path = pathArg(args);
  return path === null ? null : (path.startsWith("@") ? path.slice(1) : path);
};

function piEntry(entry) {
  if (!isObject(entry) || !isString(entry.type)) return false;
  const message = entry.message;
  if (message === undefined || message === null) return true;
  if (!isObject(message) || !isString(message.role)) return false;
  if (!optionalString(message.toolCallId)) return false;
  const content = message.content;
  if (content === undefined || content === null) return true;
  if (!Array.isArray(content)) return false;
  for (const item of content) {
    if (!isObject(item) || !isString(item.type)) return false;
    if (!optionalString(item.id) || !optionalString(item.name)) return false;
    const args = item.arguments;
    if (args !== undefined && args !== null && (!isObject(args) || !optionalString(args.path) || !optionalString(args.file_path))) return false;
  }
  const nested = message.nestedCalls;
  if (nested !== undefined && nested !== null) {
    if (!isObject(nested) || (nested.calls !== undefined && nested.calls !== null && !Array.isArray(nested.calls))) return false;
    for (const call of nested.calls ?? []) {
      if (!isObject(call) || !isString(call.name) || !isString(call.status)) return false;
      const args = call.arguments;
      if (args !== undefined && args !== null && (!isObject(args) || !optionalString(args.path) || !optionalString(args.file_path))) return false;
    }
  }
  if (message.isError !== undefined && message.isError !== null && typeof message.isError !== "boolean") return false;
  return true;
}

function compactionFiles(line) {
  let entry;
  try {
    entry = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isObject(entry) || !isString(entry.type)) return null;
  if (entry.fromHook) return null;
  const details = entry.details;
  if (details === undefined || details === null) return null;
  if (!("readFiles" in details) || !("modifiedFiles" in details)) return null;
  const at = parseIso8601Unix(entry.timestamp);
  const list = (key, op) => {
    const value = details[key];
    if (!Array.isArray(value)) return [];
    return value.filter(isString).map((path) => ({ path, op, at, by: null }));
  };
  return [...list("readFiles", "read"), ...list("modifiedFiles", "edit")];
}

// The byte after the last compaction pi wrote itself, and the files its
// details list (every file touched before it, with its time).
function lastCompaction(text) {
  let end = text.length;
  while (end > 0) {
    let start = 0;
    if (end >= 2) {
      const at = text.lastIndexOf("\n", end - 2);
      if (at >= 0) start = at + 1;
    }
    const line = text.slice(start, end);
    if (line.startsWith('{"type":"compaction"')) {
      const touches = compactionFiles(line);
      if (touches) return { start: end, touches };
    }
    end = start;
  }
  return { start: 0, touches: [] };
}

// pi: `<agent dir>/sessions/--<cwd, / \ : as ->--/<time>_<id>.jsonl`.
export function readPi(text) {
  const compaction = lastCompaction(String(text ?? ""));
  const out = compaction.touches.slice();
  const calls = new Calls();
  for (const line of jsonLines(String(text ?? "").slice(compaction.start))) {
    if (!line.includes('"toolCall"') && !line.includes('"toolResult"')) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!piEntry(entry) || entry.type !== "message" || !entry.message) continue;
    const message = entry.message;
    const at = parseIso8601Unix(entry.timestamp);
    if (message.role === "assistant") {
      for (const item of message.content ?? []) {
        const op = OP_PI[item.name];
        const path = piPath(item.arguments);
        if (!isString(item.id) || !op || path === null) continue;
        if (item.type === "toolCall") calls.call(item.id, path, op, at);
      }
    } else if (message.role === "toolResult") {
      if (isString(message.toolCallId)) calls.result(message.toolCallId, !message.isError);
      for (const call of message.nestedCalls?.calls ?? []) {
        const op = OP_PI[call.name];
        const path = piPath(call.arguments);
        if (!op || path === null || call.status !== "ok") continue;
        out.push({ path, op, at, by: null });
      }
    }
  }
  out.push(...calls.done);
  return out;
}

function claudeBlock(block) {
  if (!isObject(block) || !isString(block.type)) return false;
  if (!optionalString(block.id) || !optionalString(block.name) || !optionalString(block.tool_use_id)) return false;
  if (block.is_error !== undefined && block.is_error !== null && typeof block.is_error !== "boolean") return false;
  const input = block.input;
  if (input === undefined || input === null) return true;
  return isObject(input) && optionalString(input.path) && optionalString(input.file_path) && optionalString(input.notebook_path);
}

// Claude Code: `Read`, `Edit`, `MultiEdit`, `NotebookEdit` and `Write` calls,
// each once its `tool_result` is not an error.
export function readClaude(text) {
  const calls = new Calls();
  for (const line of jsonLines(text)) {
    if (!line.includes('"tool_use"') && !line.includes('"tool_result"')) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isObject(entry) || !isObject(entry.message) || !optionalString(entry.timestamp)) continue;
    const content = entry.message.content;
    if (!Array.isArray(content) || !content.every(claudeBlock)) continue;
    const at = parseIso8601Unix(entry.timestamp);
    for (const block of content) {
      if (block.type === "tool_use") {
        const input = block.input;
        const path = input ? (pathArg(input) ?? (isString(input.notebook_path) ? input.notebook_path : null)) : null;
        const op = OP_CLAUDE[block.name];
        if (isString(block.id) && op && path !== null) calls.call(block.id, path, op, at);
      } else if (block.type === "tool_result") {
        if (isString(block.tool_use_id)) calls.result(block.tool_use_id, !block.is_error);
      }
    }
  }
  return calls.done;
}

function codexItem(item) {
  if (!isObject(item) || !isString(item.type)) return false;
  if (!optionalString(item.status)) return false;
  if (!isObject(item.changes)) return false;
  for (const change of Object.values(item.changes)) {
    if (!isObject(change) || !isString(change.type) || !optionalString(change.move_path)) return false;
  }
  return true;
}

// Codex: `item_completed` `FileChange` events, whatever tool made the change.
export function readCodex(text) {
  const out = [];
  for (const line of jsonLines(text)) {
    if (!line.includes('"FileChange"')) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isObject(event) || !optionalString(event.timestamp)) continue;
    const payload = event.payload;
    if (!isObject(payload) || !isString(payload.type)) continue;
    if (payload.item === undefined || payload.item === null) continue;
    if (!codexItem(payload.item)) continue;
    const item = payload.item;
    if (payload.type !== "item_completed" || item.type !== "FileChange" || item.status !== "completed") continue;
    const at = parseIso8601Unix(event.timestamp);
    for (const path of Object.keys(item.changes).sort(compareText)) {
      const change = item.changes[path];
      if (change.type === "add") out.push({ path, op: "write", at, by: null });
      else if (change.type === "update") {
        const moved = isString(change.move_path) ? change.move_path : null;
        out.push({ path: moved ?? path, op: moved ? "write" : "edit", at, by: null });
      }
    }
  }
  return out;
}

// Antigravity CLI: the `tool_calls` of each record. The transcript has no
// results, so every call counts.
export function readAgy(text) {
  const out = [];
  for (const line of jsonLines(text)) {
    if (!line.includes('"tool_calls"')) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isObject(record) || !optionalString(record.created_at)) continue;
    const calls = record.tool_calls;
    if (calls !== undefined && calls !== null && !Array.isArray(calls)) continue;
    const list = calls ?? [];
    const valid = list.every((call) => {
      if (!isObject(call) || !isString(call.name)) return false;
      const args = call.args;
      if (args === undefined || args === null) return true;
      return isObject(args) && optionalString(args.TargetFile) && optionalString(args.AbsolutePath) && optionalString(args.TargetFilePath);
    });
    if (!valid) continue;
    const at = parseIso8601Unix(record.created_at);
    for (const call of list) {
      const op = OP_AGY[call.name];
      const args = call.args;
      const path = args ? (args.TargetFile ?? args.AbsolutePath ?? args.TargetFilePath ?? null) : null;
      if (op && isString(path)) out.push({ path, op, at, by: null });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Paths on the agent's screen (src/extract.rs)
// ---------------------------------------------------------------------------

const CHROME = /[│┃╭╮╰╯─━═├┤●∴]/g;
const PATH_CHAR = /[A-Za-z0-9_.\-/\\~@:]/;

function trimEdges(token) {
  let start = 0;
  let end = token.length;
  while (start < end && !PATH_CHAR.test(token[start])) start++;
  while (end > start && !PATH_CHAR.test(token[end - 1])) end--;
  return token.slice(start, end);
}

// Peel one trailing `:<digits>` group off `s`.
function stripTrailingNumber(text) {
  const colon = text.lastIndexOf(":");
  if (colon < 0) return null;
  const tail = text.slice(colon + 1);
  const n = parseUint(tail);
  if (n === null || n > 4294967295) return null;
  return { rest: text.slice(0, colon), n };
}

// Whether `tok` is path-shaped, and the line it names, if any.
//
// Upstream also asks for a separator in the token; here a bare name with an
// extension counts too, because the picker resolves one against the tab's
// folders and keeps it only where it exists.
export function parseToken(tok) {
  if (tok.includes("://")) return null;
  let path = tok;
  let line = null;
  const first = stripTrailingNumber(path);
  if (first) {
    const second = stripTrailingNumber(first.rest);
    if (second) {
      path = second.rest;
      line = second.n;
    } else {
      path = first.rest;
      line = first.n;
    }
  }
  const isAbs = path.startsWith("~") || isAbsolute(path);
  const isDotslash = path.startsWith("./") || path.startsWith("../") || path.startsWith(".\\") || path.startsWith("..\\");
  const last = path.split(/[/\\]/).pop() ?? "";
  if (!(isAbs || isDotslash || last.includes("."))) return null;
  return { path, line };
}

// The path-shaped tokens of `text`, in document order, with their lines.
function tokensIn(text) {
  const out = [];
  for (const line of String(text ?? "").split("\n")) {
    for (const raw of line.replace(CHROME, " ").split(/\s+/)) {
      const token = trimEdges(raw);
      if (!token) continue;
      const parsed = parseToken(token);
      if (parsed) out.push(parsed);
    }
  }
  return out;
}

// Upstream's `extract`: relative paths against `cwd`, kept when `exists` says
// so, deduped keeping the newest occurrence, newest first.
export function extract(text, cwd, exists) {
  const all = [];
  for (const token of tokensIn(text)) {
    const resolved = absoluteOf(token.path, cwd);
    if (resolved !== null && exists(resolved)) all.push({ path: resolved, line: token.line });
  }
  const seen = new Set();
  const out = [];
  for (let i = all.length - 1; i >= 0; i--) {
    if (!seen.has(all[i].path)) {
      seen.add(all[i].path);
      out.push(all[i]);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// The rows (src/agentfiles/rows.rs)
// ---------------------------------------------------------------------------

const KINDS = ["created", "edited", "undone", "read", "git", "screen", "repo"];
const rank = (kind) => KINDS.indexOf(kind);

const newestFirst = (a, b) => {
  const x = a.touched_unix, y = b.touched_unix;
  if (x == null && y == null) return 0;
  if (x == null) return 1;
  if (y == null) return -1;
  return y - x;
};

const later = (a, b) => (a == null ? (b ?? null) : b == null ? a : Math.max(a, b));

const keySet = (values) => new Set([...(values ?? [])].map(key));

function keyStats(stats) {
  const out = new Map();
  if (stats instanceof Map) for (const [path, value] of stats) out.set(key(path), value);
  else for (const [path, value] of Object.entries(stats ?? {})) out.set(key(path), value);
  return out;
}

const statOf = (stats, path) => {
  const value = stats.get(key(path));
  if (!value) return null;
  const [added, removed] = value;
  return added === 0 && removed === 0 ? null : [added, removed];
};

// One row per file, its strongest kind; newest first within a kind.
//   touches: [{ path, op: "read" | "edit" | "write", at, by }]
//   screen:  [{ path, line }]     git: { toplevel, changed, committed, stats, files }
//   exists(path) -> bool          mtime(path) -> unix seconds | null
export function rows(input) {
  const touches = input?.touches ?? [];
  const hasLog = Boolean(input?.hasLog);
  const screen = input?.screen ?? [];
  const git = input?.git ?? null;
  const exists = input?.exists ?? (() => true);
  const mtime = input?.mtime ?? (() => null);

  const out = [];
  const at = new Map();
  for (const touch of touches) {
    const kind = touch.op === "read" ? "read" : "edited";
    const k = key(touch.path);
    const index = at.get(k);
    if (index === undefined) {
      at.set(k, out.length);
      out.push({
        path: touch.path,
        // A file whose first touch wrote it is one the agent made.
        kind: touch.op === "write" ? "created" : kind,
        line: null,
        by: touch.by ?? null,
        touched_unix: touch.at ?? null,
        diff_stat: null,
      });
      continue;
    }
    const row = out[index];
    if (rank(kind) <= rank(row.kind)) row.by = touch.by ?? null;
    if (rank(kind) < rank(row.kind)) row.kind = kind;
    row.touched_unix = later(row.touched_unix, touch.at ?? null);
  }

  if (git) {
    const changed = keySet(git.changed);
    const committed = keySet(git.committed);
    const stats = keyStats(git.stats);
    const roots = git.repos?.length ? git.repos : git.toplevel ? [git.toplevel] : [];
    for (const row of out) {
      const k = key(row.path);
      const inRepo = roots.some((root) => inside(row.path, root));
      const isChanged = changed.has(k);
      // A write over a file git already had: an edit, not a new file.
      if (row.kind === "created" && stats.has(k)) row.kind = "edited";
      if (row.kind === "edited" && inRepo && !isChanged && !committed.has(k)) row.kind = "undone";
      // git's `+N -M` on what changed: a file the agent only read that has
      // changed since (a shell command) shows it too.
      if ((row.kind === "edited" || row.kind === "read") && isChanged) row.diff_stat = statOf(stats, row.path);
    }
    const unclaimed = [...(git.changed ?? [])].filter((path) => !at.has(key(path))).sort(compareText);
    for (const path of unclaimed) {
      at.set(key(path), out.length);
      out.push({ path, kind: "git", line: null, by: null, touched_unix: mtime(path) ?? null, diff_stat: statOf(stats, path) });
    }
  }

  if (!hasLog) {
    for (const mention of screen) {
      const k = key(mention.path);
      const index = at.get(k);
      if (index !== undefined) {
        out[index].line = out[index].line ?? mention.line ?? null;
        continue;
      }
      at.set(k, out.length);
      out.push({ path: mention.path, kind: "screen", line: mention.line ?? null, by: null, touched_unix: null, diff_stat: null });
    }
  }

  if (git) {
    for (const path of git.files ?? []) {
      if (!at.has(key(path))) out.push({ path, kind: "repo", line: null, by: null, touched_unix: null, diff_stat: null });
    }
  }

  return out
    .filter((row) => exists(row.path))
    .sort((a, b) => rank(a.kind) - rank(b.kind) || newestFirst(a, b));
}

// ---------------------------------------------------------------------------
// Fuzzy search (src/picker.rs `fuzzy_match`)
// ---------------------------------------------------------------------------

const WORD_BOUNDARY = new Set(["/", "_", "-", ".", " "]);

function fuzzyScore(hay, needle) {
  if (!needle) return 0;
  const chars = [...hay];
  const wanted = [...needle].flatMap((c) => [...c.toLowerCase()]);
  const slash = hay.lastIndexOf("/");
  const nameStart = slash >= 0 ? [...hay.slice(0, slash + 1)].length : 0;
  let found = 0;
  let score = 0;
  let previous = -2;
  for (let i = 0; i < chars.length && found < wanted.length; i++) {
    if ([...chars[i].toLowerCase()][0] !== wanted[found]) continue;
    const consecutive = previous === i - 1 && i > 0;
    score += consecutive ? 12 : 1;
    if (i === 0 || WORD_BOUNDARY.has(chars[i - 1])) score += 10;
    if (i >= nameStart) score += 3;
    previous = i;
    found++;
  }
  return found === wanted.length ? score - Math.trunc(chars.length / 40) : null;
}

// The paths of `paths` that match `query`, best first; ties keep the given
// order (upstream's recency tie-break).
export function fuzzy(paths, query, limit = DEFAULT_FUZZY_LIMIT) {
  const scored = [];
  (paths ?? []).forEach((path, index) => {
    const score = fuzzyScore(String(path), query ?? "");
    if (score !== null) scored.push({ path, score, index });
  });
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.slice(0, Math.max(0, limit)).map((match) => match.path);
}

// ---------------------------------------------------------------------------
// git (src/gitscan.rs)
// ---------------------------------------------------------------------------

// Git reads are quick one at a time and slow in a crowd (starting a dozen
// processes at once costs far more than the reads): a handful run at a time.
const GIT_READERS = 4;
let gitRunning = 0;
const gitWaiting = [];

function limited(job) {
  return new Promise((resolve, reject) => {
    const start = () => {
      gitRunning++;
      job().then(resolve, reject).finally(() => {
        gitRunning--;
        gitWaiting.shift()?.();
      });
    };
    if (gitRunning < GIT_READERS) start();
    else gitWaiting.push(start);
  });
}

const gitRun = (args) => limited(() => exec("git", args).catch(() => null));

const gitPath = (toplevel, relativePath) => canonical(join(toplevel, relativePath));

// `git status --porcelain`: `XY PATH`, or `XY OLD -> NEW` for a rename.
// `tracked` is false for a file git does not know yet (`??`).
function parseStatusPorcelain(output, toplevel) {
  const out = [];
  for (const raw of String(output ?? "").split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line.length <= 3) continue;
    const rest = line.slice(3);
    const arrow = rest.lastIndexOf(" -> ");
    out.push({ path: gitPath(toplevel, arrow >= 0 ? rest.slice(arrow + 4) : rest), tracked: line.slice(0, 2) !== "??" });
  }
  return out;
}

// `git ls-files -z`: NUL-separated, repo-relative.
function parseLsFilesZ(output, toplevel) {
  return String(output ?? "").split("\0").filter((entry) => entry.length > 0).map((entry) => gitPath(toplevel, entry));
}

// `git log --name-only`: one file name per line, under a `commit` marker.
function parseLogNameOnly(output, toplevel) {
  const out = [];
  for (const raw of String(output ?? "").split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (!line || line === "commit" || line.startsWith("commit ") || line.startsWith("Author:") || line.startsWith("Date:") || line.startsWith("    ")) continue;
    out.push(gitPath(toplevel, line));
  }
  return out;
}

// `git diff HEAD --numstat`: `<added>\t<removed>\t<path>`, `-` for binary.
function parseDiffNumstat(output, toplevel) {
  const out = new Map();
  for (const raw of String(output ?? "").split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const added = parseUint(parts[0]) ?? 0;
    const removed = parseUint(parts[1]) ?? 0;
    out.set(gitPath(toplevel, parts.slice(2).join("\t")), [added, removed]);
  }
  return out;
}

// The first hunk's new-side start for each file of a `git diff -U0`.
function parseFirstChangedLines(output, toplevel) {
  const lines = new Map();
  let file = null;
  for (const raw of String(output ?? "").split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line.startsWith("+++ b/")) file = key(gitPath(toplevel, line.slice(6)));
    else if (line.startsWith("+++ ")) file = null;
    else if (file && line.startsWith("@@ ")) {
      const part = line.slice(3).split(/\s+/).find((word) => word.startsWith("+"));
      const start = part ? parseUint(part.slice(1).split(",")[0]) : null;
      if (start !== null && !lines.has(file)) lines.set(file, Math.max(1, start));
    }
  }
  return lines;
}

async function gitToplevel(cwd) {
  if (!cwd) return null;
  const result = await gitRun(["-C", cwd, "rev-parse", "--show-toplevel"]);
  if (!result || result.code !== 0) return null;
  const top = canonical(result.stdout.trim());
  return top || null;
}

// The repository of `repos` that holds `path`: the deepest one (a TMR
// project checked out inside another one owns the files in it), or null.
function ownerIndex(repos) {
  const roots = repos.map((repo) => {
    const k = key(repo.root);
    return { repo, k, prefix: k.endsWith("/") ? k : `${k}/` };
  });
  return (path) => {
    const k = key(path);
    let owner = null;
    for (const root of roots) {
      if (k !== root.k && !k.startsWith(root.prefix)) continue;
      if (!owner || root.k.length > owner.k.length) owner = root;
    }
    return owner?.repo ?? null;
  };
}

// What git says about the repositories `repos` holds, merged into the one
// shape `rows()` reads: their changes, the diff statistics of the ones with
// tracked changes, and their files. Never mutates: status, diff and ls-files
// only. `files: false` leaves the file lists out, for a caller that searches
// the repositories itself.
async function gitFacts(repos, { files: wantFiles = true } = {}) {
  if (!repos.length) return null;
  // What a repository says about a file another one holds (a project checked
  // out inside it, not ignored there) belongs to that other repository.
  const owner = ownerIndex(repos);
  const own = (repo, path) => {
    const holder = owner(path);
    return !holder || holder.root === repo.root;
  };
  const statuses = await Promise.all(repos.map((repo) =>
    gitRun(["--no-optional-locks", "-C", repo.root, "status", "--porcelain"])));
  const entries = repos.map((repo, i) => (statuses[i]?.code === 0
    ? parseStatusPorcelain(statuses[i].stdout, repo.root).filter((entry) => own(repo, entry.path))
    : []));
  // A repository whose changes are all untracked files has no diff to read,
  // and a brand-new one has no HEAD: neither is an error.
  const tracked = repos.filter((_, i) => entries[i].some((entry) => entry.tracked));
  const [numstats, lists] = await Promise.all([
    Promise.all(tracked.map((repo) => gitRun(["-C", repo.root, "diff", "HEAD", "--numstat"]))),
    wantFiles
      ? Promise.all(repos.map((repo) => gitRun(["-C", repo.root, "ls-files", "--cached", "--others", "--exclude-standard", "-z"])))
      : null,
  ]);
  const stats = new Map();
  tracked.forEach((repo, i) => {
    if (numstats[i]?.code !== 0) return;
    for (const [path, value] of parseDiffNumstat(numstats[i].stdout, repo.root)) {
      if (own(repo, path)) stats.set(path, value);
    }
  });
  const seen = new Set();
  const files = [];
  if (lists) {
    repos.forEach((repo, i) => {
      if (lists[i]?.code !== 0) return;
      for (const path of parseLsFilesZ(lists[i].stdout, repo.root)) {
        if (!own(repo, path)) continue;
        const k = key(path);
        if (seen.has(k)) continue;
        seen.add(k);
        files.push(path);
      }
    });
  }
  return {
    toplevel: repos[0].root,
    repos: repos.map((repo) => repo.root),
    changed: entries.flat().map((entry) => entry.path),
    stats,
    files,
    committed: [],
  };
}

// A folder that is no repository: nothing is changed and nothing is
// committed, and its files are the files under it.
async function folderFacts(scope) {
  return { toplevel: null, repos: [], changed: [], stats: new Map(), files: await repoFiles(scope), committed: [] };
}

// What was committed since `since` in the repositories that hold `paths`.
async function committedSince(repos, since, paths) {
  if (!repos.length) return [];
  const owner = ownerIndex(repos);
  const wanted = new Map();
  for (const path of paths) {
    const repo = owner(path);
    if (repo) wanted.set(repo.root, repo);
  }
  const list = [...wanted.values()];
  const logs = await Promise.all(list.map((repo) =>
    gitRun(["-C", repo.root, "log", "--name-only", "--pretty=format:commit", `--since=@${since}`])));
  return list.flatMap((repo, i) => (logs[i]?.code === 0 ? parseLogNameOnly(logs[i].stdout, repo.root) : []));
}

// The first hunk's new-side start for each of `paths`, each asked of the
// repository that holds it.
async function firstChangedLines(repos, paths) {
  if (!repos.length || !paths.length) return new Map();
  const owner = ownerIndex(repos);
  const groups = new Map();
  for (const path of paths) {
    const repo = owner(path);
    if (!repo) continue;
    if (!groups.has(repo.root)) groups.set(repo.root, { repo, paths: [] });
    groups.get(repo.root).paths.push(path);
  }
  const list = [...groups.values()];
  const diffs = await Promise.all(list.map(({ repo, paths: of }) =>
    gitRun(["--no-optional-locks", "-C", repo.root, "diff", "HEAD", "-U0", "--no-color", "--no-ext-diff", "--", ...of])));
  const lines = new Map();
  list.forEach(({ repo }, i) => {
    if (diffs[i]?.code !== 0) return;
    for (const [path, line] of parseFirstChangedLines(diffs[i].stdout, repo.root)) lines.set(path, line);
  });
  return lines;
}

// The repositories `scope` names: what `gather` answered as its `scope`, a
// repository root, or a list of either.
function reposOf(scope) {
  if (!scope) return [];
  if (isString(scope)) return [{ root: canonical(scope), kind: "git" }];
  if (Array.isArray(scope)) return scope.map((entry) => (isString(entry) ? { root: canonical(entry), kind: "git" } : entry));
  return scope.repos ?? [];
}

function rootOf(scope) {
  if (!scope) return null;
  return canonical(isString(scope) ? scope : scope.root ?? "");
}

// The files a workspace holds, for the picker's search: every repository's
// `git ls-files` (tracked and untracked, git-ignored ones left out), or, in
// a folder that is no repository, the files under it.
export async function repoFiles(scope) {
  const repos = reposOf(scope);
  if (repos.length) {
    const owner = ownerIndex(repos);
    const lists = await Promise.all(repos.map((repo) =>
      gitRun(["-C", repo.root, "ls-files", "--cached", "--others", "--exclude-standard", "-z"])));
    const seen = new Set();
    const out = [];
    repos.forEach((repo, i) => {
      if (lists[i]?.code !== 0) return;
      for (const path of parseLsFilesZ(lists[i].stdout, repo.root)) {
        // A file of a project checked out inside this one is that project's.
        const holder = owner(path);
        if (holder && holder.root !== repo.root) continue;
        const k = key(path);
        if (seen.has(k)) continue;
        seen.add(k);
        out.push(path);
      }
    });
    return out;
  }
  const root = rootOf(scope);
  if (!root) return [];
  const out = await script("files", [root, String(FOLDER_FILES)]).catch(() => null);
  return (out?.files ?? []).map((name) => canonical(child(root, name)));
}

// The workspace `dir` is:
//   tmr   – the TMR projects checked out in it or below it (a tmr.yml above
//           it lists them; the TMR shell repository is not one of them);
//   git   – the Git repository it is in, when no tmr.yml describes it;
//   files – a plain folder, when it is in no repository at all.
// `manifest` is the nearest tmr.yml above `dir` (its path and projects) or
// null, and `top` the repository `dir` is in.
function scopeFrom(dir, manifest, top) {
  const root = canonical(dir ?? "");
  if (manifest) {
    // SVN projects are left out for now: only Git checkouts are read.
    const scoped = reposInDirectory(manifest.repos, root).filter((repo) => repo.kind === "git");
    if (scoped.length) return { mode: "tmr", root, manifest: manifest.path, repos: scoped };
  }
  if (top) {
    const name = basename(top);
    return { mode: "git", root: top, manifest: null, repos: [{ root: top, label: name, kind: "git", name, expectedBranch: null }] };
  }
  return { mode: "files", root, manifest: null, repos: [] };
}

// The workspace `cwd` is in, found without an agent and without a script:
// the manifest is read with the mod's own file system, and git is asked only
// for a folder no project of the manifest is under. A manifest that does not
// parse leaves the folder to git, as before.
export async function scopeAt(cwd) {
  const manifest = await findManifest(cwd, readTextFile).catch(() => null);
  const tmr = scopeFrom(cwd, manifest, null);
  return tmr.mode === "tmr" ? tmr : scopeFrom(cwd, null, await gitToplevel(cwd));
}

// ---------------------------------------------------------------------------
// The agents and their logs (src/agentfiles/mod.rs and friends)
// ---------------------------------------------------------------------------

const lower = (value) => (isString(value) ? value.toLowerCase() : "");

// The command a terminal's program reported to bring its session back (OSC
// 7577, pi's `pi --session <id>`), from herdr-core's own state file.
function resumeArgv(state, address, pid) {
  const terminals = state?.terminals;
  if (!isObject(terminals)) return null;
  const terminal = Object.values(terminals).find((entry) => isObject(entry) && entry.address === address);
  const record = terminal?.resume?.words?.[String(pid)]?.record;
  if (!isObject(record)) return null;
  if (record.owner?.pid !== pid) return null;
  if (record.gone_since !== undefined && record.gone_since !== null) return null;
  const argv = record.argv;
  if (!Array.isArray(argv) || !argv.every(isString)) return null;
  return argv;
}

// A terminal and the agents it started (`hc run`), theirs too.
function agentFacts(list, address, appOf) {
  const facts = list.find((terminal) => terminal.address === address);
  if (!facts) return null;
  const pid = Number.isInteger(facts.foreground?.pid) ? facts.foreground.pid : null;
  const children = list
    .filter((terminal) => terminal.parent === address && terminal.state === "live")
    .map((terminal) => agentFacts(list, terminal.address, appOf))
    .filter(Boolean);
  return {
    address,
    name: facts.name ?? address,
    app: appOf(facts),
    cwd: facts.foreground?.cwd || facts.cwd || null,
    pid,
    reported: null,
    children,
  };
}

const eachAgent = (agent, visit) => {
  visit(agent);
  for (const child of agent.children ?? []) eachAgent(child, visit);
};

// pi's folder name for `cwd`: `--<cwd with / \ : as ->--`.
const piSlug = (cwd) => `--${(/^[/\\]/.test(cwd) ? cwd.slice(1) : cwd).replace(/[/\\:]/g, "-")}--`;

// The folders pi keeps `cwd`'s sessions in: as given, and as resolved.
async function piSessionsDirs(agentDir, cwd) {
  if (!agentDir || !cwd) return [];
  const dirs = [cwd];
  const real = canonical(cwd);
  if (real && !same(real, cwd)) dirs.push(real);
  const out = [];
  for (const dir of dirs) {
    const path = child(child(agentDir, "sessions"), piSlug(dir));
    if (!out.some((known) => same(known, path))) out.push(path);
  }
  return out;
}

async function findBySuffix(dirs, suffix) {
  const listings = await io(dirs.map((path) => ({ kind: "list", path })));
  for (let i = 0; i < dirs.length; i++) {
    for (const entry of listings[i] ?? []) {
      if (!entry.dir && entry.name.endsWith(suffix)) return child(dirs[i], entry.name);
    }
  }
  return null;
}

async function isFile(path) {
  if (!path) return false;
  const [stats] = await io([{ kind: "stat", paths: [path] }]);
  return stats?.[0]?.kind === "f";
}

// The session file pi's resume command names
// (`pi [--agent-dir D] [--session-dir S] --session <id>`).
async function fromResumeArgv(argv, cwd, env) {
  const flag = (name) => {
    const at = argv.indexOf(name);
    return at >= 0 ? argv[at + 1] : undefined;
  };
  const id = flag("--session");
  if (id === undefined) return null;
  const sessionDir = flag("--session-dir");
  const agentDir = flag("--agent-dir");
  const dirs = sessionDir !== undefined
    ? [sessionDir]
    : await piSessionsDirs(agentDir !== undefined ? agentDir : env.pi, cwd);
  return findBySuffix(dirs, `_${id}.jsonl`);
}

async function locatePi(agent, env) {
  let file = null;
  const reported = agent.reported;
  if (reported?.path) file = reported.path;
  else if (reported?.id) file = await findBySuffix(await piSessionsDirs(env.pi, agent.cwd), `_${reported.id}.jsonl`);
  else if (reported?.argv) file = await fromResumeArgv(reported.argv, agent.cwd, env);
  if (!file || !(await isFile(file))) return { error: null };
  return { log: { file, subs: [], note: null } };
}

// A `sessions/<pid>.json` record: the session Claude Code wrote for a process.
function parseClaudeRecord(text, pid) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(raw) || raw.pid !== pid || !isString(raw.sessionId)) return null;
  const id = raw.sessionId;
  const plain = id.length > 0 && [...id].every((c) => /[A-Za-z0-9_-]/.test(c));
  if (!plain) return null;
  if (raw.startedAt !== undefined && raw.startedAt !== null && !Number.isInteger(raw.startedAt)) return null;
  if (!optionalString(raw.procStart)) return null;
  return {
    id,
    startedMs: raw.startedAt ?? null,
    procStart: isString(raw.procStart) ? parseLstartUtc(raw.procStart) : null,
  };
}

// Whether a process that started at `process` is the one the record was
// written for: 2 s for the process table's whole seconds.
function recordIsProcess(record, process) {
  if (record.procStart !== null) return Math.abs(process - record.procStart) <= 2;
  if (record.startedMs !== null) return process <= Math.trunc(record.startedMs / 1000) + 2;
  return false;
}

// The session id Claude Code recorded for `pid` or a process under it.
async function sessionOfProcess(pid, env) {
  const tree = treeOf(env.table, pid);
  const dir = child(env.claude, "sessions");
  const reads = await io(tree.map((p) => ({ kind: "read", path: child(dir, `${p}.json`) })));
  for (let i = 0; i < tree.length; i++) {
    const read = reads[i];
    if (!read?.ok) continue;
    const record = parseClaudeRecord(read.text, tree[i]);
    if (!record) continue;
    const started = startedAt(env.table, tree[i]);
    if (started === null) continue;
    if (recordIsProcess(record, started)) return record.id;
  }
  return null;
}

// `<id>.jsonl` in the cwd's project folder (both of Claude Code's spellings),
// else in any project folder.
async function findClaudeLog(projects, cwd, id) {
  const file = `${id}.jsonl`;
  const own = [];
  if (cwd) {
    own.push(child(projects, cwd.replace(/\//g, "-")));
    own.push(child(projects, [...cwd].map((c) => (/[A-Za-z0-9]/.test(c) ? c : "-")).join("")));
  }
  const others = ((await io([{ kind: "list", path: projects }]))[0] ?? []).map((entry) => child(projects, entry.name));
  const dirs = [...new Set(own.concat(others))];
  const candidates = dirs.map((dir) => child(dir, file));
  const [stats] = await io([{ kind: "stat", paths: candidates }]);
  const index = (stats ?? []).findIndex((stat) => stat.kind === "f");
  return index >= 0 ? candidates[index] : null;
}

// The session's sub-agent logs, each named by its agent type
// (`agent-<id>.meta.json`).
async function claudeSubagents(file) {
  const dir = child(file.replace(/\.[^./\\]*$/, ""), "subagents");
  const [listing] = await io([{ kind: "list", path: dir }]);
  const logs = (listing ?? []).filter((entry) => !entry.dir && entry.name.endsWith(".jsonl"));
  const metas = await io(logs.map((entry) => ({ kind: "read", path: child(dir, entry.name.replace(/\.jsonl$/, ".meta.json")) })));
  const subs = logs.map((entry, i) => {
    let name = "agent";
    const meta = metas[i];
    if (meta?.ok) {
      try {
        const parsed = JSON.parse(meta.text);
        if (isString(parsed?.agentType)) name = parsed.agentType;
      } catch {
        // A meta file that isn't JSON leaves the default name.
      }
    }
    return [name, child(dir, entry.name)];
  });
  subs.sort((a, b) => compareText(a[0], b[0]) || compareText(a[1], b[1]));
  return subs;
}

async function locateClaude(agent, env) {
  const projects = child(env.claude, "projects");
  let file = null;
  const reported = agent.reported;
  if (reported?.path) file = reported.path;
  else if (reported?.id) file = await findClaudeLog(projects, agent.cwd, reported.id);
  else if (agent.pid !== null) {
    const id = await sessionOfProcess(agent.pid, env);
    if (id === null) return { error: null };
    file = await findClaudeLog(projects, agent.cwd, id);
  }
  if (!file || !(await isFile(file))) return { error: null };
  return { log: { file, subs: await claudeSubagents(file), note: null } };
}

const dayStart = (year, month, day) => {
  const y = parseUint(year), m = parseUint(month), d = parseUint(day);
  if (y === null || m === null || d === null) return null;
  return unixFromCivil(y, m, d, 0);
};

// Rollouts written since `since`: `sessions/YYYY/MM/DD/rollout-*.jsonl`, from
// the day folders that can hold them (they are in local time, so one day
// earlier too).
async function codexRollouts(sessions, since) {
  const from = Math.max(0, since - 86400);
  const [years] = await io([{ kind: "list", path: sessions }]);
  const yearDirs = (years ?? []).filter((entry) => entry.dir).map((entry) => child(sessions, entry.name));
  const months = await io(yearDirs.map((path) => ({ kind: "list", path })));
  const monthDirs = [];
  yearDirs.forEach((year, i) => {
    for (const entry of months[i] ?? []) {
      if (entry.dir) monthDirs.push({ path: child(year, entry.name), year: yearDirs[i].split("/").pop(), month: entry.name });
    }
  });
  const days = await io(monthDirs.map((month) => ({ kind: "list", path: month.path })));
  const dayDirs = [];
  monthDirs.forEach((month, i) => {
    for (const entry of days[i] ?? []) {
      if (!entry.dir) continue;
      const start = dayStart(month.year, month.month, entry.name);
      if (start === null || start + 86400 < from) continue;
      dayDirs.push(child(month.path, entry.name));
    }
  });
  const listings = await io(dayDirs.map((path) => ({ kind: "list", path })));
  const files = [];
  dayDirs.forEach((day, i) => {
    for (const entry of listings[i] ?? []) {
      if (entry.dir || !entry.name.endsWith(".jsonl")) continue;
      if (entry.mtime !== null && entry.mtime < since) continue;
      files.push(child(day, entry.name));
    }
  });
  return files;
}

// A rollout's folder and start, from its first line.
function codexMeta(firstLine) {
  let line;
  try {
    line = JSON.parse(firstLine);
  } catch {
    return null;
  }
  const payload = line?.payload;
  if (!isObject(payload) || !isString(payload.cwd) || !isString(payload.timestamp)) return null;
  const at = parseIso8601Unix(payload.timestamp);
  return at === null ? null : { cwd: payload.cwd, at };
}

// The one rollout started in `cwd` since `started`.
async function codexGuess(sessions, cwd, started) {
  // The process table counts whole seconds.
  const since = Math.max(0, started - 2);
  const cwds = [cwd, canonical(cwd)].filter(Boolean);
  const files = await codexRollouts(sessions, since);
  const heads = await io(files.map((path) => ({ kind: "head", path, lines: 1 })));
  const matches = files.filter((_, i) => {
    if (!heads[i]?.ok) return false;
    const meta = codexMeta(heads[i].text.split("\n")[0]);
    return Boolean(meta) && cwds.some((dir) => same(dir, meta.cwd)) && meta.at >= since;
  });
  if (matches.length === 1) {
    return { log: { file: matches[0], subs: [], note: "codex: its session is the only one started here" } };
  }
  if (matches.length === 0) return { error: "codex: no session log found" };
  return { error: `codex: ${matches.length} sessions started here, showing git only` };
}

async function locateCodex(agent, env) {
  const sessions = child(env.codex, "sessions");
  const found = async (file) => (file && await isFile(file) ? { log: { file, subs: [], note: null } } : { error: null });
  const reported = agent.reported;
  if (reported?.path) return found(reported.path);
  if (reported?.id) {
    const files = await codexRollouts(sessions, 0);
    return found(files.find((file) => file.endsWith(`-${reported.id}.jsonl`)) ?? null);
  }
  const started = agent.pid === null ? null : startedAt(env.table, agent.pid);
  if (started === null) return { error: null };
  return codexGuess(sessions, agent.cwd, started);
}

async function locateAgy(agent, env) {
  const reported = agent.reported;
  let file = null;
  if (reported?.path) file = reported.path;
  else if (reported?.id) {
    file = child(child(child(child(env.gemini, "antigravity-cli"), "brain"), reported.id), ".system_generated/logs/transcript.jsonl");
  }
  if (!file || !(await isFile(file))) return { error: null };
  return { log: { file, subs: [], note: null } };
}

const SPECS = [
  { names: ["pi"], locate: locatePi, read: readPi },
  { names: ["claude", "claude-code"], locate: locateClaude, read: readClaude },
  { names: ["codex"], locate: locateCodex, read: readCodex },
  { names: ["agy", "antigravity", "antigravity_cli", "antigravity-cli"], locate: locateAgy, read: readAgy },
];

const specFor = (app) => {
  const name = lower(app);
  return SPECS.find((spec) => spec.names.includes(name)) ?? null;
};

// The agent's own log and its sub-agents' logs, read in one go.
async function readLogs(spec, log, by, cwd) {
  const files = [[by, log.file], ...(log.subs ?? []).map(([name, file]) => [by ?? name, file])];
  const reads = await io(files.map(([, file]) => ({ kind: "read", path: file })));
  const out = [];
  files.forEach(([who, file], i) => {
    if (!reads[i]?.ok) return;
    for (const touch of spec.read(reads[i].text)) out.push({ ...touch, by: who ?? null, cwd });
  });
  return out;
}

// What the logs of an agent and its sub-agents say. Never fails: a log that
// can't be read lists nothing.
async function mine(agent, env) {
  const mined = { touches: [], hasLog: false, note: null, log: null };
  const spec = specFor(agent.app);
  if (spec) {
    const located = await spec.locate(agent, env);
    if (located?.log) {
      mined.hasLog = true;
      mined.log = located.log.file;
      mined.note = located.log.note ?? null;
      mined.touches = await readLogs(spec, located.log, null, agent.cwd);
    } else if (located) {
      mined.note = located.error ?? null;
    }
  }
  for (const child of agent.children ?? []) await mineChild(child, child.name, env, mined.touches);
  return mined;
}

// A sub-agent's touches, all marked with the name of the agent the person
// sees (`hc run`'s child), its own sub-agents included.
async function mineChild(agent, by, env, out) {
  const spec = specFor(agent.app);
  if (spec) {
    const located = await spec.locate(agent, env);
    if (located?.log) out.push(...await readLogs(spec, located.log, by, agent.cwd));
  }
  for (const child of agent.children ?? []) await mineChild(child, by, env, out);
}

// ---------------------------------------------------------------------------
// The process table (src/daemon/process.rs): when a pid started, and the
// processes under it.
// ---------------------------------------------------------------------------

const NO_PROCESSES = { procs: new Map(), children: new Map() };

function processTableOf(procs) {
  if (!procs) return NO_PROCESSES;
  const byPid = new Map();
  const children = new Map();
  for (const proc of procs) {
    byPid.set(proc.pid, proc);
    if (proc.ppid !== proc.pid) {
      if (!children.has(proc.ppid)) children.set(proc.ppid, []);
      children.get(proc.ppid).push(proc.pid);
    }
  }
  return { procs: byPid, children };
}

// `pid` and the processes under it, nearest first.
function treeOf(table, pid) {
  const seen = [pid];
  for (let index = 0; index < seen.length; index++) {
    for (const child of table.children.get(seen[index]) ?? []) {
      // Guards against ppid cycles from pid reuse (Windows).
      if (!seen.includes(child)) seen.push(child);
    }
  }
  return seen;
}

// When `pid` started (the OS's process table, to the second).
function startedAt(table, pid) {
  const proc = table.procs.get(pid);
  if (!proc) return null;
  return Math.floor(Date.now() / 1000) - proc.uptime;
}

// ---------------------------------------------------------------------------
// Finding the agent
// ---------------------------------------------------------------------------

const reportsStatus = (terminal) => Boolean(terminal) && terminal.state === "live" &&
  (isObject(terminal.report) || isString(terminal.status) || isObject(terminal.status));

function agentAddress(ctx, list, known) {
  const addresses = new Set(known.map((agent) => agent.address));
  const isAgent = (address) => Boolean(address) && (addresses.has(address) || list.some((terminal) => terminal.address === address && reportsStatus(terminal)));
  // The caller may name the terminal it was asked from: only an agent is
  // mined, so a plain shell or nvim falls through to the tab's agent.
  if (isAgent(ctx?.terminal)) return ctx.terminal;
  const here = focused();
  if (here) {
    if (isAgent(here.agent)) return here.agent;
    if (isAgent(here.terminal)) return here.terminal;
    if (isAgent(here.shown)) return here.shown;
  }
  const inTab = known.filter((agent) => agent.tab === ctx?.tab);
  const inSpace = ctx?.space ? inTab.find((agent) => agent.space === ctx.space) : null;
  const picked = inSpace ?? inTab[0];
  if (picked) return picked.address;
  const labelled = list.find((terminal) => reportsStatus(terminal) && terminal.labels?.["herdr.tab"] === ctx?.tab);
  return labelled?.address ?? null;
}

// The tab's nvim folder, as tmr-nvim's own state file records it. The mod
// may only write under the app home, so that is where its cache lives:
// `<appHome>/mods/tmr-nvim/.cache/state-<tab>.json`, the tab id sanitised for
// a file name (path.js's `statePath`).
async function nvimFolder(tab) {
  if (!tab) return null;
  let file = null;
  try {
    file = statePath(tab);
  } catch {
    return null;
  }
  if (!file) return null;
  const text = await readTextFile(file).catch(() => null);
  if (!text) return null;
  try {
    const folder = JSON.parse(text)?.folder;
    return isString(folder) && folder ? canonical(folder) : null;
  } catch {
    return null;
  }
}

// The folder the tab's own panes live in.
function tabFolder(ctx, agentSpace) {
  if (ctx?.cwd) return canonical(ctx.cwd);
  const pane = panes().find((p) => p.tab === ctx?.tab && p.cwd);
  if (pane?.cwd) return canonical(pane.cwd);
  const space = spaces().find((s) => s.id === (ctx?.space ?? agentSpace));
  return space?.folder ? canonical(space.folder) : null;
}

// The agent's screen, as text: herdr-core's own read, else the rows of the
// attached view.
async function screenText(address) {
  const read = await hc(["read", address]).catch(() => null);
  if (read?.code === 0 && isString(read.stdout) && read.stdout) return read.stdout;
  const head = terminalRows(address, 0, 1);
  if (!head) return "";
  const from = Math.max(0, head.total - 128);
  const view = terminalRows(address, from, 128);
  if (!view) return "";
  let text = "";
  for (const row of view.rows) {
    text += row.cells.map((cell) => cell.text).join("");
    if (!row.wrapped) text += "\n";
  }
  return text;
}

// ---------------------------------------------------------------------------
// gather
// ---------------------------------------------------------------------------

function listed(rowsOut, maxFiles) {
  const shown = rowsOut.filter((row) => row.kind !== "repo");
  return shown.slice(0, maxFiles).concat(rowsOut.filter((row) => row.kind === "repo"));
}

function answer(rowsOut, { repo = null, scope = null, cwd = null, guessed = false, note = null, maxFiles = DEFAULT_MAX_FILES, empty = null } = {}) {
  const shown = rowsOut.filter((row) => row.kind !== "repo");
  return {
    rows: listed(rowsOut, maxFiles),
    // The workspace's root: what a row's path is shown relative to.
    repo: scope?.root ?? repo,
    scope,
    // The agent's folder: what a copied path is relative to.
    cwd,
    guessed: Boolean(guessed),
    empty: shown.length ? null : (empty ?? note ?? NOTHING_TO_PICK),
    note: note ?? null,
  };
}

// Every path the rows may name, checked in as few calls as their number
// allows: one batch per phase, each path asked for once.
function StatCache() {
  const known = new Map();

  const ask = async (paths) => {
    const wanted = [];
    const seen = new Set();
    for (const path of paths) {
      const k = key(path);
      if (known.has(k) || seen.has(k)) continue;
      seen.add(k);
      wanted.push(path);
    }
    if (!wanted.length) return;
    const [stats] = await io([{ kind: "stat", paths: wanted }]);
    wanted.forEach((path, i) => known.set(key(path), stats?.[i] ?? { kind: "-", mtime: null }));
  };

  const get = (path) => known.get(key(path)) ?? null;

  // Rows the picker lists are checked; the repo's own files are git's answer
  // and are not asked for again.
  const exists = (path) => {
    const stat = get(path);
    return stat ? stat.kind === "f" : true;
  };

  const mtime = (path) => get(path)?.mtime ?? null;

  return { ask, get, exists, mtime };
}

// The paths `items` name, resolved: absolute ones as they are, relative ones
// against the first folder of the chain that has them. Null when there is
// none.
async function resolveAll(items, bases, cache) {
  const plans = items.map((item) => candidatesOf(item.path, bases(item.cwd ?? null)));
  await cache.ask(plans.flat());
  return plans.map((candidates) => candidates.find((candidate) => cache.get(candidate)?.kind === "f") ?? null);
}

export async function gather(ctx = {}) {
  const maxFiles = Number.isInteger(ctx.maxFiles) ? ctx.maxFiles : DEFAULT_MAX_FILES;
  const list = terminals();
  const known = agents();
  const address = agentAddress(ctx, list, known);
  const facts = address ? agentFacts(list, address, (terminal) => {
    const agent = known.find((entry) => entry.address === terminal.address);
    return terminal.report?.app ?? terminal.status?.app ?? agent?.app ?? null;
  }) : null;
  if (!facts) return answer([], { maxFiles, empty: NO_AGENT });

  const cwd = canonical(facts.cwd ?? ctx.cwd ?? "");
  const agentSpace = known.find((agent) => agent.address === address)?.space ?? null;
  // The workspace is found from the manifest alone, read with the mod's own
  // file system: no script call and no git process waits for it, so the
  // repositories' status begins at once.
  const [scope, folder] = await Promise.all([scopeAt(cwd), nvimFolder(ctx.tab)]);
  const base = { scope, cwd, maxFiles };

  // Only the agents whose log is found by process or by core state need them.
  const apps = [];
  eachAgent(facts, (agent) => apps.push(lower(agent.app)));
  const ops = [{ kind: "env" }];
  if (apps.includes("pi")) ops.push({ kind: "coreState" });
  if (apps.includes("claude") || apps.includes("claude-code") || apps.includes("codex")) ops.push({ kind: "procs" });
  // The agent's log is the slower half: it is read while git answers, and its
  // rows are sent when they are there.
  const mined = io(ops).then((answers) => {
    const answerOf = (kind) => {
      const index = ops.findIndex((op) => op.kind === kind);
      return index < 0 ? null : (answers[index] ?? null);
    };
    const env = answerOf("env") ?? {};
    const state = answerOf("coreState");
    const procs = answerOf("procs");
    const root = (name, fallback) => canonical(env[name] ? env[name] : child(homeDir(), fallback));
    const resumeOf = (terminalAddress, pid) => {
      const terminal = list.find((entry) => entry.address === terminalAddress);
      if (Array.isArray(terminal?.resume_argv) && terminal.resume_argv.every(isString)) return { argv: terminal.resume_argv };
      const argv = state ? resumeArgv(state, terminalAddress, pid) : null;
      return argv ? { argv } : null;
    };
    eachAgent(facts, (agent) => {
      agent.reported = agent.pid === null ? null : resumeOf(agent.address, agent.pid);
    });
    return mine(facts, {
      pi: root("PI_CODING_AGENT_DIR", ".pi/agent"),
      claude: root("CLAUDE_CONFIG_DIR", ".claude"),
      codex: root("CODEX_HOME", ".codex"),
      gemini: canonical(child(homeDir(), ".gemini")),
      table: processTableOf(procs),
    });
  });

  const git = scope.repos.length
    ? gitFacts(scope.repos, { files: ctx.repoRows !== false })
    : ctx.repoRows !== false ? folderFacts(scope) : null;
  const tab = tabFolder(ctx, agentSpace);
  const bases = (agentCwd) => [folder, agentCwd ?? cwd, scope.root, tab];
  const cache = StatCache();
  const build = (gitFactsNow, own) => rows({
    touches: own.touches, hasLog: own.hasLog, screen: own.screen, git: gitFactsNow, exists: cache.exists, mtime: cache.mtime,
  });
  const nothing = { touches: [], hasLog: false, screen: [] };

  // What git says comes first: it is the quickest answer there is, so it is
  // sent the moment it is in. What changed is checked on disk while the
  // agent's log is read: a path that is gone by then (a staged deletion) drops
  // out of the next answer, and the rows sort by when they last changed.
  const factsNow = await git;
  ctx.send?.({ ...answer(build(factsNow, nothing), { ...base, partial: true }), partial: true });
  const checked = factsNow ? cache.ask(factsNow.changed) : null;

  const minedNow = await mined;
  const screen = minedNow.hasLog ? [] : tokensIn(await screenText(address));
  const touchPaths = await resolveAll(minedNow.touches, bases, cache);
  const touches = [];
  minedNow.touches.forEach((touch, i) => {
    if (touchPaths[i]) touches.push({ ...touch, path: touchPaths[i] });
  });
  const screenPaths = await resolveAll(screen, bases, cache);
  const mentions = [];
  screen.forEach((token, i) => {
    if (screenPaths[i]) mentions.push({ path: screenPaths[i], line: token.line });
  });
  const own = { touches, hasLog: minedNow.hasLog, screen: mentions };
  const guessed = Boolean(minedNow.note && minedNow.hasLog);
  if (checked) await checked;
  let all = build(factsNow, own);
  ctx.send?.({ ...answer(all, { ...base, guessed, note: minedNow.note, partial: true }), partial: true });

  if (factsNow) {
    // An edit git shows no change for may have been committed since: only
    // then is the log of what was committed worth reading.
    const since = touches.map((touch) => touch.at).filter((at) => at !== null && at !== undefined);
    const undone = all.filter((row) => row.kind === "undone").map((row) => row.path);
    if (since.length && undone.length) {
      factsNow.committed = await committedSince(scope.repos, Math.min(...since), undone);
      all = build(factsNow, own);
    }
  }
  if (factsNow && scope.repos.length) {
    // Changed rows open at their first changed line.
    const changed = all.filter((row) => row.kind !== "repo").slice(0, maxFiles)
      .filter((row) => row.line === null && row.diff_stat !== null)
      .map((row) => row.path);
    const lines = await firstChangedLines(scope.repos, changed);
    for (const row of all) if (row.line === null) row.line = lines.get(key(row.path)) ?? null;
  }
  return answer(all, { ...base, guessed, note: minedNow.note });
}
