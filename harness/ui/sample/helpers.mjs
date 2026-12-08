// Self-contained copies of the helpers the sample fixture needs (from harness/test/helpers.mjs), so the installed runner has no test imports.
const ID = "order-cancel";

export function profileYaml({ requiredChecks = ["check"], qaPort = 0, qaCommand, qaStatic = false, qaDaemon = false, protectedPaths, targetedTest = false, amendmentsReview } = {}) {
  if (qaStatic) qaCommand = `node scripts/qa-static.mjs ${qaPort}`;
  if (qaDaemon) qaCommand = `node scripts/qa-daemon.mjs ${qaPort}`;
  return `schema_version: 1
repository: { id: acme/app, remote: origin, base_branch: main }
capabilities:
  full_check: { command: "node scripts/check.mjs", timeout_seconds: 60 }${targetedTest ? '\n  targeted_test: { command_template: "node --test ${target}" }' : ""}
paths: { source: ["src/**"], tests: ["tests/**"] }
protected_paths: ${JSON.stringify(protectedPaths || [".cp/**", ".github/workflows/**", "CODEOWNERS"])}
context_commit: { exclude: ["**/*.log", "**/*.png"] }
ci: { provider: github-actions, required_checks: ${JSON.stringify(requiredChecks)} }
publication: { host: github, branch_prefix: "cp/", draft: true, pr_marker: "<!-- cp-run: \${change_id} -->" }
worktree: { root: "../worktrees" }
qa:
  start: { command: "${qaCommand || `node scripts/qa-server.mjs ${qaPort}`}", ready_url: "http://127.0.0.1:${qaPort}/health", timeout_seconds: 5 }
  base_url: "http://127.0.0.1:${qaPort}"
  browser: { tool: playwright-mcp }
tracker: { kind: none, read_only: true }${amendmentsReview ? `\namendments: { review: ${amendmentsReview} }` : ""}
`;
}

export function roadmapText({ version = 1, prd, statuses = {}, deps = {}, extra = "", versions, summary = "Initial roadmap", change = ID } = {}) {
  const vs = versions || Array.from({ length: version }, (_, i) => i + 1);
  const hist = vs.map((v) => `  - { version: ${v}, date: "2026-11-27", change: ${JSON.stringify(change)}, summary: ${JSON.stringify(v === vs[vs.length - 1] ? summary : `Revision ${v}`)}, prd_revision: "${prd}" }`).join("\n");
  const st = (id) => statuses[id] || "planned";
  const dp = (id, d) => deps[id] ?? d;
  return `---
project: "Order Desk"
version: ${version}
status: draft
created: 2026-11-27
prd_revision: "${prd}"
history:
${hist}
---

# Roadmap: Order Desk

## M-1: Customers cancel unpaid orders themselves
Outcome: A customer cancels an unpaid order without contacting support.

### M-1/S-1: Cancel action on an unpaid order
- Status: ${st("M-1/S-1")}
- Outcome: A customer sees a cancel action on an unpaid order and the order is cancelled.
- Dependencies: ${dp("M-1/S-1", "none")}

### M-1/S-2: Cancellation notice
- Status: ${st("M-1/S-2")}
- Outcome: A customer is told the order was cancelled.
- Dependencies: ${dp("M-1/S-2", "blocks M-1/S-1")}

## M-2: Support sees cancellations
Outcome: Support sees which orders customers cancelled.

### M-2/S-1: Cancelled orders list
- Status: ${st("M-2/S-1")}
- Outcome: Support lists cancelled orders.
- Dependencies: ${dp("M-2/S-1", "blocks M-1/S-2, relates M-1/S-1")}
${extra}`;
}
