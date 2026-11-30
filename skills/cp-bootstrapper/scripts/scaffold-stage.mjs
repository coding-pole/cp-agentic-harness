import * as fs from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";

const protectedName = /^(context|\.cp|\.git)$/i;
const disposable = /(^|\/)(node_modules|\.venv|venv|__pycache__|target|vendor\/bundle)(\/|$)/;
const canonical = (path) => path.normalize("NFC").toLowerCase();
const below = (base, path) => path.startsWith(base + sep);

export function stagedPath(base, path) {
  if (typeof path !== "string" || isAbsolute(path) || path.split(/[\\/]/).includes("..")) {
    throw new Error(`Unsafe staging path: ${path}`);
  }
  const target = resolve(base, path);
  if (target !== base && !below(base, target)) throw new Error(`Path escapes staging: ${path}`);
  return target;
}

function stat(path) {
  return fs.lstatSync(path, { throwIfNoEntry: false });
}

function directory(path) {
  const info = stat(path);
  return info?.isDirectory() && fs.realpathSync(path) === path;
}

export function stageRecipe({ root, scaffold, appName, custom, timeoutSec, onStage }) {
  const temp = fs.realpathSync(tmpdir());
  if (temp === root || below(root, temp)) throw new Error("Temporary directory is inside the checkout");
  const stage = fs.mkdtempSync(join(temp, "cp-scaffold-"));
  onStage(stage);
  const expand = (value) => value.replaceAll("{appName}", appName);
  const project = stagedPath(stage, expand(scaffold.expected_output.root));
  const parameters = (value) => expand(value).replaceAll("{projectDir}", project);
  const markers = [];
  const result = { exitCode: 0, timedOut: false, stdout: "", stderr: "", ms: 0, markers, project };
  const steps = custom ? [{ executable: "sh", argv: ["-c", custom], cwd: "." }] : scaffold.recipe.steps;
  if (scaffold.strategy === "staged-cwd") fs.mkdirSync(project);
  for (const step of steps) {
    const cwd = stagedPath(stage, parameters(step.cwd));
    if (!directory(cwd)) throw new Error(`Unsafe process cwd: ${cwd}`);
    const start = Date.now();
    const proc = spawnSync(step.executable, step.argv.map(parameters), {
      cwd, encoding: "utf8", timeout: timeoutSec * 1000,
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, CI: "1", CP_AGENT_SESSION: "" },
    });
    result.exitCode = proc.status;
    result.timedOut = proc.error?.code === "ETIMEDOUT";
    result.stdout += proc.stdout ?? "";
    result.stderr += proc.stderr ?? proc.error?.message ?? "";
    result.ms += Date.now() - start;
    if (proc.status !== 0) return result;
  }
  try {
    if (!directory(project)) throw new Error("The declared project directory was not generated");
    for (const marker of scaffold.expected_output.required) {
      const path = stagedPath(project, expand(marker.path));
      const info = stat(path);
      const correctType = marker.type === "directory" ? info?.isDirectory() : info?.isFile();
      const contained = correctType && fs.realpathSync(path) === path && below(project, path);
      let matched = Boolean(contained);
      if (matched && marker.json) {
        const value = JSON.parse(fs.readFileSync(path, "utf8"));
        matched = value?.name === expand(marker.json.name) &&
          typeof value?.scripts?.[marker.json.script] === "string" &&
          Boolean(value.scripts[marker.json.script].trim());
      }
      markers.push({ path: marker.path, matched });
      if (!matched) throw new Error(`Missing or invalid output marker: ${marker.path}`);
    }
  } catch (error) {
    result.error = error.message;
  }
  return result;
}

export function integrateStage(project, root, required) {
  const moved = [], siblings = [], dropped = [];
  const edits = new Map();
  const stagedNames = new Set();
  const directories = new Set();
  const pendingLinks = [];
  const checkParent = (dir) => {
    if (dir === root || directories.has(dir)) return;
    checkParent(dirname(dir));
    const info = stat(dir);
    if (info && !directory(dir)) throw new Error(`Invalid destination directory: ${dir}`);
    directories.add(dir);
  };
  function visit(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const source = join(dir, entry.name);
      const rel = relative(project, source);
      if (protectedName.test(rel.split(sep)[0]) || entry.name.toLowerCase() === ".git" || disposable.test(rel)) {
        dropped.push(rel);
        continue;
      }
      const key = canonical(rel);
      if (stagedNames.has(key)) throw new Error(`Ambiguous staged path: ${rel}`);
      stagedNames.add(key);
      if (entry.isDirectory()) {
        visit(source);
        continue;
      }
      if (!entry.isFile() && !entry.isSymbolicLink()) throw new Error(`Unsupported staged file: ${rel}`);
      let dest = stagedPath(root, rel);
      checkParent(dirname(dest));
      const existing = stat(dest);
      if (existing && !existing.isFile()) throw new Error(`Unsafe destination: ${rel}`);
      let contents;
      let original;
      if (existing && rel === ".gitignore" && entry.isFile()) {
        original = fs.readFileSync(dest);
        const lines = original.toString().split("\n");
        const unique = new Set(lines);
        const add = fs.readFileSync(source, "utf8").split("\n").filter((line) => {
          if (!line.trim() || unique.has(line)) return false;
          unique.add(line);
          return true;
        });
        if (add.length) contents = Buffer.from(original.toString() + (original.length && !original.toString().endsWith("\n") ? "\n" : "") + add.join("\n") + "\n");
        moved.push(rel);
        if (!contents) continue;
      } else if (existing) {
        if (required.some((marker) => canonical(marker) === key || key.startsWith(canonical(marker) + sep))) {
          throw new Error(`Required scaffold input conflicts with checkout: ${rel}`);
        }
        dest += ".scaffold";
        if (stat(dest)) throw new Error(`Conflict sibling already exists: ${rel}.scaffold`);
        siblings.push(`${rel}.scaffold`);
      } else {
        moved.push(rel);
      }
      const destKey = canonical(dest);
      if (edits.has(destKey)) throw new Error(`Ambiguous scaffold destination: ${dest}`);
      if (entry.isSymbolicLink()) {
        const link = fs.readlinkSync(source);
        const resolved = fs.realpathSync(source);
        if (isAbsolute(link) || !below(project, resolved) || !below(project, resolve(dirname(source), link))) {
          throw new Error(`Scaffold link escapes staging: ${rel}`);
        }
        pendingLinks.push({ dest, link, resolved, source });
      }
      edits.set(destKey, { dest, source, contents, original });
    }
  }
  visit(project);
  for (const { dest, link, resolved, source } of pendingLinks) {
    const target = resolve(dirname(dest), link);
    const edit = edits.get(canonical(target));
    if (!below(root, target) || edit?.source !== resolved || resolved !== resolve(dirname(source), link)) {
      throw new Error(`Scaffold link target will not be integrated at its expected path: ${basename(dest)}`);
    }
    edits.get(canonical(dest)).link = link;
  }
  const createdDirs = [], applied = [];
  try {
    for (const dir of directories) {
      if (stat(dir)) continue;
      fs.mkdirSync(dir);
      createdDirs.push(dir);
    }
    for (const edit of edits.values()) {
      if (edit.original) {
        applied.push(edit);
        fs.writeFileSync(edit.dest, edit.contents);
      } else if (edit.link) {
        fs.symlinkSync(edit.link, edit.dest);
        applied.push(edit);
      } else {
        fs.copyFileSync(edit.source, edit.dest, fs.constants.COPYFILE_EXCL);
        applied.push(edit);
      }
    }
  } catch (error) {
    for (const edit of applied.reverse()) {
      if (edit.original) fs.writeFileSync(edit.dest, edit.original);
      else fs.unlinkSync(edit.dest);
    }
    for (const dir of createdDirs.reverse()) fs.rmdirSync(dir);
    throw error;
  }
  return { moved, siblings, dropped };
}
