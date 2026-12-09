#!/usr/bin/env node
// cp-groom helper: a local self-check over `cp ticket check`. READ-ONLY.
//   cp-groom.mjs check <ref> [<ref> ...]    one verdict per ticket: { ref, ok, reasons[] }
// Run from the repository's primary checkout. It calls the vendored runner (.cp/harness/bin/cp.mjs, or CP_BIN) and never
// writes a ticket, a readiness record or a document. Prints one JSON object. Exit: 0 all clean · 4 a ticket failed · 2 usage.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

const REF = /^[A-Za-z0-9][A-Za-z0-9#:._/-]{0,63}$/;
const [sub, ...refs] = process.argv.slice(2);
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
