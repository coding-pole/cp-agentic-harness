import { mkdtempSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { atomicWrite, fileHash, nowIso, revisionHash } from "../util.mjs";
import * as G from "../git.mjs";

export const REPLAY_TEMPLATE = "node --test ${target}";
const REPORTER = fileURLToPath(new URL("./tdd-reporter.mjs", import.meta.url));
const TEST_DIRS = new Set(["test", "tests", "spec", "specs", "__tests__", "snapshots", "__snapshots__", "fixtures", "__fixtures__"]);

export function treePaths(wt, from, to) {
  return G.git(wt, ["diff", "--name-only", "--no-renames", "-z", from, to]).split("\0").filter(Boolean);
}

/** Only ordinary fixture/test blobs can be overlaid. Never replace package metadata, configuration, or symlinks. */
export function canReplayPath(wt, from, to, path, testFiles) {
  if (!/^[A-Za-z0-9_][A-Za-z0-9_./@+-]*$/.test(path) || path.split("/").some((part) => part.startsWith("."))) return false;
  const parts = path.split("/");
  const name = parts.pop();
  if (/^(package\.json|.*(?:lock|config)[.-].*|.*\.lock)$/i.test(name)) return false;
  if (!testFiles.includes(path) && !parts.some((part) => TEST_DIRS.has(part))) return false;
  return [from, to].every((tree) => {
    const entry = G.git(wt, ["--literal-pathspecs", "ls-tree", tree, "--", path]);
    return !entry || entry.startsWith("100644 blob ");
  });
}

export function runReportedTests(cwd, files) {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  delete env.NODE_PATH;
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ["--test", "--test-reporter", REPORTER, ...files], {
    cwd, env, encoding: "utf8", timeout: 900_000, maxBuffer: 64 * 1024 * 1024,
  });
  let report;
  try { report = JSON.parse(result.stdout); } catch { /* an absent report cannot verify an outcome */ }
  if (report) {
    const root = realpathSync(cwd);
    for (const test of [...report.passed, ...report.assertions.map((a) => a.test)]) {
      test.file = relative(test.file.startsWith(cwd + "/") ? cwd : root, test.file);
    }
    result.stdout = JSON.stringify(report) + "\n";
  }
  return { result, report };
}

/** Reconstruct one recorded red tree in a detached worktree and optionally overlay the cleanup paths. */
function runRed(ctx, { h, wt, parent, red, editedTree, editedPaths }) {
  const temp = mkdtempSync(join(tmpdir(), "cp-tdd-replay-"));
  const worktree = join(temp, "worktree");
  const label = editedTree ? "replay-red" : "original-red";
  const log = `evidence/checkpoints/${h.step}-a${h.attempt}-run${red.run}-${label}.log`;
  try {
    G.git(wt, ["-c", "core.hooksPath=/dev/null", "worktree", "add", "--detach", "--no-checkout", worktree, parent]);
    G.git(worktree, ["read-tree", "--reset", "-u", red.redTree]);
    // A later red can predate an added and subsequently deleted fixture. That path needs no overlay.
    const paths = editedPaths.filter((p) => G.git(worktree, ["--literal-pathspecs", "ls-tree", red.redTree, "--", p])
      || G.git(worktree, ["--literal-pathspecs", "ls-tree", editedTree, "--", p]));
    if (paths.length) G.git(worktree, ["--literal-pathspecs", "restore", "--source", editedTree, "--worktree", "--staged", "--", ...paths]);
    const tree = G.git(worktree, ["write-tree"]);
    const { result, report } = runReportedTests(worktree, red.testFiles);
    const timedOut = result.error?.code === "ETIMEDOUT";
    atomicWrite(join(ctx.dir, log), `$ ${red.command} (structured assertion reporter)\n# exit ${result.status}${timedOut ? " (timed out)" : ""}\n--- stdout\n${result.stdout || ""}\n--- stderr\n${result.stderr || ""}\n`);
    G.git(worktree, ["add", "-A"]);
    if (G.git(worktree, ["write-tree"]) !== tree || G.headSha(worktree) !== parent) return { error: `${label} for run ${red.run} changed the isolated worktree: ${log}` };
    if (!result.error && result.status === 0) return { error: `${label} for run ${red.run} passed against the pre-fix code: ${log}` };
    if (result.error || result.status !== 1 || !report?.assertions.length || report.otherFailures.length) {
      return { error: `${label} for run ${red.run} did not fail solely with test assertions: ${log}` };
    }
    const tests = report.assertions.map(({ test }) => test);
    if (tests.some(({ file }) => !red.testFiles.includes(file))) return { error: `${label} for run ${red.run} failed outside its targeted test files: ${log}` };
    const assertionHash = revisionHash(report.assertions.map(({ test, ...a }) => JSON.stringify({ file: test.file, ...a })).sort().join("\n"));
    return { assertionHash, tests, record: { tree, exitCode: result.status, log, outputHash: fileHash(join(ctx.dir, log)), at: nowIso() } };
  } finally {
    G.git(wt, ["worktree", "remove", "--force", worktree], { allowFail: true });
    rmSync(temp, { recursive: true, force: true });
  }
}

export function replayReds(ctx, { h, wt, parent, tree, anchor, cases, editedPaths, editedTargets }) {
  const reds = [];
  const covered = new Set();
  const needPasses = [];
  for (const { red, targets } of cases) {
    const original = runRed(ctx, { h, wt, parent, red, editedPaths: [] });
    if (original.error) return { error: original.error };
    const edited = runRed(ctx, { h, wt, parent, red, editedTree: tree, editedPaths });
    if (edited.error) return { error: edited.error };
    if (original.assertionHash !== edited.assertionHash) return { error: `replay-red for run ${red.run} failed with different assertions: ${edited.record.log}` };
    for (const { file } of original.tests) if (targets.includes(file)) covered.add(file);
    needPasses.push(...edited.tests);
    reds.push({ run: red.run, testFiles: red.testFiles, assertionHash: edited.assertionHash, original: original.record, edited: edited.record });
  }
  const missing = editedTargets.filter((p) => !covered.has(p));
  if (missing.length) return { error: `no matching pre-fix assertion failure covers the edited test files: ${missing.join(", ")}` };
  return { evidence: { parent, finalTree: tree, codeTreeHash: G.codeTreeHash(wt, tree, ctx.id), previousGreen: anchor.run, previousGreenTree: anchor.worktreeTree, editedPaths, reds }, needPasses };
}
