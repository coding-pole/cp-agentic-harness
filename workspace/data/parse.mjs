import { relative, resolve, sep } from "node:path";
import { AC_LINE, parseAcceptanceMapping, parseFrontmatter as frontmatter, parseTicket } from "../../harness/lib/markdown.mjs";
import { readProjectFile } from "../files.mjs";

export const relPath = (root, path) => relative(root, path).split(sep).join("/");
const read = (root, path, limit) => readProjectFile(root, relPath(root, resolve(root, path)), { limit });

export async function text(root, path, limit = 1024 * 1024) {
  const { buffer, truncated } = await read(root, path, limit);
  if (truncated) throw new Error(`file exceeds ${limit} byte read limit`);
  return buffer.toString("utf8");
}

export const json = async (root, path) => JSON.parse(await text(root, path, 512 * 1024));

export async function exists(root, path) {
  try {
    await read(root, path, 1);
    return true;
  } catch (error) {
    return error.code !== "ENOENT" && error.code !== "ENOTDIR" &&
      !/Symlink|Invalid project path|Expected a regular file/.test(error.message);
  }
}

export function parseFrontmatter(source) {
  const result = frontmatter(source);
  return { ...result, data: result.data ?? {} };
}

export const section = (source, heading) => parseTicket(source).sections[heading.toLowerCase()] ?? "";

export function parseAcceptance(source) {
  const criteria = [];
  for (const line of section(source, "Acceptance Criteria").split("\n")) {
    const match = line.match(AC_LINE);
    if (!match) continue;
    const criterion = line.slice(match[0].length).replace(/^\*\*\s*/, "").replace(/^\s*[:–—]\s*/, "").trim();
    criteria.push({ id: match[1], criterion });
  }
  return criteria;
}

export function parsePlanMapping(source) {
  return parseAcceptanceMapping(source).rows.filter(row => /^AC-\d+$/.test(row.ac)).map(row => ({
    id: row.ac, step: row.step, type: row.type, detail: row.detail,
    check: [row.type, row.detail].filter(Boolean).join(": "), expected: row.evidence,
  }));
}

export function parseDependencies(source) {
  const { dependencies } = parseFrontmatter(source).data;
  return Array.isArray(dependencies) ? dependencies.filter(dep => typeof dep?.ref === "string") : [];
}
