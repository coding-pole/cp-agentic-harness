// cp doc-change propose|show|apply|reject (docs/contracts-v2.md §4.9), the project-level (non-run) case used by grooming.
// Files: context/planning/doc-changes/D<n>.md (frontmatter per doc-change.schema.json) and D<n>.patch (a unified diff against base_revision).
// A proposal changes nothing but those two files. `apply` is the user's approval, relayed by the skill: it refuses a document that changed
// since the proposal, applies the patch, bumps `version`, appends `history` (by_change: groom:<ref>) and leaves the commit to the readiness commit.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { atomicWrite, reject, revisionHash, today, usage } from "../util.mjs";
import { parseFrontmatter, setFrontmatterScalars } from "../markdown.mjs";
import { validate } from "../schema.mjs";
import { DOC_KINDS, DOC_PATHS, docRevisionOfText, validateDoc } from "../docs.mjs";
import { assertRelease } from "../tracker/files.mjs";
import { withProjectLock } from "../lock.mjs";

export const DOC_CHANGES_DIR = "context/planning/doc-changes";
const D_ID = /^D[1-9][0-9]{0,5}$/;
const REF = /^[A-Za-z0-9][A-Za-z0-9#:._/-]{0,63}$/;
const ADR_FILE = /^ADR-\d{4}-[a-z0-9]+(-[a-z0-9]+)*\.md$/;
const LEVELS = ["release", "prd", "adr", "architecture", "nfr", "stack"];
const SECTION = /^[^\n\r]{1,120}$/;
const sha = (s) => `sha256:${revisionHash(s).replace(/^sha256:/, "")}`;

const ok = (gate, say, extra = {}) => ({ gate, result: "pass", say, ...extra });
const need = (v, what) => { if (v === undefined || v === true || v === "") throw usage(what); return String(v); };
const lf = (t) => t.replace(/\r\n?/g, "\n");

// ---------------------------------------------------------------- targets and sections

/** The document path for a proposal. Every part comes from untrusted input, so each is matched strictly. */
function targetPath(input) {
  const doc = input.doc;
  if (!DOC_KINDS.includes(doc)) throw usage(`doc must be one of ${DOC_KINDS.join(", ")}`);
  if (doc === "release") return DOC_PATHS.release(assertRelease(String(input.release || "")));
  if (doc === "adr") {
    const f = String(input.adr || "");
    if (!ADR_FILE.test(f)) throw usage("an ADR change needs adr: ADR-nnnn-<slug>.md");
    return `${DOC_PATHS.adrDir}/${f}`;
  }
  return DOC_PATHS[doc];
}

/** Line range of a section's body in `lines`: { start (first body line), end (exclusive), level }, or null. Fence aware, skips the frontmatter. */
export function findSection(lines, name) {
  let i = 0;
  if (lines[0] === "---") { i = lines.indexOf("---", 1) + 1; if (i === 0) return null; }
  const want = name.trim().toLowerCase();
  let fence = false, found = null;
  for (; i < lines.length; i++) {
    const l = lines[i];
    if (/^```/.test(l)) fence = !fence;
    const h = !fence && l.match(/^(#{2,3}) (.+?)\s*$/);
    if (!h) continue;
    const level = h[1].length;
    if (found) { if (level <= found.level) { found.end = i; return found; } continue; }
    const title = h[2].trim().toLowerCase();
    const idMatch = /^(e|nfr)-\d+$/.test(want) && (title === want || title.startsWith(`${want} `) || title.startsWith(`${want}·`));
    if (title === want || idMatch) found = { start: i + 1, end: lines.length, level };
  }
  return found;
}

// ---------------------------------------------------------------- a minimal unified diff (single hunk) and its applier

export function makeDiff(path, a, b, ctx = 3) {
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let s = 0;
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  const from = Math.max(0, p - ctx);
  const aEnd = Math.min(a.length, a.length - s + ctx);
  const bEnd = Math.min(b.length, b.length - s + ctx);
  const body = [
    ...a.slice(from, p).map((l) => ` ${l}`),
    ...a.slice(p, a.length - s).map((l) => `-${l}`),
    ...b.slice(p, b.length - s).map((l) => `+${l}`),
    ...a.slice(a.length - s, aEnd).map((l) => ` ${l}`),
  ];
  return `--- a/${path}\n+++ b/${path}\n@@ -${from + 1},${aEnd - from} +${from + 1},${bEnd - from} @@\n${body.join("\n")}\n`;
}

/** Apply the patch to `lines`. Every context and removed line must match where the hunk says. Returns the new lines. */
export function applyDiff(patch, lines) {
  const rows = patch.split("\n");
  if (rows[rows.length - 1] === "") rows.pop();
  const out = lines.slice();
  let shift = 0, k = 0;
  while (k < rows.length && !rows[k].startsWith("@@")) k++;
  if (k >= rows.length) throw reject("patch-invalid", "the patch has no hunk");
  while (k < rows.length) {
    const h = rows[k].match(/^@@ -(\d+),(\d+) \+(\d+),(\d+) @@$/);
    if (!h) throw reject("patch-invalid", `unreadable hunk header: ${rows[k].slice(0, 60)}`);
    k++;
    const oldL = [], newL = [];
    while (k < rows.length && !rows[k].startsWith("@@")) {
      const t = rows[k][0], v = rows[k].slice(1);
      if (t === " ") { oldL.push(v); newL.push(v); } else if (t === "-") oldL.push(v); else if (t === "+") newL.push(v);
      else throw reject("patch-invalid", "unreadable patch line");
      k++;
    }
    if (oldL.length !== Number(h[2]) || newL.length !== Number(h[4])) throw reject("patch-invalid", "the hunk header does not match its lines");
    const at = Number(h[1]) - 1 + shift;
    if (at < 0 || oldL.some((l, j) => out[at + j] !== l)) throw reject("patch-mismatch", "the patch does not match the document text", { say: "The document no longer matches the text this change was written against. Propose the change again." });
    out.splice(at, oldL.length, ...newL);
    shift += newL.length - oldL.length;
  }
  return out;
}

// ---------------------------------------------------------------- files

const dir = (root) => join(root, DOC_CHANGES_DIR);
const mdIn = (cdir, id) => join(cdir, `${id}.md`);
const patchIn = (cdir, id) => join(cdir, `${id}.patch`);
const mdPath = (root, id) => mdIn(dir(root), id);
const patchPath = (root, id) => patchIn(dir(root), id);

export function nextIdIn(cdir) {
  const ns = existsSync(cdir) ? readdirSync(cdir).map((f) => f.match(/^D([1-9][0-9]*)\.md$/)).filter(Boolean).map((m) => Number(m[1])) : [];
  return `D${Math.max(0, ...ns) + 1}`;
}

const q = (s) => JSON.stringify(String(s));
export function renderChange(fm, { ref, oldText, newText }) {
  const fence = (t) => "````\n" + t.replace(/\n+$/, "") + "\n````";
  return [
    "---",
    `id: ${fm.id}`, `change_id: ${fm.change_id}`, `doc: ${fm.doc}`, `target: ${q(fm.target)}`, `section: ${q(fm.section)}`, `level: ${fm.level}`,
    `base_revision: ${q(fm.base_revision)}`, `patch: ${fm.patch}`, `patch_sha256: ${q(fm.patch_sha256)}`,
    `reason: ${q(fm.reason)}`, `level_justification: ${q(fm.level_justification)}`, `status: ${fm.status}`,
    "---", "",
    `# ${fm.id}: ${fm.doc} · ${fm.section}`, "",
    `Ticket: ${ref}`, "", "## Reason", fm.reason, "", "## Why it lands at this level", fm.level_justification, "",
    "## Old text", fence(oldText), "", "## New text", fence(newText), "",
  ].join("\n");
}

/** Read a change: frontmatter (schema-checked), ticket ref, patch text and its hash. */
function load(root, id) { return loadFrom(dir(root), id); }

/** `cdir` is the folder that holds D<n>.md and D<n>.patch: the planning folder, or a run's `doc-changes/`. */
export function loadFrom(cdir, id) {
  if (!D_ID.test(String(id))) throw usage("a doc-change ID looks like D1");
  const p = mdIn(cdir, id);
  if (!existsSync(p)) throw reject("doc-change-unknown", `there is no doc change ${id}`);
  const text = lf(readFileSync(p, "utf8"));
  const f = parseFrontmatter(text);
  const errs = f.data ? validate("doc-change", f.data) : [f.error];
  if (errs.length) throw reject("doc-change-invalid", `${id} is not a valid doc change: ${errs.join("; ")}`);
  const ref = (text.match(/^Ticket: (\S+)$/m) || [])[1] || null;
  const pp = patchIn(cdir, id);
  if (!existsSync(pp)) throw reject("doc-change-invalid", `${id} has no patch file`);
  const patch = lf(readFileSync(pp, "utf8"));
  return { fm: f.data, ref, patch, patchSha: sha(patch), text };
}

export function targetFor(root, fm) {
  const expected = targetPath({ doc: fm.doc, release: (fm.target.match(/releases\/([^/]+)\.md$/) || [])[1], adr: fm.target.split("/").pop() });
  if (expected !== fm.target) throw reject("doc-change-invalid", `${fm.id} targets an unexpected path`);
  return join(root, fm.target);
}

// ---------------------------------------------------------------- history

export function appendHistory(text, entry) {
  const m = text.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!m) throw reject("doc-invalid", "the document has no frontmatter");
  const lines = m[1].split("\n");
  const at = lines.findIndex((l) => /^history:\s*$/.test(l));
  if (at < 0) throw reject("history-unsupported", "the document's history must be a block list (`history:` followed by `  - { … }` lines)");
  let end = at;
  while (end + 1 < lines.length && /^\s+\S/.test(lines[end + 1])) end++;
  lines.splice(end + 1, 0, `  - { version: ${entry.version}, date: ${entry.date}, change: ${q(entry.change)}, by_change: ${q(entry.by_change)}, adrs: [] }`);
  return `---\n${lines.join("\n")}\n---\n` + text.slice(m[0].length);
}

// ---------------------------------------------------------------- commands

export function summary(c) {
  return { id: c.fm.id, doc: c.fm.doc, target: c.fm.target, section: c.fm.section, level: c.fm.level, status: c.fm.status, reason: c.fm.reason, levelJustification: c.fm.level_justification, ticket: c.ref, patchSha256: c.fm.patch_sha256, baseRevision: c.fm.base_revision };
}

/**
 * `run` = { dir, id, ref } turns the proposal into an in-run one (contracts-v2 §4.9): `root` is then the run's worktree (the document
 * is read there), the two files go to the run's `doc-changes/`, and the change belongs to the run instead of a grooming session.
 */
function cmdPropose(root, opts, run = null) {
  const file = need(opts.from, "cp doc-change propose --from <file.json>");
  if (!existsSync(file)) throw usage(`file not found: ${file}`);
  let input;
  try { input = JSON.parse(readFileSync(file, "utf8")); } catch (e) { throw usage(`${file} is not valid JSON: ${e.message}`); }
  const ref = run ? String(run.ref) : String(input.ref || "");
  if (!REF.test(ref)) throw usage("the input needs ref: the ticket that raised the change");
  const section = String(input.section || "");
  if (!SECTION.test(section)) throw usage("the input needs section: the heading of the section to change");
  for (const k of ["reason", "level_justification", "new_text"]) if (typeof input[k] !== "string" || !input[k].trim()) throw usage(`the input needs ${k}`);
  const target = targetPath(input);
  const abs = join(root, target);
  if (!existsSync(abs)) throw reject("target-missing", `there is no document at ${target}`);
  const oldFull = lf(readFileSync(abs, "utf8"));
  const lines = oldFull.split("\n");
  const sec = findSection(lines, section);
  if (!sec) throw reject("section-unknown", `${target} has no section "${section}"`, { say: `The document has no section called "${section}".` });
  const oldBody = lines.slice(sec.start, sec.end);
  let keepBlank = 0;
  while (keepBlank < oldBody.length && oldBody[oldBody.length - 1 - keepBlank].trim() === "") keepBlank++;
  const newBody = [...lf(input.new_text).replace(/\n+$/, "").split("\n"), ...Array(keepBlank).fill("")];
  const newLines = [...lines.slice(0, sec.start), ...newBody, ...lines.slice(sec.end)];
  if (newLines.join("\n") === oldFull) throw reject("no-change", "the proposed text is the same as the current text");
  const patch = makeDiff(target, lines, newLines);
  const outDir = run ? join(run.dir, "doc-changes") : dir(root);
  const id = nextIdIn(outDir);
  const key = ref.replace(/^[^:]*:/, "").replace(/^#/, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "ticket";
  const fm = {
    id, change_id: run ? run.id : `groom-${key}`, doc: input.doc, target, section, level: LEVELS.includes(input.level) ? input.level : input.doc, base_revision: docRevisionOfText(oldFull),
    patch: `doc-changes/${id}.patch`, patch_sha256: sha(patch), reason: input.reason.trim(), level_justification: input.level_justification.trim(), status: "proposed",
  };
  const errs = validate("doc-change", fm);
  if (errs.length) throw usage(`the proposal is invalid: ${errs.join("; ")}`);
  atomicWrite(patchIn(outDir, id), patch);
  atomicWrite(mdIn(outDir, id), renderChange(fm, { ref, oldText: oldBody.join("\n"), newText: newBody.join("\n") }));
  return ok("doc-change propose", `Proposed ${id}: ${input.doc} · ${section}.`, { ...summary({ fm, ref }), oldText: oldBody.join("\n").trim(), newText: newBody.join("\n").trim(), patch });
}

function cmdShow(root, id) {
  const c = load(root, need(id, "cp doc-change show <D<n>>"));
  const abs = targetFor(root, c.fm);
  const now = existsSync(abs) ? docRevisionOfText(readFileSync(abs, "utf8")) : null;
  const stale = c.fm.status === "proposed" && now !== c.fm.base_revision;
  return ok("doc-change show", `${c.fm.id} (${c.fm.status})${stale ? ", stale: the document changed after it was proposed" : ""}.`, { ...summary(c), stale, patch: c.patch, patchIntact: c.patchSha === c.fm.patch_sha256 });
}

// true when the document already carries this change: the patch's new-side lines are contiguous in it and its history names the change
export function alreadyApplied(c, text, by = `groom:${c.ref || c.fm.change_id}`) {
  if (!text.includes(by)) return false;
  const rows = c.patch.split("\n").slice(3);
  const newL = rows.filter((r) => r.startsWith(" ") || r.startsWith("+")).map((r) => r.slice(1));
  if (!newL.length) return false;
  const lines = text.split("\n");
  for (let i = 0; i + newL.length <= lines.length; i++) if (newL.every((l, j) => lines[i + j] === l)) return true;
  return false;
}

function cmdApply(root, id, opts) {
  need(id, "cp doc-change apply <D<n>> --relay conversation");
  if (opts.relay !== "conversation") throw usage("cp doc-change apply needs --relay conversation: only a reply the user gave in the conversation can approve a document change");
  // The project lock `backlog` serializes this with every other backlog and document writer of the repository (architecture §10).
  return withProjectLock(root, "backlog", () => {
    const c = load(root, id);
    if (c.fm.status !== "proposed") throw reject("doc-change-closed", `${c.fm.id} is already ${c.fm.status}`, { say: `${c.fm.id} was already ${c.fm.status}.` });
    if (c.patchSha !== c.fm.patch_sha256) throw reject("patch-tampered", `${c.fm.id}'s patch no longer matches its recorded hash`, { say: "The proposed change was edited after it was written. Propose it again." });
    return applyCore(root, c, mdPath(root, c.fm.id), `groom:${c.ref || c.fm.change_id}`);
  });
}

/**
 * Apply one change to the document under `docRoot`: the patch, the version bump and the history entry (`by`). The change's own
 * status file (`mdFile`) is set to approved. Idempotent after a crash between the two writes. `c` comes from loadFrom.
 */
export function applyCore(docRoot, c, mdFile, by) {
  const root = docRoot;
  const abs = targetFor(root, c.fm);
  if (!existsSync(abs)) throw reject("target-missing", `there is no document at ${c.fm.target}`);
  const before = lf(readFileSync(abs, "utf8"));
  const rev = docRevisionOfText(before);
  if (rev !== c.fm.base_revision && alreadyApplied(c, before, by)) {
    // a crash between the document write and the status write: finish the status idempotently
    atomicWrite(mdFile, setFrontmatterScalars(c.text, { status: "approved" }));
    const v = parseFrontmatter(before).data?.version;
    return ok("doc-change apply", `Applied ${c.fm.id} to ${c.fm.target} (version ${v}).`, { id: c.fm.id, target: c.fm.target, section: c.fm.section, version: v, by_change: by, revision: rev, resumed: true, paths: [c.fm.target, `${DOC_CHANGES_DIR}/${c.fm.id}.md`, `${DOC_CHANGES_DIR}/${c.fm.id}.patch`] });
  }
  if (rev !== c.fm.base_revision) throw reject("doc-change-stale", `${c.fm.target} changed after ${c.fm.id} was proposed (base ${c.fm.base_revision.slice(0, 19)}, now ${rev.slice(0, 19)})`, { say: `The document changed after this change was proposed. Show the current text and propose the change again.` });
  const oldLines = before.split("\n");
  const sec = findSection(oldLines, c.fm.section);
  if (!sec) throw reject("section-unknown", `${c.fm.target} has no section "${c.fm.section}"`);
  const newLines = applyDiff(c.patch, oldLines);
  const tail = oldLines.length - sec.end;
  if (newLines.slice(0, sec.start).join("\n") !== oldLines.slice(0, sec.start).join("\n") || (tail > 0 && newLines.slice(newLines.length - tail).join("\n") !== oldLines.slice(sec.end).join("\n")))
    throw reject("patch-outside-section", `${c.fm.id}'s patch changes text outside "${c.fm.section}"`, { say: "The proposed change reaches outside the section it names, so it was not applied." });
  let text = newLines.join("\n");
  const fm = parseFrontmatter(before).data || {};
  const version = (Number.isInteger(fm.version) ? fm.version : 0) + 1;
  text = setFrontmatterScalars(text, { version });
  text = appendHistory(text, { version, date: today(), change: c.fm.reason, by_change: by });
  // accepted_revision is deliberately left alone: an accepted document shows as changed since accepted
  // and needs `cp plan-state accept` again before the next freeze (contracts-v2, architecture 3.3).
  const kindCtx = { releaseKind: fm.kind };
  const codes = (t) => new Set(validateDoc(c.fm.doc, t, kindCtx).errors.map((e) => e.code));
  const was = codes(before);
  const fresh = [...codes(text)].filter((k) => !was.has(k));
  if (fresh.length) throw reject("doc-invalid-after-change", `the change would make ${c.fm.target} invalid: ${fresh.join(", ")}`, { say: "The change would break the document's required structure, so it was not applied." });
  atomicWrite(abs, text);
  atomicWrite(mdFile, setFrontmatterScalars(c.text, { status: "approved" }));
  return ok("doc-change apply", `Applied ${c.fm.id} to ${c.fm.target} (version ${version}).`, { id: c.fm.id, target: c.fm.target, section: c.fm.section, version, by_change: by, revision: docRevisionOfText(text), paths: [c.fm.target, `${DOC_CHANGES_DIR}/${c.fm.id}.md`, `${DOC_CHANGES_DIR}/${c.fm.id}.patch`] });
}

function cmdReject(root, id) {
  const c = load(root, need(id, "cp doc-change reject <D<n>>"));
  if (c.fm.status !== "proposed") throw reject("doc-change-closed", `${c.fm.id} is already ${c.fm.status}`);
  atomicWrite(mdPath(root, c.fm.id), setFrontmatterScalars(c.text, { status: "rejected" }));
  return ok("doc-change reject", `Rejected ${c.fm.id}; the document is unchanged.`, { id: c.fm.id });
}

/** Paths of approved doc changes (their files and target documents), for the readiness commit. */
export function approvedChangePaths(root) {
  if (!existsSync(dir(root))) return [];
  const out = [];
  for (const f of readdirSync(dir(root))) {
    const m = f.match(/^(D[1-9][0-9]*)\.md$/);
    if (!m) continue;
    try {
      const c = load(root, m[1]);
      if (c.fm.status === "approved") out.push(c.fm.target, `${DOC_CHANGES_DIR}/${m[1]}.md`, `${DOC_CHANGES_DIR}/${m[1]}.patch`);
    } catch { /* an unreadable change is not committed */ }
  }
  return out;
}

export function cmdDocChange(root, sub, pos, opts, run = null) {
  if (run && sub !== "propose") throw usage("inside a run only propose is available; the user's decision applies the change");
  switch (sub) {
    case "propose": return cmdPropose(root, opts, run);
    case "show": return cmdShow(root, pos[0]);
    case "apply": return cmdApply(root, pos[0], opts);
    case "reject": return cmdReject(root, pos[0]);
    default: throw usage("cp doc-change propose --from <file> | show <D<n>> | apply <D<n>> --relay conversation | reject <D<n>>");
  }
}
