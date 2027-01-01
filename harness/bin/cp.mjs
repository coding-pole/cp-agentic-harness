#!/usr/bin/env node
// cp — the Coding Pole gate runner (cp-workflow@2). No dependencies; Node >= 20.
// Run from the target repository's primary checkout:  node .cp/harness/bin/cp.mjs <command> …
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CpError, EXIT } from "../lib/util.mjs";
import { RunCtx, primaryRoot, assertId, changeDir, RUNNER_VERSION } from "../lib/state.mjs";
import { withRunLock, withProjectLock } from "../lib/lock.mjs";
import { cmdNew, gateIntake, gateEntry, cmdAnswer } from "../lib/commands/intake.mjs";
import { cmdStart, cmdGateSkill, cmdCheckpoint, cmdApprove } from "../lib/commands/steps.mjs";
import { cmdVerify, cmdPublish, cmdCi, cmdQaEnv, cmdQaManual, cmdReady, cmdClose } from "../lib/commands/pr.mjs";
import { cmdResume, cmdStatus, cmdBlock, cmdHash, cmdKill } from "../lib/commands/resume.mjs";
import { cmdRetire } from "../lib/commands/retire.mjs";
import { cmdDecision, cmdDecide } from "../lib/commands/decision.mjs";
import { revisionLines } from "../lib/revision-summary.mjs";
import { cmdRevise } from "../lib/commands/revise.mjs";
import { cmdSync } from "../lib/commands/sync.mjs";
import { cmdUi } from "../lib/commands/ui.mjs";
import { cmdUpgrade } from "../lib/commands/upgrade.mjs";
import { cmdDocsCheck } from "../lib/commands/docs.mjs";
import { cmdTicket, cmdTracker } from "../lib/commands/ticket.mjs";
import { cmdDocChange } from "../lib/commands/doc-change.mjs";
import { cmdPlanState } from "../lib/commands/plan-state.mjs";
import { cmdMigrate, retireV1Run } from "../lib/commands/migrate.mjs";
import { cmdNext, cmdNextProject, cmdAdvance, cmdAttempt, decorate } from "../lib/commands/advance.mjs";

const BOOLEAN = new Set(["reject", "manual", "abandon", "clear", "json", "help", "amend", "dry-run", "agent", "open", "sample", "blocking", "withdraw", "resume", "ad-hoc", "allow-downgrade"]);

// Options that may repeat (a batch of --ref/--hash pairs for cp ticket ready); every other repeated option keeps its last value.
const REPEATABLE = new Set(["ref", "hash"]);
function parseArgs(argv) {
  const pos = [], opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split(/=(.*)/s);
      let val;
      if (v !== undefined) val = v;
      else if (BOOLEAN.has(k)) val = true;
      else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) val = argv[++i];
      else val = true;
      if (REPEATABLE.has(k) && k in opts) opts[k] = [].concat(opts[k], val);
      else opts[k] = val;
    } else pos.push(a);
  }
  return { pos, opts };
}

const USAGE = `cp ${RUNNER_VERSION} — gate runner for cp-workflow@2

  cp new --ticket <ref> [--id <change-id>] [--light tweak|rename|ui|test --reason "<why the scope and verification are clear>"] [--repo owner/repo]
                                         a delivery run starts from a ticket (files:MVP-001, github:42, linear:ENG-12)
  cp docs check [--release <rel>]        validate the product and tech documents and the required set for a release
  cp ticket create --from <file> | update <ref> --from <file> | show <ref> | list [--release R --epic E --status S] | check <ref>
  cp ticket ready <ref> --hash <contentHash> --relay conversation   record the user's confirmation that the ticket is ready
  cp ticket ready --ref <ref> --hash <h> [--ref <ref> --hash <h> …] --relay conversation   batch: each ticket is validated on its own
  cp doc-change propose --from <file> | show <D<n>> | apply <D<n>> --relay conversation | reject <D<n>>   a change above ticket level, outside a run
  cp doc-change propose --run <id> --from <file>   the same inside a run: written to the run's doc-changes/, decided with cp decide
  cp tracker status|test|setup-labels    backlog kind, reachability, counts per status (test = read-only round trip and status_map check;
                                         setup-labels creates the epic and cp:* labels on GitHub, idempotent)
  cp tracker migrate --to github|linear [--dry-run] [--archive]
                                         move the file backlog into the tracker the profile names (idempotent; readiness records kept;
                                         --archive then moves context/backlog/ to context/backlog/.moved/)
  cp upgrade [--from <path or git-url[@tag]>] [--dry-run] [--allow-downgrade]
                                         fetch a newer harness, report the changelog, install runner and skills, roll back on failure
  cp migrate plan [--release <id>] [--kind poc|mvp|release] [--out <file>]   read-only: what a v1 repository becomes (refuses while a v1 run is open)
  cp migrate apply --plan <file>         write the v2 layout from the plan; the v1 files move to context/.v1-archive/
  cp plan-state show|init|set-stage|accept|question|answer|freeze <release> …   planning state, document acceptance and the package freeze
  cp next [<id>]                         the one action the run waits on (skill, decision, wait, operator, done);
                                         without an ID: the project-level next action (setup, tracker, planning, tickets, runs)
  cp advance <id>                        run every runner-owned step allowed now, then return the action it stopped at
  cp attempt <id> <step> [P<N>|R<n>]     a stage skill opens its own attempt (idempotent; same checks as cp start)
  cp status <id>                         cp hash <id> <path>
  cp start <id> plan --amend             draft a plan amendment for deferred feedback items (D-10)
  cp start <id> <step> [P<N>]            steps: groom research plan plan-review implement tdd impl-review qa
                                         onboard tech-stack bootstrap  (entry: onboarding-required route)
  cp gate <id> intake|entry|<step>       cp checkpoint <id>
  cp decision <id>                       the one human decision the run waits on (question, approval, manual QA) and its key
  cp decide <id> --key K --response approve|reject|answer|pass|fail [--text "…"] [--ticket-only]
                                         record the human's reply (relayed by the agent); refuses a stale key, never records twice
  cp answer <id> <Q-n> --answer "…"
  cp approve <id> requirements|plan|light-plan|research|budget-override|scope-extension|amendment|doc-change
             [--reject] [--note …] [--counter X --increment N] [--scope "glob,glob"]
  cp verify <id>   cp publish <id>   cp ci <id>   cp ready <id>
  cp qa-env <id> up|down                 cp qa <id> --manual --ac AC-n --result pass|fail
  cp block <id> --code C --detail "…"    cp resume <id> [--clear] [--abandon]
  cp revise <id> [--agent] --reason "<summary>" [--source human|code-review|ci|qa|other] [--items file.json] [--dry-run]
                                         feedback on an open PR (pr-checks, ready-for-human-approval): same run, same PR, no budget used
  cp revise <id> --drop FB1.2[,…] --reason "<why>" [--dry-run]   a human drops a feedback item that will not be acted on
  cp sync <id> [--dry-run]               merge the base branch into the open PR's branch (pr-checks, ready-for-human-approval); a conflict
                                         opens a repair step, and the check, CI, review and QA are repeated on the merged code
  cp retire <id> [--reason "…"]   (after a return to intake that followed implementation, §6.1)
  cp ui [--port N] [--open] [--sample] [--json] [--background]
                                         serve the read-only Harness UI (default port 4317; --sample serves a demo project;
                                         --json prints {url, pid}; --background starts it detached, prints that and returns)
  cp close <id> [--abandon --reason "…"] cp disable [<id>] [--reason …]   cp enable [<id>]

Exit codes: 0 pass · 10 wait · 11 return · 12 block · 13 reject · 2 usage · 1 error. Add --json for machine output.`;

async function dispatch(cmd, pos, opts) {
  const root = primaryRoot();
  const id = pos[0];
  const load = () => { assertId(id); return new RunCtx(root, id).load(); };
  // Every state-changing command of a run holds the run lock, and reads run.json only after taking it (architecture §10).
  const locked = (fn) => { assertId(id); return withRunLock(changeDir(root, id), () => fn(load())); };
  switch (cmd) {
    case "docs": {
      if (pos[0] !== "check") throw new CpError("usage", "usage", "cp docs check [--release <rel>] --json");
      return cmdDocsCheck(root, { release: opts.release === true ? undefined : opts.release });
    }
    case "ticket": return cmdTicket(root, pos[0], pos.slice(1), opts);
    case "doc-change": {
      if (opts.run === undefined) return cmdDocChange(root, pos[0], pos.slice(1), opts);
      // Inside a run the document is read in the run's worktree and the proposal belongs to the run.
      assertId(opts.run);
      return withRunLock(changeDir(root, opts.run), () => {
        const ctx = new RunCtx(root, opts.run).load();
        assertEnabled(root, ctx.id);
        if (!ctx.run.worktree.path) throw new CpError("reject", "no-worktree", "the run has no work area yet; a document change is proposed once the work area exists");
        return cmdDocChange(ctx.run.worktree.path, pos[0], pos.slice(1), opts, { dir: ctx.dir, id: ctx.id, ref: ctx.run.source.ref });
      });
    }
    case "tracker": return cmdTracker(root, pos[0], opts);
    case "upgrade": return cmdUpgrade(root, opts);
    case "plan-state": return cmdPlanState(root, pos[0], pos.slice(1), opts);
    case "migrate": return cmdMigrate(root, pos[0], opts);
    case "new": return withProjectLock(root, "runs", () => cmdNew(root, opts));
    case "next": return id === undefined ? cmdNextProject(root) : locked(cmdNext);
    case "advance": return locked(cmdAdvance);
    case "attempt": return locked((c) => cmdAttempt(c, pos[1], pos[2], opts));
    case "status": return cmdStatus(load());
    case "hash": return cmdHash(load(), pos[1]);
    case "start": return locked((c) => cmdStart(c, pos[1], pos[2], opts));
    case "gate": return locked((ctx) => {
      if (pos[1] === "intake") { assertEnabled(root, id); return gateIntake(ctx); }
      if (pos[1] === "entry") { assertEnabled(root, id); return gateEntry(ctx); }
      if (!pos[1]) throw new CpError("usage", "usage", "cp gate <id> intake|entry|<step>");
      return cmdGateSkill(ctx, pos[1]);
    });
    case "checkpoint": return locked(cmdCheckpoint);
    case "answer": return locked((c) => cmdAnswer(c, pos[1], opts));
    case "decision": return cmdDecision(load());
    case "decide": return locked((c) => cmdDecide(c, opts));
    case "approve": return locked((c) => cmdApprove(c, pos[1], opts));
    case "verify": return locked(cmdVerify);
    case "publish": return locked(cmdPublish);
    case "ci": return locked(cmdCi);
    case "qa-env": return locked((c) => cmdQaEnv(c, pos[1]));
    case "qa":
      if (!opts.manual) throw new CpError("usage", "usage", "cp qa <id> --manual …  (UI QA runs through the cp-qa skill: cp start <id> qa)");
      return locked((c) => cmdQaManual(c, opts));
    case "ready": return locked(cmdReady);
    case "block": return locked((c) => cmdBlock(c, opts));
    case "resume": return locked((c) => cmdResume(c, opts));
    case "close": {
      assertId(id);
      return withRunLock(changeDir(root, id), () => {
        // A run of the older harness cannot be loaded; it can only be retired (marked closed, files kept).
        let raw = null;
        try { raw = JSON.parse(readFileSync(join(changeDir(root, id), "run.json"), "utf8")); } catch { /* the normal load reports it */ }
        if (raw && typeof raw === "object" && (raw.workflowVersion === "cp-workflow@1" || raw.schemaVersion === 1)) return retireV1Run(root, id, opts);
        return cmdClose(load(), opts);
      });
    }
    case "revise": return locked((c) => cmdRevise(c, opts));
    case "sync": return locked((c) => cmdSync(c, opts));
    case "retire": return locked((c) => cmdRetire(c, opts));
    case "disable": return cmdKill(root, id, true, opts, RunCtx);
    case "enable": return cmdKill(root, id, false, opts, RunCtx);
    default: throw new CpError("usage", "usage", USAGE);
  }
}

import { assertEnabled } from "../lib/state.mjs";
import { qaStatesLine } from "../lib/markdown.mjs";
import { pendingSyncs, PENDING_SAY } from "../lib/tracker/sync.mjs";

function print(out, opts, ctxState) {
  // cp next and cp advance return the action object itself (schemas/action.schema.json).
  if (out.action) {
    if (opts.json || process.env.CP_JSON === "1") process.stdout.write(JSON.stringify(out.action) + "\n");
    else process.stdout.write([out.action.say, ...(out.action.did || []).map((l) => `  - ${l}`), `  kind: ${out.action.kind}`].join("\n") + "\n");
    return;
  }
  if (opts.json || process.env.CP_JSON === "1") {
    process.stdout.write(JSON.stringify({ ...decorate(out, ctxState), ...ctxState }) + "\n");
    return;
  }
  const icon = { pass: "✔", wait: "…", return: "↩", block: "✖", reject: "⛔", usage: "?", error: "!" }[out.result] || "·";
  const lines = [`${icon} ${out.gate}: ${out.result}${out.code ? ` (${out.code})` : ""}${out.message ? ` — ${out.message}` : ""}`];
  for (const r of out.reasons || []) lines.push(`  - ${r}`);
  for (const q of out.qaStates || []) lines.push(`  ${qaStatesLine(q)}`);
  if (out.decision) lines.push(JSON.stringify(out.decision, null, 2).split("\n").map((l) => "  " + l).join("\n"));
  if (out.revision) lines.push(...revisionLines(out.revision).map((l) => "  " + l));
  if (out.run) lines.push(JSON.stringify(out.run, null, 2).split("\n").map((l) => "  " + l).join("\n"));
  if (ctxState?.stage) lines.push(`  stage: ${ctxState.stage} · status: ${ctxState.status}`);
  if (out.next) lines.push(`  next: ${out.next}`);
  (out.result === "pass" ? process.stdout : process.stderr).write(lines.join("\n") + "\n");
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const { pos, opts } = parseArgs(rest);
  if (!cmd || opts.help || cmd === "help") {
    process.stdout.write(USAGE + "\n");
    return process.exit(cmd ? 0 : 2);
  }
  let out;
  try {
    if (cmd === "ui") { await cmdUi(opts); return; }
    out = await dispatch(cmd, pos, opts);
  } catch (e) {
    if (!(e instanceof CpError)) {
      out = { gate: cmd, result: "error", code: "internal", message: e.stack || String(e), reasons: [] };
    } else {
      out = { gate: cmd, result: e.result, code: e.code, message: e.message, reasons: e.extra.reasons || [], next: e.extra.next || null, ...(e.extra.say ? { say: e.extra.say } : {}), ...(e.extra.fix ? { fix: e.extra.fix } : {}) };
    }
  }
  let state = {};
  try {
    const stateId = cmd === "new" ? out.changeId : cmd === "doc-change" && opts.run && opts.run !== true ? opts.run : pos[0];
    if (cmd !== "ui" && stateId && cmd !== "ticket" && cmd !== "plan-state" && cmd !== "docs" && cmd !== "tracker" && cmd !== "upgrade" && cmd !== "migrate") {
      const ctx = new RunCtx(primaryRoot(), stateId);
      if (ctx.exists()) {
        ctx.load(); state = { stage: ctx.run.stage, status: ctx.run.status };
        // `cp status` says when a tracker sync is waiting to be retried (S07-AC-4); it never changes anything.
        if (cmd === "status" && out.gate === "status") {
          const pending = pendingSyncs(ctx);
          if (pending.length) { out = { ...out, say: `${decorate(out, state).say} ${PENDING_SAY}`, trackerSync: { pending: pending.map((p) => ({ event: p.event, code: p.code })) } }; }
        }
      }
    }
  } catch {}
  print(out, opts, state);
  process.exit(out.action ? 0 : (EXIT[out.result] ?? 1));
}

main();
