// Local Git operations. Anything that talks to a remote goes through adapter.mjs.
import { execFileSync } from "node:child_process";
import { CpError, revisionHash } from "./util.mjs";

export function git(cwd, args, { allowFail = false, input, raw = false } = {}) {
  try {
    const out = execFileSync("git", args, { cwd, encoding: "utf8", input, stdio: ["pipe", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
    return raw ? out : out.replace(/\n$/, "");
  } catch (e) {
    if (allowFail) return null;
    throw new CpError("error", "git", `git ${args.join(" ")} failed: ${(e.stderr || e.message).toString().trim()}`);
  }
}

/** Delete every ref under refs/cp/<id>/ (cp-tdd keeps its red-tree objects reachable through them; they are never pushed). Returns the count. */
export function deleteRunRefs(cwd, id) {
  const out = git(cwd, ["for-each-ref", "--format=%(refname)", `refs/cp/${id}/`], { allowFail: true });
  const refs = (out || "").split("\n").filter(Boolean);
  for (const r of refs) git(cwd, ["update-ref", "-d", r], { allowFail: true });
  return refs.length;
}

export const headSha = (cwd) => git(cwd, ["rev-parse", "HEAD"]);
export const revParse = (cwd, rev) => git(cwd, ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`], { allowFail: true });

export function toplevel(cwd) {
  return git(cwd, ["rev-parse", "--show-toplevel"], { allowFail: true });
}

/** True when cwd is the primary checkout (not a linked worktree). */
export function isPrimaryCheckout(cwd) {
  const gitDir = git(cwd, ["rev-parse", "--absolute-git-dir"], { allowFail: true });
  const common = git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"], { allowFail: true });
  return gitDir && common && gitDir === common;
}

export function commonDir(cwd) {
  return git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
}

/**
 * Code tree hash (§3.1): sha256 of the recursive tree listing at `rev`, with the
 * run's own change folder removed. Context-only commits leave it unchanged.
 */
export function codeTreeHash(cwd, rev, changeId) {
  const prefix = `context/changes/${changeId}/`;
  const listing = git(cwd, ["ls-tree", "-r", "--full-tree", rev])
    .split("\n")
    .filter((l) => l && !l.split("\t")[1].startsWith(prefix))
    .join("\n");
  return revisionHash(listing + "\n");
}

/** Stage everything and return `git diff --cached --name-status <parent>` as [{status, path}]. */
export function stagedChanges(cwd, parent) {
  git(cwd, ["add", "-A"]);
  const out = git(cwd, ["diff", "--cached", "--name-status", "--no-renames", parent]);
  return out ? out.split("\n").map((l) => {
    const [status, ...rest] = l.split("\t");
    return { status, path: rest.join("\t") };
  }) : [];
}

export function unstageAll(cwd) {
  git(cwd, ["reset", "-q"], { allowFail: true });
}

export function isClean(cwd) {
  return git(cwd, ["status", "--porcelain", "--untracked-files=all"]) === "";
}

export function commit(cwd, message) {
  git(cwd, ["-c", "core.hooksPath=/dev/null", "commit", "-q", "--no-verify", "--allow-empty", "-F", "-"], { input: message });
  return headSha(cwd);
}

export function trailers(cwd, rev) {
  const body = git(cwd, ["log", "-1", "--format=%B", rev]);
  const out = {};
  for (const l of body.split("\n")) {
    const m = l.match(/^(CP-[A-Za-z]+):\s*(.+)$/);
    if (m) out[m[1]] = m[2].trim();
  }
  return out;
}

export function parentOf(cwd, rev) {
  return git(cwd, ["rev-parse", `${rev}^`], { allowFail: true });
}

export function isAncestor(cwd, a, b) {
  return git(cwd, ["merge-base", "--is-ancestor", a, b], { allowFail: true }) !== null;
}

/** Commits in (from, to], oldest first. */
export function commitsBetween(cwd, from, to) {
  const out = git(cwd, ["rev-list", "--reverse", `${from}..${to}`]);
  return out ? out.split("\n") : [];
}

export function filesChangedIn(cwd, rev) {
  const out = git(cwd, ["diff-tree", "--no-commit-id", "--name-only", "-r", "--root", rev]);
  return out ? out.split("\n") : [];
}

export function worktreeAdd(primary, path, branch, base) {
  git(primary, ["worktree", "add", "-q", "-b", branch, path, base]);
}

export function worktreeAddDetached(primary, path, rev) {
  git(primary, ["worktree", "add", "-q", "--detach", path, rev]);
}

export function worktreeList(primary) {
  return git(primary, ["worktree", "list", "--porcelain"]).split("\n\n").map((b) => {
    const o = {};
    for (const l of b.split("\n")) {
      const [k, ...v] = l.split(" ");
      o[k] = v.join(" ") || true;
    }
    return o;
  });
}

/** Remove a worktree (it must be clean; `force` also drops a detached QA worktree with a build directory). */
export function worktreeRemove(primary, path, force = false) {
  git(primary, ["worktree", "remove", ...(force ? ["--force"] : []), path]);
}

/** Rename a local branch so the old commits stay reachable under a retired name. */
export function renameBranch(primary, from, to) {
  git(primary, ["branch", "-m", from, to]);
}
