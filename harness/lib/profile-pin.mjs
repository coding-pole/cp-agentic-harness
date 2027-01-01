// The repository profile a run is bound to. A run pins the hash of the whole file at entry, and its evidence is bound to that hash.
// One section cannot affect a run that already exists: `parallel` only limits how many runs may start. A project can change it while
// runs are open. Everything else (commands, checks, paths, protected paths, CI, publication, QA, tracker) still stops the run.
import { isDeepStrictEqual } from "node:util";
import { git } from "./git.mjs";
import { revisionHash } from "./util.mjs";
import { parseYaml } from "./yaml.mjs";

const PROFILE_PATH = ".cp/repository-profile.yaml";
const withoutParallel = (profile) => { const { parallel: _ignored, ...rest } = profile; return rest; };

/**
 * True when `current` ({ profile, hash } from validateProfileText) is the profile the run pinned, or differs from it only in
 * `parallel` (or in comments and layout). The pinned text is read from the run's base commit and counts only when its hash is the
 * pin, so a profile that was never committed there is compared by its hash alone.
 */
export function profileMatchesPin(root, run, current) {
  const { profileHash: pin, baseSha } = run.repository;
  if (current.hash === pin) return true;
  if (!pin || !baseSha || !current.profile || typeof current.profile !== "object") return false;
  const text = git(root, ["show", `${baseSha}:${PROFILE_PATH}`], { allowFail: true, raw: true });
  if (text === null || revisionHash(text) !== pin) return false;
  try { return isDeepStrictEqual(withoutParallel(parseYaml(text)), withoutParallel(current.profile)); } catch { return false; }
}
