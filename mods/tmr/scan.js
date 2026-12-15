import { load, CORE_SCHEMA } from "./vendor/yaml.js";
import { parseXml } from "./vendor/xml.js";

const GIT = ["--literal-pathspecs", "-c", "core.fsmonitor=false"];
const GIT_READ = ["--no-optional-locks", ...GIT, "-c", "diff.autoRefreshIndex=false"];
const LOCAL_REF = "refs/heads/";
const REMOTE_REF = "refs/remotes/";
const UPDATE_TIMEOUT = 600000;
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

export function reposInDirectory(repos, directory) {
  const root = pathKey(directory);
  const prefix = joinPath(root, "");
  return repos.filter(repo => {
    const checkout = pathKey(repo.root);
    return checkout === root || checkout.startsWith(prefix);
  });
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
    if (text !== null) return { path, directory, repos: readProjects(directory, text) };
  }
  return null;
}

function manifestBranch(revision) {
  if (typeof revision !== "string") return null;
  const ref = revision.trim();
  if (ref.startsWith(LOCAL_REF)) return ref.slice(LOCAL_REF.length) || null;
  if (!ref || ref === "HEAD" || ref.startsWith("refs/") || /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(ref)) return null;
  return ref;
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
    const kind = String(project.repoType ?? "git").toLowerCase();
    repos.push({
      root, label, kind, name: typeof project.name === "string" ? project.name : label,
      expectedBranch: kind === "git" ? manifestBranch(project.revision) : null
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

  await protectNestedGitCheckouts(exec, repo, ref, repos);
  await command(exec, repo, "git", [
    ...GIT, "switch", "--no-guess", "--no-overwrite-ignore", "--no-recurse-submodules",
    ...(remote ? ["--track=direct", "--", ref] : ["--", name])
  ], UPDATE_TIMEOUT);
}

function nestedPaths(repo, repos) {
  const prefix = pathKey(repo.root) + "/";
  return repos.map(child => pathKey(child.root).startsWith(prefix) ? slashPath(child.root).slice(prefix.length) : null)
    .filter(Boolean);
}

async function protectNestedGitCheckouts(exec, repo, target, repos, from = "--cached") {
  const children = nestedPaths(repo, repos);
  if (!children.length) return;
  const changed = await command(exec, repo, "git", [
    ...GIT_READ, "diff", "--name-only", "-z", "--no-renames", "--no-ext-diff",
    "--ignore-submodules=none", from, target, "--"
  ]);
  if (changed && !changed.endsWith("\0")) throw new Error("Incomplete Git diff output");
  const paths = changed.split("\0").filter(Boolean).map(path => pathKey(joinPath(repo.root, path)));
  const affected = children.find(child => {
    const root = pathKey(joinPath(repo.root, child));
    return paths.some(path => path === root || path.startsWith(root + "/") || root.startsWith(path + "/"));
  });
  if (affected) throw new Error("The target would change files in a nested TMR checkout: " + affected);
}

async function updateGit(exec, repo, repos) {
  await assertGitRoot(exec, repo);
  const git = args => command(exec, repo, "git", [...GIT_READ, ...args]);
  const head = await exec("git", [...GIT_READ, "symbolic-ref", "--quiet", "HEAD"], { cwd: repo.root, timeout: 20000 });
  if (head.code === 1) return { state: "Skipped", detail: "Check out a local branch with at least one commit." };
  if (head.code !== 0) throw new Error(head.stderr.trim() || "Cannot read the current Git branch.");
  const branch = head.stdout.trim();
  const refs = await git([
    "for-each-ref", "--format=%(refname)%00%(objectname)%00%(upstream:remotename)%00%(upstream:remoteref)%00%(upstream)", branch
  ]);
  const [, tip, remote, remoteRef, upstream] = refs.split(/\r?\n/)
    .map(line => line.split("\0")).find(fields => fields[0] === branch) ?? [];
  if (!tip) return { state: "Skipped", detail: "Check out a local branch with at least one commit." };
  if (!remote || !remoteRef) return { state: "Skipped", detail: "The current branch has no configured upstream." };

  if (remote !== ".") {
    if (!upstream?.startsWith(REMOTE_REF)) {
      return { state: "Skipped", detail: "The upstream is outside Git's remote-tracking refs." };
    }
    await command(exec, repo, "git", [
      ...GIT, "fetch", "--no-tags", "--no-prune", "--no-prune-tags", "--no-recurse-submodules",
      "--no-auto-maintenance", "--no-write-fetch-head", "--refmap=", "--", remote, "+" + remoteRef + ":" + upstream
    ], UPDATE_TIMEOUT);
  }
  const target = (await git(["rev-parse", "--verify", (remote === "." ? remoteRef : upstream) + "^{commit}"])).trim();
  const counts = (await git(["rev-list", "--left-right", "--count", tip + "..." + target])).trim();
  const [ahead, behind] = counts.split(/\s+/).map(Number);
  if (!behind) {
    return { state: "Up to date", detail: ahead ? "Ahead of upstream by " + ahead + " commit(s)." : "" };
  }
  if (ahead) throw new Error("The current branch and its upstream have diverged. Update requires a fast-forward.");
  await protectNestedGitCheckouts(exec, repo, target, repos, tip);
  await protectNestedGitCheckouts(exec, repo, target, repos);
  const [checkedOut, currentBranch] = await Promise.all([
    git(["rev-parse", "--verify", "HEAD"]), git(["rev-parse", "--symbolic-full-name", "HEAD"])
  ]);
  if (currentBranch.trim() !== branch || checkedOut.trim() !== tip) {
    throw new Error("The checkout changed during the update. Try again.");
  }
  await command(exec, repo, "git", [
    ...GIT, "-c", "submodule.recurse=false", "merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", "--", target
  ], UPDATE_TIMEOUT);
  if ((await git(["rev-parse", "--verify", "HEAD"])).trim() !== target) {
    throw new Error("Git finished without advancing to the fetched commit. Check the repository's merge settings.");
  }
  return { state: "Updated", detail: tip.slice(0, 8) + " → " + target.slice(0, 8) };
}

export async function updateRepository(exec, repo, repos) {
  if (repo.kind === "git") return updateGit(exec, repo, repos);
  if (repo.kind !== "svn") return { state: "Skipped", detail: "Unsupported repository type: " + repo.kind };
  await svnRevision(exec, repo);
  const child = nestedPaths(repo, repos)[0];
  if (child) return { state: "Skipped", detail: "This SVN checkout contains a nested TMR checkout: " + child };
  const output = await command(exec, repo, "svn", ["update", "--accept", "postpone", "--ignore-externals", ...SVN, "--", "."], UPDATE_TIMEOUT);
  const { revision, files } = await repoStatus(exec, repo);
  const conflicts = files.filter(file => file.code.includes("C")).length;
  if (conflicts) return { state: "Conflicts", detail: revision + " · " + conflicts + " path(s) need resolution." };
  if (/^Skipped\b/m.test(output)) return { state: "Skipped", detail: output.trim() };
  return { state: "Completed", detail: revision };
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

  const detached = branch.head === "(detached)";
  const revision = detached ? (branch.oid?.slice(0, 8) || "Detached HEAD") : branch.head;
  const tracking = branch.ab?.split(" ").filter(count => count.slice(1) !== "0").join(" ");
  return { revision, branchName: detached ? null : branch.head, tracking, files };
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

async function svnRevision(exec, repo) {
  const info = await command(exec, repo, "svn", ["info", "--xml", ...SVN, "--", "."]);
  const entry = firstElement(parseXml(info).root, "entry");
  const root = xmlText(firstElement(firstElement(entry, "wc-info"), "wcroot-abspath"));
  if (!root || pathKey(root) !== pathKey(repo.root)) throw new Error("This directory has no independent SVN checkout");
  return "r" + entry.attributes.revision;
}

export async function repoStatus(exec, repo) {
  if (repo.kind === "git") {
    await assertGitRoot(exec, repo);
    const text = await command(exec, repo, "git", [...GIT_READ, "status", "--porcelain=v2", "--branch", "--no-renames", "--untracked-files=all", "-z"]);
    if (!text.endsWith("\0")) throw new Error("Incomplete Git status output");
    return parseGitStatus(text);
  }
  if (repo.kind === "svn") {
    const revision = await svnRevision(exec, repo);
    const status = await command(exec, repo, "svn", ["status", "--xml", "--ignore-externals", ...SVN, "--", "."]);
    return { revision, files: parseSvnStatus(status) };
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
