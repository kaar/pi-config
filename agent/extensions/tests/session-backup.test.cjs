const assert = require("node:assert/strict");
const { execFile } = require("node:child_process");
const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");
const { pathToFileURL } = require("node:url");
const { promisify } = require("node:util");

const exec = promisify(execFile);
const extension = pathToFileURL(join(__dirname, "../session-backup.ts")).href;
const worker = join(__dirname, "../session-backup/worker.cjs");

function stub(path, body) {
  writeFileSync(path, `#!/bin/sh\nset -eu\n${body}\n`, { mode: 0o700 });
}

function fixture(t, body, notebookBody) {
  const home = mkdtempSync(join(tmpdir(), "pi-backup-test-"));
  const repo = join(home, "Dev", "agent-sessions");
  const script = join(repo, "scripts", "copy-pi-sessions.sh");
  const notebookScript = join(repo, "scripts", "copy-project-notebooks.sh");
  const log = join(home, ".pi", "logs", "session-backup.log");
  mkdirSync(join(repo, "scripts"), { recursive: true });
  stub(script, body);
  if (notebookBody !== undefined) stub(notebookScript, notebookBody);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { home, repo, script, notebookScript, log };
}

function runWorker(timeout, steps, options = {}) {
  return exec(process.execPath, [worker, String(timeout), JSON.stringify(steps)], { timeout: 5000, ...options });
}

const sessionStep = (command) => ({ name: "Pi session backup", command, args: [] });
const notebookStep = (command, cwd = "/project") => ({ name: "Project notebook backup", command, args: ["--local-only", cwd] });
const readLog = (log) => existsSync(log) ? readFileSync(log, "utf8") : "";

function shutdown(home, reason = "quit", mode = "tui", saved = true, cwd = "/project") {
  return exec(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--input-type=module", "-e", `
    import register from ${JSON.stringify(extension)};
    let handler;
    register({ on(event, fn) {
      if (event === "session_shutdown") handler = fn;
    } });
    await handler({ reason: ${JSON.stringify(reason)} }, {
      mode: ${JSON.stringify(mode)},
      cwd: ${JSON.stringify(cwd)},
      sessionManager: { getSessionFile: () => ${saved ? '"session.jsonl"' : "undefined"} },
    });
    process.exit(0);
  `], { env: { ...process.env, HOME: home }, timeout: 5000 });
}

async function waitFor(check) {
  const deadline = Date.now() + 5000;
  while (!check()) {
    assert.ok(Date.now() < deadline, "Timed out waiting for the backup fixture");
    await delay(20);
  }
}

test("Pi exits before backup completes, and overlapping quits run in order", async (t) => {
  const { home, repo, log } = fixture(t, `
    test "$GIT_TERMINAL_PROMPT" = 0
    test "$GH_PROMPT_DISABLED" = 1
    mkdir active || { echo overlap; exit 1; }
    trap 'rmdir active' EXIT
    echo started
    while [ ! -f release ]; do
      [ -d "$PWD" ] || exit 1
      sleep 0.02
    done
    echo finished
  `);
  const output = () => readLog(log);

  assert.equal((await shutdown(home)).stderr, "");
  await waitFor(() => output().includes("started\n"));
  assert.equal((await shutdown(home)).stderr, "");
  assert.equal(output(), "started\n");

  writeFileSync(join(repo, "release"), "");
  await waitFor(() => output() === "started\nfinished\nstarted\nfinished\n");
  await waitFor(() => !existsSync(join(repo, "active")));
});

test("on quit, the notebook step gets the session cwd and runs before the session step", async (t) => {
  const { home, log } = fixture(t, "echo session", `
    test "$GIT_TERMINAL_PROMPT" = 0
    echo "notebook $*"
  `);
  assert.equal((await shutdown(home, "quit", "tui", true, "/work/my project")).stderr, "");
  await waitFor(() => readLog(log) === "notebook --local-only /work/my project\nsession\n");
});

test("a missing notebook script still runs the session script", async (t) => {
  const { home, log } = fixture(t, "echo session");
  assert.equal((await shutdown(home)).stderr, "");
  await waitFor(() => readLog(log) === "session\n");
});

test("reload, print mode, and temporary sessions do not start a backup", async (t) => {
  const { home, log } = fixture(t, "exit 1", "exit 1");
  await Promise.all([
    shutdown(home, "reload"),
    shutdown(home, "quit", "print"),
    shutdown(home, "quit", "tui", false),
  ]);
  assert.equal(existsSync(log), false);
});

test("the worker logs a failure from the script", async (t) => {
  const { script } = fixture(t, "echo 'test failure' >&2; exit 2");
  await assert.rejects(runWorker(30000, [sessionStep(script)]), {
    code: 1,
    stderr: /test failure\nPi session backup failed: exit code 2/,
  });
});

test("a failing notebook step is logged, and the session step still runs", async (t) => {
  const { script, notebookScript } = fixture(t, "echo session", "echo 'notebook failure' >&2; exit 3");
  await assert.rejects(runWorker(30000, [notebookStep(notebookScript), sessionStep(script)]), (error) => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, /notebook failure\nProject notebook backup failed: exit code 3/);
    assert.doesNotMatch(error.stderr, /Pi session backup/);
    assert.equal(error.stdout, "session\n");
    return true;
  });
});

test("the worker succeeds when every step succeeds", async (t) => {
  const { script, notebookScript } = fixture(t, "echo session", "echo notebook");
  const { stdout, stderr } = await runWorker(30000, [notebookStep(notebookScript), sessionStep(script)]);
  assert.equal(stdout, "notebook\nsession\n");
  assert.equal(stderr, "");
});

test("the worker times out the backup and its subprocesses", async (t) => {
  const { repo, script } = fixture(t, `
    trap 'touch cleaned-up; exit 0' TERM
    (trap '' TERM; sleep 3; touch survived) &
    wait
  `);
  await assert.rejects(runWorker(300, [sessionStep(script)], { cwd: repo }), {
    code: 1,
    stderr: /Pi session backup timed out/,
  });
  assert.equal(existsSync(join(repo, "cleaned-up")), true);
  assert.equal(existsSync(join(repo, "survived")), false);
});

test("a timeout during the notebook step stops it and does not start the session step", async (t) => {
  const { repo, script, notebookScript } = fixture(t, "touch session-ran", `
    trap 'touch cleaned-up; exit 0' TERM
    (trap '' TERM; sleep 3; touch survived) &
    wait
  `);
  await assert.rejects(runWorker(300, [notebookStep(notebookScript), sessionStep(script)], { cwd: repo }), (error) => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, /Project notebook backup timed out/);
    assert.doesNotMatch(error.stderr, /Pi session backup/);
    return true;
  });
  assert.equal(existsSync(join(repo, "cleaned-up")), true);
  assert.equal(existsSync(join(repo, "survived")), false);
  assert.equal(existsSync(join(repo, "session-ran")), false);
});
