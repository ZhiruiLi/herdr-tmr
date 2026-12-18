import { load, CORE_SCHEMA } from "./vendor/yaml.js";
import { parseXml } from "./vendor/xml.js";

const GIT = ["--literal-pathspecs", "-c", "core.fsmonitor=false"];
const GIT_READ = ["--no-optional-locks", ...GIT, "-c", "diff.autoRefreshIndex=false"];
const GIT_DIFF = [...GIT_READ, "diff", "--no-ext-diff", "--no-textconv", "--no-color"];
const LOCAL_REF = "refs/heads/";
const REMOTE_REF = "refs/remotes/";
const REF_FIELDS = "%(refname)%00%(objectname)%00%(upstream:remotename)%00%(upstream:remoteref)%00%(upstream)";
const UPDATE_TIMEOUT = 600000;
const VALIDATION_TTL = 300000;
const UNTRACKED_READERS = 4;
const SVN = ["--non-interactive"];
const SVN_CODES = {
  added: "A", conflicted: "C", deleted: "D", incomplete: "!", missing: "!",
  modified: "M", obstructed: "~", replaced: "R", unversioned: "?"
};

export function slashPath(path) {
  return path.replaceAll("\\", "/").replace(/^\/\/\?\/UNC\//i, "//").replace(/^\/\/\?\//, "")
    .replace(/\/+$/, "") || "/";
}

// The last name in `path`.
export function baseName(path) {
  const slashed = slashPath(path);
  const cut = slashed.lastIndexOf("/");
  return cut < 0 ? slashed : slashed.slice(cut + 1);
}

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

// PowerShell's -EncodedCommand takes UTF-16LE base64: no quoting to get wrong.
function encodedCommand(script) {
  const bytes = [];
  for (let i = 0; i < script.length; i++) {
    const unit = script.charCodeAt(i);
    bytes.push(unit & 0xff, unit >> 8);
  }
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i], b1 = bytes[i + 1], b2 = bytes[i + 2];
    out += BASE64[b0 >> 2] + BASE64[((b0 & 3) << 4) | ((b1 ?? 0) >> 4)];
    out += i + 1 < bytes.length ? BASE64[((b1 & 15) << 2) | ((b2 ?? 0) >> 6)] : "=";
    out += i + 2 < bytes.length ? BASE64[b2 & 63] : "=";
  }
  return out;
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

// The Git repository `directory` is in (its top), or null when it is in none.
export async function gitToplevel(exec, directory) {
  const result = await exec("git", [...GIT_READ, "rev-parse", "--show-toplevel"], { cwd: directory, timeout: 20000 });
  if (result.code !== 0) return null;
  return slashPath(result.stdout.trim());
}

const FOLDER_FILE_LIMIT = 20000;

// Every file under `root`, relative to it and "/" between names, `.git`
// folders left out: what a folder that is no repository lists.
export async function folderFiles(exec, root, limit = FOLDER_FILE_LIMIT) {
  if (!/^(?:[a-z]:|\/\/)/i.test(slashPath(root))) {
    const result = await exec("find", [".", "-type", "f", "-not", "-path", "./.git/*"], { cwd: root, timeout: 120000 });
    if (result.code !== 0 && !result.stdout) throw new Error(result.stderr.trim() || "Cannot list the folder.");
    return result.stdout.split(/\r?\n/).filter(Boolean).map(line => line.replace(/^\.\//, "")).slice(0, limit);
  }
  const script = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
    "$root = (Get-Item -LiteralPath '.').FullName.TrimEnd('\\', '/')",
    "$stack = New-Object System.Collections.Stack",
    "$stack.Push($root)",
    "$count = 0",
    `while ($stack.Count -gt 0 -and $count -lt ${limit}) {`,
    "  $folder = $stack.Pop()",
    "  foreach ($item in Get-ChildItem -LiteralPath $folder -Force) {",
    "    if ($item.Name -eq '.git') { continue }",
    "    if ([System.IO.Directory]::Exists($item.FullName)) { $stack.Push($item.FullName); continue }",
    "    $count++",
    "    [Console]::Out.WriteLine($item.FullName.Substring($root.Length + 1).Replace('\\', '/'))",
    `    if ($count -ge ${limit}) { break }`,
    "  }",
    "}",
  ].join("\n");
  const result = await exec("powershell", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encodedCommand(script)],
    { cwd: root, timeout: 120000 });
  if (result.code !== 0) throw new Error(result.stderr.trim() || "Cannot list the folder.");
  return result.stdout.split(/\r?\n/).filter(Boolean).slice(0, limit);
}

// Starting Git costs about as much as reading a small repository, so a checkout that was verified
// to be its own repository stays verified for a while and later reads skip that step. Writes pass
// `fresh` and verify every time.
const validatedRoots = new Map();

async function assertGitRoot(exec, repo, fresh = false) {
  if (repo.kind !== "git") throw new Error("Branch switching requires a Git checkout");
  const key = pathKey(repo.root);
  if (!fresh) {
    const validUntil = validatedRoots.get(key);
    if (validUntil && validUntil > Date.now()) return;
  }
  const root = await command(exec, repo, "git", [...GIT_READ, "rev-parse", "--show-toplevel"]);
  if (pathKey(root.trimEnd()) !== key) throw new Error("This directory has no independent Git checkout");
  validatedRoots.set(key, Date.now() + VALIDATION_TTL);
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
  await assertGitRoot(exec, repo, true);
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
  await assertGitRoot(exec, repo, true);
  const git = args => command(exec, repo, "git", [...GIT_READ, ...args]);
  const head = await exec("git", [...GIT_READ, "symbolic-ref", "--quiet", "HEAD"], { cwd: repo.root, timeout: 20000 });
  if (head.code === 1) return { state: "Skipped", detail: "Check out a local branch with at least one commit." };
  if (head.code !== 0) throw new Error(head.stderr.trim() || "Cannot read the current Git branch.");
  const branch = head.stdout.trim();
  const refs = await git([
    "for-each-ref", "--format=" + REF_FIELDS, branch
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

function refLabel(ref) {
  if (ref.startsWith(REMOTE_REF)) return ref.slice(REMOTE_REF.length);
  if (ref.startsWith(LOCAL_REF)) return ref.slice(LOCAL_REF.length);
  return ref;
}

const UNMERGED = /^(?:DD|AU|UD|UA|DU|AA|UU) /;

async function trackedChanges(git) {
  const status = (await git(["status", "--porcelain", "--untracked-files=no"])).trim();
  return { changed: Boolean(status), unmerged: status.split(/\r?\n/).some(line => UNMERGED.test(line)) };
}

async function rebaseGit(exec, repo, repos, branch, expected) {
  await assertGitRoot(exec, repo, true);
  const git = args => command(exec, repo, "git", [...GIT_READ, ...args]);
  const output = await git(["for-each-ref", "--format=" + REF_FIELDS, branch, LOCAL_REF + expected]);
  const fields = new Map(output.split(/\r?\n/).filter(Boolean).map(line => line.split("\0")).map(parts => [parts[0], parts]));
  const [, tip, currentRemote] = fields.get(branch) ?? [];
  if (!tip) return { state: "Skipped", detail: "Check out a local branch with at least one commit." };
  const configured = fields.get(LOCAL_REF + expected);
  const [, , configuredRemote, configuredRemoteRef, configuredUpstream] = configured ?? [];

  const changes = await trackedChanges(git);
  if (changes.changed) {
    return { state: "Skipped", detail: changes.unmerged ? "Resolve or abort the conflicts in this checkout first." : "Commit or stash local changes before rebasing." };
  }

  // The configured branch's own remote when it tracks one, else the current branch's, else origin.
  const remote = configuredRemote || (currentRemote && currentRemote !== "." ? currentRemote : "origin");
  let base;
  if (configured && remote === ".") {
    base = configuredRemoteRef;
  } else {
    base = configuredUpstream?.startsWith(REMOTE_REF) ? configuredUpstream : REMOTE_REF + remote + "/" + expected;
    await command(exec, repo, "git", [
      ...GIT, "fetch", "--no-tags", "--no-prune", "--no-prune-tags", "--no-recurse-submodules",
      "--no-auto-maintenance", "--no-write-fetch-head", "--refmap=", "--", remote, "+" + (configuredRemoteRef || LOCAL_REF + expected) + ":" + base
    ], UPDATE_TIMEOUT);
  }
  return rebaseOnto(exec, repo, repos, branch, tip, base);
}

// Rebase `branch`, now at `tip`, onto `base`, which is already fetched.
async function rebaseOnto(exec, repo, repos, branch, tip, base) {
  const git = args => command(exec, repo, "git", [...GIT_READ, ...args]);
  const target = (await git(["rev-parse", "--verify", base + "^{commit}"])).trim();
  await protectNestedGitCheckouts(exec, repo, target, repos, tip);
  const [checkedOut, currentBranch] = await Promise.all([
    git(["rev-parse", "--verify", "HEAD"]), git(["rev-parse", "--symbolic-full-name", "HEAD"])
  ]);
  if (currentBranch.trim() !== branch || checkedOut.trim() !== tip) {
    throw new Error("The checkout changed while preparing the rebase. Try again.");
  }

  try {
    await command(exec, repo, "git", [
      ...GIT, "-c", "submodule.recurse=false", "-c", "rebase.updateRefs=false",
      "rebase", "--no-autostash", "--", target
    ], UPDATE_TIMEOUT);
  } catch (error) {
    const status = await repoStatus(exec, repo).catch(() => null);
    const conflicts = status?.files.some(file => file.code.includes("U") || file.code === "AA" || file.code === "DD");
    if (!conflicts) throw error;
    return {
      state: "Conflicts",
      detail: error.message + "\nResolve the conflicts, then run git rebase --continue or git rebase --abort."
    };
  }

  const after = (await git(["rev-parse", "--verify", "HEAD"])).trim();
  const onto = refLabel(base);
  if (after === tip) return { state: "Up to date", detail: refLabel(branch) + " is already based on " + onto + "." };
  return { state: "Rebased", detail: refLabel(branch) + " " + tip.slice(0, 8) + " → " + after.slice(0, 8) + " onto " + onto };
}

// No branch is configured for this repository (there is no tmr.yml): the
// current branch's own upstream is what it is rebased onto.
async function rebaseOntoUpstream(exec, repo, repos, branch) {
  await assertGitRoot(exec, repo, true);
  const git = args => command(exec, repo, "git", [...GIT_READ, ...args]);
  const refs = await git(["for-each-ref", "--format=" + REF_FIELDS, branch]);
  const [, tip, remote, remoteRef, upstream] = refs.split(/\r?\n/)
    .map(line => line.split("\0")).find(fields => fields[0] === branch) ?? [];
  if (!tip) return { state: "Skipped", detail: "Check out a local branch with at least one commit." };
  if (!remote || !remoteRef) return { state: "Skipped", detail: "The current branch has no configured upstream." };

  const changes = await trackedChanges(git);
  if (changes.changed) {
    return { state: "Skipped", detail: changes.unmerged ? "Resolve or abort the conflicts in this checkout first." : "Commit or stash local changes before rebasing." };
  }

  let base = remoteRef;
  if (remote !== ".") {
    if (!upstream?.startsWith(REMOTE_REF)) {
      return { state: "Skipped", detail: "The upstream is outside Git's remote-tracking refs." };
    }
    base = upstream;
    await command(exec, repo, "git", [
      ...GIT, "fetch", "--no-tags", "--no-prune", "--no-prune-tags", "--no-recurse-submodules",
      "--no-auto-maintenance", "--no-write-fetch-head", "--refmap=", "--", remote, "+" + remoteRef + ":" + upstream
    ], UPDATE_TIMEOUT);
  }
  return rebaseOnto(exec, repo, repos, branch, tip, base);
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

export async function rebaseRepository(exec, repo, repos) {
  if (repo.kind !== "git") return { state: "Skipped", detail: "Rebase requires a Git checkout" };
  const head = await exec("git", [...GIT_READ, "symbolic-ref", "--quiet", "HEAD"], { cwd: repo.root, timeout: 20000 });
  if (head.code === 1) {
    const git = args => command(exec, repo, "git", [...GIT_READ, ...args]);
    const { unmerged } = await trackedChanges(git);
    return { state: "Skipped", detail: unmerged ? "Resolve or abort the conflicts in this checkout first." : "Check out a local branch to rebase." };
  }
  if (head.code !== 0) throw new Error(head.stderr.trim() || "Cannot read the current Git branch.");
  const branch = head.stdout.trim();
  if (!repo.expectedBranch) return rebaseOntoUpstream(exec, repo, repos, branch);
  if (branch === LOCAL_REF + repo.expectedBranch) return updateGit(exec, repo, repos);
  return rebaseGit(exec, repo, repos, branch, repo.expectedBranch);
}

const COMMIT = /^[0-9a-f]{40,64}$/i;

// Where a checkout's branch started: the ref it is compared with, the commit
// the two diverged at (`point`), and how many commits each side has since.
// `point` is null, with a `note`, when there is nothing to compare with.
// Nothing is fetched: the refs are the ones the checkout already has.
export async function branchPoint(exec, repo) {
  await assertGitRoot(exec, repo);
  const git = args => command(exec, repo, "git", [...GIT_READ, ...args]);
  const head = await exec("git", [...GIT_READ, "symbolic-ref", "--quiet", "HEAD"], { cwd: repo.root, timeout: 20000 });
  if (head.code === 1) return { base: null, point: null, note: "Check out a branch to see what it changed." };
  if (head.code !== 0) throw new Error(head.stderr.trim() || "Cannot read the current Git branch.");
  const branch = head.stdout.trim();
  const expected = repo.expectedBranch;
  const output = await git(["for-each-ref", "--format=" + REF_FIELDS, branch, ...(expected ? [LOCAL_REF + expected] : [])]);
  const fields = new Map(output.split(/\r?\n/).filter(Boolean).map(line => line.split("\0")).map(parts => [parts[0], parts]));
  const [, , currentRemote, currentRemoteRef, currentUpstream] = fields.get(branch) ?? [];
  const configured = expected ? fields.get(LOCAL_REF + expected) : null;

  // The configured branch as its remote tracks it, else as the checkout has
  // it; without a configured branch, the current branch's own upstream.
  const candidates = [];
  if (expected) {
    const [, , remote, remoteRef, upstream] = configured ?? [];
    if (configured && remote === "." && remoteRef) {
      candidates.push(remoteRef);
    } else if (configured && upstream?.startsWith(REMOTE_REF)) {
      candidates.push(upstream);
    } else {
      const fallback = remote || (currentRemote && currentRemote !== "." ? currentRemote : "origin");
      candidates.push(REMOTE_REF + fallback + "/" + expected);
      if (fallback !== "origin") candidates.push(REMOTE_REF + "origin/" + expected);
    }
    if (configured) candidates.push(LOCAL_REF + expected);
  } else if (currentRemote === "." && currentRemoteRef) {
    candidates.push(currentRemoteRef);
  } else if (currentUpstream?.startsWith(REMOTE_REF)) {
    candidates.push(currentUpstream);
  }

  let base = null;
  for (const candidate of candidates) {
    const found = await exec("git", [...GIT_READ, "rev-parse", "--verify", "--quiet", candidate + "^{commit}"],
      { cwd: repo.root, timeout: 20000 });
    if (found.code === 0) {
      base = candidate;
      break;
    }
  }
  if (!base) {
    return { base: null, point: null, note: expected ? "The configured branch " + expected + " is not in this checkout."
      : "This branch has no upstream to compare with." };
  }
  const merge = await exec("git", [...GIT_READ, "merge-base", "HEAD", base], { cwd: repo.root, timeout: 20000 });
  if (merge.code !== 0) return { base: refLabel(base), point: null, note: "No common history with " + refLabel(base) + "." };
  const point = merge.stdout.trim();
  const counts = (await git(["rev-list", "--left-right", "--count", base + "...HEAD"])).trim().split(/\s+/).map(Number);
  return { base: refLabel(base), point, commits: counts[1] ?? 0, behind: counts[0] ?? 0 };
}

// What a checkout's branch changed since it left its base: the files that
// differ between the commit it started at and the working tree, with their
// line statistics. Untracked files are not in a diff; they come from the
// status scan, with the counts it read for them.
export async function branchChanges(exec, repo) {
  const start = await branchPoint(exec, repo);
  if (!start.point) return { ...start, files: [], lineStats: new Map() };
  const [statuses, counts] = await Promise.all([
    command(exec, repo, "git", [...GIT_DIFF, "--name-status", "--no-renames", "-z", start.point]),
    command(exec, repo, "git", [...GIT_DIFF, "--no-renames", "--numstat", "-z", start.point])
  ]);
  // Nothing changed: Git prints nothing at all, which is no output to check.
  if ((statuses && !statuses.endsWith("\0")) || (counts && !counts.endsWith("\0"))) throw new Error("Incomplete Git diff output");
  const entries = statuses.split("\0").filter(Boolean);
  const files = [];
  for (let index = 0; index + 1 < entries.length; index += 2) files.push({ path: entries[index + 1], code: entries[index] });
  const lineStats = new Map();
  for (const row of counts.split("\0")) {
    const fields = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(row);
    if (fields) addStats(lineStats, fields[3], fields[1], fields[2]);
  }
  for (const file of files) if (file.code.includes("U") || file.code === "AA" || file.code === "DD") lineStats.delete(file.path);
  for (const file of repo.files ?? []) {
    if (!file.untracked) continue;
    files.push({ path: file.path, code: "??", untracked: true });
    const stats = repo.lineStats?.get(file.path);
    if (stats) lineStats.set(file.path, stats);
  }
  return { ...start, files, lineStats };
}

// One file between the commit a branch started at and the working tree.
export async function branchFileDiff(exec, read, repo, point, file) {
  if (file.untracked) return fileDiff(exec, read, repo, file);
  const text = await command(exec, repo, "git", [...GIT_DIFF, point, "--", file.path]);
  return text ? "Since branch point\n" + text : "";
}

export async function gitHistory(exec, repo, { skip = 0, limit = 200 } = {}) {
  await assertGitRoot(exec, repo);
  const text = await command(exec, repo, "git", [
    ...GIT_READ, "log", "--max-count=" + limit, "--skip=" + skip, "--date=format-local:%Y-%m-%d %H:%M",
    "--format=%H%x1f%h%x1f%an%x1f%ae%x1f%ad%x1f%s", "-z", "HEAD"
  ]);
  return text.split("\0").filter(Boolean).map(record => {
    const [hash, short, author, email, date, subject] = record.split("\x1f");
    return { hash, short, author, email, date, subject };
  });
}

export async function gitCommit(exec, repo, hash) {
  await assertGitRoot(exec, repo);
  if (!COMMIT.test(hash)) throw new Error("Invalid commit");
  const [meta, statuses, counts] = await Promise.all([
    command(exec, repo, "git", [...GIT_READ, "show", "-s", "--format=%H%x1f%an%x1f%ae%x1f%ad%x1f%B", "--date=iso-strict", hash]),
    command(exec, repo, "git", [...GIT_READ, "show", "--format=", "--name-status", "-z", "--no-renames", "--first-parent", hash]),
    command(exec, repo, "git", [...GIT_READ, "show", "--format=", "--numstat", "-z", "--no-renames", "--first-parent", hash])
  ]);
  const [fullHash, author, email, date, message] = meta.split("\x1f");
  const lineStats = new Map();
  for (const row of counts.split("\0")) {
    const fields = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(row);
    if (fields) addStats(lineStats, fields[3], fields[1], fields[2]);
  }
  const entries = statuses.split("\0").filter(Boolean);
  const files = [];
  for (let index = 0; index + 1 < entries.length; index += 2) files.push({ code: entries[index], path: entries[index + 1] });
  return { hash: fullHash, author, email, date, message: message.replace(/\n+$/, ""), files, lineStats };
}

export async function commitFileDiff(exec, repo, hash, file) {
  await assertGitRoot(exec, repo);
  if (!COMMIT.test(hash)) throw new Error("Invalid commit");
  return command(exec, repo, "git", [
    ...GIT_READ, "show", "--format=", "--no-ext-diff", "--no-textconv", "--no-color", "--first-parent", hash, "--", file
  ]);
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
  if (repo.kind === "files") {
    const paths = await folderFiles(exec, repo.root);
    return { revision: "", branchName: null, tracking: "", files: paths.map(path => ({ path, code: "", untracked: false })) };
  }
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

function addStats(stats, path, added, removed) {
  const previous = stats.get(path);
  if (added === "-" || removed === "-") stats.set(path, { binary: true });
  else if (!previous?.binary) {
    stats.set(path, { added: (previous?.added ?? 0) + Number(added), removed: (previous?.removed ?? 0) + Number(removed) });
  }
}

async function gitLineStats(exec, repo, files) {
  const stats = new Map();
  const tracked = files.filter(file => !file.untracked);
  const args = [...GIT_DIFF, "--no-renames", "--numstat", "-z"];
  const sections = await Promise.all([
    tracked.some(file => file.code[0] !== ".") ? command(exec, repo, "git", [...args, "--cached", "--"]) : "",
    tracked.some(file => file.code[1] !== ".") ? command(exec, repo, "git", [...args, "--"]) : ""
  ]);
  for (const section of sections) {
    if (section && !section.endsWith("\0")) throw new Error("Incomplete Git line statistics");
    for (const row of section.split("\0")) {
      const fields = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(row);
      if (fields) addStats(stats, fields[3], fields[1], fields[2]);
    }
  }
  for (const file of files) if (file.code.includes("U") || file.code === "AA" || file.code === "DD") stats.delete(file.path);
  return stats;
}

async function svnLineStats(exec, repo) {
  const text = await command(exec, repo, "svn", [
    "diff", "--internal-diff", "--ignore-properties", "--extensions", "-U0", ...SVN, "--", "."
  ]);
  if (text && !text.endsWith("\n")) throw new Error("Incomplete SVN line statistics");
  const stats = new Map();
  let path;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("Index: ")) {
      path = line.slice(7).replaceAll("\\", "/");
      addStats(stats, path, 0, 0);
    } else if (path && line.startsWith("@@ ")) {
      // With zero context, the old and new hunk lengths are the removed and added lines.
      const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
      if (hunk) addStats(stats, path, hunk[2] ?? 1, hunk[1] ?? 1);
    } else if (path && line.startsWith("svn:mime-type = ")) {
      addStats(stats, path, "-", "-");
    }
  }
  return stats;
}

async function readUntracked(read, repo, file) {
  const path = file.path.replaceAll("\\", "/");
  if (!path || absolutePath(path) || path.split("/").includes("..")) {
    throw new Error("Invalid repository-relative file path");
  }
  return read(joinPath(repo.root, path));
}

function isBinaryText(text) {
  return text.includes("\0") || text.includes("\uFFFD");
}

export async function repoLineStats(exec, read, repo, files, isCurrent) {
  let stats = new Map();
  try {
    if (repo.kind === "git") stats = await gitLineStats(exec, repo, files);
    else if (repo.kind === "svn" && files.some(file => !file.untracked && file.code[0] !== ".")) stats = await svnLineStats(exec, repo);
  } catch {
    // Keep the status and diff available when line statistics cannot be collected.
  }
  const untracked = files.filter(file => file.untracked);
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(UNTRACKED_READERS, untracked.length) }, async () => {
    while (cursor < untracked.length) {
      const file = untracked[cursor++];
      if (!isCurrent()) return;
      try {
        const text = await readUntracked(read, repo, file);
        if (text === null) continue;
        const path = repo.kind === "svn" ? file.path.replaceAll("\\", "/") : file.path;
        if (isBinaryText(text)) addStats(stats, path, "-", "-");
        else {
          let lines = Number(text.length > 0 && !text.endsWith("\n"));
          for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) lines++;
          addStats(stats, path, lines, 0);
        }
      } catch {
        // Missing files, unversioned directories and oversized reads have no text counts.
      }
    }
  }));
  return stats;
}

export async function fileDiff(exec, read, repo, file) {
  if (repo.kind === "files") {
    const text = await readUntracked(read, repo, file);
    if (text === null || isBinaryText(text)) return "No text preview for this file.";
    if (!text) return "Empty file";
    const lines = text.replace(/\r?\n$/, "").split(/\r?\n/);
    return "@@ -0,0 +1," + lines.length + " @@\n" + lines.map(line => "+" + line).join("\n");
  }
  if (file.untracked) {
    const text = await readUntracked(read, repo, file);
    if (text === null || isBinaryText(text)) return "No text preview for this file.";
    if (!text) return "Empty file";
    const lines = text.replace(/\r?\n$/, "").split(/\r?\n/);
    return "Untracked\n@@ -0,0 +1," + lines.length + " @@\n" + lines.map(line => "+" + line).join("\n");
  }
  if (repo.kind === "svn") {
    return command(exec, repo, "svn", ["diff", "--internal-diff", "--depth", "empty", ...SVN, "--",
      file.path.includes("@") ? file.path + "@" : file.path]);
  }
  const sections = await Promise.all([
    file.code[0] !== "." ? command(exec, repo, "git", [...GIT_DIFF, "--cached", "--", file.path]) : "",
    file.code[1] !== "." ? command(exec, repo, "git", [...GIT_DIFF, "--", file.path]) : ""
  ]);
  return sections.map((text, index) => text && (index === 0 ? "Staged\n" : "Working tree\n") + text)
    .filter(Boolean).join("\n");
}
