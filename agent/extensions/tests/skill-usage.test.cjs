// Run with: node --test agent/extensions/tests/skill-usage.test.cjs
const assert = require("node:assert/strict");
const { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { after, before, beforeEach, test } = require("node:test");
const { runInNewContext } = require("node:vm");
const ts = require("../node_modules/typescript");

const compiled = ts.transpileModule(readFileSync(join(__dirname, "../skill-usage.ts"), "utf8"), {
	compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

const DAY = 86_400_000;
const root = mkdtempSync(join(tmpdir(), "skill-usage-test-"));
const sessions = join(root, "sessions");
let parseSkillBlock;

before(async () => {
	({ parseSkillBlock } = await import("@earendil-works/pi-coding-agent"));
});
beforeEach(() => {
	rmSync(sessions, { recursive: true, force: true });
	mkdirSync(sessions, { recursive: true });
});
after(() => rmSync(root, { recursive: true, force: true }));

function load(skills = []) {
	const exports = {};
	const notifications = [];
	let command;
	runInNewContext(compiled, {
		exports,
		Error,
		require(name) {
			if (name === "@earendil-works/pi-coding-agent") return { getAgentDir: () => root, parseSkillBlock };
			return require(name);
		},
	});
	exports.default({
		registerCommand(name, definition) {
			assert.equal(name, "skill-usage");
			command = definition;
		},
		getCommands: () => [
			{ name: "review-staged", source: "prompt" },
			...skills.map((skill) => ({ name: `skill:${skill}`, source: "skill", sourceInfo: { path: `/s/${skill}/SKILL.md` } })),
		],
	});
	return {
		exports,
		notifications,
		run: (args = "") => command.handler(args, { ui: { notify(text, level) { notifications.push({ text, level }); } } }),
	};
}

// Fixture entry builders.
let nextId = 0;
const iso = (daysAgo = 0) => new Date(Date.now() - daysAgo * DAY).toISOString();
const skillText = (name, rest = "") => `<skill name="${name}" location="/s/${name}/SKILL.md">\nBody\n</skill>${rest ? `\n\n${rest}` : ""}`;
function user(content, { id = `u${nextId++}`, daysAgo = 0 } = {}) {
	return { type: "message", id, parentId: null, timestamp: iso(daysAgo), message: { role: "user", content, timestamp: 0 } };
}
function read(...paths) {
	return {
		type: "message", id: `a${nextId++}`, parentId: null, timestamp: iso(),
		message: { role: "assistant", content: [{ type: "text", text: "ok" }, ...paths.map((path) => ({
			type: "toolCall", id: `c${nextId++}`, name: "read", arguments: { path },
		}))] },
	};
}
function nested(...paths) {
	return {
		type: "message", id: `t${nextId++}`, parentId: null, timestamp: iso(),
		message: { role: "toolResult", toolName: "codemode", content: [], nestedCalls: { calls: paths.map((path) => ({
			id: `n${nextId++}`, name: "read", status: "ok", arguments: { path },
		})), complete: true } },
	};
}
function writeSession(name, entries, mtimeDaysAgo) {
	const path = join(sessions, "--project--", `${name}.jsonl`);
	mkdirSync(join(sessions, "--project--"), { recursive: true });
	const header = { type: "session", version: 3, id: name, timestamp: iso(), cwd: "/project" };
	writeFileSync(path, [header, ...entries].map((entry) => typeof entry === "string" ? entry : JSON.stringify(entry)).join("\n") + "\n");
	if (mtimeDaysAgo !== undefined) {
		const time = new Date(Date.now() - mtimeDaysAgo * DAY);
		utimesSync(path, time, time);
	}
	return path;
}

async function rows(days = 90) {
	const { exports } = load();
	const result = await exports.scan(sessions, Date.now() - days * DAY);
	return { files: result.files, rows: Object.fromEntries(result.rows.map((row) => [row.skill, { ...row }])) };
}
const counts = (row) => row && [row.total, row.explicit, row.model];

test("explicit skill messages count with string and array content", async () => {
	writeSession("a", [
		user(skillText("commit-message")),
		user([{ type: "text", text: skillText("commit-message", "Use this") }, { type: "image", data: "", mimeType: "image/png" }]),
	]);
	const { rows: result } = await rows();
	assert.deepEqual(counts(result["commit-message"]), [2, 2, 0]);
});

test("a quoted skill block in the middle of a message does not count", async () => {
	writeSession("a", [user(`Look at this:\n${skillText("brainstorm")}`)]);
	assert.deepEqual((await rows()).rows, {});
});

test("direct and codemode reads of SKILL.md count as model use", async () => {
	writeSession("a", [
		user("one"), read("/home/me/.agents/skills/brainstorm/SKILL.md"),
		user("two"), nested("/home/me/.agents/skills/herdr/SKILL.md"),
	]);
	const { rows: result } = await rows();
	assert.deepEqual(counts(result.brainstorm), [1, 0, 1]);
	assert.deepEqual(counts(result.herdr), [1, 0, 1]);
});

test("other files, bare SKILL.md, and ./SKILL.md do not count", async () => {
	writeSession("a", [
		user("one"),
		read("/s/brainstorm/references/x.md", "SKILL.md", "./SKILL.md", "/s/brainstorm/SKILL.md.bak"),
		nested("SKILL.md", "./SKILL.md"),
	]);
	assert.deepEqual((await rows()).rows, {});
});

test("a skill counts once per prompt and once per separate prompt", async () => {
	writeSession("a", [
		user("one"), read("/s/brainstorm/SKILL.md"), nested("/s/brainstorm/SKILL.md"), read("/s/brainstorm/SKILL.md"),
		user("two"), read("/s/brainstorm/SKILL.md"),
	]);
	assert.deepEqual(counts((await rows()).rows.brainstorm), [2, 0, 2]);
});

test("explicit and model signals in one prompt count once as explicit", async () => {
	writeSession("a", [user(skillText("brainstorm")), read("/s/brainstorm/SKILL.md")]);
	assert.deepEqual(counts((await rows()).rows.brainstorm), [1, 1, 0]);
});

test("a prompt copied into a forked session counts once", async () => {
	const prompt = user(skillText("brainstorm"), { id: "shared" });
	writeSession("parent", [prompt, read("/s/simple-english/SKILL.md")]);
	writeSession("fork", [prompt, read("/s/simple-english/SKILL.md"), user("new"), read("/s/simple-english/SKILL.md")]);
	const { files, rows: result } = await rows();
	assert.equal(files, 2);
	assert.deepEqual(counts(result.brainstorm), [1, 1, 0]);
	assert.deepEqual(counts(result["simple-english"]), [2, 0, 2]);
});

test("uses before the window are excluded and last-used shows the newest use", async () => {
	writeSession("a", [
		user("old", { daysAgo: 40 }), read("/s/brainstorm/SKILL.md"),
		user("mid", { daysAgo: 10 }), read("/s/brainstorm/SKILL.md"),
		user("new", { daysAgo: 2 }), read("/s/brainstorm/SKILL.md"),
	]);
	const row = (await rows(30)).rows.brainstorm;
	assert.deepEqual(counts(row), [2, 0, 2]);
	assert.ok(Math.abs(row.lastUsed - (Date.now() - 2 * DAY)) < 60_000);
});

test("files modified before the window start are not read", async () => {
	writeSession("stale", [user("recent"), read("/s/brainstorm/SKILL.md")], 31);
	writeSession("fresh", [user("recent"), read("/s/herdr/SKILL.md")]);
	const { files, rows: result } = await rows(30);
	assert.equal(files, 1);
	assert.equal(result.brainstorm, undefined);
	assert.deepEqual(counts(result.herdr), [1, 0, 1]);
});

test("after a branch, reads are attributed to the user message they follow", async () => {
	const first = user(skillText("brainstorm"), { id: "first" });
	const branch = user("Different direction", { id: "branch" });
	branch.parentId = "root";
	writeSession("a", [
		user("root", { id: "root" }), first, read("/s/brainstorm/SKILL.md"),
		branch, read("/s/brainstorm/SKILL.md"), read("/s/herdr/SKILL.md"),
	]);
	const { rows: result } = await rows();
	assert.deepEqual(counts(result.brainstorm), [2, 1, 1]);
	assert.deepEqual(counts(result.herdr), [1, 0, 1]);
});

test("malformed lines are skipped and the rest of the file still counts", async () => {
	writeSession("a", [
		user("one"), '{"type":"message","message":{"role":"assistant" SKILL.md broken',
		"not json SKILL.md", read("/s/brainstorm/SKILL.md"),
	]);
	assert.deepEqual(counts((await rows()).rows.brainstorm), [1, 0, 1]);
});

test("report lists rows, never-used loaded skills, and used skills that are no longer loaded", async () => {
	writeSession("a", [
		user(skillText("commit-message")),
		user("x"), read("/s/simple-english/SKILL.md"),
		user("y"), read("/s/simple-english/SKILL.md"), read("/s/removed/SKILL.md"),
	]);
	const h = load(["simple-english", "commit-message", "zeta", "alpha"]);
	await h.run();
	assert.equal(h.notifications.length, 1);
	const { text, level } = h.notifications[0];
	assert.equal(level, "info");
	const lines = text.split("\n");
	assert.equal(lines[0], "Skill usage (last 90 days, 1 session files):");
	assert.match(lines[1], /^ {4}Skill +Total +Explicit +Model +Last used$/);
	assert.match(lines[2], /^ {4}simple-english +2 +0 +2 +\d{4}-\d{2}-\d{2}$/);
	assert.match(lines[3], /^ {4}commit-message +1 +1 +0 /);
	assert.match(lines[4], /^ {4}removed +1 +0 +1 /);
	assert.equal(lines.at(-1), "Never used (skills loaded in this session): alpha, zeta");
	assert.doesNotMatch(lines.at(-1), /review-staged/);
});

test("an empty history reports no uses", async () => {
	const h = load(["brainstorm"]);
	await h.run("7");
	assert.equal(h.notifications[0].text, [
		"Skill usage (last 7 days, 0 session files):",
		"    No skill uses in this period.",
		"",
		"Never used (skills loaded in this session): brainstorm",
	].join("\n"));
});

test("argument validation", async () => {
	for (const [args, days] of [["", 90], ["30", 30], [" 30 ", 30]]) {
		const h = load();
		await h.run(args);
		assert.equal(h.notifications[0].level, "info");
		assert.match(h.notifications[0].text, new RegExp(`^Skill usage \\(last ${days} days`));
	}
	for (const args of ["0", "-1", "abc", "30 extra", "1.5", "1e1"]) {
		const h = load();
		await h.run(args);
		assert.equal(h.notifications[0].level, "error");
		assert.match(h.notifications[0].text, /\/skill-usage \[days\]/);
	}
});
