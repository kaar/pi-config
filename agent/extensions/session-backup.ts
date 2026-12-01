import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const BACKUP_REPO_PATH = join(homedir(), "Dev", "agent-sessions");
const BACKUP_TIMEOUT_MS = 30_000;

export default function (pi: ExtensionAPI) {
  const script = join(BACKUP_REPO_PATH, "scripts", "copy-pi-sessions.sh");

  pi.on("session_shutdown", async (event, ctx) => {
    if (event.reason !== "quit" || ctx.mode !== "tui" || !ctx.sessionManager.getSessionFile()) return;
    if (!existsSync(script)) return;

    const result = await pi.exec(
      "env",
      ["GIT_TERMINAL_PROMPT=0", "GH_PROMPT_DISABLED=1", script],
      { cwd: BACKUP_REPO_PATH, timeout: BACKUP_TIMEOUT_MS },
    );

    if (result.code !== 0) {
      const detail = result.killed
        ? "The backup timed out."
        : result.stderr.trim().split("\n").at(-1) || `The backup exited with code ${result.code}.`;
      console.error(`Pi session backup failed: ${detail}`);
    }
  });
}
