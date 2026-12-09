// Shared setup for the skill test fixtures that drive the real vendored runner on cp-workflow@2: the v2 documents of a repository,
// a ready ticket, and a run that has passed intake. Not a test file (it does not end in .test.mjs).
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const DOCS = join(HERE, "..", "..", "..", "harness", "test", "fixtures", "v2", "docs", "valid");
const PLACE = { "prd.md": "context/product/prd.md", "release.md": "context/product/releases/mvp.md", "nfr.md": "context/product/nfr.md", "stack.md": "context/tech/stack.md", "architecture.md": "context/tech/architecture.md", "adr.md": "context/tech/adr/ADR-0001-queue.md" };

export const PRD_PATH = PLACE["prd.md"];

/** Write the six v2 documents (release mvp, epic E-1) into `repo`. */
export function copyDocs(repo) {
  for (const [from, to] of Object.entries(PLACE)) {
    mkdirSync(dirname(join(repo, to)), { recursive: true });
    writeFileSync(join(repo, to), readFileSync(join(DOCS, from), "utf8"));
  }
}

/**
 * A ready `files` ticket. `call(args)` runs one runner command and returns { code, out }; `acs` is [[id, text, verify]] with verify test|ui-qa|manual.
 * Returns the ticket ref.
 */
export function readyTicket(call, base, { designRefs = [], title = "Cancel an order", outcome = "Customers can cancel an open order.", scope = "- The cancel action.", exclusions = "- Refunds.", acs = [["AC-1", "The order is cancelled.", "test"]] } = {}) {
  const input = join(base, `ticket-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(input, JSON.stringify({
    title, release: "mvp", epic: "E-1",
    sections: { outcome, scope, exclusions, acceptanceCriteria: acs.map(([id, text, verify]) => `- **${id}** ${text} _(verify: ${verify})_`).join("\n"), openQuestions: "None." },
    meta: { dependencies: [], design_refs: designRefs },
  }));
  const c = call(["ticket", "create", "--from", input]);
  if (c.code !== 0) throw new Error(`ticket create failed: ${JSON.stringify(c.out)}`);
  const ref = c.out.ref;
  const hash = call(["ticket", "show", ref]).out.contentHash;
  const r = call(["ticket", "ready", ref, "--hash", hash, "--relay", "conversation"]);
  if (r.code !== 0) throw new Error(`ticket ready failed: ${JSON.stringify(r.out)}`);
  return ref;
}

/** Start the run from the ticket and pass intake (the ticket is ready and unchanged, so no decision is needed). */
export function startRun(call, id, ref, args = []) {
  for (const a of [["new", "--ticket", ref, "--id", id, ...args], ["gate", id, "intake"]]) {
    const r = call(a);
    if (r.code !== 0) throw new Error(`${a.join(" ")} failed: ${JSON.stringify(r.out)}`);
  }
}

/** The plan frontmatter lines that name the ticket and cite the pinned documents (contracts-v2 §6.2). */
export const planPins = (run) => `ticket: "${run.source.ref}"\ndocs: ${JSON.stringify(run.pins.docs || {})}`;
