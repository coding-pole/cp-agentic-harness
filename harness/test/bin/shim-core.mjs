// Shared by the recorded-CLI shims (test/bin/gh, test/bin/linear). The shim is a small stateful stand-in for the real
// CLI: it answers from JSON shapes recorded in the S07 spike (test/fixtures/tracker/), keeps its state and every argv it
// received in the file named by CP_SHIM_STATE, and can inject failures. It never touches the network.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const fixture = (tool, name) => JSON.parse(readFileSync(join(HERE, "..", "fixtures", "tracker", tool, name), "utf8"));

export function readStdin() {
  try { return readFileSync(0, "utf8"); } catch { return ""; }
}

/** argv → { pos, flags: Map(name → [values]), bare: Set }. `--k=v` and `-R v` / `-f k=v` / `-F k=v` forms. */
export function parseArgv(argv, valueShorts = ["R", "f", "F"]) {
  const pos = [], flags = new Map();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq < 0 ? a.slice(2) : a.slice(2, eq);
      const val = eq < 0 ? true : a.slice(eq + 1);
      flags.set(name, [...(flags.get(name) || []), val]);
    } else if (a.length === 2 && a[0] === "-" && valueShorts.includes(a[1])) {
      flags.set(a[1], [...(flags.get(a[1]) || []), argv[++i]]);
    } else if (a.length === 2 && a[0] === "-") flags.set(a[1], [...(flags.get(a[1]) || []), true]);
    else pos.push(a);
  }
  return { pos, flags, one: (n) => flags.get(n)?.[0], all: (n) => flags.get(n) || [] };
}

export function loadState(init) {
  const p = process.env.CP_SHIM_STATE;
  if (!p) { process.stderr.write("CP_SHIM_STATE is not set\n"); process.exit(99); }
  const s = existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : {};
  return { ...init(), ...s, path: p };
}
export function saveState(s) {
  const { path, ...rest } = s;
  writeFileSync(path, JSON.stringify(rest, null, 1));
}

/**
 * Failure injection. state.fail = [{ match: "issue create", exit, stderr, apply?: true, times?: n }]. `apply` performs the
 * command first and then fails (a write that may have happened). Returns the matching rule or null.
 */
export function failureFor(state, signature) {
  for (const rule of state.fail || []) {
    if (rule.match === "*" || signature === rule.match || signature.startsWith(`${rule.match} `)) {
      if (rule.times !== undefined) { if (rule.times <= 0) continue; rule.times -= 1; }
      return rule;
    }
  }
  return null;
}
