#!/usr/bin/env node
// cp-groom helper.
//   cp-groom.mjs check <ref> [<ref> ...]    READ-ONLY. One verdict per ticket: { ref, ok, reasons[] } over `cp ticket check`.
//   cp-groom.mjs handoff --id <change-id> --status completed|blocked --summary "…" [--blocker code=detail]
//                                           In-run grooming only (`cp-groom --in-run`): write handoffs/groom-a<n>.json for the open
//                                           groom attempt, pre-validated with the runner's own handoff validator. The ticket itself is
//                                           changed through `cp ticket`; this writes no ticket, readiness record or document.
// Run from the repository's primary checkout. It calls the vendored runner (.cp/harness/bin/cp.mjs, or CP_BIN) and never
// writes a ticket, a readiness record or a document. Prints one JSON object. Exit: 0 ok · 4 a ticket or the handoff failed · 3 stopped · 2 usage.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve, relative, dirname, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REF = /^[A-Za-z0-9][A-Za-z0-9#:._/-]{0,63}$/;
const [sub, ...refs] = process.argv.slice(2);
if (sub === "handoff") await writeHandoff(refs);
if (sub !== "check" || !refs.length || refs.some((r) => !REF.test(r))) {
  console.error("usage: cp-groom.mjs check <ref> [<ref> ...]");
  process.exit(2);
}
const bin = process.env.CP_BIN || join(process.cwd(), ".cp/harness/bin/cp.mjs");
if (!existsSync(bin)) { console.error(`runner not found at ${resolve(bin)}`); process.exit(2); }

const verdicts = refs.map((ref) => {
  const r = spawnSync(process.execPath, [bin, "ticket", "check", ref, "--json"], { encoding: "utf8" });
  let out = null;
  for (const text of [r.stdout, r.stderr]) { try { out = JSON.parse(String(text).trim().split("\n").pop()); break; } catch { /* next */ } }
  return { ref, ok: r.status === 0, ...(r.status === 0 ? {} : { reasons: out?.reasons?.length ? out.reasons : [out?.message || "the check could not run"] }) };
});
console.log(JSON.stringify({ ok: verdicts.every((v) => v.ok), tickets: verdicts }));
process.exit(verdicts.every((v) => v.ok) ? 0 : 4);

// ---------------------------------------------------------------- handoff (in-run grooming)

async function writeHandoff(argv) {
  const out = (obj, code = 0) => { process.stdout.write(JSON.stringify(obj, null, 2) + "\n"); process.exit(code); };
  const o = { blocker: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) out({ case: "usage", detail: `unexpected argument ${a}` }, 2);
    const k = a.slice(2);
    const v = argv[++i];
    if (v === undefined || (typeof v === "string" && v.startsWith("--"))) out({ case: "usage", detail: `--${k} needs a value` }, 2);
    if (k === "blocker") o.blocker.push(v); else o[k] = v;
  }
  if (!["completed", "blocked"].includes(o.status)) out({ case: "usage", detail: "usage: cp-groom.mjs handoff --id <change-id> --status completed|blocked --summary \"…\" [--blocker code=detail]" }, 2);
  const id = o.id;
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(id || "") || id.length > 64) out({ case: "usage", detail: "--id must be a kebab-case change id" }, 2);
  const summary = String(o.summary || "").trim();
  if (!summary) out({ case: "usage", detail: "--summary is required" }, 2);
  const blockers = o.blocker.map((b) => { const m = b.match(/^([a-z][a-z0-9-]{1,40})=(.{1,500})$/s); return m ? { code: m[1], detail: m[2] } : null; });
  if (blockers.some((b) => !b) || (o.status === "blocked") !== (blockers.length > 0)) out({ case: "usage", detail: "a blocked handoff needs --blocker code=detail; a completed one has none" }, 2);

  const top = spawnSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" });
  const root = top.status === 0 ? top.stdout.trim() : null;
  if (!root) out({ case: "not-a-repo", action: "stop", detail: `${process.cwd()} is not inside a git repository` }, 3);
  if (!existsSync(join(root, ".cp/harness/bin/cp.mjs"))) out({ case: "runner-missing", action: "stop", detail: ".cp/harness/ not found" }, 3);
  const lib = (p) => import(pathToFileURL(join(root, ".cp/harness/lib", p)).href);
  const util = await lib("util.mjs");
  const state = await lib("state.mjs");
  const validators = await lib("validators.mjs");
  const ctx = new state.RunCtx(root, id);
  if (!ctx.exists()) out({ case: "no-run", action: "stop", detail: `context/changes/${id}/run.json does not exist` }, 3);
  try { ctx.load(); } catch (e) { out({ case: "run-unreadable", action: "stop", detail: e.message }, 3); }
  const attempt = ctx.openAttempt();
  if (!attempt || attempt.kind !== "skill" || attempt.skill !== "cp-groom") out({ case: "no-attempt", action: "stop", detail: "no open cp-groom attempt", clearedBy: `cp attempt ${id} groom` }, 3);

  const skillDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const files = [join(skillDir, "SKILL.md")];
  const walk = (d) => { for (const f of readdirSync(d).sort()) { const p = join(d, f); if (statSync(p).isDirectory()) walk(p); else files.push(p); } };
  for (const d of ["references", "scripts"]) if (existsSync(join(skillDir, d))) walk(join(skillDir, d));
  const parts = files.map((p) => `--- ${relative(skillDir, p).split(sep).join("/")}\n${util.normalizeBytes(readFileSync(p)).toString("utf8")}`);
  const h = {
    schemaVersion: 1, changeId: id, step: attempt.step, attempt: attempt.number, skill: "cp-groom", skillHash: util.revisionHash(parts.join("\n")),
    inputs: [], outputs: [], status: o.status, summary, blockers, questions: [], untrustedInstructions: [],
  };
  const errors = validators.validateHandoff(h, { run: ctx.run, attempt, expectedSkill: "cp-groom", ledgerIds: new Set(), revisionOf: () => null, pinned: {}, requiredInputs: [] });
  if (errors.length) out({ case: "handoff-invalid", action: "stop", errors, handoff: h }, 4);
  const file = `handoffs/${attempt.step}-a${attempt.number}.json`;
  util.atomicWriteJson(ctx.abs(file), h);
  out({ case: "written", file, handoff: h, operatorRunsNext: `node .cp/harness/bin/cp.mjs gate ${id} groom` });
}
