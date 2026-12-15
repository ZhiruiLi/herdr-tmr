import { load, CORE_SCHEMA } from "./vendor/yaml.js";
import { parseXml } from "./vendor/xml.js";

const GIT = ["--literal-pathspecs", "-c", "core.fsmonitor=false"];
const GIT_READ = ["--no-optional-locks", ...GIT, "-c", "diff.autoRefreshIndex=false"];
const LOCAL_REF = "refs/heads/";
const REMOTE_REF = "refs/remotes/";
const SVN = ["--non-interactive"];
const SVN_CODES = {
  added: "A", conflicted: "C", deleted: "D", incomplete: "!", missing: "!",
  modified: "M", obstructed: "~", replaced: "R", unversioned: "?"
};

function slashPath(path) {
  return path.replaceAll("\\", "/").replace(/^\/\/\?\/UNC\//i, "//").replace(/^\/\/\?\//, "")
    .replace(/\/+$/, "") || "/";
}

function absolutePath(path) {
  return /^(?:\/|[a-z]:)/i.test(path);
}

function pathKey(path) {
  const normalized = slashPath(path);
  return /^(?:[a-z]:|\/\/)/i.test(normalized) ? normalized.toLowerCase() : normalized;
}

function joinPath(parent, child) {
  return parent.endsWith("/") ? parent + child : parent + "/" + child;
}

function parentPath(path) {
  if (/^(?:\/|[a-z]:\/?|\/\/[^/]+\/[^/]+)$/i.test(path)) return null;
  const index = path.lastIndexOf("/");
  if (index < 0) return null;
  return index === 0 ? "/" : path.slice(0, index);
}

export async function findManifest(start, read) {
  for (let directory = slashPath(start); directory; directory = parentPath(directory)) {
    const path = joinPath(directory, "tmr.yml");
    const text = await read(path);
    if (text !== null) return { path, repos: readProjects(directory, text) };
  }
  return null;
}

export function readProjects(directory, text) {
  const manifest = load(text, { schema: CORE_SCHEMA });
  if (!Array.isArray(manifest?.projects)) throw new Error("tmr.yml must contain a projects list");

  const roots = new Set();
  const repos = [];
  for (const project of manifest.projects) {
    if (typeof project?.path !== "string" || !project.path.trim()) {
      throw new Error("Each TMR project must have a directory path");
    }
    const relative = slashPath(project.path);
    const segments = relative.split("/");
    if (absolutePath(relative) || segments.includes("..")) {
      throw new Error("Expected a path inside the TMR workspace: " + project.path);
    }
    const label = segments.filter(segment => segment && segment !== ".").join("/");
    if (!label) continue; // The TMR shell itself.
    const root = joinPath(directory, label);
    const key = pathKey(root);
    if (roots.has(key)) throw new Error("Multiple TMR entries point to " + label);
    roots.add(key);
    repos.push({
      root, label, name: typeof project.name === "string" ? project.name : label,
      kind: String(project.repoType ?? "git").toLowerCase()
    });
  }
  return repos;
}

async function command(exec, repo, program, args, timeout = 20000) {
  const result = await exec(program, args, { cwd: repo.root, timeout });
  if (result.code !== 0) throw new Error(result.stderr.trim() || (program + " exited with " + result.code));
  return result.stdout;
}

async function assertGitRoot(exec, repo) {
  if (repo.kind !== "git") throw new Error("Branch switching requires a Git checkout");
  const root = await command(exec, repo, "git", [...GIT_READ, "rev-parse", "--show-toplevel"]);
  if (pathKey(root.trimEnd()) !== pathKey(repo.root)) throw new Error("This directory has no independent Git checkout");
}

export async function gitBranches(exec, repo) {
  await assertGitRoot(exec, repo);
  const output = await command(exec, repo, "git", [
    ...GIT_READ, "for-each-ref", "--sort=refname", "--format=%(refname)%00%(symref)%00%(HEAD)", LOCAL_REF, REMOTE_REF
  ]);
  const branches = [];
  for (const record of output.split(/\r?\n/)) {
    const [ref, symbolic, head] = record.split("\0");
    if (!ref || symbolic) continue;
    const remote = ref.startsWith(REMOTE_REF);
    if (!remote && !ref.startsWith(LOCAL_REF)) continue;
    branches.push({ ref, remote, name: ref.slice(remote ? REMOTE_REF.length : LOCAL_REF.length), current: head === "*" });
  }
  return branches;
}

export async function switchGitBranch(exec, repo, branch, repos) {
  await assertGitRoot(exec, repo);
  const ref = branch.ref;
  const remote = ref.startsWith(REMOTE_REF);
  if (!remote && !ref.startsWith(LOCAL_REF)) throw new Error("Select a local or remote-tracking branch");
  const name = ref.slice(LOCAL_REF.length);
  if (!remote && name === "-") throw new Error("Git reserves '-' for the previous branch");

  const prefix = pathKey(repo.root) + "/";
  const children = repos.map(child => pathKey(child.root)).filter(root => root.startsWith(prefix));
  if (children.length) {
    // Compare against the index: a difference at or under another checkout can rewrite its files.
    const changed = await command(exec, repo, "git", [
      ...GIT_READ, "diff", "--cached", "--name-only", "-z", "--no-renames",
      "--no-ext-diff", "--ignore-submodules=none", ref, "--"
    ]);
    if (changed && !changed.endsWith("\0")) throw new Error("Incomplete Git diff output");
    const touched = changed.split("\0").filter(Boolean).map(path => pathKey(joinPath(repo.root, path)));
    const affected = children.find(child => touched.some(path =>
      path === child || path.startsWith(child + "/") || child.startsWith(path + "/")));
    if (affected) throw new Error("This branch would change files in a nested TMR checkout: " + affected.slice(prefix.length));
  }

  await command(exec, repo, "git", [
    ...GIT, "switch", "--no-guess", "--no-overwrite-ignore", "--no-recurse-submodules",
    ...(remote ? ["--track=direct", "--", ref] : ["--", name])
  ], 600000);
}

export function parseGitStatus(text) {
  const files = [];
  const branch = {};
  for (const record of text.split("\0")) {
    if (record.startsWith("# branch.")) {
      const end = record.indexOf(" ", 9);
      if (end !== -1) branch[record.slice(9, end)] = record.slice(end + 1);
    } else if (record.startsWith("? ")) {
      files.push({ path: record.slice(2), code: "??", untracked: true });
    } else if (record.startsWith("1 ") || record.startsWith("u ")) {
      const fields = record.startsWith("1 ") ? 8 : 10;
      let end = -1;
      for (let i = 0; i < fields; i++) {
        end = record.indexOf(" ", end + 1);
        if (end < 0) throw new Error("Invalid Git status record");
      }
      files.push({ path: record.slice(end + 1), code: record.slice(2, 4) });
    }
  }

  const revision = branch.head === "(detached)" ? (branch.oid?.slice(0, 8) || "Detached HEAD") : branch.head;
  const tracking = branch.ab?.split(" ").filter(count => count.slice(1) !== "0").join(" ");
  return { revision, tracking, files };
}

function firstElement(node, name) {
  return node?.children.find(child => child.type === "element" && child.name === name);
}

function xmlText(node) {
  return node?.children.map(child => child.text ?? "").join("");
}

export function parseSvnStatus(text) {
  const files = [];
  function visit(node) {
    if (node.type !== "element") return;
    if (node.name !== "entry") {
      node.children.forEach(visit);
      return;
    }
    const status = firstElement(node, "wc-status")?.attributes;
    if (!status) return;
    const code = status["tree-conflicted"] === "true" ? "C" : SVN_CODES[status.item];
    const property = SVN_CODES[status.props];
    if (code || property || status.switched === "true") {
      files.push({
        path: node.attributes.path,
        code: (code ?? ".") + (property ?? (status.switched === "true" ? "S" : ".")),
        untracked: status.item === "unversioned"
      });
    }
  }
  visit(parseXml(text).root);
  return files;
}

export async function repoStatus(exec, repo) {
  if (repo.kind === "git") {
    await assertGitRoot(exec, repo);
    const text = await command(exec, repo, "git", [...GIT_READ, "status", "--porcelain=v2", "--branch", "--no-renames", "--untracked-files=all", "-z"]);
    if (!text.endsWith("\0")) throw new Error("Incomplete Git status output");
    return parseGitStatus(text);
  }
  if (repo.kind === "svn") {
    const info = await command(exec, repo, "svn", ["info", "--xml", ...SVN, "--", "."]);
    const entry = firstElement(parseXml(info).root, "entry");
    const root = xmlText(firstElement(firstElement(entry, "wc-info"), "wcroot-abspath"));
    if (!root || pathKey(root) !== pathKey(repo.root)) throw new Error("This directory has no independent SVN checkout");
    const status = await command(exec, repo, "svn", ["status", "--xml", "--ignore-externals", ...SVN, "--", "."]);
    return { revision: "r" + entry.attributes.revision, files: parseSvnStatus(status) };
  }
  throw new Error("Unsupported repository type: " + repo.kind);
}

export async function fileDiff(exec, read, repo, file) {
  if (file.untracked) {
    if (!file.path || absolutePath(file.path) || file.path.split("/").includes("..")) {
      throw new Error("Invalid repository-relative file path");
    }
    const text = await read(joinPath(repo.root, file.path));
    if (text === null || text.includes("\0") || text.includes("\uFFFD")) {
      return "No text preview for this file.";
    }
    return text ? text.replace(/\r?\n$/, "").split(/\r?\n/).map(line => "+" + line).join("\n") : "Empty file";
  }
  if (repo.kind === "svn") {
    return command(exec, repo, "svn", ["diff", "--internal-diff", "--depth", "empty", ...SVN, "--", file.path]);
  }
  const args = [...GIT_READ, "diff", "--no-ext-diff", "--no-textconv", "--no-color"];
  const sections = await Promise.all([
    file.code[0] !== "." ? command(exec, repo, "git", [...args, "--cached", "--", file.path]) : "",
    file.code[1] !== "." ? command(exec, repo, "git", [...args, "--", file.path]) : ""
  ]);
  return sections.map((text, index) => text && (index === 0 ? "Staged\n" : "Working tree\n") + text)
    .filter(Boolean).join("\n");
}
