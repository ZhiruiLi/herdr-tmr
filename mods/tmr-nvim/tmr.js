// tmr.yml: which repositories a TMR workspace holds.
//
// A TMR workspace is a folder with a tmr.yml in it, or above it, that lists
// the repositories checked out inside it. The folder of the tmr.yml is the
// TMR shell; the projects are the repositories it manages. This reads the
// manifest the way the TMR mod does (mods/tmr/scan.js); it lives here as well
// because a mod cannot import another mod's files.

import { load, CORE_SCHEMA } from "./vendor/yaml.js";
import { canonical, child, dirname, inside, key } from "./path.js";

const LOCAL_REF = "refs/heads/";

function slashPath(path) {
  return path.replaceAll("\\", "/");
}

function absolutePath(path) {
  return /^(?:\/|[a-z]:)/i.test(path);
}

// The folder above `path`, or null when it is a root.
function parentOf(path) {
  const parent = dirname(path);
  return parent === path ? null : parent;
}

// The tmr.yml files that may describe `start`, nearest first: one in `start`
// itself, then in each folder above it.
export function manifestPaths(start) {
  const paths = [];
  for (let directory = canonical(start ?? ""); directory; directory = parentOf(directory)) {
    paths.push(child(directory, "tmr.yml"));
  }
  return paths;
}

function manifestBranch(revision) {
  if (typeof revision !== "string") return null;
  const ref = revision.trim();
  if (ref.startsWith(LOCAL_REF)) return ref.slice(LOCAL_REF.length) || null;
  if (!ref || ref === "HEAD" || ref.startsWith("refs/") || /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(ref)) return null;
  return ref;
}

// The projects of the manifest `text` in the folder `directory`:
// [{ root, label, kind, name, expectedBranch }]. The TMR shell itself (a
// project with no path) is not one of them.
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
    if (!label) continue;
    const root = canonical(child(directory, label));
    if (roots.has(key(root))) throw new Error("Multiple TMR entries point to " + label);
    roots.add(key(root));
    const kind = String(project.repoType ?? "git").toLowerCase();
    repos.push({
      root, label, kind,
      name: typeof project.name === "string" ? project.name : label,
      expectedBranch: kind === "git" ? manifestBranch(project.revision) : null
    });
  }
  return repos;
}

// The projects of `repos` that are checked out in `directory` or below it.
export function reposInDirectory(repos, directory) {
  return (repos ?? []).filter(repo => inside(repo.root, directory));
}

// The nearest tmr.yml above `start` and its projects, or null. `read(path)`
// answers the file's text, or null when there is none.
export async function findManifest(start, read) {
  for (const path of manifestPaths(start)) {
    const text = await read(path);
    if (text !== null && text !== undefined) return { path, directory: dirname(path), repos: readProjects(dirname(path), text) };
  }
  return null;
}