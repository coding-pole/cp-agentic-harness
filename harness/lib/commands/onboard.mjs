// Repository onboarding and the greenfield route.
//
// Three steps, all in stage `entry` (the `entry` stage already blocks with `onboarding-required`; these steps give that code a route):
//   onboard              cp-onboard. Reads a repository checkout and writes .cp/repository-profile.yaml plus an onboarding report. Every command the
//                        profile proposes is run once by the skill and recorded (onboarding/commands.json); the runner re-runs full_check itself.
//   tech-stack-selector  cp-tech-stack-selector (greenfield only). Writes context/foundation/tech-stack.md, pinned to the PRD revision.
//   bootstrapper         cp-bootstrapper (greenfield only). Scaffolds from tech-stack.md into the primary checkout, never touching context/ or .cp/, and
//                        writes bootstrap/verification.{md,json}. On a pass the runner commits the scaffold (CP-Bootstrap trailer).
//
// The greenfield route is a sub-route of `entry`, not a new stage: a repository with no code (apart from the non-code set: context/, .cp/, .claude/,
// .github/, the installed cp-* skills, tool dotfiles, README/LICENSE, CLAUDE.md, AGENTS.md, Markdown docs/; untracked code counts) cannot satisfy I1, so `cp gate <id> entry` blocks `onboarding-required` and names the first of: tech-stack → bootstrap → onboard.
// The onboard gate of a greenfield run also requires a green full_check and commits .cp/repository-profile.yaml on top of the scaffold commit.
// That commit is the verified baseline (event BASELINE_VERIFIED); I1 then creates the worktree at it. Nothing is ever pushed.
//
// Profile drift: the onboard gate records the profile hash (PROFILE_ONBOARDED). If .cp/repository-profile.yaml differs from it at the next
// I1 (an edit after onboarding), entry blocks `onboarding-required` until cp-onboard has run again on the edited profile.
// The gate also writes the repository-level .cp/onboarding.json (profile hash), which I1 of any run compares against; the installed template
// (`template: true`, or the placeholder repository.id owner/repo) is not a profile.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { readText, readJson, fileHash, revisionHash, atomicWrite, atomicWriteJson, listFiles, nowIso, KEBAB } from "../util.mjs";
import { parseFrontmatter, sections } from "../markdown.mjs";
import { validateProfileText } from "../validators.mjs";
import * as G from "../git.mjs";
import { result, PROFILE_PATH, SKILL_DIRS, openBlockingQuestions } from "./common.mjs";
import { DOC_PATHS } from "../docs.mjs";
import { SAFE_PATH, resolveTemplate } from "./tdd.mjs";

export const ONBOARD_ROUTE_REV = 10;
export const ONBOARDING_RECORD = ".cp/onboarding.json";
export const PRD_FILE = DOC_PATHS.prd;
/** The PRD revision the run pinned at intake (pins.docs), or null. */
const prdPin = (ctx) => (ctx.run.pins.docs || {})[PRD_FILE] ?? null;
export const TEMPLATE_REPO_ID = "owner/repo";
export const ONBOARD_STEPS = ["onboard", "tech-stack-selector", "bootstrapper"];
/** Shorthand accepted on the command line. */
export const STEP_ALIASES = { "tech-stack": "tech-stack-selector", bootstrap: "bootstrapper" };
export const TECH_STACK_PATH = "context/foundation/tech-stack.md";
export const ONBOARD_REPORT = "onboarding/report.md";
export const ONBOARD_COMMANDS = "onboarding/commands.json";
export const ONBOARD_CHECK = "evidence/onboarding-check.json";
export const VERIFICATION_MD = "bootstrap/verification.md";
export const VERIFICATION_JSON = "bootstrap/verification.json";
export const ONBOARD_BLOCKERS = ["profile-uncertain", "no-test-runner", "checkout-unreadable"];
export const STACK_BLOCKERS = ["prd-missing", "no-starter-fits"];
export const BOOTSTRAP_BLOCKERS = ["scaffold-failed", "verification-failed", "registry-drift", "populated-cwd", "stack-invalid"];
export const CONFIDENCE = ["verified", "first-class", "best-effort"];
const GITIGNORED_DEPS = /(^|\/)(node_modules|\.venv|venv|__pycache__|target|vendor\/bundle|\.bootstrap-scaffold)(\/|$)/;

/** The one commit an existing repository's operator makes after the onboard gate. */
export const COMMIT_CMD = "git add .cp/repository-profile.yaml .cp/onboarding.json && git commit";

/** The cleanup that removes a failed scaffold attempt's files without touching the run (context/changes is untracked in greenfield) or .cp/. */
export const SAFE_CLEAN = "git clean -fd -- . ':!context' ':!.cp' && git restore -- . ':!context' ':!.cp'";

const isStr = (x) => typeof x === "string" && x.trim().length > 0;
const hashIf = (p) => (existsSync(p) ? fileHash(p) : null);

// ---------------------------------------------------------------- repository facts

/**
 * Files that count as "no repository code": the harness's and the documentation's own, agent configuration (.claude/, CLAUDE.md, AGENTS.md),
 * the installed cp-* skills (`<skills dir>/cp-<name>`, the folder itself too since `setup.mjs --link` installs symlinks; other files in a skills
 * directory, and a custom `--skills-dir`, still count), CI workflows (.github/workflows/) and data files under .github/ and .claude/ (never their scripts), editor and tool dotfiles at the top level (.nvmrc, .editorconfig, .gitignore, .vscode/, ...; not .eslintrc.js) and Markdown-only docs/.
 */
const CP_SKILLS = `^(${Object.values(SKILL_DIRS).map((d) => d.replace(/\./g, "\\.")).join("|")})/cp-[^/]+(/|$)`;
const NOT_CODE = new RegExp([
  CP_SKILLS, // installed cp-* skills, scripts included
  "^(context|\\.cp|\\.vscode|\\.idea)/",
  "^\\.github/workflows/", // CI configuration
  "^\\.(github|claude)/(.*/)?[^/]+\\.(md|markdown|json|ya?ml|txt)$", // Data files only; a script under .github/ or .claude/ is code
  "^\\.github/(.*/)?(CODEOWNERS|FUNDING)$",
  "^\\.(?![^/]*\\.(js|cjs|mjs|ts)$)[^/]+$", // a top-level dotfile (.gitignore, .nvmrc, .editorconfig, .env.example, ...) unless it is a script (.eslintrc.js)
  "^(README|LICENSE|LICENCE|NOTICE|CHANGELOG|CONTRIBUTING|CODE_OF_CONDUCT|SECURITY)(\\.[A-Za-z]+)?$",
  "^(CLAUDE|AGENTS)\\.md$",
  "^docs/.*\\.(md|markdown)$", // Markdown-only docs/: a docs/ file of any other kind is code
].join("|"), "i");

/** Repository code: tracked files at HEAD, and untracked non-ignored files, outside the non-code set. An unborn branch has no tracked files. */
export function codeFiles(root) {
  const z = (args) => (G.git(root, args, { allowFail: true, raw: true }) || "").split("\0").filter(Boolean);
  const head = G.git(root, ["rev-parse", "--verify", "--quiet", "HEAD"], { allowFail: true });
  const tracked = head ? (G.git(root, ["ls-tree", "-r", "--name-only", "HEAD"], { allowFail: true }) || "").split("\n").filter(Boolean) : [];
  const untracked = z(["ls-files", "-o", "--exclude-standard", "-z"]);
  return [...new Set([...tracked, ...untracked])].filter((f) => !NOT_CODE.test(f));
}

/** The paths the working tree differs from HEAD in (modified, deleted, untracked and not ignored), minus context/ and .cp/. */
export function scaffoldFiles(root) {
  const z = (args) => (G.git(root, args, { allowFail: true, raw: true }) || "").split("\0").filter(Boolean);
  const set = new Set([...z(["ls-files", "-m", "-z"]), ...z(["ls-files", "-d", "-z"]), ...z(["ls-files", "-o", "--exclude-standard", "-z"])]);
  return [...set].filter((f) => !f.startsWith("context/") && !f.startsWith(".cp/")).sort();
}

/** Hash of every file under context/ and .cp/ (this run's own change folder, and the paths in `skip`, excluded). */
export function protectedDigest(ctx, skip = []) {
  const parts = [];
  for (const base of ["context", ".cp"]) {
    for (const f of listFiles(join(ctx.root, base))) {
      const rel = `${base}/${f}`;
      if (rel.startsWith(`context/changes/${ctx.id}/`) || skip.includes(rel)) continue;
      parts.push(`${rel}:${fileHash(join(ctx.root, rel))}`);
    }
  }
  return revisionHash(parts.join("\n"));
}

/** Tracked source state of the primary checkout: HEAD plus the diff against it, outside the run's own folders and `skip`. */
export function trackedDigest(ctx, skip = []) {
  const ex = [":!context/changes", ...skip.map((s) => `:!${s}`)];
  const head = G.git(ctx.root, ["rev-parse", "HEAD"], { allowFail: true }) ?? "";
  const st = G.git(ctx.root, ["status", "--porcelain", "--untracked-files=no", "--", ".", ...ex], { allowFail: true }) ?? "";
  const df = G.git(ctx.root, ["diff", "HEAD", "--", ".", ...ex], { allowFail: true, raw: true }) ?? "";
  return `${head}\n${st}\n${revisionHash(df)}`;
}

// ---------------------------------------------------------------- route state

const lastEvent = (evs, type, pred = () => true) => {
  for (let i = evs.length - 1; i >= 0; i--) if (evs[i].type === type && pred(evs[i])) return evs[i];
  return null;
};

/**
 * Where the run is on the greenfield route.
 *   active  — the route applies: the repository has no code yet, or the scaffold was committed and the baseline is not verified yet.
 *   next    — tech-stack-selector | bootstrapper | onboard
 */
export function greenfieldState(ctx) {
  const evs = ctx.events();
  const verified = lastEvent(evs, "BASELINE_VERIFIED");
  const committed = lastEvent(evs, "BOOTSTRAP_COMMITTED");
  const stack = lastEvent(evs, "TECH_STACK_WRITTEN");
  const stackFresh = Boolean(stack && existsSync(join(ctx.root, TECH_STACK_PATH)) && fileHash(join(ctx.root, TECH_STACK_PATH)) === stack.techStack.sha256);
  const bootstrapFresh = Boolean(committed && stackFresh && committed.techStackSha256 === stack.techStack.sha256);
  const empty = codeFiles(ctx.root).length === 0;
  // A scaffold in flight (a gated stack, no commit yet) leaves untracked files that must not turn the route off.
  const active = !verified && (empty || Boolean(committed) || Boolean(stack));
  let next = null;
  if (active) next = !stackFresh ? "tech-stack-selector" : !bootstrapFresh ? "bootstrapper" : "onboard";
  return { active, next, verified, committed, stack, stackFresh, bootstrapFresh, empty };
}

const step = (ctx, s) => `cp start ${ctx.id} ${s === "tech-stack-selector" ? "tech-stack" : s === "bootstrapper" ? "bootstrap" : s}`;

/** The latest profile the runner accepted at an onboard gate, or null. */
export function lastOnboarded(ctx) {
  return lastEvent(ctx.events(), "PROFILE_ONBOARDED");
}

/** The verified baseline of this run (BASELINE_VERIFIED), or null. */
export function lastBaseline(ctx) {
  return lastEvent(ctx.events(), "BASELINE_VERIFIED");
}

/** The PRD on disk differs from the revision the run pinned (or is gone). Returns the reason, or null. */
export function prdPinError(ctx) {
  const pin = prdPin(ctx);
  if (!pin) return null;
  const p = join(ctx.root, PRD_FILE);
  if (!existsSync(p)) return `${PRD_FILE} is missing; the run pinned ${String(pin).slice(7, 19)}`;
  if (fileHash(p) !== pin) return `${PRD_FILE} changed since the snapshot was frozen (pinned ${String(pin).slice(7, 19)}, on disk ${fileHash(p).slice(7, 19)}); the stack and the baseline would rest on an unapproved PRD. Restore it or let the run take a new snapshot`;
  return null;
}

/** The installed template is not a profile: the `template: true` marker, or the placeholder repository id. */
export function isTemplateProfile(profile) {
  return profile?.template === true || profile?.repository?.id === TEMPLATE_REPO_ID;
}

/** The repository-level onboarding record (.cp/onboarding.json), parsed; `bad` when it exists but cannot be read. */
export function readOnboardingRecord(root) {
  const p = join(root, ONBOARDING_RECORD);
  if (!existsSync(p)) return null;
  try { const r = readJson(p); return r && typeof r === "object" ? r : { bad: true }; } catch { return { bad: true }; }
}

/** I1 hook: the route or the reason entry cannot pass yet, as a blocker; or null when the profile route is clear. */
export function entryOnboardingBlock(ctx, profileResult) {
  const gf = greenfieldState(ctx);
  if (gf.active) {
    const first = gf.next;
    return {
      detail: `greenfield: the repository has no code${gf.committed ? " beyond the bootstrap scaffold" : ""}, so no verified baseline exists yet; the route is tech-stack → bootstrap → onboard (next: ${first})`,
      clearedBy: `${step(ctx, first)}, then cp gate ${ctx.id} ${first === "tech-stack-selector" ? "tech-stack" : first === "bootstrapper" ? "bootstrap" : "onboard"}`,
      reasons: [`greenfield route, next step ${first}`],
    };
  }
  if (profileResult.errors.length) {
    return {
      detail: `repository profile invalid: ${profileResult.errors.join("; ")}`,
      clearedBy: `${step(ctx, "onboard")} (cp-onboard writes ${PROFILE_PATH}), then cp gate ${ctx.id} onboard`,
      reasons: profileResult.errors,
    };
  }
  if (isTemplateProfile(profileResult.profile)) {
    return {
      detail: `${PROFILE_PATH} is the installed template (${profileResult.profile.template === true ? "template: true" : `repository.id ${TEMPLATE_REPO_ID}`}), not a profile of this repository`,
      clearedBy: `${step(ctx, "onboard")} (cp-onboard writes the real profile), then cp gate ${ctx.id} onboard`,
      reasons: ["profile is the installed template"],
    };
  }
  const rec = readOnboardingRecord(ctx.root);
  if (rec && (rec.bad || rec.profile_sha256 !== profileResult.hash)) {
    return {
      detail: `profile drift since onboarding: ${PROFILE_PATH} is ${profileResult.hash.slice(7, 19)}, but ${ONBOARDING_RECORD} records ${rec.bad ? "(unreadable)" : String(rec.profile_sha256).slice(7, 19)}`,
      clearedBy: `${step(ctx, "onboard")} (cp-onboard verifies the edited profile), then cp gate ${ctx.id} onboard`,
      reasons: [`profile drift since onboarding: ${rec.bad ? `${ONBOARDING_RECORD} unreadable` : `${rec.profile_sha256} → ${profileResult.hash}`}`],
    };
  }
  const prev = lastOnboarded(ctx);
  if (prev && prev.profileHash !== profileResult.hash) {
    return {
      detail: `profile drift: ${PROFILE_PATH} is ${profileResult.hash.slice(7, 19)}, but the run onboarded ${prev.profileHash.slice(7, 19)}`,
      clearedBy: `${step(ctx, "onboard")} (cp-onboard verifies the edited profile), then cp gate ${ctx.id} onboard`,
      reasons: [`profile drift: ${prev.profileHash} → ${profileResult.hash}`],
    };
  }
  return null;
}

// ---------------------------------------------------------------- cp start

/** Preconditions for the three steps beyond the stage. Throws through `rej`. */
export function onboardStartCheck(ctx, s, rej) {
  const gf = greenfieldState(ctx);
  if (s === "tech-stack-selector" || s === "bootstrapper") {
    if (!gf.active) throw rej("not-greenfield", `${s === "bootstrapper" ? "cp-bootstrapper" : "cp-tech-stack-selector"} is the greenfield route: this repository already has code (or its baseline is verified). cp-onboard builds the profile for an existing repository`, { next: step(ctx, "onboard") });
    if (gf.committed && gf.stackFresh && s === "tech-stack-selector" && gf.bootstrapFresh) throw rej("already-bootstrapped", "the scaffold is committed; the stack choice cannot be redone from here", { next: step(ctx, "onboard") });
    if (s === "bootstrapper" && !gf.stackFresh) throw rej("out-of-order", `cp-bootstrapper needs a gated ${TECH_STACK_PATH} (cp start ${ctx.id} tech-stack first)`, { next: step(ctx, "tech-stack-selector") });
    if (s === "bootstrapper" && gf.bootstrapFresh) throw rej("out-of-order", "the scaffold is already committed; next is cp-onboard", { next: step(ctx, "onboard") });
    // The stack and the scaffold rest on the approved PRD, not on whatever is on disk now.
    const prdErr = prdPinError(ctx);
    if (prdErr) throw rej("prd-changed", prdErr, { next: "restore the PRD, or let the run take a new snapshot" });
    // The scaffold starts from a clean tree; the gate commits only what is new since this start.
    if (s === "bootstrapper") {
      const pre = scaffoldFiles(ctx.root);
      if (pre.length) throw rej("populated-cwd", `the primary checkout has uncommitted or untracked files (${pre.slice(0, 6).join(", ")}${pre.length > 6 ? ", ..." : ""}): the scaffold commit would sweep them in. Commit, stash or remove them (a failed earlier bootstrap attempt leaves its files: remove them too; the safe cleanup that keeps context/ and .cp/ is: ${SAFE_CLEAN}), then cp start ${ctx.id} bootstrap`, { next: "commit, stash or remove the files" });
    }
  }
  if (s === "onboard" && gf.active && gf.next !== "onboard") throw rej("out-of-order", `the greenfield route needs ${gf.next} before cp-onboard (there is no code to onboard yet)`, { next: step(ctx, gf.next) });
}

export function onboardStartDetails(ctx, s) {
  const d = { baseSha: null, protectedBefore: null, trackedBefore: null, scaffoldBefore: null };
  const gf = greenfieldState(ctx);
  d.greenfield = gf.active;
  if (s === "onboard") {
    d.profileBefore = hashIf(join(ctx.root, PROFILE_PATH));
    d.trackedBefore = trackedDigest(ctx, [PROFILE_PATH]);
    d.protectedBefore = protectedDigest(ctx, [PROFILE_PATH]);
  } else if (s === "tech-stack-selector") {
    d.techStackBefore = hashIf(join(ctx.root, TECH_STACK_PATH));
    d.prdSha = prdPin(ctx);
    d.protectedBefore = protectedDigest(ctx, [TECH_STACK_PATH, PRD_FILE]);
    d.scaffoldBefore = scaffoldFiles(ctx.root);
    d.trackedBefore = trackedDigest(ctx, [PRD_FILE]);
  } else {
    d.techStackSha = gf.stack?.techStack.sha256 ?? null;
    d.protectedBefore = protectedDigest(ctx);
    d.scaffoldBefore = scaffoldFiles(ctx.root);
  }
  return d;
}

// ---------------------------------------------------------------- handoff checks (before routing)

const kebabish = (s) => isStr(s) && /^[a-z0-9][a-z0-9._-]*$/i.test(s);

/** tech-stack.md frontmatter and body (the 4-key hand-off plus the PRD pin). Returns { errors, data }. */
export function validateTechStack(text, { prdSha }) {
  const errors = [];
  const fm = parseFrontmatter(text);
  if (fm.error) return { errors: [`${TECH_STACK_PATH} frontmatter: ${fm.error}`], data: null };
  const d = fm.data || {};
  for (const k of ["starter_id", "project_name", "hints"]) if (d[k] === undefined) errors.push(`frontmatter is missing ${k}`);
  if (d.starter_id !== undefined && !kebabish(d.starter_id)) errors.push("starter_id must be a registry key, or `custom`");
  if (d.starter_id === "custom") {
    if (!d.custom_starter || !isStr(d.custom_starter.name) || !isStr(d.custom_starter.docs_url)) errors.push("starter_id custom needs custom_starter { name, docs_url }");
  } else if (d.custom_starter !== undefined) errors.push("custom_starter is only for starter_id custom");
  if (d.package_manager !== undefined && !kebabish(d.package_manager)) errors.push("package_manager must be a plain string such as pnpm, uv, bundle, cargo (omit it when the ecosystem has no choice)");
  if (d.project_name !== undefined && !KEBAB.test(String(d.project_name))) errors.push("project_name must be kebab-case");
  if (d.hints !== undefined && (typeof d.hints !== "object" || d.hints === null || Array.isArray(d.hints))) errors.push("hints must be a mapping");
  else if (d.hints) {
    if (!CONFIDENCE.includes(d.hints.bootstrapper_confidence)) errors.push(`hints.bootstrapper_confidence must be one of ${CONFIDENCE.join(", ")}`);
    if (!["standard", "custom"].includes(d.hints.path_taken)) errors.push("hints.path_taken must be standard or custom");
    if (!isStr(d.hints.language_family)) errors.push("hints.language_family is required");
    if (d.starter_id === "custom" && d.hints.bootstrapper_confidence !== "best-effort") errors.push("a custom starter is always bootstrapper_confidence best-effort");
    if (d.hints.path_taken === "custom" && (typeof d.hints.self_check_answers !== "object" || d.hints.self_check_answers === null)) errors.push("path_taken custom records hints.self_check_answers (the five booleans)");
    if (d.hints.quality_override !== undefined && typeof d.hints.quality_override !== "boolean") errors.push("hints.quality_override must be a boolean");
  }
  if ((d.prd_sha256 ?? null) !== prdSha) errors.push(`prd_sha256 must be the PRD revision pinned by the frozen requirements (${prdSha}); it is ${d.prd_sha256 ?? "missing"}`);
  const why = sections(fm.body || "").filter((s) => /^why this stack$/i.test(s.title));
  if (why.length !== 1) errors.push("the body must have exactly one `## Why this stack` section");
  else {
    const words = why[0].text.trim().split(/\s+/).filter(Boolean).length;
    if (words === 0) errors.push("`## Why this stack` is empty");
    else if (words > 250) errors.push(`\`## Why this stack\` is ${words} words (one paragraph, at most 250)`);
  }
  return { errors, data: d };
}

/** Semantic checks on a tech-stack-selector handoff. */
export function techStackHandoffErrors(ctx, h) {
  const errs = [];
  const a = ctx.run.attempt;
  const d = a?.details || {};
  for (const b of h.blockers) if (!STACK_BLOCKERS.includes(b.code)) errs.push(`blocker code "${b.code}" is not one cp-tech-stack-selector writes (${STACK_BLOCKERS.join(", ")})`);
  if (h.proposal) errs.push("cp-tech-stack-selector makes no proposal");
  for (const o of h.outputs) if (o.path !== TECH_STACK_PATH && o.path !== "questions.json") errs.push(`output ${o.path} is not a cp-tech-stack-selector artifact (${TECH_STACK_PATH})`);
  // A PRD edited after the start is exactly what the `prd-missing` blocked handoff reports, so that one file is exempt from the
  // checks, and only while it really differs from its pin. Every other write under context/ and .cp/ and every tracked change is still caught.
  const prdBlock = h.status === "blocked" && h.blockers.some((b) => b.code === "prd-missing");
  const prdErr = prdPinError(ctx);
  if (prdBlock && !prdErr) errs.push(`handoff-invalid: the handoff reports prd-missing, but ${PRD_FILE} matches the revision the run pinned`);
  if (d.protectedBefore && protectedDigest(ctx, [TECH_STACK_PATH, PRD_FILE]) !== d.protectedBefore) errs.push("files under context/ or .cp/ other than tech-stack.md changed during the attempt: cp-tech-stack-selector writes only context/foundation/tech-stack.md");
  if (d.scaffoldBefore && scaffoldFiles(ctx.root).join("\n") !== d.scaffoldBefore.join("\n")) errs.push("the working tree changed outside context/: cp-tech-stack-selector never scaffolds");
  if (d.trackedBefore !== undefined && trackedDigest(ctx, [PRD_FILE]) !== d.trackedBefore) errs.push("tracked files in the primary checkout changed: revert them, then cp gate again");
  if (prdErr && !prdBlock) errs.push(prdErr);
  if (h.status === "completed") {
    if (!h.outputs.some((o) => o.path === TECH_STACK_PATH)) errs.push(`a completed handoff must list ${TECH_STACK_PATH} as an output`);
    if (!h.inputs.some((i) => i.path === PRD_FILE && i.sha256 === prdPin(ctx))) errs.push(`a completed handoff lists ${PRD_FILE} at the PRD revision pinned by the snapshot`);
    const p = join(ctx.root, TECH_STACK_PATH);
    if (!existsSync(p)) errs.push(`${TECH_STACK_PATH} does not exist`);
    else errs.push(...validateTechStack(readText(p), { prdSha: prdPin(ctx) }).errors);
  }
  return errs;
}

/** The verification record the bootstrapper writes: what ran, in what order, with what exit code. */
export function validateVerification(v, { techStackSha, ctx }) {
  const errors = [];
  if (!v || typeof v !== "object" || Array.isArray(v)) return [`${VERIFICATION_JSON} is not an object`];
  if (v.schemaVersion !== 1) errors.push(`${VERIFICATION_JSON}.schemaVersion must be 1`);
  if (v.techStackSha256 !== techStackSha) errors.push(`${VERIFICATION_JSON}.techStackSha256 is not the gated tech-stack.md`);
  if (!isStr(v.starter_id)) errors.push(`${VERIFICATION_JSON}.starter_id is required`);
  if (v.result !== "verified") errors.push(`${VERIFICATION_JSON}.result is "${v.result}": only a verified scaffold completes (a failed one is a blocked handoff)`);
  if (!v.scaffold || !isStr(v.scaffold.command) || v.scaffold.exitCode !== 0) errors.push(`${VERIFICATION_JSON}.scaffold must record the scaffold command with exit code 0`);
  if (!Array.isArray(v.commands) || v.commands.length === 0) errors.push(`${VERIFICATION_JSON}.commands must list the verification runs (install, build, test, ...)`);
  else {
    const names = new Set();
    v.commands.forEach((c, i) => {
      const w = `${VERIFICATION_JSON}.commands[${i}]`;
      if (!c || typeof c !== "object") { errors.push(`${w} is not an object`); return; }
      if (!isStr(c.name) || names.has(c.name)) errors.push(`${w}.name must be a unique string`);
      names.add(c.name);
      if (!isStr(c.command)) errors.push(`${w}.command must be a string`);
      if (c.exitCode !== 0) errors.push(`${w} (${c.name}) exited ${c.exitCode}: a verified scaffold has only passing runs`);
      if (!/^sha256:[0-9a-f]{64}$/.test(String(c.outputHash))) errors.push(`${w}.outputHash must be a sha256`);
      else if (!isStr(c.log) || !existsSync(join(ctx.dir, c.log))) errors.push(`${w}.log ${c.log} does not exist`);
      else if (fileHash(join(ctx.dir, c.log)) !== c.outputHash) errors.push(`${w}: the log no longer matches its recorded output hash`);
    });
  }
  return errors;
}

/** The scaffold files that are new since the bootstrap attempt started (the start set is empty by the populated-cwd rule, but is honoured when recorded). */
export function newSinceStart(files, details) {
  const before = new Set(details?.scaffoldBefore || []);
  return files.filter((f) => !before.has(f));
}

/** The run's own change folder and the profile must stay visible to git. */
function ignoredRunPaths(ctx) {
  return [`context/changes/${ctx.id}/run.json`, PROFILE_PATH].filter((p) => spawnSync("git", ["check-ignore", "--no-index", "-q", "--", p], { cwd: ctx.root }).status === 0);
}

export function bootstrapperHandoffErrors(ctx, h) {
  const errs = [];
  const d = ctx.run.attempt?.details || {};
  for (const b of h.blockers) if (!BOOTSTRAP_BLOCKERS.includes(b.code)) errs.push(`blocker code "${b.code}" is not one cp-bootstrapper writes (${BOOTSTRAP_BLOCKERS.join(", ")})`);
  if (h.proposal) errs.push("cp-bootstrapper makes no proposal");
  const allowedOut = new Set([VERIFICATION_MD, VERIFICATION_JSON]);
  for (const o of h.outputs) if (!allowedOut.has(o.path)) errs.push(`output ${o.path} is not a cp-bootstrapper artifact (${VERIFICATION_MD}, ${VERIFICATION_JSON}); scaffold files are listed in changedFiles`);
  if (d.protectedBefore && protectedDigest(ctx) !== d.protectedBefore) errs.push("files under context/ or .cp/ changed during the attempt: cp-bootstrapper never touches them");
  const prdErr = prdPinError(ctx);
  if (prdErr) errs.push(prdErr);
  if (d.techStackSha) {
    const p = join(ctx.root, TECH_STACK_PATH);
    if (!existsSync(p) || fileHash(p) !== d.techStackSha) errs.push(`${TECH_STACK_PATH} changed since the stack gate`);
    if (h.status === "completed" && !h.inputs.some((i) => i.path === TECH_STACK_PATH && i.sha256 === d.techStackSha)) errs.push(`a completed handoff lists ${TECH_STACK_PATH} at the gated revision`);
  }
  if (h.status === "completed") {
    for (const f of [VERIFICATION_MD, VERIFICATION_JSON]) if (!h.outputs.some((o) => o.path === f)) errs.push(`a completed handoff must list ${f} as an output`);
    const actual = newSinceStart(scaffoldFiles(ctx.root), d);
    const claimed = [...new Set(h.changedFiles || [])].sort();
    if (!h.changedFiles || claimed.length === 0) errs.push("a bootstrapper handoff lists the scaffold in changedFiles");
    const missing = actual.filter((f) => !claimed.includes(f));
    const extra = claimed.filter((f) => !actual.includes(f));
    if (missing.length) errs.push(`changedFiles omits scaffold files: ${missing.slice(0, 8).join(", ")}${missing.length > 8 ? ", ..." : ""}`);
    if (extra.length) errs.push(`changedFiles lists files that are not in the working tree's difference from HEAD: ${extra.slice(0, 8).join(", ")}`);
    const junk = actual.filter((f) => GITIGNORED_DEPS.test(f));
    if (junk.length) errs.push(`dependency or scratch output is not ignored (${junk.slice(0, 4).join(", ")}): the scaffold's .gitignore must cover it, and .bootstrap-scaffold/ must be removed`);
    for (const ig of ignoredRunPaths(ctx)) errs.push(`the scaffold's .gitignore ignores ${ig}: the run's own files would silently drop out of later commits; remove that ignore rule`);
    if (actual.length > 5000) errs.push(`${actual.length} scaffold files: something that should be ignored is not`);
    const vp = join(ctx.dir, VERIFICATION_JSON);
    if (existsSync(vp)) {
      let v = null;
      try { v = readJson(vp); } catch { errs.push(`${VERIFICATION_JSON} is not valid JSON`); }
      if (v) errs.push(...validateVerification(v, { techStackSha: d.techStackSha, ctx }));
    }
  }
  return errs;
}

// ---------------------------------------------------------------- cp-onboard

/** capability name → profile shape; the commands a profile proposes. */
export function profileCommands(profile) {
  const c = profile?.capabilities || {};
  const out = [];
  if (c.bootstrap?.command) out.push({ name: "bootstrap", command: c.bootstrap.command });
  if (c.full_check?.command) out.push({ name: "full_check", command: c.full_check.command });
  if (c.targeted_test?.command_template) out.push({ name: "targeted_test", template: c.targeted_test.command_template });
  if (c.lint?.command) out.push({ name: "lint", command: c.lint.command });
  if (c.build?.command) out.push({ name: "build", command: c.build.command });
  if (profile?.qa?.start?.command) out.push({ name: "qa_start", command: profile.qa.start.command, readyUrl: profile.qa.start.ready_url });
  return out;
}

const gapNames = (text) => {
  const sec = sections(parseFrontmatter(text).body || "").find((s) => /^gaps$/i.test(s.title));
  if (!sec) return null;
  return new Set(sec.text.split("\n").map((l) => l.match(/^\s*[-*]\s+`?([a-z_]+)`?\s*[:—-]/)?.[1]).filter(Boolean));
};

/** The recorded command equals `resolveTemplate(template, [target])` for exactly one SAFE_PATH target. */
export function templateTargetOk(template, command) {
  const parts = String(template).split("${target}");
  const n = parts.length - 1;
  if (n === 0) return command === template;
  const fixed = parts.reduce((a, x) => a + x.length, 0);
  const tlen = (String(command).length - fixed) / n;
  if (!Number.isInteger(tlen) || tlen <= 0) return false;
  const target = String(command).slice(parts[0].length, parts[0].length + tlen);
  return SAFE_PATH.test(target) && !target.startsWith("-") && !target.startsWith("/") && !target.split("/").includes("..") && resolveTemplate(template, [target]) === command;
}

export function validateCommandsRecord(rec, { profile, profileSha, ctx }) {
  const errors = [];
  if (!rec || typeof rec !== "object" || Array.isArray(rec)) return [`${ONBOARD_COMMANDS} is not an object`];
  if (rec.schemaVersion !== 1) errors.push(`${ONBOARD_COMMANDS}.schemaVersion must be 1`);
  if (rec.profileSha256 !== profileSha) errors.push(`${ONBOARD_COMMANDS}.profileSha256 is not the profile on disk: the commands were run against another profile; run them again`);
  if (!Array.isArray(rec.runs)) return [...errors, `${ONBOARD_COMMANDS}.runs must be an array`];
  const byName = new Map();
  rec.runs.forEach((r, i) => {
    const w = `${ONBOARD_COMMANDS}.runs[${i}]`;
    if (!r || typeof r !== "object") { errors.push(`${w} is not an object`); return; }
    if (!isStr(r.name) || !isStr(r.command)) errors.push(`${w} needs a name and a command`);
    if (!(r.exitCode === null || Number.isInteger(r.exitCode)) || typeof r.timedOut !== "boolean") errors.push(`${w} needs an exit code (or null) and timedOut`);
    if (!/^sha256:[0-9a-f]{64}$/.test(String(r.outputHash))) errors.push(`${w}.outputHash must be a sha256`);
    else if (!isStr(r.log) || !existsSync(join(ctx.dir, r.log))) errors.push(`${w}.log ${r.log} does not exist`);
    else if (fileHash(join(ctx.dir, r.log)) !== r.outputHash) errors.push(`${w}: the log no longer matches its output hash`);
    byName.set(r.name, r);
  });
  for (const c of profileCommands(profile)) {
    const r = byName.get(c.name);
    if (!r) { errors.push(`${c.name} is in the profile but was never run: every proposed command is run once and recorded (a failure is a gap, a missing run is not)`); continue; }
    if (c.command && r.command !== c.command) errors.push(`${c.name}: the recorded command is not the profile's`);
    if (c.template && !templateTargetOk(c.template, r.command)) errors.push(`${c.name}: the recorded command must be exactly the profile's template with one safe test path as the target (${c.template}); "${r.command}" is not`);
  }
  return errors;
}

export function onboardHandoffErrors(ctx, h) {
  const errs = [];
  const d = ctx.run.attempt?.details || {};
  for (const b of h.blockers) if (!ONBOARD_BLOCKERS.includes(b.code)) errs.push(`blocker code "${b.code}" is not one cp-onboard writes (${ONBOARD_BLOCKERS.join(", ")})`);
  if (h.proposal) errs.push("cp-onboard makes no proposal");
  const allowed = new Set([PROFILE_PATH, ONBOARD_REPORT, ONBOARD_COMMANDS, "questions.json"]);
  for (const o of h.outputs) if (!allowed.has(o.path)) errs.push(`output ${o.path} is not a cp-onboard artifact (${[...allowed].join(", ")})`);
  if (d.protectedBefore && protectedDigest(ctx, [PROFILE_PATH]) !== d.protectedBefore) errs.push("files under context/ or .cp/ other than the profile changed during the attempt: cp-onboard writes only .cp/repository-profile.yaml");
  if (d.trackedBefore !== undefined && trackedDigest(ctx, [PROFILE_PATH]) !== d.trackedBefore) errs.push("tracked source files in the primary checkout changed during the attempt: cp-onboard never edits the repository, only the profile");
  if (h.status !== "completed") return errs;
  for (const f of [PROFILE_PATH, ONBOARD_REPORT, ONBOARD_COMMANDS]) if (!h.outputs.some((o) => o.path === f)) errs.push(`a completed handoff must list ${f} as an output`);
  const pp = join(ctx.root, PROFILE_PATH);
  if (!existsSync(pp)) return [...errs, `${PROFILE_PATH} does not exist`];
  const v = validateProfileText(readText(pp));
  errs.push(...v.errors.map((e) => `profile: ${e}`));
  if (v.errors.length) return errs;
  const prof = v.profile;
  if (isTemplateProfile(prof)) errs.push(`profile: still the installed template (${prof.template === true ? "remove template: true" : `set a real repository.id, not ${TEMPLATE_REPO_ID}`})`);
  if (d.greenfield) {
    const prdErr = prdPinError(ctx);
    if (prdErr) errs.push(prdErr);
    // The baseline's check is a command the bootstrapper actually ran and passed.
    const vp = join(ctx.dir, VERIFICATION_JSON);
    let ver = null;
    try { ver = existsSync(vp) ? readJson(vp) : null; } catch { /* reported below */ }
    const fc = prof.capabilities.full_check.command;
    if (!ver || !Array.isArray(ver.commands) || !ver.commands.some((c) => c.command === fc && c.exitCode === 0)) errs.push(`greenfield: capabilities.full_check (${fc}) must be one of the commands that passed in ${VERIFICATION_JSON} (${(ver?.commands || []).map((c) => c.command).join("; ") || "none recorded"}): a trivial check cannot verify a baseline`);
  }
  const base = prof.repository.base_branch;
  if (!G.revParse(ctx.root, `refs/heads/${base}`) && !G.revParse(ctx.root, `refs/remotes/${prof.repository.remote}/${base}`)) {
    if (!(d.greenfield && G.git(ctx.root, ["rev-parse", "--abbrev-ref", "HEAD"], { allowFail: true }) === base)) errs.push(`repository.base_branch ${base} does not resolve`);
  }
  const rp = join(ctx.dir, ONBOARD_REPORT);
  const cp = join(ctx.dir, ONBOARD_COMMANDS);
  if (!existsSync(rp) || !existsSync(cp)) return [...errs, ...(!existsSync(rp) ? [`${ONBOARD_REPORT} does not exist`] : []), ...(!existsSync(cp) ? [`${ONBOARD_COMMANDS} does not exist`] : [])];
  const rep = parseFrontmatter(readText(rp));
  if (rep.error) errs.push(`${ONBOARD_REPORT} frontmatter: ${rep.error}`);
  else {
    if (rep.data.profile_sha256 !== v.hash) errs.push(`${ONBOARD_REPORT} profile_sha256 is not the profile on disk`);
    if (rep.data.change_id !== ctx.id) errs.push(`${ONBOARD_REPORT} change_id is not ${ctx.id}`);
  }
  let rec = null;
  try { rec = readJson(cp); } catch { errs.push(`${ONBOARD_COMMANDS} is not valid JSON`); }
  if (rec) {
    const ce = validateCommandsRecord(rec, { profile: prof, profileSha: v.hash, ctx });
    errs.push(...ce);
    // A command that fails is a gap, written in the report's ## Gaps section.
    const gaps = gapNames(readText(rp));
    if (gaps === null) errs.push(`${ONBOARD_REPORT} has no ## Gaps section (write "- none" when every command passed)`);
    else if (!ce.length) {
      const last = new Map(rec.runs.map((r) => [r.name, r]));
      for (const c of profileCommands(prof)) {
        const r = last.get(c.name);
        const failed = r && (r.exitCode !== 0 || r.timedOut);
        if (failed && !gaps.has(c.name)) errs.push(`${c.name} failed (exit ${r.timedOut ? "timeout" : r.exitCode}) but is not listed as a gap in ${ONBOARD_REPORT}`);
      }
    }
  }
  return errs;
}

/** The runner's own run of one profile command on the primary checkout. */
function runOne(ctx, name, cmd, timeoutSeconds, log) {
  const r = spawnSync("sh", ["-c", cmd], { cwd: ctx.root, encoding: "utf8", timeout: timeoutSeconds * 1000, maxBuffer: 64 * 1024 * 1024 });
  const timedOut = r.error?.code === "ETIMEDOUT" || r.signal === "SIGTERM";
  atomicWrite(join(ctx.dir, log), `$ ${cmd}\n# exit ${r.status}${timedOut ? " (timed out)" : ""}\n--- stdout\n${r.stdout || ""}\n--- stderr\n${r.stderr || ""}\n`);
  return { name, command: cmd, exitCode: r.status, timedOut, outputHash: fileHash(join(ctx.dir, log)), log };
}

/** The runner's own runs of full_check (the verification the baseline rests on) and of lint and build (the skill's record is not trusted). */
function runChecks(ctx, profile, profileHash) {
  const caps = profile.capabilities;
  const full = runOne(ctx, "full_check", caps.full_check.command, caps.full_check.timeout_seconds || 1800, "evidence/onboarding-check.log");
  const others = {};
  for (const n of ["lint", "build"]) if (caps[n]?.command) others[n] = runOne(ctx, n, caps[n].command, caps[n].timeout_seconds || 900, `evidence/onboarding-${n}.log`);
  const rec = { ...full, headSha: G.git(ctx.root, ["rev-parse", "HEAD"], { allowFail: true }), profileHash, at: nowIso(), others };
  atomicWriteJson(join(ctx.dir, ONBOARD_CHECK), rec);
  return rec;
}

// ---------------------------------------------------------------- routes

function genericRoute(ctx, h, gate, startName, abandon) {
  const lerr = [];
  if (h.status === "blocked") {
    const b = h.blockers[0];
    ctx.event("GUARD_RESULT", { gate, result: "block", code: b.code, reasons: h.blockers.map((x) => x.detail) });
    const clearedBy = `fix the cause${startName === "bootstrap" ? ` (remove the failed attempt's files with ${SAFE_CLEAN}; a bare git clean -fd would delete context/changes, the run itself)` : ""}, then cp resume ${ctx.id} --clear and cp start ${ctx.id} ${startName}${abandon ? `; or ${abandon}` : ""}`;
    ctx.block(b.code, b.detail, clearedBy);
    return result(gate, "block", { code: b.code, reasons: h.blockers.map((x) => x.detail), next: clearedBy });
  }
  const open = openBlockingQuestions(ctx);
  if (h.status === "needs-input" || open.length) {
    const first = open[0] || { id: h.questions[0] };
    ctx.wait("question-open", `blocking question(s) open: ${open.map((q) => q.id).join(", ") || h.questions.join(", ")}`, `cp answer ${ctx.id} ${first.id} --answer "…", then cp start ${ctx.id} ${startName}`, "approver");
    return result(gate, "wait", { code: "question-open", next: ctx.run.blocker.clearedBy });
  }
  return lerr.length ? result(gate, "block", { reasons: lerr }) : null;
}

/** After a pass inside a blocked entry, say what comes next in the blocker; an active run is left alone. */
function refreshBlocker(ctx, detail, clearedBy) {
  const r = ctx.run;
  if (r.status === "blocked" && r.blocker?.code === "onboarding-required") ctx.block("onboarding-required", detail, clearedBy);
}

export function routeTechStack(ctx, h) {
  const gate = "tech-stack";
  const g = genericRoute(ctx, h, gate, "tech-stack");
  if (g) return g;
  const p = join(ctx.root, TECH_STACK_PATH);
  const sha = fileHash(p);
  const v = validateTechStack(readText(p), { prdSha: prdPin(ctx) });
  ctx.event("TECH_STACK_WRITTEN", { techStack: { path: TECH_STACK_PATH, sha256: sha }, prd: prdPin(ctx), starterId: v.data.starter_id, packageManager: v.data.package_manager ?? null, projectName: v.data.project_name, confidence: v.data.hints.bootstrapper_confidence, pathTaken: v.data.hints.path_taken, qualityOverride: v.data.hints.quality_override ?? false });
  ctx.event("GUARD_RESULT", { gate, result: "pass", techStack: { path: TECH_STACK_PATH, sha256: sha } });
  refreshBlocker(ctx, `greenfield: ${TECH_STACK_PATH} is written (${v.data.starter_id}); next: bootstrap`, `${step(ctx, "bootstrapper")}, then cp gate ${ctx.id} bootstrap`);
  return result(gate, "pass", {
    evidence: [{ path: TECH_STACK_PATH, sha256: sha }],
    reasons: [`${v.data.starter_id} (${v.data.hints.bootstrapper_confidence}), project ${v.data.project_name}, pinned to PRD ${String(prdPin(ctx)).slice(7, 19)}`],
    next: `${step(ctx, "bootstrapper")}`,
  });
}

export function routeBootstrap(ctx, h) {
  const gate = "bootstrap";
  const g = genericRoute(ctx, h, gate, "bootstrap");
  if (g) return g;
  const d = ctx.run.attempt?.details || {};
  const files = newSinceStart([...new Set(h.changedFiles)].sort(), d);
  const stack = greenfieldState(ctx).stack;
  // Commit the scaffold (and only the scaffold) on the current branch of the primary checkout: the baseline's first commit. Idempotent after a crash.
  const head = G.git(ctx.root, ["rev-parse", "--verify", "--quiet", "HEAD"], { allowFail: true });
  let sha = null;
  if (head && G.trailers(ctx.root, head)["CP-Bootstrap"] === ctx.id && scaffoldFiles(ctx.root).length === 0) {
    sha = head;
    ctx.event("RECONCILED", { what: "bootstrap commit", adopted: sha });
  } else {
    if ((G.git(ctx.root, ["diff", "--cached", "--name-only"], { allowFail: true }) || "") !== "") {
      ctx.block("onboarding-required", "the index of the primary checkout already holds staged changes; the scaffold commit would include them", `unstage them (git reset), then cp gate ${ctx.id} bootstrap`);
      return result(gate, "block", { code: "onboarding-required", reasons: ["staged changes in the primary checkout"] });
    }
    ctx.event("COMMIT_INTENDED", { kind: "bootstrap", parent: head ?? null, files: files.length });
    G.git(ctx.root, ["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"], { input: files.join("\0") });
    sha = G.commit(ctx.root, `cp(${ctx.id}): bootstrap ${stack?.starterId ?? "scaffold"}\n\nCP-Bootstrap: ${ctx.id}\n`);
    ctx.event("COMMIT_COMPLETED", { kind: "bootstrap", sha, parent: head ?? null });
  }
  const branch = G.git(ctx.root, ["rev-parse", "--abbrev-ref", "HEAD"], { allowFail: true });
  const vp = join(ctx.dir, VERIFICATION_JSON);
  ctx.event("BOOTSTRAP_COMMITTED", { sha, branch, files: files.length, techStackSha256: d.techStackSha, verification: { path: VERIFICATION_MD, sha256: fileHash(join(ctx.dir, VERIFICATION_MD)) }, verificationJson: fileHash(vp) });
  ctx.event("GUARD_RESULT", { gate, result: "pass", sha, files: files.length });
  refreshBlocker(ctx, "greenfield: the scaffold is committed; next: onboard", `${step(ctx, "onboard")}, then cp gate ${ctx.id} onboard`);
  return result(gate, "pass", { evidence: [{ path: VERIFICATION_MD, sha256: fileHash(join(ctx.dir, VERIFICATION_MD)) }], reasons: [`${files.length} scaffold file(s) committed as ${sha.slice(0, 7)} on ${branch}; verification.md feeds cp-onboard`], next: step(ctx, "onboard") });
}

export function routeOnboard(ctx, h) {
  const gate = "onboard";
  const g = genericRoute(ctx, h, gate, "onboard");
  if (g) return g;
  const d = ctx.run.attempt?.details || {};
  const pp = join(ctx.root, PROFILE_PATH);
  const v = validateProfileText(readText(pp));
  const greenfield = Boolean(d.greenfield);
  // The runner's own full_check run: the skill's record is not trusted alone.
  const rec = runChecks(ctx, v.profile, v.hash);
  const skillRuns = readJson(join(ctx.dir, ONBOARD_COMMANDS)).runs;
  const skillRec = skillRuns.filter((r) => r.name === "full_check").pop();
  const green = rec.exitCode === 0 && !rec.timedOut;
  const back = (errors) => {
    ctx.event("GUARD_RESULT", { gate, result: "return", code: "onboard-invalid", reasons: errors });
    return result(gate, "return", { code: "onboard-invalid", reasons: errors, next: `${step(ctx, "onboard")}   (the skill repairs the record; the reasons are in the events)` });
  };
  if (skillRec && (skillRec.exitCode === 0) !== green) return back([`full_check: the skill recorded exit ${skillRec.exitCode}, but the runner's own run exited ${rec.timedOut ? "by timeout" : rec.exitCode} (${ONBOARD_CHECK}); the profile or the checkout is not what the record describes`]);
  for (const [n, mine] of Object.entries(rec.others)) {
    const theirs = skillRuns.filter((r) => r.name === n).pop();
    if (theirs && (theirs.exitCode === 0 && !theirs.timedOut) !== (mine.exitCode === 0 && !mine.timedOut)) return back([`${n}: the skill recorded exit ${theirs.exitCode}, but the runner's own run exited ${mine.timedOut ? "by timeout" : mine.exitCode} (${mine.log}); the record does not describe this checkout`]);
  }
  if (greenfield) {
    const prdErr = prdPinError(ctx);
    if (prdErr) return back([prdErr]);
    if (!green) {
      ctx.event("GUARD_RESULT", { gate, result: "block", code: "baseline-not-verified", reasons: [`full_check exited ${rec.timedOut ? "by timeout" : rec.exitCode}`], check: rec.log });
      const clearedBy = `fix the scaffold or the profile's full_check (${rec.log}), then cp resume ${ctx.id} --clear and cp start ${ctx.id} onboard`;
      ctx.block("baseline-not-verified", `greenfield baseline: full_check exits ${rec.timedOut ? "by timeout" : rec.exitCode}; a verified baseline needs a green check`, clearedBy);
      return result(gate, "block", { code: "baseline-not-verified", reasons: [`full_check failed: ${rec.log}`], next: clearedBy });
    }
    const branch = G.git(ctx.root, ["rev-parse", "--abbrev-ref", "HEAD"], { allowFail: true });
    if (branch !== v.profile.repository.base_branch) return back([`repository.base_branch is ${v.profile.repository.base_branch}, but the scaffold is committed on ${branch}`]);
  }
  ctx.event("PROFILE_ONBOARDED", { profileHash: v.hash, report: { path: ONBOARD_REPORT, sha256: fileHash(join(ctx.dir, ONBOARD_REPORT)) }, commands: { path: ONBOARD_COMMANDS, sha256: fileHash(join(ctx.dir, ONBOARD_COMMANDS)) }, check: { exitCode: rec.exitCode, outputHash: rec.outputHash, headSha: rec.headSha }, greenfield });
  // The repository-level record of the accepted profile; I1 of every later run compares against it.
  // handoff_sha256 and report_sha256 are a drift tripwire (the committed record names the files it was written from), not proof of
  // provenance: that comes from reviewing the commit that touches both the profile and this record.
  const att = ctx.run.attempt;
  const handoffFile = att ? join(ctx.dir, "handoffs", `${att.step}-a${att.number}.json`) : null;
  atomicWriteJson(join(ctx.root, ONBOARDING_RECORD), { schemaVersion: 1, profile_sha256: v.hash, handoff_sha256: handoffFile && existsSync(handoffFile) ? fileHash(handoffFile) : null, report_sha256: fileHash(join(ctx.dir, ONBOARD_REPORT)), run_id: ctx.id, at: nowIso(), commands: skillRuns.map((r) => ({ name: r.name, command: r.command, exitCode: r.exitCode, timedOut: r.timedOut })) });
  let baseline = null;
  if (greenfield) {
    // The verified baseline: the profile, the onboarding record and tech-stack.md join the scaffold commit's branch as one more commit. Nothing is pushed.
    const mine = [PROFILE_PATH, ONBOARDING_RECORD, TECH_STACK_PATH];
    G.git(ctx.root, ["add", "--", ...mine]);
    const staged = G.git(ctx.root, ["diff", "--cached", "--name-only"], { allowFail: true }) || "";
    const parent = G.git(ctx.root, ["rev-parse", "HEAD"]);
    if (staged.split("\n").some((f) => f && !mine.includes(f))) {
      G.unstageAll(ctx.root);
      ctx.block("onboarding-required", `other staged changes (${staged.split("\n").join(", ")}) would join the baseline commit`, `unstage them, then cp gate ${ctx.id} onboard`);
      return result(gate, "block", { code: "onboarding-required", reasons: ["staged changes"] });
    }
    let sha = parent;
    if (staged !== "") {
      ctx.event("COMMIT_INTENDED", { kind: "baseline", parent });
      sha = G.commit(ctx.root, `cp(${ctx.id}): repository profile\n\nCP-Onboard: ${ctx.id}\n`);
      ctx.event("COMMIT_COMPLETED", { kind: "baseline", sha, parent });
    }
    baseline = { sha, tree: G.git(ctx.root, ["rev-parse", `${sha}^{tree}`]), parent };
    ctx.event("BASELINE_VERIFIED", { ...baseline, profileHash: v.hash, fullCheck: { exitCode: rec.exitCode, outputHash: rec.outputHash, log: rec.log }, techStackSha256: greenfieldState(ctx).stack?.techStack.sha256 ?? null });
  }
  ctx.event("GUARD_RESULT", { gate, result: "pass", profileHash: v.hash, check: { exitCode: rec.exitCode }, ...(baseline ? { baseline: baseline.sha } : {}) });
  if (ctx.run.status === "blocked" && ctx.run.blocker?.code === "onboarding-required") {
    ctx.event("BLOCKER_CLEARED", { code: "onboarding-required" });
    ctx.setState({ status: "active" }, "profile onboarded");
  }
  // re-onboarding a run that already holds a verified baseline moves the baseline to HEAD, when HEAD descends from the old one and
  // the runner's own full_check is green. This is what the `reconcile-ambiguous` remedy (commits landed after the baseline) needs.
  const old = greenfield ? null : lastBaseline(ctx);
  let moved = null;
  if (old && green) {
    const headSha = G.git(ctx.root, ["rev-parse", "HEAD"], { allowFail: true });
    const descends = headSha && headSha !== old.sha && spawnSync("git", ["merge-base", "--is-ancestor", old.sha, headSha], { cwd: ctx.root }).status === 0;
    if (descends) {
      moved = { sha: headSha, tree: G.git(ctx.root, ["rev-parse", `${headSha}^{tree}`]), parent: old.sha };
      ctx.event("BASELINE_VERIFIED", { ...moved, profileHash: v.hash, fullCheck: { exitCode: rec.exitCode, outputHash: rec.outputHash, log: rec.log }, techStackSha256: old.techStackSha256 ?? null, replaces: old.sha });
    }
  }
  const reasons = [`profile valid (${v.hash.slice(7, 19)}); the runner's full_check ${green ? "passed" : `exited ${rec.timedOut ? "by timeout" : rec.exitCode}: recorded as a gap, I6 will fail until it is fixed`}`];
  if (baseline) reasons.push(`verified baseline commit ${baseline.sha.slice(0, 7)}`);
  else reasons.push(`commit exactly the two files: ${COMMIT_CMD} (the runner does not commit in an existing repository; never git add -A, it would commit the untracked run folder under context/changes/): I1 of every run checks the profile against that record`);
  if (moved) reasons.push(`verified baseline moved to ${moved.sha.slice(0, 7)} (was ${old.sha.slice(0, 7)}): HEAD descends from it and the runner's full_check is green`);
  return result(gate, "pass", { evidence: [{ path: PROFILE_PATH, sha256: v.hash }], reasons, next: `cp gate ${ctx.id} entry` });
}
