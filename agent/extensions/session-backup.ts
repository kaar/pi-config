import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const BACKUP_REPO_PATH = join(homedir(), "Dev", "agent-sessions");
const LOG_DIR = join(homedir(), ".pi", "logs");
const BACKUP_TIMEOUT_MS = 30_000;
const LOCK_WAIT_SECONDS = "35";

export default function (pi: ExtensionAPI) {
  const script = join(BACKUP_REPO_PATH, "scripts", "copy-pi-sessions.sh");
  const notebookScript = join(BACKUP_REPO_PATH, "scripts", "copy-project-notebooks.sh");

  pi.on("session_shutdown", async (event, ctx) => {
    if (event.reason !== "quit" || ctx.mode !== "tui" || !ctx.sessionManager.getSessionFile()) return;
    if (!existsSync(script)) return;

    // Commit the project notebook locally first so the session backup pushes both.
    const steps = [];
    if (existsSync(notebookScript)) {
      steps.push({ name: "Project notebook backup", command: notebookScript, args: ["--local-only", ctx.cwd] });
    }
    steps.push({ name: "Pi session backup", command: script, args: [] });

    const worker = fileURLToPath(new URL("./session-backup/worker.cjs", import.meta.url));
    const lockFile = join(LOG_DIR, "session-backup.lock");
    const [command, ...lockArgs] = process.platform === "darwin"
      ? ["/usr/bin/lockf", "-k", "-t", LOCK_WAIT_SECONDS, lockFile]
      : ["flock", "-w", LOCK_WAIT_SECONDS, lockFile];

    try {
      mkdirSync(LOG_DIR, { recursive: true, mode: 0o700 });
      const log = openSync(join(LOG_DIR, "session-backup.log"), "a", 0o600);
      try {
        const job = spawn(command, [...lockArgs, process.execPath, worker, String(BACKUP_TIMEOUT_MS), JSON.stringify(steps)], {
          cwd: BACKUP_REPO_PATH,
          detached: true,
          env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1" },
          stdio: ["ignore", log, log],
        });
        // Wait only for launch so Pi can report spawn errors before it exits.
        await once(job, "spawn");
        job.unref();
      } finally {
        closeSync(log);
      }
    } catch (error) {
      console.error(`Could not start Pi session backup: ${error}`);
    }
  });
}
