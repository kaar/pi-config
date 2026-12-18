const { spawn } = require("node:child_process");

// Arguments: total timeout in milliseconds, then a JSON list of steps:
// [{ "name": "...", "command": "/path/to/script", "args": ["..."] }]
const [timeout, stepsJson] = process.argv.slice(2);
const steps = JSON.parse(stepsJson);
const deadline = Date.now() + Number(timeout);

function runStep(step, remaining) {
  return new Promise((resolve) => {
    // Give the script and its Git commands their own process group. The lock
    // stays held by lockf/flock until this worker exits.
    const child = spawn(step.command, step.args ?? [], { detached: true, stdio: "inherit" });
    let done = false;
    let timedOut = false;
    let forceKill;

    function signalGroup(signal) {
      if (!child.pid) return false;
      try {
        process.kill(-child.pid, signal);
        return true;
      } catch (error) {
        if (error.code !== "ESRCH") console.error(error);
        return false;
      }
    }

    function finish(result) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(result);
    }

    const timer = setTimeout(() => {
      timedOut = true;
      console.error(`${step.name} timed out. The backup job reached its ${Number(timeout) / 1000}-second limit.`);
      // Let Git clean up its locks before forcing the process group to stop.
      if (signalGroup("SIGTERM")) {
        forceKill = setTimeout(() => signalGroup("SIGKILL"), 1000);
      }
    }, remaining);

    child.once("error", (error) => {
      console.error(`Could not run ${step.name}: ${error.message}`);
      finish("failed");
    });
    child.once("close", (code, signal) => {
      if (timedOut) {
        if (!signalGroup(0)) clearTimeout(forceKill);
        finish("timeout");
      } else if (signal || (code !== null && code !== 0)) {
        console.error(`${step.name} failed: ${signal ?? `exit code ${code}`}.`);
        finish("failed");
      } else {
        finish("ok");
      }
    });
  });
}

(async () => {
  let failed = false;
  for (const step of steps) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      console.error(`${step.name} did not start. The backup job reached its ${Number(timeout) / 1000}-second limit.`);
      failed = true;
      break;
    }
    const result = await runStep(step, remaining);
    if (result !== "ok") failed = true;
    if (result === "timeout") break;
  }
  if (failed) process.exitCode = 1;
})();
