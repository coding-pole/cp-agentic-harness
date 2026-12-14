// Self-contained copies of the helpers the sample fixture needs (from harness/test/helpers.mjs), so the installed runner has no test imports.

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
