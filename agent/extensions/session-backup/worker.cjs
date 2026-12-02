const { spawn } = require("node:child_process");

const [script, timeout] = process.argv.slice(2);
// Give the script and its Git commands their own process group. The lock
// stays held by lockf/flock until this worker exits.
const backup = spawn(script, [], { detached: true, stdio: "inherit" });

function signalGroup(signal) {
  if (!backup.pid) return false;
  try {
    process.kill(-backup.pid, signal);
    return true;
  } catch (error) {
    if (error.code !== "ESRCH") console.error(error);
    return false;
  }
}

let timedOut = false;
let forceKill;
const timer = setTimeout(() => {
  timedOut = true;
  console.error(`Pi session backup timed out after ${Number(timeout) / 1000} seconds.`);
  // Let Git clean up its locks before forcing the process group to stop.
  if (signalGroup("SIGTERM")) {
    forceKill = setTimeout(() => signalGroup("SIGKILL"), 1000);
  }
}, Number(timeout));

backup.once("error", (error) => {
  console.error(`Could not run Pi session backup: ${error.message}`);
  process.exitCode = 1;
});
backup.once("close", (code, signal) => {
  clearTimeout(timer);
  if (timedOut) {
    if (!signalGroup(0)) clearTimeout(forceKill);
    process.exitCode = 1;
  } else if (signal || (code !== null && code !== 0)) {
    console.error(`Pi session backup failed: ${signal ?? `exit code ${code}`}.`);
    process.exitCode = 1;
  }
});
