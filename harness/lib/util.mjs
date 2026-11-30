// Shared helpers: errors, hashing, atomic writes, globs, fault injection.
// No dependencies beyond Node's standard library.
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync,
  renameSync, writeSync, appendFileSync, readdirSync, statSync, copyFileSync, rmSync,
} from "node:fs";
import { dirname, join, relative, sep } from "node:path";

/** Guard result kinds from Shared Contracts §5, plus usage/error for the CLI. */
export const EXIT = { pass: 0, error: 1, usage: 2, wait: 10, return: 11, block: 12, reject: 13 };

export class CpError extends Error {
  /**
   * @param {"reject"|"block"|"wait"|"return"|"usage"|"error"} result
   * @param {string} code short machine code
   * @param {string} message human sentence
   * @param {object} [extra] reasons[], next, evidence[]
   */
  constructor(result, code, message, extra = {}) {
    super(message);
    this.result = result;
    this.code = code;
    this.extra = extra;
  }
}

export const reject = (code, msg, extra) => new CpError("reject", code, msg, extra);
export const usage = (msg) => new CpError("usage", "usage", msg);

export function nowIso() {
  return process.env.CP_NOW || new Date().toISOString();
}

export function today() {
  return nowIso().slice(0, 10);
}

/** LF-normalize text; binary buffers (containing NUL) are hashed raw. */
export function normalizeBytes(buf) {
  if (typeof buf === "string") buf = Buffer.from(buf, "utf8");
  if (buf.includes(0)) return buf;
  const s = buf.toString("utf8");
  if (!s.includes("\r")) return buf;
  return Buffer.from(s.replace(/\r\n?/g, "\n"), "utf8");
}

export function sha256Hex(data) {
  return createHash("sha256").update(data).digest("hex");
}

/** Revision hash of bytes per §3: `sha256:<hex>` over LF-normalized content. */
export function revisionHash(bufOrString) {
  return "sha256:" + sha256Hex(normalizeBytes(bufOrString));
}

export function fileHash(absPath) {
  return revisionHash(readFileSync(absPath));
}

export function readText(p) {
  return readFileSync(p, "utf8").replace(/\r\n?/g, "\n");
}

export function readJson(p) {
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch (e) {
    throw new CpError("error", "json-parse", `cannot parse JSON ${p}: ${e.message}`);
  }
}

export function readJsonOr(p, fallback) {
  return existsSync(p) ? readJson(p) : fallback;
}

export function mkdirp(p) {
  mkdirSync(p, { recursive: true });
}

/** Write a temp file, fsync it, and rename it over the target (§3, §8). */
export function atomicWrite(path, content) {
  mkdirp(dirname(path));
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  const fd = openSync(tmp, "w");
  try {
    writeSync(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

export function atomicWriteJson(path, obj) {
  atomicWrite(path, JSON.stringify(obj, null, 2) + "\n");
}

export function appendLine(path, line) {
  mkdirp(dirname(path));
  appendFileSync(path, line + "\n");
}

/** Recursive file list relative to root, POSIX separators. */
export function listFiles(root, base = root) {
  if (!existsSync(root)) return [];
  const out = [];
  for (const name of readdirSync(root)) {
    const abs = join(root, name);
    const st = statSync(abs);
    if (st.isDirectory()) out.push(...listFiles(abs, base));
    else out.push(relative(base, abs).split(sep).join("/"));
  }
  return out.sort();
}

export function copyFile(src, dst) {
  mkdirp(dirname(dst));
  copyFileSync(src, dst);
}

export function removePath(p) {
  rmSync(p, { recursive: true, force: true });
}

/** Glob → RegExp. `**` crosses directories, `*` and `?` stay within one segment. */
export function globToRegExp(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") {
          i++;
          re += "(?:.*/)?";
        } else {
          re += ".*";
        }
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp("^" + re + "$");
}

export function matchesAny(path, globs = []) {
  return globs.some((g) => globToRegExp(g).test(path));
}

/** Test-only fault injection: exit hard at a named point to simulate a crash. */
export function crashPoint(name) {
  if (process.env.CP_CRASH_AT === name) {
    process.stderr.write(`cp: simulated crash at ${name}\n`);
    process.exit(99);
  }
}

export const sha7 = (sha) => (sha || "").slice(0, 7);

export const KEBAB = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
