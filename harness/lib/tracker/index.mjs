// Tracker selection (architecture §3.4). `files` and `fake` now; `github` and `linear` arrive in S07.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CpError } from "../util.mjs";
import { parseYaml } from "../yaml.mjs";
import { FilesTracker } from "./files.mjs";
import { FakeTracker } from "./fake.mjs";

export const PROFILE_REL = ".cp/repository-profile.yaml";

/** Repository profile v2 settings with defaults. A v1 profile (or none) yields the `files` tracker. */
export function profileSettings(profile) {
  const p = profile && typeof profile === "object" ? profile : {};
  const range = Array.isArray(p.qa?.port_range) && p.qa.port_range.length === 2 ? p.qa.port_range.map(Number) : null;
  return {
    tracker: { ...(p.tracker || {}), kind: p.tracker?.kind || "files" },
    backlog: { unplanned_release: p.backlog?.unplanned_release || "unplanned" },
    parallel: { max_active_runs: Number.isInteger(p.parallel?.max_active_runs) ? p.parallel.max_active_runs : 1 },
    qa: { port_range: range },
  };
}

/** Read the profile as data; a missing or unparseable profile gives the defaults. */
export function loadProfileSettings(root) {
  const p = join(root, PROFILE_REL);
  let profile = null;
  try { if (existsSync(p)) profile = parseYaml(readFileSync(p, "utf8")); } catch { profile = null; }
  return profileSettings(profile);
}

export function getTracker(profile, root = process.cwd()) {
  const s = profile && profile.tracker && profile.backlog && profile.parallel ? profile : profileSettings(profile);
  if (process.env.CP_TRACKER === "fake") return new FakeTracker(process.env.CP_TRACKER_STATE);
  const kind = s.tracker.kind;
  if (kind === "files") return new FilesTracker(root, { unplannedRelease: s.backlog.unplanned_release });
  if (kind === "github" || kind === "linear") throw new CpError("error", "tracker-unsupported", `the ${kind} tracker is not available yet in this build`);
  throw new CpError("error", "tracker-unknown", `unknown tracker kind "${kind}"`);
}
