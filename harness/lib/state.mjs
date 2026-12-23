// Canonical run state (run.json), the event trace, attempts, and the kill switch.
import { existsSync, readFileSync, writeFileSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { validate } from "./schema.mjs";
import {
  CpError, reject, atomicWriteJson, atomicWrite, appendLine, nowIso, readJson, readText, revisionHash,
  sha256Hex, listFiles, KEBAB, mkdirp, today,
} from "./util.mjs";
import { toplevel, isPrimaryCheckout, commonDir, git as gitRun } from "./git.mjs";
import { setFrontmatterScalars } from "./markdown.mjs";

export const RUNNER_VERSION = "0.6.1";
export const WORKFLOW = "cp-workflow@2";
const HARNESS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");

let runnerHashCache = null;
/** Content hash of the runner itself (bin, lib, schemas), recorded in run.json. */
export function runnerHash() {
  if (!runnerHashCache) {
    const parts = [];
    for (const sub of ["bin", "lib", "schemas"]) {
      for (const f of listFiles(join(HARNESS_DIR, sub))) parts.push(`${sub}/${f}:${sha256Hex(readFileSync(join(HARNESS_DIR, sub, f)))}`);
    }
    runnerHashCache = revisionHash(parts.join("\n"));
  }
  return runnerHashCache;
}

let uiHashCache = null;
/** Content hash of the UI files the installer copies (harness/ui minus test/ directories). */
export function uiHash() {
  if (!uiHashCache) {
    const dir = join(HARNESS_DIR, "ui");
    const parts = listFiles(dir)
      .filter((f) => !f.split("/").slice(0, -1).includes("test"))
      .map((f) => `ui/${f}:${sha256Hex(readFileSync(join(dir, f)))}`);
    uiHashCache = revisionHash(parts.join("\n"));
  }
  return uiHashCache;
}

export function primaryRoot(cwd = process.cwd()) {
  const root = toplevel(cwd);
  if (!root) throw reject("not-a-repo", "run cp inside the target repository's primary checkout");
  if (!isPrimaryCheckout(cwd)) throw reject("not-primary", "run cp from the primary checkout, not from a linked worktree (§3)");
  return root;
}

/** The primary checkout's absolute real path, from the primary checkout or any linked worktree. */
export function primaryCheckoutOf(cwd = process.cwd()) {
  const common = gitRun(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"], { allowFail: true });
  if (!common) throw reject("not-a-repo", "run cp inside the target repository's primary checkout");
  return realpathSync(dirname(common));
}

export const changeDir = (root, id) => join(root, "context", "changes", id);

export function assertId(id) {
  if (!id) throw new CpError("usage", "usage", "missing <change-id>");
  if (!KEBAB.test(id)) throw reject("bad-id", `change ID "${id}" is not kebab-case (lowercase letters, digits, single hyphens)`);
}

// ---------------------------------------------------------------- kill switch

function killPath(root) {
  return join(commonDir(root), "cp", "kill-switch.json");
}

export function killSwitch(root) {
  const p = killPath(root);
  return existsSync(p) ? readJson(p) : { global: null, changes: {} };
}

export function setKillSwitch(root, id, on, reason) {
  const ks = killSwitch(root);
  const entry = on ? { since: nowIso(), reason: reason || null } : null;
  if (id) {
    if (entry) ks.changes[id] = entry;
    else delete ks.changes[id];
  } else ks.global = entry;
  atomicWriteJson(killPath(root), ks);
  return ks;
}

/** §8.5: the kill switch rejects new attempts and leaves state untouched. */
export function assertEnabled(root, id) {
  const ks = killSwitch(root);
  const hit = ks.global ? "globally" : id && ks.changes[id] ? `for ${id}` : null;
  if (hit) {
    const e = ks.global || ks.changes[id];
    throw reject("kill-switch", `the harness is disabled ${hit}${e.reason ? ` (${e.reason})` : ""}; a human has taken over. Run cp enable to re-enable.`);
  }
}

// ---------------------------------------------------------------- run context

export class RunCtx {
  constructor(root, id) {
    this.root = root;
    this.id = id;
    this.dir = changeDir(root, id);
    this.runPath = join(this.dir, "run.json");
    this.run = null;
  }

  exists() {
    return existsSync(this.runPath);
  }

  load() {
    if (!this.exists()) throw reject("no-run", `no run for "${this.id}"; start one from a ready ticket`);
    const run = readJson(this.runPath);
    // A run from before cp-workflow@2 is refused before any other check, and nothing in v2 changes it (V2-D4).
    if (run && typeof run === "object" && (run.workflowVersion !== WORKFLOW || run.schemaVersion === 1)) {
      throw reject("workflow-unsupported", `run ${this.id} uses ${String(run.workflowVersion)}; this runner implements ${WORKFLOW}`, {
        say: "This change was started with an older version of the harness and cannot be continued here. With the user's explicit yes and a reason, it can be retired (marked closed, files kept), and then migrated.",
        fix: `Tell the user the change belongs to an older harness version. Offer to retire it: ask for an explicit yes and a reason, then retire it as the migration skill describes. Never retire without the yes. Do not edit its files.`,
      });
    }
    const errors = validate("run", run);
    if (errors.length) throw new CpError("block", "run-invalid", `run.json does not validate: ${errors.join("; ")}`);
    this.run = run;
    return this;
  }

  abs(rel) {
    return rel.startsWith("context/") || rel.startsWith(".cp/") ? join(this.root, rel) : join(this.dir, rel);
  }

  /** Atomic save (§3): validate, write temp, rename. Also mirrors change.md status. */
  save() {
    this.run.updatedAt = nowIso();
    const errors = validate("run", this.run);
    if (errors.length) throw new CpError("error", "runner-bug", `refusing to write an invalid run.json: ${errors.join("; ")}`);
    atomicWriteJson(this.runPath, this.run);
    const cm = join(this.dir, "change.md");
    if (existsSync(cm)) {
      const text = readText(cm);
      const status = this.run.status === "blocked" ? "blocked" : this.run.stage;
      const next = setFrontmatterScalars(text, { status, updated: today() });
      if (next !== text) atomicWrite(cm, next);
    }
  }

  event(type, data = {}) {
    const ev = { type, at: nowIso(), changeId: this.id, ...data };
    appendLine(join(this.dir, "events.jsonl"), JSON.stringify(ev));
    return ev;
  }

  events() {
    const p = join(this.dir, "events.jsonl");
    if (!existsSync(p)) return [];
    return readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  }

  /** Change stage/status/blocker and emit STATE_CHANGED when anything moved. */
  setState({ stage, status, blocker, currentStep }, why) {
    const r = this.run;
    const from = { stage: r.stage, status: r.status };
    if (stage !== undefined) r.stage = stage;
    if (status !== undefined) r.status = status;
    if (blocker !== undefined) r.blocker = blocker ? { since: nowIso(), ...blocker } : null;
    if (currentStep !== undefined) r.currentStep = currentStep;
    if (["waiting", "blocked"].includes(r.status) && !r.blocker) throw new CpError("error", "runner-bug", `${r.status} needs a blocker`);
    if (["active", "done", "closed"].includes(r.status)) r.blocker = null;
    if (from.stage !== r.stage || from.status !== r.status) {
      this.event("STATE_CHANGED", { from, to: { stage: r.stage, status: r.status }, why: why || null, blocker: r.blocker });
    }
    this.save();
  }

  wait(code, detail, clearedBy, owner, facts) {
    this.setState({ status: "waiting", blocker: { code, detail, clearedBy, owner, ...(facts ? { facts } : {}) } }, code);
  }

  block(code, detail, clearedBy = "operator action, then cp resume --clear", facts) {
    this.setState({ status: "blocked", blocker: { code, detail, clearedBy, owner: "operator", ...(facts ? { facts } : {}) } }, code);
  }

  /** §8.1: write the attempt and its intent before acting. */
  beginAttempt(att, intendedEvent) {
    if (this.run.attempt && !this.run.attempt.finishedAt) {
      throw reject("attempt-open", `attempt ${this.run.attempt.id} is unfinished; gate it or run cp resume ${this.id}`);
    }
    this.run.attempt = { startedAt: nowIso(), finishedAt: null, step: null, skill: null, mode: null, details: {}, ...att };
    this.save();
    this.event("ATTEMPT_STARTED", { attempt: this.run.attempt.id, kind: att.kind, intent: att.intent });
    if (intendedEvent) this.event(intendedEvent, { attempt: this.run.attempt.id, ...(att.details || {}) });
  }

  finishAttempt(outcome) {
    const a = this.run.attempt;
    if (!a || a.finishedAt) return;
    a.finishedAt = nowIso();
    this.save();
    this.event("ATTEMPT_FINISHED", { attempt: a.id, outcome: outcome || null });
  }

  openAttempt(kind) {
    const a = this.run.attempt;
    return a && !a.finishedAt && (!kind || a.kind === kind || (Array.isArray(kind) && kind.includes(a.kind))) ? a : null;
  }

  // -- artifact helpers --

  handoffDirName() {
    return this.run.handoffRevision <= 1 ? "handoff" : `handoff-r${this.run.handoffRevision}`;
  }

  /** The planning questions of the run live at the change root (contracts-v2 §3). */
  ledger() {
    const p = join(this.dir, "questions.json");
    return existsSync(p) ? readJson(p) : { schemaVersion: 1, changeId: this.id, questions: [] };
  }

  saveLedger(l) {
    atomicWriteJson(join(this.dir, "questions.json"), l);
  }

  approvals() {
    const d = join(this.dir, "approvals");
    if (!existsSync(d)) return [];
    return readdirSync(d).filter((f) => f.endsWith(".json")).sort().map((f) => ({ file: `approvals/${f}`, ...readJson(join(d, f)) }));
  }

  writeJson(rel, obj, schema) {
    if (schema) {
      const errors = validate(schema, obj);
      if (errors.length) throw new CpError("error", "runner-bug", `refusing to write invalid ${rel}: ${errors.join("; ")}`);
    }
    atomicWriteJson(this.abs(rel), obj);
  }
}

export function newRepairBudgets() {
  return {
    checkRepairs: { used: 0, max: 2 },
    reviewRepairs: { used: 0, max: 2 },
    qaRepairs: { used: 0, max: 2 },
    repairTotal: { used: 0, max: 8 },
  };
}

export function newRunObject({ id, title, source, repoId }) {
  const at = nowIso();
  return {
    schemaVersion: 2,
    changeId: id,
    workflowVersion: WORKFLOW,
    title,
    source,
    lightRoute: null,
    repository: { id: repoId, profileHash: null, baseBranch: null, baseSha: null },
    stage: "intake",
    status: "active",
    currentStep: null,
    attempt: null,
    budgets: newRepairBudgets(),
    repairCount: 0,
    lastApprovedPlan: null,
    pins: { requirements: null, docs: {}, plan: null, planReview: null },
    worktree: { path: null, branch: `cp/${id}`, lastCheckpoint: null, verifiedSha: null, verifiedTree: null },
    pr: { number: null, headSha: null, url: null, finalSha: null },
    repair: null,
    handoffRevision: 0,
    blocker: null,
    runner: { version: RUNNER_VERSION, hash: runnerHash() },
    skillHashes: {},
    createdAt: at,
    updatedAt: at,
  };
}

export { mkdirp };
