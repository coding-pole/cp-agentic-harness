// A minimal JSON Schema (draft-07 subset) validator for the harness schemas.
// Supported keywords: type, enum, const, required, properties, additionalProperties,
// items, minItems, minLength, pattern, minimum, $ref (local #/definitions/*), anyOf.
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SCHEMA_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "schemas");
const cache = new Map();

export function loadSchema(name) {
  if (!cache.has(name)) {
    cache.set(name, JSON.parse(readFileSync(join(SCHEMA_DIR, `${name}.schema.json`), "utf8")));
  }
  return cache.get(name);
}

export function listSchemas() {
  return readdirSync(SCHEMA_DIR).filter((f) => f.endsWith(".schema.json")).map((f) => f.replace(".schema.json", ""));
}

/** Validate `value` against schema `name`. Returns a list of "path: message" strings. */
export function validate(name, value) {
  const root = loadSchema(name);
  const errors = [];
  check(root, value, "$", root, errors);
  return errors;
}

function typeOf(v) {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (Number.isInteger(v)) return "integer";
  return typeof v;
}

function typeMatches(want, v) {
  const t = typeOf(v);
  if (want === "number") return t === "number" || t === "integer";
  return want === t;
}

function check(schema, v, path, root, errors) {
  if (schema === true || schema === undefined) return;
  if (schema.$ref) {
    const ref = schema.$ref.replace(/^#\/definitions\//, "");
    const target = root.definitions?.[ref];
    if (!target) {
      errors.push(`${path}: unresolved $ref ${schema.$ref}`);
      return;
    }
    return check(target, v, path, root, errors);
  }
  if (schema.anyOf) {
    const ok = schema.anyOf.some((s) => {
      const e = [];
      check(s, v, path, root, e);
      return e.length === 0;
    });
    if (!ok) errors.push(`${path}: does not match any allowed shape`);
    return;
  }
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => typeMatches(t, v))) {
      errors.push(`${path}: expected ${types.join(" or ")}, got ${typeOf(v)}`);
      return;
    }
  }
  if (schema.const !== undefined && v !== schema.const) errors.push(`${path}: must equal ${JSON.stringify(schema.const)}`);
  if (schema.enum && !schema.enum.includes(v)) errors.push(`${path}: must be one of ${schema.enum.map((x) => JSON.stringify(x)).join(", ")}`);
  if (typeof v === "string") {
    if (schema.minLength !== undefined && v.length < schema.minLength) errors.push(`${path}: must not be empty`);
    if (schema.pattern && !new RegExp(schema.pattern).test(v)) errors.push(`${path}: must match ${schema.pattern}`);
  }
  if (typeof v === "number" && schema.minimum !== undefined && v < schema.minimum) errors.push(`${path}: must be >= ${schema.minimum}`);
  if (Array.isArray(v)) {
    if (schema.minItems !== undefined && v.length < schema.minItems) errors.push(`${path}: needs at least ${schema.minItems} item(s)`);
    if (schema.items) v.forEach((item, i) => check(schema.items, item, `${path}[${i}]`, root, errors));
  }
  if (typeOf(v) === "object") {
    for (const req of schema.required || []) {
      if (!(req in v)) errors.push(`${path}: missing required field "${req}"`);
    }
    const props = schema.properties || {};
    for (const [k, val] of Object.entries(v)) {
      if (props[k]) check(props[k], val, `${path}.${k}`, root, errors);
      else if (schema.additionalProperties === false) errors.push(`${path}: unexpected field "${k}"`);
      else if (typeof schema.additionalProperties === "object") check(schema.additionalProperties, val, `${path}.${k}`, root, errors);
    }
  }
}
