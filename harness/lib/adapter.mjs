// External-action adapter: push, PR create/update/ready, PR lookup, CI query, fetch.
// The runner never calls `git push` or `gh` anywhere else, so tests can swap in the fake.
//
//   CP_ADAPTER=github (default)  real remote through `git push` and the `gh` CLI
//   CP_ADAPTER=fake               JSON state file at CP_FAKE_STATE; never touches a network
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { CpError, atomicWriteJson, crashPoint } from "./util.mjs";

export function getAdapter() {
  const kind = process.env.CP_ADAPTER || "github";
  if (kind === "fake") return new FakeAdapter(process.env.CP_FAKE_STATE);
  if (kind === "github") return new GithubAdapter();
  throw new CpError("error", "adapter", `unknown CP_ADAPTER "${kind}"`);
}

function run(cmd, args, cwd) {
  try {
    return execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch (e) {
    const msg = (e.stderr || e.message).toString().trim();
    // Network and auth failures make the run wait (§5 I7), not fail.
    throw new CpError("wait", "external-unavailable", `${cmd} ${args[0]} failed: ${msg}`);
  }
}

export class GithubAdapter {
  name = "github";

  push({ cwd, remote, branch, sha, replace, keep }) {
    // `replace` is the remote head a recorded `cp retire` allows the push to overwrite; the lease refuses any other remote head.
    if (replace) run("git", ["push", `--force-with-lease=refs/heads/${branch}:${replace}`, remote, `${sha}:refs/heads/${branch}`], cwd);
    else run("git", ["push", remote, `${sha}:refs/heads/${branch}`], cwd);
  }

  remoteBranchHead({ cwd, remote, branch }) {
    const out = run("git", ["ls-remote", "--heads", remote, `refs/heads/${branch}`], cwd);
    return out ? out.split(/\s+/)[0] : null;
  }

  fetch({ cwd, remote, branch }) {
    run("git", ["fetch", "-q", remote, `refs/heads/${branch}:refs/remotes/${remote}/${branch}`], cwd);
    return `refs/remotes/${remote}/${branch}`;
  }

  listPrs({ repo, head, base }) {
    const out = run("gh", ["pr", "list", "--repo", repo, "--head", head, "--base", base, "--state", "all",
      "--json", "number,state,body,headRefOid,isDraft,baseRefName,url,headRefName"]);
    return JSON.parse(out || "[]").map((p) => ({ ...p, state: p.state.toLowerCase() }));
  }

  createPr({ repo, head, base, title, body, draft }) {
    const args = ["pr", "create", "--repo", repo, "--head", head, "--base", base, "--title", title, "--body", body];
    if (draft) args.push("--draft");
    const url = run("gh", args);
    const m = url.match(/\/pull\/(\d+)/);
    if (!m) throw new CpError("wait", "external-unavailable", `gh pr create returned no PR URL: ${url}`);
    return { number: Number(m[1]), url };
  }

  updatePr({ repo, number, title, body }) {
    run("gh", ["pr", "edit", String(number), "--repo", repo, "--title", title, "--body", body]);
  }

  markReady({ repo, number }) {
    run("gh", ["pr", "ready", String(number), "--repo", repo]);
  }

  /** Withdraw readiness (D-10): a ready PR becomes a draft again. */
  markDraft({ repo, number }) {
    run("gh", ["pr", "ready", String(number), "--repo", repo, "--undo"]);
  }

  viewPr({ repo, number }) {
    const p = JSON.parse(run("gh", ["pr", "view", String(number), "--repo", repo, "--json", "number,state,headRefOid,mergeCommit,isDraft,url"]));
    return { number: p.number, state: p.state.toLowerCase(), headRefOid: p.headRefOid, isDraft: p.isDraft, url: p.url };
  }

  /** Check runs for one commit: [{ name, status, conclusion, runId, headSha }]. */
  checks({ repo, sha }) {
    const out = run("gh", ["api", `repos/${repo}/commits/${sha}/check-runs?per_page=100`]);
    return (JSON.parse(out).check_runs || []).map((c) => ({
      name: c.name, status: c.status, conclusion: c.conclusion, runId: c.id, headSha: c.head_sha,
    }));
  }
}

/**
 * Fake adapter for tests. State file shape:
 * { branches: { "<branch>": sha }, prs: [{ number, state, body, headRefName, baseRefName, headRefOid, isDraft, url, title }],
 *   checks: [{ name, status, conclusion, runId, headSha }], calls: [...], fail: { "<op>": "message" } }
 */
export class FakeAdapter {
  name = "fake";

  constructor(path) {
    if (!path) throw new CpError("error", "adapter", "CP_FAKE_STATE must point to a JSON file for the fake adapter");
    this.path = path;
  }

  load() {
    const s = existsSync(this.path) ? JSON.parse(readFileSync(this.path, "utf8")) : {};
    return { branches: {}, prs: [], checks: [], calls: [], fail: {}, ...s };
  }

  save(s) {
    atomicWriteJson(this.path, s);
  }

  op(name, args, fn) {
    const s = this.load();
    s.calls.push({ op: name, args });
    if (s.fail[name]) {
      this.save(s);
      throw new CpError("wait", "external-unavailable", `fake ${name} failed: ${s.fail[name]}`);
    }
    const r = fn(s);
    this.save(s);
    crashPoint(`fake-after-${name}`);
    return r;
  }

  push({ remote, branch, sha, replace, keep }) {
    return this.op("push", { remote, branch, sha, ...(replace ? { replace } : {}), ...(keep ? { keep } : {}) }, (s) => {
      // `keep`: a plain push that must not overwrite (the host rejects a non-fast-forward of a branch it already has at another sha).
      if (keep && s.branches[branch] && s.branches[branch] !== sha) throw new CpError("wait", "external-unavailable", `fake push rejected: ${branch} already exists at another sha`);
      if (replace && s.branches[branch] !== replace) throw new CpError("wait", "external-unavailable", `fake push rejected: ${branch} is not at the leased head ${replace}`);
      s.branches[branch] = sha;
    });
  }

  remoteBranchHead({ branch }) {
    return this.op("remoteBranchHead", { branch }, (s) => s.branches[branch] || null);
  }

  fetch({ remote, branch }) {
    // A test may set `fetchRef` (a ref of the fixture repository that stands for the merged base branch); the default stays "could not fetch".
    return this.op("fetch", { remote, branch }, (s) => s.fetchRef || null);
  }

  listPrs({ repo, head, base }) {
    return this.op("listPrs", { repo, head, base }, (s) => s.prs.filter((p) => p.headRefName === head && p.baseRefName === base));
  }

  createPr({ repo, head, base, title, body, draft }) {
    return this.op("createPr", { repo, head, base, title, draft }, (s) => {
      const number = (s.prs.reduce((m, p) => Math.max(m, p.number), 0) || 0) + 1;
      const url = `https://example.invalid/${repo}/pull/${number}`;
      s.prs.push({ number, state: "open", body, title, headRefName: head, baseRefName: base, headRefOid: s.branches[head] || null, isDraft: !!draft, url });
      return { number, url };
    });
  }

  updatePr({ repo, number, title, body }) {
    return this.op("updatePr", { repo, number, title }, (s) => {
      const p = s.prs.find((x) => x.number === number);
      if (!p) throw new CpError("error", "adapter", `fake PR #${number} not found`);
      Object.assign(p, { title, body, headRefOid: s.branches[p.headRefName] || p.headRefOid });
    });
  }

  markReady({ repo, number }) {
    return this.op("markReady", { repo, number }, (s) => {
      const p = s.prs.find((x) => x.number === number);
      p.isDraft = false;
    });
  }

  markDraft({ repo, number }) {
    return this.op("markDraft", { repo, number }, (s) => {
      const p = s.prs.find((x) => x.number === number);
      p.isDraft = true;
    });
  }

  viewPr({ repo, number }) {
    return this.op("viewPr", { repo, number }, (s) => {
      const p = s.prs.find((x) => x.number === number);
      return p ? { ...p, headRefOid: s.branches[p.headRefName] || p.headRefOid } : null;
    });
  }

  checks({ repo, sha }) {
    // Return every recorded check: the runner must filter out other heads itself (AS-12).
    return this.op("checks", { repo, sha }, (s) => s.checks);
  }
}
