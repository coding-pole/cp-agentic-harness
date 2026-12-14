// cp docs check [--release <rel>] — content rules and the required set per release kind (architecture §2.2).
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parseFrontmatter } from "../markdown.mjs";
import { CpError } from "../util.mjs";
import { DOC_PATHS, RELEASE_KINDS, changedSinceAccepted, listAdrs, requiredSet, strayAdrFiles, validateDoc } from "../docs.mjs";

const checkOne = (root, rel, kind, ctx = {}) => {
  const text = readFileSync(join(root, rel), "utf8");
  const fm = parseFrontmatter(text).data || {};
  const { errors, warnings } = validateDoc(kind, text, ctx);
  return {
    path: rel, doc: kind, status: fm.status ?? null, version: Number.isInteger(fm.version) ? fm.version : null,
    changedSinceAccepted: changedSinceAccepted(text), errors, warnings,
  };
};

export function cmdDocsCheck(root, { release } = {}) {
  if (release !== undefined && !/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(String(release))) {
    throw new CpError("usage", "usage", "--release takes a release ID such as mvp");
  }
  const has = (rel) => existsSync(join(root, rel));
  const docs = [], missing = [];
  let kind = null;
  if (release) {
    const relPath = DOC_PATHS.release(release);
    if (has(relPath)) kind = (parseFrontmatter(readFileSync(join(root, relPath), "utf8")).data || {}).kind;
    if (!RELEASE_KINDS.includes(kind)) kind = RELEASE_KINDS.includes(release) ? release : "release";
  }
  const req = release ? requiredSet(kind) : {};
  const prdCtx = { releaseKind: kind };
  const singles = [["prd", DOC_PATHS.prd, prdCtx], ["nfr", DOC_PATHS.nfr], ["stack", DOC_PATHS.stack], ["architecture", DOC_PATHS.architecture]];
  for (const [doc, rel, ctx] of singles) {
    if (has(rel)) docs.push(checkOne(root, rel, doc, ctx));
    else if (req[doc] === "required") missing.push({ doc, path: rel, required: "required" });
  }
  const relDir = join(root, DOC_PATHS.releasesDir);
  const releases = release ? (has(DOC_PATHS.release(release)) ? [release] : [])
    : existsSync(relDir) ? readdirSync(relDir).filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3)).sort() : [];
  if (release && !releases.length) missing.push({ doc: "release", path: DOC_PATHS.release(release), required: "required" });
  for (const r of releases) docs.push(checkOne(root, DOC_PATHS.release(r), "release"));

  const adrs = listAdrs(root);
  adrs.forEach((f, i) => {
    const d = checkOne(root, `${DOC_PATHS.adrDir}/${f}`, "adr");
    const n = Number(f.match(/^ADR-(\d{4})/)[1]);
    if (n !== i + 1) d.errors.push({ code: "adr-numbering", say: `ADR numbering must be sequential: ${f} is number ${n}, expected ${i + 1}` });
    docs.push(d);
  });
  for (const f of strayAdrFiles(root)) {
    docs.push({ path: `${DOC_PATHS.adrDir}/${f}`, doc: "adr", status: null, version: null, changedSinceAccepted: false, warnings: [],
      errors: [{ code: "adr-numbering", say: `${f} does not match ADR-nnnn-<slug>.md` }] });
  }

  // Required documents that are drafted but not accepted, or edited since acceptance.
  const notAccepted = [];
  for (const d of docs) {
    const required = d.doc === "release" || req[d.doc] === "required";
    if (release && required && (d.status !== "accepted" || d.changedSinceAccepted)) {
      notAccepted.push({ path: d.path, reason: d.status !== "accepted" ? "draft" : "changed-since-accepted" });
    }
  }
  const errorCount = docs.reduce((n, d) => n + d.errors.length, 0) + missing.length;
  return {
    gate: "docs", result: errorCount ? "reject" : "pass", code: errorCount ? "docs-invalid" : undefined,
    release: release || null, kind, docs, missing, notAccepted,
    message: errorCount ? `${errorCount} document problem(s)` : "documents are valid",
    reasons: [...missing.map((m) => `missing required document ${m.path}`), ...docs.flatMap((d) => d.errors.map((e) => `${d.path}: ${e.code}: ${e.say}`))],
    say: errorCount ? "The documents have problems that need fixing before they can be accepted." : "The documents are valid.",
  };
}
