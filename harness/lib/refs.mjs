// Ticket reference identity. No imports: the runner, the tracker adapters, the UI and the cp-queue script (through the vendored
// `.cp/harness/lib`) all compare references with these functions, so they agree on what "the same ticket" means.
//
// A reference is written two ways. Run records and `cp` arguments carry it qualified (`files:MVP-001`, `github:42`, `linear:ENG-12`;
// `github:#42` is the supported alias of `github:42`). Release planning writes the blocking dependencies of a ticket as bare tracker
// keys (`MVP-001`, `42`, `ENG-12`) because they live inside one tracker. A bare key belongs to the namespace of the tracker the
// profile names; a qualified one names its own. The same key in two namespaces is two tickets.
//
// These functions only compare. Nothing here rewrites what a ticket, a readiness record or a run stores: the content hash is taken
// over the dependencies as written.

export const REF_KINDS = ["files", "github", "linear"];
/** A ticket reference as a run records it (run.schema.json ticketRef). */
export const TICKET_REF = /^(files|github|linear):(#?[1-9][0-9]*|[A-Z][A-Z0-9]*-[0-9]+)$/;
const KEY_SHAPE = { files: /^[A-Z][A-Z0-9]*-[0-9]+$/, linear: /^[A-Z][A-Z0-9]*-[0-9]+$/, github: /^[1-9][0-9]*$/ };

/** `files:MVP-001` → `MVP-001`; `github:#42` and `github:42` → `42`. A bare key is returned without a leading `#`. */
export function refKey(ref) {
  const k = String(ref).includes(":") ? String(ref).slice(String(ref).indexOf(":") + 1) : String(ref);
  return k.replace(/^#/, "");
}

/** The namespace a tracker's references live in: its kind, or the prefix of the fake tracker. */
export function namespaceOf(trackerOrKind) {
  const t = trackerOrKind;
  const kind = typeof t === "string" ? t : t?.kind === "fake" ? t.prefix ?? "files" : t?.kind;
  return kind === "fake" || kind === "none" ? "files" : kind ?? null;
}

/**
 * The canonical qualified reference (`github:42`), or null when `ref` is not a reference of a known namespace. A bare key is read in
 * `defaultKind` (the namespace of the tracker the profile names). The leading `#` of a GitHub number is dropped.
 */
export function qualifyRef(ref, defaultKind = null) {
  if (typeof ref !== "string") return null;
  const s = ref.trim();
  let kind, key;
  const m = /^([a-z]+):(.*)$/.exec(s);
  if (m) { kind = m[1]; key = m[2]; } else if (s.includes(":")) return null;
  else { kind = namespaceOf(defaultKind); key = s; }
  if (!REF_KINDS.includes(kind)) return null;
  if (key.startsWith("#")) { if (kind !== "github") return null; key = key.slice(1); }
  return KEY_SHAPE[kind].test(key) ? `${kind}:${key}` : null;
}

/** What two references are compared by: the canonical reference, or the text itself when it is not one (so odd values never match each other by accident). */
export const refId = (ref, defaultKind = null) => qualifyRef(ref, defaultKind) ?? String(ref);

/** Do the two references name the same ticket? */
export const sameRef = (a, b, defaultKind = null) => typeof a === "string" && typeof b === "string" && refId(a, defaultKind) === refId(b, defaultKind);

/**
 * The reference to ask `tracker` about for a blocking dependency, or null when the dependency cannot be a ticket of that tracker
 * (a qualified reference of another namespace, or a key of the wrong shape). Callers treat null as "unknown", never as done.
 */
export function dependencyRef(tracker, dep) {
  const ns = namespaceOf(tracker);
  const q = qualifyRef(dep, ns);
  return q && q.startsWith(`${ns}:`) ? q : null;
}
