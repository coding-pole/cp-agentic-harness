// cp ui — serve the read-only local workspace UI. Long-running: the caller must not exit after it returns.
import { spawn } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { usage } from "../util.mjs";
import { primaryCheckoutOf } from "../state.mjs";
import { toplevel } from "../git.mjs";
import { startServer } from "../../ui/server.mjs";
import { worktreeId } from "../../ui/adapters/index.mjs";

function parsePort(value) {
  if (value === undefined) return 4317;
  if (typeof value !== "string" || !/^\d+$/.test(value) || Number(value) > 65535) throw usage("--port takes an integer 0-65535");
  return Number(value);
}

function openBrowser(url) {
  const [cmd, args] = process.platform === "darwin" ? ["open", [url]]
    : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
  try {
    const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
    child.on("error", () => process.stderr.write(`Could not open a browser; open ${url} yourself.\n`));
    child.unref();
  } catch {
    process.stderr.write(`Could not open a browser; open ${url} yourself.\n`);
  }
}

/** Starts the server and returns once it is listening; the open server keeps the process alive. */
export async function cmdUi(opts) {
  const port = parsePort(opts.port);
  let root, initialWorktreeId = null, sampleDir = null;
  if (opts.sample) {
    const { createFixture } = await import("../../ui/sample/fixture.mjs");
    sampleDir = realpathSync(mkdtempSync(join(tmpdir(), "cp-ui-sample-")));
    try {
      root = (await createFixture(sampleDir)).root;
    } catch (e) { rmSync(sampleDir, { recursive: true, force: true }); throw e; }
  } else {
    root = primaryCheckoutOf();
    const top = realpathSync(toplevel(process.cwd()));
    if (top !== root) initialWorktreeId = worktreeId(top);
  }
  const cleanup = () => { if (sampleDir) rmSync(sampleDir, { recursive: true, force: true }); };
  let server;
  try {
    try {
      server = await startServer({ root, port, initialWorktreeId });
    } catch (e) {
      if (e.code !== "EADDRINUSE" || port === 0) throw e;
      server = await startServer({ root, port: 0, initialWorktreeId });
      process.stderr.write(`Port ${port} is in use; using ${new URL(server.url).port}.\n`);
    }
  } catch (e) { cleanup(); throw e; }
  if (sampleDir) process.stderr.write(`Sample project in ${sampleDir} (removed on exit).\n`);
  process.stdout.write(`Harness UI for ${basename(root)}: ${server.url} (Ctrl+C to stop)\n`);
  if (opts.open) openBrowser(server.url);
  let stopping = false;
  const stop = async () => {
    if (stopping) process.exit(0);
    stopping = true;
    try { await server.close(); } finally { cleanup(); }
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
