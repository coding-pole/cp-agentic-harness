// cp-run consistency: the leading skill may only name runner commands, steps, blocker codes and skills that exist.
// Run: node --test test/
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = join(HERE, "..");
const ROOT = join(SKILL_DIR, "..", "..");
const SKILL = readFileSync(join(SKILL_DIR, "SKILL.md"), "utf8");
const MAP = readFileSync(join(SKILL_DIR, "references", "stage-map.md"), "utf8");
const TEXT = SKILL + "\n" + MAP;
const CLI = readFileSync(join(ROOT, "harness", "bin", "cp.mjs"), "utf8");
const LIB = readdirSync(join(ROOT, "harness", "lib", "commands")).map((f) => readFileSync(join(ROOT, "harness", "lib", "commands", f), "utf8")).join("\n");

const { STEPS } = await import(join(ROOT, "harness", "lib", "commands", "steps.mjs"));
const { STEP_ALIASES } = await import(join(ROOT, "harness", "lib", "commands", "onboard.mjs"));

test("frontmatter names the skill and the tools the loop needs", () => {
  const fm = SKILL.split("---")[1];
  assert.match(fm, /^name: cp-run$/m);
  for (const tool of ["Skill", "Agent", "AskUserQuestion", "Bash"]) assert.match(fm, new RegExp(`- ${tool}$`, "m"), tool);
});

test("every runner command cp-run names exists in the runner", () => {
  const commands = new Set([...CLI.matchAll(/case "([a-z-]+)":/g)].map((m) => m[1]));
  const named = new Set([...TEXT.matchAll(/`cp ([a-z-]+)\b/g)].map((m) => m[1]));
  for (const c of ["new", "ticket", "decide", "decision", "start", "gate", "verify", "publish", "ci", "qa-env", "ready", "close", "checkpoint"]) assert.ok(named.has(c), `cp-run never names cp ${c}`);
  for (const c of named) assert.ok(commands.has(c), `cp ${c} is not a runner command`);
});

test("the stage map covers every stage from intake to closed, and stops at ready-for-human-approval", () => {
  const stages = ["intake", "requirements-approval", "entry", "planning", "research", "plan-review", "plan-approval", "implementing", "verifying", "publishing", "pr-checks", "ready-for-human-approval", "closed"];
  const rows = new Set([...MAP.matchAll(/^\| `([a-z-]+)` \|/gm)].map((m) => m[1]));
  for (const s of stages) assert.ok(rows.has(s), `stage ${s} missing from the stage map`);
  assert.match(MAP, /\| `ready-for-human-approval` \| — \| .* \| stop; close only when the user says it is merged \|/);
  assert.match(MAP, /\| `publishing` \| active, no PR yet .* \| ask first \|/, "the first push asks the user");
});

test("every step cp-run starts is a runner step, and every skill it invokes exists", () => {
  const steps = [...TEXT.matchAll(/cp start <id> ([a-z-]+)/g)].map((m) => m[1]);
  for (const st of ["plan-review", "implement", "tdd", "impl-review", "qa"]) assert.ok(steps.includes(st), st);
  for (const s of steps) assert.ok(STEPS[STEP_ALIASES[s] || s], `cp start <id> ${s} is not a runner step`);
  const skills = new Set(readdirSync(join(ROOT, "skills")).filter((n) => n.startsWith("cp-")));
  for (const m of TEXT.matchAll(/`(cp-[a-z-]+)/g)) assert.ok(skills.has(m[1]), `${m[1]} is not a skill`);
});

test("every blocker code in the stage map is one the runner writes", () => {
  const codes = [...MAP.matchAll(/(?:waiting|blocked) ((?:`[a-z-]+`(?:, )?)+)/g)].flatMap((m) => [...m[1].matchAll(/`([a-z-]+)`/g)].map((x) => x[1]));
  assert.ok(codes.length >= 18, `only ${codes.length} codes parsed`);
  for (const c of codes) assert.ok(LIB.includes(`"${c}"`), `blocker ${c} is not written by the runner`);
});

test("decisions are only relayed through cp decide, never cp approve or cp answer", () => {
  assert.match(SKILL, /`cp decide <id> --key <key> --response/);
  assert.doesNotMatch(SKILL.replace(/You never run `cp approve`, `cp answer` or `cp qa --manual`/, ""), /run `cp (approve|answer)/);
});

test("plan review, implementation review and UI QA run in a fresh context", () => {
  for (const skill of ["cp-plan-review", "cp-impl-review", "cp-qa"]) assert.match(SKILL, new RegExp(skill));
  assert.match(SKILL, /fresh context: plan review, implementation review and UI QA/);
  assert.match(MAP, /cp-impl-review` \*\*in a fresh context\*\*/);
  assert.match(MAP, /cp-qa` \*\*in a fresh context\*\*/);
});

test("intake goes through cp new --ticket, no ticket goes to cp-groom --new, and every cp-workflow@2 stage is in the map (S06-AC-8)", () => {
  assert.match(SKILL, /`cp new --ticket <ref>/);
  assert.match(SKILL, /`cp-groom` skill with `--new`/);
  assert.match(SKILL, /`continue <change-id>`/);
  assert.match(MAP, /cp-workflow@2/);
  for (const gone of ["cp-" + "ticket", "cp-" + "shape", "cp-" + "prd", "cp-" + "roadmap", "cp-" + "new", "`cp light", "baseline", "sequencing", "shaping"]) assert.ok(!TEXT.includes(gone), `${gone} is a cp-workflow@1 name`);
});

test("every decision kind the runner shows has a paragraph in the skill", () => {
  for (const k of ["Requirements", "Document change", "Light plan", "Plan", "Research", "Scope extension", "Budget override", "Publish", "Manual QA"]) assert.match(SKILL, new RegExp(`\\*\\*${k}`), k);
});
