import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getAgentDir, parseSkillBlock } from "@earendil-works/pi-coding-agent";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

type Kind = "explicit" | "model";

/** One skill used in one user prompt. `prompt` is the user message entry ID plus its timestamp. */
export type Use = { skill: string; kind: Kind; prompt: string; time: number };

export type Row = { skill: string; total: number; explicit: number; model: number; lastUsed: number };

const HELP = [
	"/skill-usage [days]: skill uses from Pi session history",
	"Days: a positive whole number (default: 90).",
].join("\n");
const DEFAULT_DAYS = 90;
const DAY_MS = 86_400_000;

/** Returns the skill name for a read of `<dir>/<name>/SKILL.md`, or undefined for any other path. */
function skillFromPath(path: unknown): string | undefined {
	if (typeof path !== "string" || !path.endsWith("/SKILL.md")) return undefined;
	const parts = path.split("/");
	const name = parts[parts.length - 2];
	return name && name !== "." && name !== ".." ? name : undefined;
}

function userText(content: unknown): string | undefined {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return undefined;
	const block = content.find((item) => item?.type === "text");
	return typeof block?.text === "string" ? block.text : undefined;
}

/**
 * Extracts skill uses from one session file. Entries are grouped by file order: a user message
 * starts a prompt, and all following entries up to the next user message belong to it.
 */
export function sessionUses(text: string): Use[] {
	const uses: Use[] = [];
	let prompt: { key: string; time: number; skills: Map<string, Kind> } | undefined;
	const add = (skill: string | undefined, kind: Kind) => {
		if (!prompt || !skill) return;
		if (prompt.skills.get(skill) !== "explicit") prompt.skills.set(skill, kind);
	};
	const flush = () => {
		if (!prompt) return;
		for (const [skill, kind] of prompt.skills) uses.push({ skill, kind, prompt: prompt.key, time: prompt.time });
	};

	for (const line of text.split("\n")) {
		// Only user messages and lines that mention SKILL.md matter. The parsed entry is still checked.
		if (!line.includes('"role":"user"') && !line.includes("SKILL.md")) continue;
		let entry: any;
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}
		const message = entry?.type === "message" ? entry.message : undefined;
		if (!message || typeof message !== "object") continue;

		if (message.role === "user") {
			flush();
			const time = Date.parse(entry.timestamp);
			prompt = typeof entry.id === "string" && Number.isFinite(time)
				? { key: `${entry.id}\u0000${entry.timestamp}`, time, skills: new Map() }
				: undefined;
			const body = userText(message.content);
			const block = body === undefined ? null : parseSkillBlock(body);
			if (block) add(block.name, "explicit");
			continue;
		}

		if (message.role === "assistant" && Array.isArray(message.content)) {
			for (const block of message.content) {
				if (block?.type === "toolCall" && block.name === "read") add(skillFromPath(block.arguments?.path), "model");
			}
		}
		const nested = message.nestedCalls?.calls;
		if (Array.isArray(nested)) {
			for (const call of nested) {
				if (call?.name === "read") add(skillFromPath(call.arguments?.path), "model");
			}
		}
	}
	flush();
	return uses;
}

/** Deduplicates uses across files (forks copy prompts), applies the window, and builds sorted rows. */
export function summarize(uses: Iterable<Use>, start: number): Row[] {
	const unique = new Map<string, Use>();
	for (const use of uses) {
		if (use.time < start) continue;
		const key = `${use.prompt}\u0000${use.skill}`;
		const existing = unique.get(key);
		if (!existing || (existing.kind === "model" && use.kind === "explicit")) unique.set(key, use);
	}
	const rows = new Map<string, Row>();
	for (const use of unique.values()) {
		const row = rows.get(use.skill) ?? { skill: use.skill, total: 0, explicit: 0, model: 0, lastUsed: 0 };
		row.total++;
		row[use.kind]++;
		row.lastUsed = Math.max(row.lastUsed, use.time);
		rows.set(use.skill, row);
	}
	return [...rows.values()].sort((a, b) => b.total - a.total || (a.skill < b.skill ? -1 : a.skill > b.skill ? 1 : 0));
}

async function sessionFiles(dir: string): Promise<string[]> {
	let entries;
	try {
		entries = await readdir(dir, { withFileTypes: true });
	} catch {
		return [];
	}
	const files: string[] = [];
	for (const entry of entries) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) files.push(...await sessionFiles(path));
		else if (entry.isFile() && entry.name.endsWith(".jsonl")) files.push(path);
	}
	return files;
}

/** Scans session files modified at or after `start`. Unreadable files are skipped. */
export async function scan(dir: string, start: number): Promise<{ files: number; rows: Row[] }> {
	const uses: Use[] = [];
	let files = 0;
	for (const path of await sessionFiles(dir)) {
		try {
			if ((await stat(path)).mtimeMs < start) continue;
			const text = await readFile(path, "utf8");
			files++;
			uses.push(...sessionUses(text));
		} catch {
			continue;
		}
	}
	return { files, rows: summarize(uses, start) };
}

function localDate(time: number): string {
	const date = new Date(time);
	const pad = (value: number) => String(value).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function report(days: number, files: number, rows: Row[], loaded: string[]): string {
	const lines = [`Skill usage (last ${days} days, ${files} session files):`];
	if (rows.length) {
		const cells = [
			["Skill", "Total", "Explicit", "Model", "Last used"],
			...rows.map((row) => [row.skill, String(row.total), String(row.explicit), String(row.model), localDate(row.lastUsed)]),
		];
		const widths = cells[0].map((_, column) => Math.max(...cells.map((row) => row[column].length)));
		for (const row of cells) {
			lines.push(`    ${row.map((cell, column) => column === 0 || column === 4
				? cell.padEnd(widths[column]) : cell.padStart(widths[column])).join("  ").trimEnd()}`);
		}
	} else {
		lines.push("    No skill uses in this period.");
	}
	const used = new Set(rows.map((row) => row.skill));
	const never = [...new Set(loaded)].filter((skill) => !used.has(skill)).sort();
	lines.push("", `Never used (skills loaded in this session): ${never.length ? never.join(", ") : "none"}`);
	return lines.join("\n");
}

export default function (pi: ExtensionAPI) {
	pi.registerCommand("skill-usage", {
		description: "Show how often each skill was used, from Pi session history",
		handler: async (args, ctx) => {
			const arg = args.trim();
			const days = arg === "" ? DEFAULT_DAYS : Number(arg);
			if (arg !== "" && !/^\d+$/.test(arg) || !Number.isSafeInteger(days) || days < 1) {
				ctx.ui.notify(HELP, "error");
				return;
			}
			try {
				const loaded = pi.getCommands()
					.filter((command) => command.source === "skill")
					.map((command) => command.name.replace(/^skill:/, ""));
				const { files, rows } = await scan(join(getAgentDir(), "sessions"), Date.now() - days * DAY_MS);
				ctx.ui.notify(report(days, files, rows, loaded), "info");
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				ctx.ui.notify(`Skill usage unavailable: ${message}`, "error");
			}
		},
	});
}
