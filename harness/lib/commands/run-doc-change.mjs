// An in-run document change (contracts-v2 §4.9, architecture §6.3).
//
// A skill (cp-plan, cp-implement, cp-tdd, a review) finds that a document above the ticket must change. It writes
// `doc-changes/D<n>.md` and `.patch` with `cp doc-change propose --run <id>` (against the document in the run's worktree), lists them in the
// handoff `docChanges[]` and stops the step (status needs-input). The runner validates the proposal, waits (`doc-change-pending`) and shows
// the user a `doc-change` decision. On approval the patch is applied in the worktree, `version` and `history` move (`by_change: <change-id>`),
// `pins.docs` follows, and the document path is a scope extension for this change only (common.mjs approvedScopeExtensions). The next
// checkpoint commits it, so it travels in the PR. On rejection nothing changes and the step runs again with the rejection text.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { reject, fileHash, nowIso, crashPoint } from "../util.mjs";
import { setFrontmatterScalars } from "../markdown.mjs";
import { atomicWrite } from "../util.mjs";
import { docRevisionOfText } from "../docs.mjs";
import { loadFrom, targetFor, applyDiff, applyCore, findSection } from "./doc-change.mjs";
import { recordApproval } from "./intake.mjs";
import { result, worktreePath } from "./common.mjs";

const D_FILE = /^(D[1-9][0-9]{0,5})\.md$/;
const DIR = "doc-changes";
const lf = (t) => t.replace(/\r\n?/g, "\n");

const changeDir = (ctx) => join(ctx.dir, DIR);
const mdFile = (ctx, id) => join(changeDir(ctx), `${id}.md`);

/** Every proposal of this run, in D-number order: { id, c } with c from loadFrom, or { id, error }. */
function proposals(ctx) {
  const d = changeDir(ctx);
  if (!existsSync(d)) return [];
  return readdirSync(d).map((f) => f.match(D_FILE)?.[1]).filter(Boolean).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1))).map((id) => {
    try { return { id, c: loadFrom(d, id) }; } catch (e) { return { id, error: e.message }; }
  });
}

/** The proposal the run waits on: the lowest-numbered one still `proposed`. */
export function pendingChange(ctx) {
  return proposals(ctx).find((p) => p.c?.fm.status === "proposed" || p.error) || null;
}

/** Why one proposal cannot be decided against the current worktree, or []. The target is untrusted: it is matched strictly and kept inside the worktree. */
function problems(ctx, c) {
  const errs = [];
  const fm = c.fm;
  if (fm.change_id !== ctx.id) errs.push(`${fm.id} belongs to change ${fm.change_id}, not ${ctx.id}`);
  if (c.patchSha !== fm.patch_sha256) errs.push(`${fm.id}'s patch no longer matches its recorded hash`);
  const wt = worktreePath(ctx);
  let abs;
  try { abs = targetFor(wt, fm); } catch (e) { return [...errs, e.message]; }
  const rel = relative(resolve(wt), resolve(abs));
  if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith("../")) return [...errs, `${fm.id} targets a path outside the work area`];
  if (!existsSync(abs)) return [...errs, `there is no document at ${fm.target} in the work area`];
  const text = lf(readFileSync(abs, "utf8"));
  const pin = (ctx.run.pins.docs || {})[fm.target];
  if (pin && fileHash(abs) !== pin) errs.push(`${fm.target} changed after the snapshot pinned it`);
  if (docRevisionOfText(text) !== fm.base_revision) errs.push(`${fm.id} was written against another revision of ${fm.target}`);
  if (!String(fm.level_justification || "").trim()) errs.push(`${fm.id} gives no reason why the change belongs at the ${fm.level} level`);
  const lines = text.split("\n");
  if (!findSection(lines, fm.section)) errs.push(`${fm.target} has no section "${fm.section}"`);
  else {
    try { applyDiff(c.patch, lines); } catch (e) { errs.push(`the patch of ${fm.id} does not apply to the pinned revision: ${e.message}`); }
  }
  return errs;
}

/** Handoff gate: validate the `docChanges[]` a skill lists. Returns error strings (merged with the handoff errors). */
export function docChangeErrors(ctx, h) {
  const list = h.docChanges || [];
  if (!list.length) return [];
  const errs = [];
  if (h.status !== "needs-input") errs.push("docChanges may only be listed with status needs-input: the step stops until the user decides");
  const seen = new Set();
  for (const e of list) {
    const id = String(e.patchPath || "").match(/^doc-changes\/(D[1-9][0-9]{0,5})\.patch$/)?.[1];
    if (!id) { errs.push(`docChanges patchPath ${JSON.stringify(e.patchPath)} is not doc-changes/D<n>.patch`); continue; }
    if (seen.has(id)) { errs.push(`${id} is listed twice`); continue; }
    seen.add(id);
    let c;
    try { c = loadFrom(changeDir(ctx), id); } catch (x) { errs.push(x.message); continue; }
    if (c.fm.status !== "proposed") errs.push(`${id} is already ${c.fm.status}: propose a new change instead`);
    if (c.fm.target !== e.target) errs.push(`${id}: the handoff names ${e.target} but the proposal targets ${c.fm.target}`);
    if (c.fm.section !== e.section) errs.push(`${id}: the handoff names section ${e.section} but the proposal changes ${c.fm.section}`);
    if (c.fm.level !== e.level) errs.push(`${id}: the handoff names level ${e.level} but the proposal says ${c.fm.level}`);
    if (!String(e.reason || "").trim()) errs.push(`${id}: the handoff gives no reason`);
    errs.push(...problems(ctx, c));
  }
  return errs;
}

/** The handoff gate's route for a step that stopped on a doc change: the run waits for the user's decision. */
export function routeDocChanges(ctx, h) {
  const ids = (h.docChanges || []).map((e) => e.patchPath.match(/D[1-9][0-9]*/)[0]);
  ctx.finishAttempt("doc-change-proposed");
  ctx.event("DOC_CHANGE_PROPOSED", { ids, targets: h.docChanges.map((e) => e.target) });
  ctx.wait("doc-change-pending", `a document change (${ids.join(", ")}) waits for the user's decision`, "the user decides on the document change", "approver");
  return result("doc-change", "wait", { code: "doc-change-pending", reasons: ids.map((i) => `${i} proposed`) });
}

/** The old and new section text a proposal carries (its two fenced blocks). */
function texts(c) {
  const block = (name) => {
    const m = c.text.match(new RegExp(`## ${name}\\n\`\`\`\`\\n([\\s\\S]*?)\\n\`\`\`\`\\n`));
    return m ? m[1] : "";
  };
  return { oldText: block("Old text"), newText: block("New text") };
}

/** What the `doc-change` decision shows, or null when nothing is pending. */
export function docChangeFacts(ctx) {
  const p = pendingChange(ctx);
  if (!p) return null;
  if (p.error) return { id: p.id, stale: `the proposal ${p.id} cannot be read: ${p.error}`, refs: [], show: [] };
  const fm = p.c.fm;
  const errs = problems(ctx, p.c);
  const { oldText, newText } = texts(p.c);
  return {
    id: fm.id, target: fm.target, section: fm.section, level: fm.level, doc: fm.doc, reason: fm.reason, levelJustification: fm.level_justification,
    oldText, newText, baseRevision: fm.base_revision, patchSha256: fm.patch_sha256, stale: errs.length ? errs.join("; ") : null,
    refs: [{ path: `${DIR}/${fm.id}.md`, sha256: fileHash(mdFile(ctx, fm.id)) }, { path: `${DIR}/${fm.id}.patch`, sha256: fm.patch_sha256 }, { path: fm.target, sha256: fm.base_revision }],
    show: [`${DIR}/${fm.id}.md`],
  };
}

/** Apply the approved change in the worktree and move the pin. Idempotent: a resumed apply adopts what is already there. */
function applyApproved(ctx, c) {
  const wt = worktreePath(ctx);
  const r = applyCore(wt, c, mdFile(ctx, c.fm.id), ctx.id);
  crashPoint("doc-change-after-apply");
  const abs = targetFor(wt, c.fm);
  ctx.run.pins.docs = { ...(ctx.run.pins.docs || {}), [c.fm.target]: fileHash(abs) };
  ctx.event("DOC_CHANGE_APPLIED", { id: c.fm.id, target: c.fm.target, section: c.fm.section, version: r.version, pin: ctx.run.pins.docs[c.fm.target], by_change: ctx.id });
  crashPoint("doc-change-after-applied-event");
  ctx.setState({ status: "active" }, `document change ${c.fm.id} approved and applied`);
  return r;
}

/** The user's answer to the `doc-change` decision. */
export function approveDocChange(ctx, opts) {
  const r = ctx.run;
  if (r.status !== "waiting" || r.blocker?.code !== "doc-change-pending") throw reject("out-of-order", "no document change waits for a decision");
  const p = pendingChange(ctx);
  if (!p || p.error) throw reject("doc-change-invalid", p ? p.error : "the proposal is gone", { say: "The proposed document change cannot be read any more." });
  const decision = opts.reject ? "rejected" : "approved";
  const errs = problems(ctx, p.c);
  if (decision === "approved" && errs.length) throw reject("doc-change-stale", errs.join("; "), { say: "The document changed after this change was proposed, so it cannot be approved as it is." });
  const fm = p.c.fm;
  const refs = docChangeFacts(ctx).refs;
  const { file } = recordApproval(ctx, {
    subject: "doc-change", decision, refs, note: opts.note, relay: opts._relay || null,
    extra: { docChange: { id: fm.id, target: fm.target, baseRevision: fm.base_revision, patchSha256: fm.patch_sha256 } },
  });
  crashPoint("doc-change-after-approval-record");
  if (decision === "rejected") {
    atomicWrite(mdFile(ctx, fm.id), setFrontmatterScalars(p.c.text, { status: "rejected" }));
    ctx.event("DOC_CHANGE_REJECTED", { id: fm.id, target: fm.target, approval: file });
    ctx.setState({ status: "active" }, `document change ${fm.id} rejected`);
    return result("doc-change", "return", { code: "rejected", reasons: [`${fm.id} rejected; the documents are unchanged`], next: "advance" });
  }
  applyApproved(ctx, p.c);
  return result("doc-change", "pass", { code: "applied", reasons: [`${fm.id} applied to ${fm.target}`], evidence: [{ path: fm.target, sha256: ctx.run.pins.docs[fm.target] }], next: "advance" });
}

/**
 * `cp resume`: finish the decision of the last recorded `doc-change` approval when the process died before the run says so. The
 * decision is found by the proposal the approval names, not by "the lowest proposal still open": an approved change whose status file
 * was already written (a crash after the document and the status, before the pin and the event) is no longer `proposed`, and another
 * proposal of the run may be waiting behind it.
 *
 * The approval must match the proposal on disk (target, base revision, patch hash). An approval for a change whose patch is not applied
 * applies it; one whose document already carries it (applyCore recognises its own history entry) only moves the pin and records the
 * event, so the version is bumped once. A rejection only completes its status and event.
 */
export function reconcileDocChange(ctx) {
  const r = ctx.run;
  if (r.status !== "waiting" || r.blocker?.code !== "doc-change-pending") return null;
  const last = ctx.approvals().filter((a) => a.subject === "doc-change").pop();
  const id = last?.docChange?.id;
  if (!id) return null;
  let c;
  try { c = loadFrom(changeDir(ctx), id); } catch { return null; }
  const evs = ctx.events();
  const iRec = evs.findLastIndex((e) => e.type === "APPROVAL_RECORDED" && e.file === last.file);
  if (iRec < 0 || evs.some((e, i) => i > iRec && e.type === "DOC_CHANGE_PROPOSED")) return null;
  const approvalHash = evs[iRec].sha256;
  if (approvalHash && fileHash(join(ctx.dir, last.file)) !== approvalHash) return null;
  const d = last.docChange;
  if (c.fm.target !== d.target || c.fm.base_revision !== d.baseRevision || c.fm.patch_sha256 !== d.patchSha256 || c.patchSha !== c.fm.patch_sha256) return null;
  const decided = last.decision === "rejected" ? "rejected" : "approved";
  if (c.fm.status !== "proposed" && c.fm.status !== decided) return null;
  const completed = evs.slice(iRec + 1).find((e) => e.id === id &&
    e.type === (decided === "approved" ? "DOC_CHANGE_APPLIED" : "DOC_CHANGE_REJECTED"));
  if (completed) {
    if (c.fm.status !== decided || completed.target !== c.fm.target) return null;
    if (decided === "approved") {
      const path = targetFor(worktreePath(ctx), c.fm);
      if (!existsSync(path) || fileHash(path) !== completed.pin) throw reject("doc-change-stale", `${c.fm.target} changed after ${id} was applied`);
      ctx.run.pins.docs = { ...ctx.run.pins.docs, [c.fm.target]: completed.pin };
    }
    ctx.setState({ status: "active" }, `document change ${id} ${decided}`);
    return result("doc-change", decided === "approved" ? "pass" : "return", { code: decided === "approved" ? "applied" : "rejected", next: "advance" });
  }
  ctx.event("RECONCILED", { what: "doc-change approval", adopted: last.file, at: nowIso() });
  if (decided === "rejected") {
    if (c.fm.status !== "rejected") atomicWrite(mdFile(ctx, id), setFrontmatterScalars(c.text, { status: "rejected" }));
    ctx.event("DOC_CHANGE_REJECTED", { id, target: c.fm.target, approval: last.file });
    ctx.setState({ status: "active" }, "document change rejected");
    return result("doc-change", "return", { code: "rejected", next: "advance" });
  }
  applyApproved(ctx, c);
  return result("doc-change", "pass", { code: "applied", next: "advance" });
}
