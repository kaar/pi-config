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

function fixture(t, body) {
  const home = mkdtempSync(join(tmpdir(), "pi-backup-test-"));
  const repo = join(home, "Dev", "agent-sessions");
  const script = join(repo, "scripts", "copy-pi-sessions.sh");
  const log = join(home, ".pi", "logs", "session-backup.log");
  mkdirSync(join(repo, "scripts"), { recursive: true });
  writeFileSync(script, `#!/bin/sh\nset -eu\n${body}\n`, { mode: 0o700 });
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { home, repo, script, log };
}

function shutdown(home, reason = "quit", mode = "tui", saved = true) {
  return exec(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--input-type=module", "-e", `
    import register from ${JSON.stringify(extension)};
    let handler;
    register({ on(event, fn) {
      if (event === "session_shutdown") handler = fn;
    } });
    await handler({ reason: ${JSON.stringify(reason)} }, {
      mode: ${JSON.stringify(mode)},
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
  const output = () => existsSync(log) ? readFileSync(log, "utf8") : "";

  assert.equal((await shutdown(home)).stderr, "");
  await waitFor(() => output().includes("started\n"));
  assert.equal((await shutdown(home)).stderr, "");
  assert.equal(output(), "started\n");

  writeFileSync(join(repo, "release"), "");
  await waitFor(() => output() === "started\nfinished\nstarted\nfinished\n");
  await waitFor(() => !existsSync(join(repo, "active")));
});

test("reload, print mode, and temporary sessions do not start a backup", async (t) => {
  const { home, log } = fixture(t, "exit 1");
  await Promise.all([
    shutdown(home, "reload"),
    shutdown(home, "quit", "print"),
    shutdown(home, "quit", "tui", false),
  ]);
  assert.equal(existsSync(log), false);
});

test("the worker logs a failure from the script", async (t) => {
  const { script } = fixture(t, "echo 'test failure' >&2; exit 2");
  await assert.rejects(exec(process.execPath, [worker, script, "30000"]), {
    code: 1,
    stderr: /test failure\nPi session backup failed: exit code 2/,
  });
});

test("the worker times out the backup and its subprocesses", async (t) => {
  const { repo, script } = fixture(t, `
    trap 'touch cleaned-up; exit 0' TERM
    (trap '' TERM; sleep 3; touch survived) &
    wait
  `);
  await assert.rejects(exec(process.execPath, [worker, script, "300"], { cwd: repo, timeout: 5000 }), {
    code: 1,
    stderr: /Pi session backup timed out/,
  });
  assert.equal(existsSync(join(repo, "cleaned-up")), true);
  assert.equal(existsSync(join(repo, "survived")), false);
});
