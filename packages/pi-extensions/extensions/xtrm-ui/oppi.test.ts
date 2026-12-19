/**
 * CORE-3000: oppi behaviours grafted into xtrm-ui.
 *
 * These tests import only ./oppi.ts (no Pi runtime): the builders take a
 * structural base definition, and the bash executor is exercised for real
 * against local bash — including the two upstream headline scenarios
 * (background server survives timeout; abort spares background jobs too).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	buildBashEnv,
	collapseCarriageReturns,
	createOppiBashDefinition,
	readBoundedOutput,
	resolveOppiConfig,
	truncateMiddle,
	wrapOppiEdit,
	wrapOppiRead,
	wrapOppiWrite,
	type ToolDefinitionLike,
} from "./oppi.ts";

const fakeBase = (over: Partial<ToolDefinitionLike> = {}): ToolDefinitionLike => ({
	name: "read",
	label: "read",
	description: "stock",
	parameters: { type: "object" },
	promptSnippet: "stock snippet",
	promptGuidelines: ["stock guideline"],
	outputSchema: { type: "object" },
	execute: async () => ({ content: [{ type: "text", text: "body" }], details: { diff: "+new" } }),
	...over,
});

let outDir: string;
let savedEnv: NodeJS.ProcessEnv;

beforeEach(() => {
	outDir = mkdtempSync(join(tmpdir(), "oppi-test-"));
	savedEnv = { ...process.env };
	process.env.OPPI_OUTPUT_DIR = outDir;
	process.env.OPPI_BASH_TIMEOUT = "300";
	process.env.OPPI_MAX_OUTPUT_CHARS = "12000";
	delete process.env.OPPI_STREAM_UPDATES;
});

afterEach(() => {
	process.env = savedEnv;
	rmSync(outDir, { recursive: true, force: true });
});

describe("config", () => {
	test("defaults and overrides", () => {
		expect(resolveOppiConfig({})).toMatchObject({ bashTimeoutS: 300, maxOutputChars: 12_000, outputDir: "/tmp/oppi-output" });
		expect(resolveOppiConfig({ OPPI_BASH_TIMEOUT: "5", OPPI_MAX_OUTPUT_CHARS: "999", OPPI_OUTPUT_DIR: "/x" })).toMatchObject({
			bashTimeoutS: 5,
			maxOutputChars: 999,
			outputDir: "/x",
		});
		expect(resolveOppiConfig({ OPPI_BASH_TIMEOUT: "junk" }).bashTimeoutS).toBe(300);
	});
});

describe("argument aliases", () => {
	test("bash maps cmd and timeoutSeconds, coerces numeric strings", () => {
		const bash = createOppiBashDefinition(outDir);
		expect(bash.prepareArguments!({ cmd: "ls", timeoutSeconds: "42" })).toEqual({ command: "ls", timeout: 42 });
	});

	test("bash missing argument lists every parameter", () => {
		const bash = createOppiBashDefinition(outDir);
		expect(() => bash.prepareArguments!({ nope: 1 })).toThrow(/bash takes: command \(string, required\), timeout/);
		expect(() => bash.prepareArguments!({ nope: 1 })).toThrow(/Unknown argument "nope"/);
	});

	test("read maps file_path and limit aliases, keeps base fields", () => {
		const read = wrapOppiRead(fakeBase());
		expect(read.prepareArguments!({ file_path: "a.ts", max_lines: 5 })).toEqual({ path: "a.ts", limit: 5 });
		expect(read.promptSnippet).toBe("stock snippet");
		expect(read.promptGuidelines).toEqual(["stock guideline"]);
		expect(read.outputSchema).toEqual({ type: "object" });
	});

	test("edit maps old_string inside edits[] and keeps the base prepareArguments shim", () => {
		const edit = wrapOppiEdit(
			fakeBase({
				prepareArguments: (args: unknown) => {
					const a = args as Record<string, any>;
					return a.oldText && !a.edits ? { path: a.path, edits: [{ oldText: a.oldText, newText: a.newText }] } : a;
				},
			}),
		);
		expect(edit.prepareArguments!({ file_path: "a.ts", edits: [{ old_string: "x", new_string: "y" }] })).toEqual({
			path: "a.ts",
			edits: [{ oldText: "x", newText: "y" }],
		});
		expect(edit.prepareArguments!({ path: "a.ts", oldText: "x", newText: "y" })).toEqual({
			path: "a.ts",
			edits: [{ oldText: "x", newText: "y" }],
		});
	});

	test("write maps contents alias", () => {
		const write = wrapOppiWrite(fakeBase());
		expect(write.prepareArguments!({ file_path: "a.ts", contents: "hi" })).toEqual({ path: "a.ts", content: "hi" });
	});
});

describe("content shaping", () => {
	test("image reads name their file and keep details", async () => {
		const read = wrapOppiRead(
			fakeBase({
				execute: async () => ({
					content: [{ type: "text", text: "Read image file [image/png]\nnote" }],
					details: { truncation: { truncated: false } },
				}),
			}),
		);
		const res = await read.execute("id", { path: "/app/chart.png" }, undefined, undefined, {});
		expect(res.content[0].text).toBe("Image /app/chart.png [image/png]\nnote");
		expect(res.details).toEqual({ truncation: { truncated: false } });
	});

	test("edit returns changed lines, not a bare success", async () => {
		const edit = wrapOppiEdit(fakeBase());
		const res = await edit.execute("id", { path: "a.ts", edits: [{}, {}] }, undefined, undefined, {});
		expect(res.content[0].text).toContain("Edited a.ts (2 replacements)");
		expect(res.content[0].text).toContain("+new");
		expect(res.details.diff).toBe("+new");
	});

	test("write reports lines and bytes", async () => {
		const write = wrapOppiWrite(fakeBase());
		const res = await write.execute("id", { path: "a.ts", content: "one\ntwo\n" }, undefined, undefined, {});
		expect(res.content[0].text).toBe("Wrote a.ts (2 lines, 8 bytes).");
	});

	test("CR progress frames collapse; head+tail truncation keeps both ends", () => {
		expect(collapseCarriageReturns("10%\r50%\r100%\ndone")).toBe("100%\ndone");
		const lines = Array.from({ length: 500 }, (_, i) => `line-${i}`).join("\n");
		const cut = truncateMiddle(lines, 600, "/tmp/full.log");
		expect(cut.truncated).toBe(true);
		expect(cut.text).toContain("line-0");
		expect(cut.text).toContain("line-499");
		expect(cut.text).toContain("/tmp/full.log");
	});

	test("readBoundedOutput samples huge files with exact line totals", () => {
		const file = join(outDir, "big.log");
		writeFileSync(file, Array.from({ length: 20_000 }, (_, i) => `row-${i}`).join("\n"));
		const bounded = readBoundedOutput(file, 1000);
		expect(bounded.sampled).toBe(true);
		expect(bounded.totalLines).toBe(20_000);
		expect(bounded.text.length).toBeLessThanOrEqual(64 * 1024 + 64);
	});
});

describe("bash executor", () => {
	test("echo round-trips with structuredContent and oppi details", async () => {
		const bash = createOppiBashDefinition(outDir);
		const res = await bash.execute("id", { command: "echo hello" }, undefined, undefined, { cwd: outDir });
		expect(res.content[0].text).toBe("hello");
		expect(res.isError).toBe(false);
		expect(res.details.timedOut).toBe(false);
		expect(res.structuredContent).toMatchObject({ output: "hello\n", truncated: false, exit_code: 0 });
	});

	test("non-zero exit is an error result, not a throw", async () => {
		const bash = createOppiBashDefinition(outDir);
		const res = await bash.execute("id", { command: "echo oops >&2; exit 3" }, undefined, undefined, { cwd: outDir });
		expect(res.isError).toBe(true);
		expect(res.content[0].text).toContain("oops");
		expect(res.content[0].text).toContain("[exit code 3]");
		expect(res.structuredContent.exit_code).toBe(3);
	});

	test("long output keeps head and tail and saves the full file", async () => {
		process.env.OPPI_MAX_OUTPUT_CHARS = "2000";
		const bash = createOppiBashDefinition(outDir);
		const res = await bash.execute("id", { command: "seq 1 2000" }, undefined, undefined, { cwd: outDir });
		expect(res.content[0].text).toContain("1\n2\n3");
		expect(res.content[0].text).toContain("1999\n2000");
		expect(res.content[0].text).toContain("chars omitted");
		expect(res.details.truncation.truncated).toBe(true);
		expect(res.details.fullOutputPath).toBeTruthy();
		expect(readFileSync(res.details.fullOutputPath, "utf8")).toContain("1234");
	});

	test("timeout stops the foreground but background jobs survive", async () => {
		const pidFile = join(outDir, "bg.pid");
		const bash = createOppiBashDefinition(outDir);
		const res = await bash.execute(
			"id",
			{ command: `sleep 60 > ${join(outDir, "bg.log")} 2>&1 & echo $! > ${pidFile}; echo started; sleep 60`, timeout: 1 },
			undefined,
			undefined,
			{ cwd: outDir },
		);
		expect(res.details.timedOut).toBe(true);
		expect(res.content[0].text).toContain("started");
		const pid = Number(readFileSync(pidFile, "utf8").trim());
		expect(Number.isFinite(pid)).toBe(true);
		try {
			process.kill(pid, 0); // still alive
		} finally {
			try { process.kill(pid, "SIGKILL"); } catch {}
		}
	}, 20_000);

	test("abort stops the foreground but spares background jobs", async () => {
		const pidFile = join(outDir, "bg2.pid");
		const bash = createOppiBashDefinition(outDir);
		const ac = new AbortController();
		const running = bash.execute(
			"id",
			{ command: `sleep 60 > ${join(outDir, "bg2.log")} 2>&1 & echo $! > ${pidFile}; sleep 60` },
			ac.signal,
			undefined,
			{ cwd: outDir },
		);
		await new Promise((r) => setTimeout(r, 500));
		ac.abort();
		const res = await running;
		expect(res.content[0].text).toContain("[command aborted]");
		const pid = Number(readFileSync(pidFile, "utf8").trim());
		try {
			process.kill(pid, 0);
		} finally {
			try { process.kill(pid, "SIGKILL"); } catch {}
		}
	}, 20_000);

	test("bash env strips ambient session vars and injects ctx session vars (CORE-3002 review 1)", async () => {
		const ambient = { ...process.env, PI_SESSION_ID: "ambient", PI_MODEL: "ambient-model" };
		expect(buildBashEnv(undefined, ambient).PI_SESSION_ID).toBeUndefined();
		expect(buildBashEnv(undefined, ambient).PI_MODEL).toBeUndefined();
		const ctx = {
			sessionManager: { getSessionId: () => "sess-42", getSessionFile: () => "/s.jsonl" },
			model: { provider: "prov", id: "mod" },
			thinkingLevel: "low",
		};
		const env = buildBashEnv(ctx, ambient);
		expect(env).toMatchObject({ PI_SESSION_ID: "sess-42", PI_SESSION_FILE: "/s.jsonl", PI_PROVIDER: "prov", PI_MODEL: "mod", PI_REASONING_LEVEL: "low" });
		const bash = createOppiBashDefinition(outDir);
		const res = await bash.execute("id", { command: "printf '%s|%s|%s|%s' \"$PI_SESSION_ID\" \"$PI_PROVIDER\" \"$PI_MODEL\" \"$PI_REASONING_LEVEL\"" }, undefined, undefined, { cwd: outDir, ...ctx });
		expect(res.content[0].text).toBe("sess-42|prov|mod|low");
	});

	test("pre-aborted signal short-circuits before spawn (CORE-3002 review 3)", async () => {
		const bash = createOppiBashDefinition(outDir);
		const ac = new AbortController();
		ac.abort();
		const started = Date.now();
		const res = await bash.execute("id", { command: "sleep 5; echo done" }, ac.signal, undefined, { cwd: outDir });
		expect(Date.now() - started).toBeLessThan(1500);
		expect(res.isError).toBe(true);
		expect(res.details.aborted).toBe(true);
		expect(res.content[0].text).toContain("[command aborted]");
	});

	test("invalid timeout is rejected with the allowed range", async () => {
		const bash = createOppiBashDefinition(outDir);
		await expect(bash.execute("id", { command: "true", timeout: -1 }, undefined, undefined, { cwd: outDir })).rejects.toThrow(/Invalid timeout/);
	});

	test("working directory flows from ctx like Pi's tools", async () => {
		const bash = createOppiBashDefinition("/nonexistent-builtin-cwd");
		const res = await bash.execute("id", { command: "pwd" }, undefined, undefined, { cwd: outDir });
		expect(res.content[0].text.trim()).toBe(outDir);
	});

	test("full-output snapshot exists only when truncated", async () => {
		const bash = createOppiBashDefinition(outDir);
		const res = await bash.execute("id", { command: "echo short" }, undefined, undefined, { cwd: outDir });
		expect(res.details.fullOutputPath).toBeUndefined();
		expect(existsSync(join(outDir, "nope"))).toBe(false);
	});
});
