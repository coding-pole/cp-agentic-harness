#!/usr/bin/env node
// Self-check for reverse mode (S04-AC-6): every list item in a "Current State" section of a document ends with
// `(evidence: <ref>[, <ref>…])`. A ref is a repository path (optionally `:<line>`) that exists, or a tracker ticket
// reference (`files:MVP-001`, `github:42`, `linear:ENG-12`). Paths are untrusted: no absolute paths, no `..`, no links out of the repository.
// Usage: node evidence-check.mjs <document.md> [--root <repo>]   Prints one JSON object; exit 0 when ok, 1 when not.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

const PATH_REF = /^[A-Za-z0-9_.@][A-Za-z0-9_.@\/-]*(?::[1-9][0-9]*)?$/;
const TICKET_REF = /^(?:files|github|linear):(?:#?[1-9][0-9]*|[A-Z][A-Z0-9]*-[0-9]+)$/;
const EVIDENCE = /\(evidence:\s*([^()]+?)\)\s*$/;
const ITEM = /^(\s*)(?:[-*]|\d+\.)\s+(.*)$/;

export function checkEvidence(text, root) {
  const errors = [];
  let items = 0, sections = 0, inside = false, fence = false, lastItem = null;
  const realRoot = realpathSync(root);
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  lines.forEach((line, i) => {
    const n = i + 1;
    if (/^```/.test(line)) { fence = !fence; return; }
    if (fence) return;
    const h = line.match(/^(#{1,6}) (.+?)\s*$/);
    if (h) { inside = h[1].length === 2 && /^current state\b/i.test(h[2]); if (inside) sections++; lastItem = null; return; }
    if (!inside) return;
    if (line.trim() === "" || /^\s*<!--.*-->\s*$/.test(line)) return;
    const it = line.match(ITEM);
    if (!it) {
      if (/^\s+\S/.test(line) && lastItem !== null) return; // a wrapped line of the previous item: the evidence is checked on the last line of the item
      errors.push(`line ${n}: write each statement as a list item that ends with (evidence: …)`);
      return;
    }
    items++;
    // An item may wrap onto indented lines; join them so the evidence at the end of the last line counts.
    let end = i;
    while (end + 1 < lines.length && /^\s+\S/.test(lines[end + 1]) && !ITEM.test(lines[end + 1])) end++;
    const full = lines.slice(i, end + 1).map((l) => l.trim()).join(" ");
    lastItem = n;
    const m = full.replace(/^(?:[-*]|\d+\.)\s+/, "").match(EVIDENCE);
    if (!m) { errors.push(`line ${n}: the statement has no (evidence: …) at its end`); return; }
    const refs = m[1].split(",").map((r) => r.trim()).filter(Boolean);
    if (!refs.length) errors.push(`line ${n}: empty evidence`);
    for (const ref of refs) {
      if (TICKET_REF.test(ref)) continue;
      if (!PATH_REF.test(ref) || ref.split(":")[0].split("/").includes("..")) { errors.push(`line ${n}: evidence "${ref}" is not a repository path or a ticket reference`); continue; }
      const p = resolve(root, ref.split(":")[0]);
      let real = null;
      try { if (existsSync(p)) real = realpathSync(p); } catch { /* unreadable */ }
      if (real === null) errors.push(`line ${n}: evidence "${ref}" does not exist in the repository`);
      else if (real !== realRoot && !real.startsWith(realRoot + sep)) errors.push(`line ${n}: evidence "${ref}" points outside the repository`);
    }
  });
  if (!sections) errors.push('the document has no "## Current State" section');
  else if (!items) errors.push('the "Current State" section has no list items');
  return { ok: errors.length === 0, sections, items, errors };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const ri = args.indexOf("--root");
  const root = ri >= 0 ? args.splice(ri, 2)[1] : process.cwd();
  const file = args[0];
  if (!file || !existsSync(file)) { process.stdout.write(JSON.stringify({ ok: false, errors: ["usage: evidence-check.mjs <document.md> [--root <repo>]"] }) + "\n"); process.exit(2); }
  const r = checkEvidence(readFileSync(file, "utf8"), root);
  process.stdout.write(JSON.stringify(r) + "\n");
  process.exit(r.ok ? 0 : 1);
}
