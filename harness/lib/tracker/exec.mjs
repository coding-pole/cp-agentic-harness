// Shared process runner for the tracker CLIs (`gh`, `linear`) and the helpers the adapters share.
// argv arrays only, through execFileSync with no shell: tracker text (titles, bodies, IDs) is untrusted data and
// never reaches a command line as anything but one argv element. NO_COLOR is always set; a timeout and an output cap
// bound every call.
import { execFileSync } from "node:child_process";
import { CpError, reject } from "../util.mjs";
import { SECTION_KEYS, normMeta, parseTicket, renderTicket } from "../ticket.mjs";

export const TIMEOUT_MS = 60_000;
export const MAX_OUTPUT = 8 * 1024 * 1024;

/** Harness status → default Linear state name (architecture §3.5). GitHub uses `cp:<status>` labels, `done` closes. */
export const DEFAULT_STATUS_MAP = { draft: "Backlog", ready: "Todo", "in-progress": "In Progress", "in-review": "In Review", done: "Done" };
export const GITHUB_STATUS_LABELS = { draft: "cp:draft", ready: "cp:ready", "in-progress": "cp:in-progress", "in-review": "cp:in-review" };
/** The Linear state type a status falls back to when the team has no state of the mapped name (V2-D20). */
export const STATE_TYPE_FALLBACK = { draft: "backlog", ready: "unstarted", "in-progress": "started", "in-review": "started", done: "completed", cancelled: "canceled" };
export const STATE_TYPE_STATUS = { triage: "draft", backlog: "draft", unstarted: "ready", started: "in-progress", completed: "done", canceled: "cancelled", duplicate: "cancelled" };
export const HARNESS_STATUSES = ["draft", "ready", "in-progress", "in-review", "done", "cancelled"];

export const EPIC_ID = /^E-[1-9][0-9]*$/;
export const EPIC_TITLE = /^(E-[1-9][0-9]*) · /;
export const MARKER = /<!--\s*cp:[^>]*-->/;
export const releaseMarker = (id) => `<!-- cp-release:${id} -->`;
export const RELEASE_MARKER = /<!--\s*cp-release:([a-z][a-z0-9]*(?:-[a-z0-9]+)*)\s*-->/;

const LOGIN = { linear: "Log in to Linear in your terminal, then tell me to continue.", gh: "Log in to GitHub in your terminal, then tell me to continue." };
const AUTH_FIX = "Ask the user to log in to the tracker in their own terminal, then continue. Never ask for a key or token in the conversation.";

/** `tracker-auth` and `tracker-unavailable` both mean "the tracker can't be used right now". */
export const trackerDown = (e) => e instanceof CpError && (e.code === "tracker-unavailable" || e.code === "tracker-auth");
export const isNotFound = (e) => e instanceof CpError && e.code === "ticket-not-found";

function authError(tool, detail) {
  return new CpError("wait", "tracker-auth", `${tool} is not logged in: ${detail}`, { owner: "operator", say: LOGIN[tool], fix: AUTH_FIX });
}
function downError(tool, detail, maybeWritten) {
  return new CpError("wait", "tracker-unavailable", `${tool} is unavailable: ${detail}${maybeWritten ? " (a write may have happened)" : ""}`, { maybeWritten, owner: "external" });
}

/** Map a failed `linear` call (exit codes 2-5, see the S07 spike) to a CpError. */
export function classifyLinear(status, stderr) {
  const detail = String(stderr || "").trim().split("\n")[0].slice(0, 300);
  if (status === 4) return authError("linear", detail);
  if (status === 5) return downError("linear", detail, true);
  if (status === 3) return new CpError("reject", "ticket-not-found", `linear: ${detail}`);
  if (status === 2) return new CpError("error", "tracker-usage", `linear rejected the call: ${detail}`);
  return new CpError("error", "tracker-error", `linear failed (exit ${status}): ${detail}`);
}

/** Map a failed `gh` call (exit 1 for everything; classified by stderr) to a CpError. */
export function classifyGh(stderr) {
  const text = String(stderr || "");
  const detail = text.trim().split("\n")[0].slice(0, 300);
  if (/HTTP 401|gh auth login|bad credentials|not logged in|authentication required/i.test(text)) return authError("gh", detail);
  if (/HTTP (5\d\d|429)|rate limit|error connecting|dial tcp|timeout|timed out|could not resolve host|connection (reset|refused)|temporary failure/i.test(text)) return downError("gh", detail, true);
  if (/Could not resolve to an|HTTP 404|not found/i.test(text)) return new CpError("reject", "ticket-not-found", `gh: ${detail}`);
  return new CpError("error", "tracker-error", `gh failed: ${detail}`);
}

/**
 * Run `bin` with an argv array. Returns stdout. `input` goes to stdin. Failures become CpErrors via `classify(status, stderr)`;
 * a missing binary is an operator action, a timeout is "unavailable, a write may have happened".
 */
export function runTool(bin, args, { input, classify, timeoutMs = TIMEOUT_MS, env } = {}) {
  const tool = bin.split("/").pop();
  try {
    return execFileSync(bin, args.map(String), {
      input, encoding: "utf8", timeout: timeoutMs, maxBuffer: MAX_OUTPUT, shell: false, windowsHide: true,
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"], env: { ...process.env, ...(env || {}), NO_COLOR: "1" },
    });
  } catch (e) {
    if (e.code === "ENOENT") throw new CpError("wait", "tracker-auth", `${tool} is not installed`, { owner: "operator", say: `Install ${tool === "gh" ? "the GitHub CLI" : "linear-cli"} and log in, then tell me to continue.`, fix: "Ask the user to install the tracker's command line tool and log in, then continue." });
    if (e.code === "ETIMEDOUT" || e.signal === "SIGTERM") throw downError(tool, "timed out", true);
    if (e.code === "ENOBUFS") throw new CpError("error", "tracker-output-too-large", `${tool} printed more than ${MAX_OUTPUT} bytes`);
    throw classify(e.status, e.stderr);
  }
}

export function parseJson(text, what) {
  try { return JSON.parse(text); } catch { throw new CpError("error", "tracker-response-invalid", `${what} did not return valid JSON`); }
}

/** The ticket body for a tracker: the sections plus the cp-meta block carrying the client ID. */
export function renderBody({ sections, meta = {}, clientId = null }) {
  const full = Object.fromEntries(SECTION_KEYS.map((k) => [k, sections?.[k] ?? ""]));
  return renderTicket({ sections: full, meta: { ...normMeta(meta), client_id: clientId ?? meta.client_id ?? "" }, clientId: clientId ?? meta.client_id ?? "" }, { form: "body" });
}

/** createTicket / updateTicket take `sections`, or `body` text with the sections in it. */
export function sectionsOf({ sections, body, title = "x" }) {
  if (sections) return Object.fromEntries(SECTION_KEYS.map((k) => [k, sections[k] ?? ""]));
  return parseTicket(`# ${title}\n\n${body ?? ""}`).sections;
}

/** Parse a tracker description into { sections, meta, clientId, unknownSections }. */
export function parseBody(title, description) {
  const p = parseTicket(`# ${String(title).replace(/\n/g, " ")}\n\n${description || ""}`);
  return { sections: p.sections, meta: p.meta, clientId: p.clientId, unknownSections: p.unknownSections };
}

export function sleepMs(ms) {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function assertStatus(status) {
  if (!HARNESS_STATUSES.includes(status)) throw reject("status-invalid", `"${String(status).slice(0, 40)}" is not a ticket status`);
  return status;
}

/** The marker of a stage comment, or null. */
export const markerOf = (markdown) => String(markdown).match(MARKER)?.[0] ?? null;
