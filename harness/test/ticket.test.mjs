import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseTicket, renderTicket, canonical, contentHash, checkReady, diffCanonical, parseAcs } from "../lib/ticket.mjs";
import { FULL, tempRoot } from "./tracker-contract.test.mjs";

const base = () => ({ title: "Cancel an order", release: "mvp", sections: { ...FULL }, meta: { epic: "E-1", dependencies: ["MVP-002", "MVP-001"], doc_refs: ["releases/mvp.md#e-1"], design_refs: [], light_candidate: false } });
const codes = (r) => r.errors.map((e) => e.code);

test("S03-AC-1: hash is stable under whitespace, status, ID, section order in source and an added empty optional section", () => {
  const a = { ...base(), id: "MVP-001", status: "draft" };
  const h = contentHash(a);
  const messy = { ...a, status: "done", id: "MVP-009", title: "  Cancel   an order ", sections: { ...FULL, outcome: "  Staff can cancel an order.  \n\n\n", scope: "  - cancel button   ", technicalNotes: "  \n" } };
  assert.equal(contentHash(messy), h);
  const reordered = { ...a, meta: { ...a.meta, dependencies: ["MVP-001", "MVP-002"] } };
  assert.equal(contentHash(reordered), h);
  const sectionsSwapped = parseTicket(["# Cancel an order", "", "## Open Questions", "None.", "", "## Outcome", FULL.outcome, "", "## Exclusions", FULL.exclusions, "", "## Scope", FULL.scope, "", "## Acceptance Criteria", FULL.acceptanceCriteria].join("\n"));
  assert.equal(contentHash({ ...a, ...sectionsSwapped, meta: a.meta }), h);
  const withEmpty = parseTicket(renderTicket({ ...a, sections: { ...FULL } }) + "\n## Technical Notes\n\n");
  assert.equal(contentHash({ ...a, ...withEmpty, meta: a.meta }), h);
});

test("S03-AC-1: hash changes on title, section text, an AC and meta", () => {
  const a = base(); const h = contentHash(a);
  const variants = [
    { ...a, title: "Cancel orders" },
    { ...a, sections: { ...FULL, scope: "- cancel button\n- more" } },
    { ...a, sections: { ...FULL, acceptanceCriteria: FULL.acceptanceCriteria + "\n- **AC-2** x _(verify: manual)_" } },
    { ...a, sections: { ...FULL, acceptanceCriteria: FULL.acceptanceCriteria.replace("test", "manual") } },
    { ...a, sections: { ...FULL, technicalNotes: "Use a queue." } },
    { ...a, meta: { ...a.meta, epic: "E-2" } },
    { ...a, meta: { ...a.meta, dependencies: [] } },
    { ...a, meta: { ...a.meta, doc_refs: [] } },
    { ...a, meta: { ...a.meta, design_refs: ["x.png"] } },
    { ...a, meta: { ...a.meta, light_candidate: true } },
  ];
  const hs = variants.map(contentHash);
  for (const v of hs) assert.notEqual(v, h);
  assert.equal(new Set(hs).size, hs.length);
  assert.match(h, /^sha256:[0-9a-f]{64}$/);
});

test("render and parse round-trip, in file and tracker-body form", () => {
  const t = { ...base(), id: "MVP-001", status: "draft", clientId: "c-1" };
  const f = parseTicket(renderTicket(t));
  assert.equal(f.id, "MVP-001"); assert.equal(f.release, "mvp");
  assert.equal(contentHash({ ...t, ...f }), contentHash(t));
  const b = parseTicket(renderTicket(t, { form: "body" }).replace(/^/, "# Cancel an order\n\n"));
  assert.equal(b.clientId, "c-1");
  assert.deepEqual(b.meta.dependencies, ["MVP-002", "MVP-001"]);
  assert.equal(contentHash({ ...t, ...b }), contentHash(t));
});

test("S03-AC-2: a valid ticket passes the check", () => {
  const root = tempRoot();
  mkdirSync(join(root, "context/product"), { recursive: true });
  writeFileSync(join(root, "context/product/nfr.md"), "# NFR\n\n## Requirements\n\n### NFR-4 · Speed\n");
  const r = checkReady(base(), { root, ticketExists: () => true });
  assert.deepEqual(r.errors, []);
});

test("S03-AC-2: each DoR rule has its own error code", () => {
  const root = tempRoot();
  const ctx = { root, ticketExists: (k) => k !== "MVP-404" };
  const t = (patch = {}, meta = {}) => ({ ...base(), meta: { ...base().meta, dependencies: [], ...meta }, ...patch, sections: { ...FULL, ...(patch.sections || {}) } });
  const cases = [
    ["outcome-missing", t({ sections: { outcome: "" } })],
    ["scope-missing", t({ sections: { scope: " " } })],
    ["exclusions-missing", t({ sections: { exclusions: "" } })],
    ["ac-missing", t({ sections: { acceptanceCriteria: "" } })],
    ["ac-id-invalid", t({ sections: { acceptanceCriteria: "- **AC1** No dash _(verify: test)_" } })],
    ["ac-id-invalid", t({ sections: { acceptanceCriteria: "- **AC-0** Zero _(verify: test)_" } })],
    ["ac-id-duplicate", t({ sections: { acceptanceCriteria: "- **AC-1** a _(verify: test)_\n- **AC-1** b _(verify: test)_" } })],
    ["verify-missing", t({ sections: { acceptanceCriteria: "- **AC-1** a" } })],
    ["verify-invalid", t({ sections: { acceptanceCriteria: "- **AC-1** a _(verify: vibes)_" } })],
    ["open-questions", t({ sections: { openQuestions: "- Who decides?" } })],
    ["dependency-unknown", t({}, { dependencies: ["MVP-404"] })],
    ["doc-ref-unresolved", t({}, { doc_refs: ["releases/mvp.md#e-9"] })],
    ["doc-ref-unresolved", t({}, { doc_refs: ["nope.md"] })],
    ["epic-unknown", t({}, { epic: "E-9" })],
    ["epic-unknown", t({ release: "ghost" }, { epic: "E-1" })],
    ["title-missing", t({ title: " " })],
  ];
  for (const [code, ticket] of cases) assert.ok(codes(checkReady(ticket, ctx)).includes(code), `${code} for ${JSON.stringify(ticket.sections.acceptanceCriteria)}`);
  assert.deepEqual(codes(checkReady(t({}, { epic: null }), ctx)), []);
});

test("S03-AC-2: renumbered AC is refused; a retired ID is allowed; a new ID is allowed", () => {
  const root = tempRoot();
  const previous = { acs: [{ id: "AC-1", text: "Cancelling shows a confirmation" }, { id: "AC-2", text: "Old criterion" }] };
  const ctx = { root, ticketExists: () => true, previous };
  const keep = { ...base(), meta: { ...base().meta, dependencies: [] }, sections: { ...FULL, acceptanceCriteria: "- **AC-1** Cancelling shows a confirmation _(verify: test)_\n- **AC-3** New one _(verify: manual)_" } };
  assert.deepEqual(codes(checkReady(keep, ctx)), []);
  const reused = { ...keep, sections: { ...FULL, acceptanceCriteria: "- **AC-1** Something else entirely _(verify: test)_" } };
  assert.deepEqual(codes(checkReady(reused, ctx)), ["ac-renumbered"]);
});

test("parseAcs handles continuation lines and flags non-AC bullets", () => {
  const r = parseAcs("- **AC-1** first\n  continued _(verify: ui-qa)_\n- bullet without id");
  assert.equal(r.acs[0].text, "first continued");
  assert.equal(r.acs[0].verify, "ui-qa");
  assert.equal(r.bad.length, 1);
});

test("diffCanonical is readable and empty when equal", () => {
  const a = canonical(base());
  assert.equal(diffCanonical(a, a), "");
  const d = diffCanonical(a, canonical({ ...base(), sections: { ...FULL, scope: "- different" } }));
  assert.match(d, /^- - cancel button$/m);
  assert.match(d, /^\+ - different$/m);
});

test("F4: nested sub-bullets under an AC fold into it; the hash form stays trimmed", async () => {
  const { parseAcs } = await import("../lib/ticket.mjs");
  const r = parseAcs("- AC-1 First thing _(verify: test)_\n  - detail a\n    - detail b\n- AC-2 Second _(verify: manual)_");
  assert.equal(r.bad.length, 0);
  assert.deepEqual(r.acs.map((a) => a.id), ["AC-1", "AC-2"]);
  assert.match(r.acs[0].text, /detail a - detail b/);
});

test("F5: an unknown ## section is a check error", async () => {
  const { parseTicket, checkReady } = await import("../lib/ticket.mjs");
  const p = parseTicket("# T\n\n## Outcome\n\nx\n\n## Sneaky\n\nhidden\n");
  assert.deepEqual(p.unknownSections, ["Sneaky"]);
  const c = checkReady({ title: "T", sections: p.sections, unknownSections: p.unknownSections, meta: {} });
  assert.ok(c.errors.some((e) => e.code === "section-unknown"));
});
