/**
 * oppi tool behaviours, grafted into xtrm-ui (CORE-3000).
 *
 * Adapted from huggingface/oppi's `extension/oppi.ts` (Pi 1.2.0) to the
 * Pi 1.10 ToolDefinition surface, and merged with xtrm-ui's registration so
 * the rendering fields in index.ts and the execution fields here land on ONE
 * definition per tool (Pi collects extension tools first-registration-wins,
 * so a rival oppi extension would silently lose to xtrm-ui, or vice versa).
 *
 * Review fixes (CORE-3002, pr-reviewer findings 1-3/5-6): bash env is built
 * Pi-1.10-style (ambient session/provider/model/reasoning env vars stripped,
 * re-set from ctx) instead of inheriting process.env verbatim;
 * output lands in a per-run mkdtemp subdir (0700) under the output dir with
 * a >24h stale sweep instead of predictable /tmp paths; a pre-aborted signal
 * short-circuits before spawn; the full-output copy is guarded and surfaces
 * full_output_error. Accepted deviations (finding 4): structured output is
 * the bounded sample (not stock's 1MiB tail), exit_code -1 for signalled
 * processes (stock throws instead of returning), and the 300s default
 * timeout (stated in the tool description). Background-job survival is
 * Linux-only (/proc SigIgn detection; finding 7).
 *
 * Deliberate adaptations vs upstream oppi:
 *  - No absolute system-prompt replacement. The prompt text lives in the
 *    tool descriptions / promptSnippet / promptGuidelines below, so Pi's
 *    rebuilt prompt (other tools, skills, xtrm-primer) survives intact.
 *  - Abort reuses the timeout path (SIGINT the group, SIGKILL only the
 *    foreground remainder) instead of SIGKILLing the whole group, so
 *    background jobs started by a command survive an abort too.
 *  - Output readback is bounded: the output file is sampled head+tail
 *    (never fully buffered), so a chatty command cannot OOM the session.
 *  - `structuredContent` matches Pi 1.10's stock bash output schema, so
 *    codemode callers receive the same shape as the built-in bash tool.
 *  - Kept from upstream: file-backed output (no SIGPIPE for background
 *    jobs), 300 s default timeout, 1/3-head + 2/3-tail truncation with a
 *    full-output path marker, CR progress-bar collapse, argument aliases
 *    with explicit missing-argument errors, image reads naming their file,
 *    edits returning the changed lines, writes reporting their size.
 *
 * Settings (environment, read per call):
 *  OPPI_BASH_TIMEOUT      seconds, default 300
 *  OPPI_MAX_OUTPUT_CHARS  default 12000
 *  OPPI_OUTPUT_DIR        default /tmp/oppi-output
 *  OPPI_STREAM_UPDATES=1  emit throttled partial updates (default off:
 *                         upstream found streamed updates can blow harness
 *                         output caps; xtrm-ui's pending row covers display)
 */
import { spawn, spawnSync } from "node:child_process";
import {
	chmodSync,
	closeSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	readSync,
	readdirSync,
	rmdirSync,
	statSync,
	unlinkSync,
} from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const num = (env: NodeJS.ProcessEnv, name: string, fallback: number) => {
	const value = Number(env[name]);
	return Number.isFinite(value) && value > 0 ? value : fallback;
};

export interface OppiConfig {
	bashTimeoutS: number;
	maxOutputChars: number;
	outputDir: string;
	streamUpdates: boolean;
}

export function resolveOppiConfig(env: NodeJS.ProcessEnv = process.env): OppiConfig {
	return {
		bashTimeoutS: num(env, "OPPI_BASH_TIMEOUT", 300),
		maxOutputChars: num(env, "OPPI_MAX_OUTPUT_CHARS", 12_000),
		outputDir: env.OPPI_OUTPUT_DIR || "/tmp/oppi-output",
		streamUpdates: env.OPPI_STREAM_UPDATES === "1",
	};
}

const MAX_TIMEOUT_S = 24 * 3600;
const KILL_GRACE_MS = 2_000;
const EDIT_SNIPPET_CHARS = 3_000;

// ---------------------------------------------------------------------------
// Argument aliases: what models from other harnesses send. Unknown keys are
// left for Pi's validator. A missing required argument fails with a message
// listing every parameter, instead of reaching the tool silently.
// ---------------------------------------------------------------------------

export function aliasArgs(args: unknown, map: Record<string, string>): unknown {
	if (!args || typeof args !== "object" || Array.isArray(args)) return args;
	const out: Record<string, unknown> = { ...(args as Record<string, unknown>) };
	for (const [from, to] of Object.entries(map)) {
		if (from in out && !(to in out)) out[to] = out[from];
		if (from in out) delete out[from];
	}
	return out;
}

export function requireArgs(
	tool: string,
	args: unknown,
	params: Record<string, string>,
	required: string[],
): unknown {
	if (!args || typeof args !== "object" || Array.isArray(args)) return args;
	const given = args as Record<string, unknown>;
	const missing = required.filter((name) => given[name] === undefined);
	if (missing.length === 0) return args;
	const unknown = Object.keys(given).filter((k) => !(k in params));
	const expected = Object.entries(params)
		.map(([name, type]) => `${name} (${type}${required.includes(name) ? ", required" : ", optional"})`)
		.join(", ");
	throw new Error(
		`${tool}: missing required argument ${missing.map((m) => `"${m}"`).join(", ")}.` +
			(unknown.length ? ` Unknown argument ${unknown.map((u) => `"${u}"`).join(", ")}.` : "") +
			` ${tool} takes: ${expected}.`,
	);
}

const PATH_ALIASES = { file_path: "path", filePath: "path", filename: "path", file: "path", absolute_path: "path" };

// ---------------------------------------------------------------------------
// Output shaping
// ---------------------------------------------------------------------------

/** Keep what a terminal would show: text after the last carriage return on each line (progress bars). */
export function collapseCarriageReturns(text: string): string {
	if (!text.includes("\r")) return text;
	return text
		.replace(/\r\n/g, "\n")
		.split("\n")
		.map((line) => {
			const parts = line.split("\r");
			for (let i = parts.length - 1; i >= 0; i--) if (parts[i] !== "") return parts[i];
			return "";
		})
		.join("\n");
}

export const countLines = (text: string) =>
	(text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0));

export interface TruncateStats {
	totalLines: number;
	/** Approximate char total of the ORIGINAL output (bytes when sampled). */
	totalChars: number;
}

/**
 * Cut `text` to about `limit` chars, keeping 1/3 head and 2/3 tail on line
 * boundaries, with a marker in the middle. `fullPath` is where the complete
 * output is saved. `stats` overrides the line/char totals when `text` is a
 * bounded sample of a larger file.
 */
export function truncateMiddle(
	text: string,
	limit: number,
	fullPath?: string,
	stats?: TruncateStats,
): { text: string; truncated: boolean } {
	if (text.length <= limit && !stats) return { text, truncated: false };
	const headBudget = Math.floor(limit / 3);
	const tailBudget = limit - headBudget;
	let headEnd = text.lastIndexOf("\n", headBudget);
	if (headEnd < headBudget / 2) headEnd = headBudget; // one very long line: cut inside it
	else headEnd += 1;
	let tailStart = text.indexOf("\n", text.length - tailBudget);
	if (tailStart === -1 || tailStart - (text.length - tailBudget) > tailBudget / 2) tailStart = text.length - tailBudget;
	else tailStart += 1;
	const head = text.slice(0, headEnd);
	const tail = text.slice(tailStart);
	const firstOmitted = countLines(head) + (head.endsWith("\n") || head === "" ? 1 : 0);
	const totalLines = stats?.totalLines ?? countLines(text);
	const lastOmitted = totalLines - countLines(tail) + (tail.startsWith("\n") ? 0 : text[tailStart - 1] === "\n" ? 0 : 1);
	const omittedChars = Math.max(0, (stats?.totalChars ?? text.length) - head.length - tail.length);
	const where = fullPath
		? ` Full output (${totalLines} lines): ${fullPath}. Search it with grep -n PATTERN ${fullPath}, or print a range with sed -n 'START,ENDp' ${fullPath}.`
		: "";
	const marker = `${head.endsWith("\n") ? "" : "\n"}[... ${omittedChars} chars omitted (lines ${firstOmitted}-${Math.max(firstOmitted, lastOmitted)} of ${totalLines}).${where} ...]\n`;
	return { text: head + marker + tail, truncated: true };
}

// ---------------------------------------------------------------------------
// Processes (upstream oppi, with the abort path fixed to reuse stopForeground)
// ---------------------------------------------------------------------------

const SIGINT_BIT = 1n << 1n; // signal 2 -> bit 1 of the SigIgn mask

/** Pids in process group `pgid` (Linux: /proc; elsewhere: ps). */
function groupMembers(pgid: number): number[] {
	if (existsSync("/proc/self/stat")) {
		const pids: number[] = [];
		for (const entry of readdirSync("/proc")) {
			if (!/^\d+$/.test(entry)) continue;
			try {
				const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
				const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
				if (Number(fields[2]) === pgid) pids.push(Number(entry)); // state ppid pgrp ...
			} catch {}
		}
		return pids;
	}
	const ps = spawnSync("ps", ["-A", "-o", "pid=,pgid="], { encoding: "utf8" });
	return (ps.stdout || "")
		.split("\n")
		.map((line) => line.trim().split(/\s+/).map(Number))
		.filter(([pid, group]) => group === pgid && pid > 0)
		.map(([pid]) => pid);
}

/**
 * A process the shell started with `&`: a non-interactive shell runs
 * asynchronous commands with SIGINT ignored, and an ignored signal stays
 * ignored across exec. (Linux only; elsewhere: false.)
 */
function isBackgroundJob(pid: number): boolean {
	try {
		const status = readFileSync(`/proc/${pid}/status`, "utf8");
		const mask = /SigIgn:\s*([0-9a-f]+)/.exec(status)?.[1];
		return mask !== undefined && (BigInt(`0x${mask}`) & SIGINT_BIT) !== 0n;
	} catch {
		return false;
	}
}

const signalPid = (pid: number, sig: NodeJS.Signals) => {
	try {
		process.kill(pid, sig);
	} catch {}
};

/** Stop the foreground part of a command: SIGINT to the group (background jobs ignore it), then SIGKILL what is left of the foreground. */
async function stopForeground(pgid: number, exited: () => boolean): Promise<void> {
	signalPid(-pgid, "SIGINT");
	const deadline = Date.now() + KILL_GRACE_MS;
	while (!exited() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
	for (const pid of groupMembers(pgid)) if (!isBackgroundJob(pid)) signalPid(pid, "SIGKILL");
	signalPid(pgid, "SIGKILL"); // the shell itself
}

/**
 * Pi 1.10 stock bash builds the child env as getShellEnv() minus the five
 * session keys, re-set from ctx when a session is exposed
 * (resolveSpawnContext in pi's bash tool). getShellEnv is not exported from
 * pi-coding-agent's index, so PATH remains the launching process's.
 */
export interface BashEnvContext {
	sessionManager?: { getSessionId?: () => string; getSessionFile?: () => string | null };
	model?: { provider?: string; id?: string } | null;
	thinkingLevel?: string;
}

export function buildBashEnv(ctx?: BashEnvContext | null, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...base };
	for (const key of ["PI_SESSION_ID", "PI_SESSION_FILE", "PI_PROVIDER", "PI_MODEL", "PI_REASONING_LEVEL"]) delete env[key];
	try {
		const sessionId = ctx?.sessionManager?.getSessionId?.();
		if (sessionId) env.PI_SESSION_ID = sessionId;
		const sessionFile = ctx?.sessionManager?.getSessionFile?.();
		if (sessionFile) env.PI_SESSION_FILE = sessionFile;
		if (ctx?.model?.provider) env.PI_PROVIDER = ctx.model.provider;
		if (ctx?.model?.id) env.PI_MODEL = ctx.model.id;
		if (ctx?.thinkingLevel) env.PI_REASONING_LEVEL = ctx.thinkingLevel;
	} catch {}
	return env;
}

/** Best-effort: drop run dirs whose output is older than a day. */
function sweepStaleOutputs(dir: string): void {
	try {
		const cutoff = Date.now() - 24 * 3600 * 1000;
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (!entry.isDirectory() || !entry.name.startsWith("run-")) continue;
			const path = join(dir, entry.name);
			try {
				if (statSync(path).mtimeMs < cutoff) {
					for (const f of readdirSync(path)) {
						try { unlinkSync(join(path, f)); } catch {}
					}
					try { rmdirSync(path); } catch {}
				}
			} catch {}
		}
	} catch {}
}

interface ShellRun {
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	timedOut: boolean;
	aborted: boolean;
	seconds: number;
	outputFile: string;
}

/** Read [start, start+length) of a file as utf8, never more than `length` bytes. */
function readRange(path: string, start: number, length: number): string {
	const fd = openSync(path, "r");
	try {
		const buffer = Buffer.alloc(length);
		let offset = 0;
		while (offset < length) {
			const n = readSync(fd, buffer, offset, length - offset, start + offset);
			if (n <= 0) break;
			offset += n;
		}
		return buffer.subarray(0, offset).toString("utf8");
	} finally {
		closeSync(fd);
	}
}

/** Count newline bytes without holding the file in memory. */
function countFileLines(path: string, size: number): number {
	if (size === 0) return 0;
	const fd = openSync(path, "r");
	try {
		let newlines = 0;
		let offset = 0;
		const chunk = Buffer.alloc(64 * 1024);
		while (offset < size) {
			const n = readSync(fd, chunk, 0, Math.min(chunk.length, size - offset), offset);
			if (n <= 0) break;
			for (let i = 0; i < n; i++) if (chunk[i] === 0x0a) newlines++;
			offset += n;
		}
		const lastByte = Buffer.alloc(1);
		readSync(fd, lastByte, 0, 1, size - 1);
		return newlines + (lastByte[0] === 0x0a ? 0 : 1);
	} finally {
		closeSync(fd);
	}
}

export interface BoundedOutput {
	/** Collapsed-CR text, possibly sampled head+tail when huge. */
	text: string;
	totalBytes: number;
	totalLines: number;
	sampled: boolean;
}

/**
 * Read a run's output file with a hard memory bound. Outputs up to
 * max(limit*4, 64 KiB) are read whole; larger ones are sampled head+tail so
 * the model-facing truncation stays honest via totalLines/totalBytes while
 * memory stays flat regardless of how much a background job appended.
 */
export function readBoundedOutput(path: string, limitChars: number): BoundedOutput {
	const size = statSync(path).size;
	const cap = Math.max(limitChars * 4, 64 * 1024);
	if (size <= cap) {
		const text = collapseCarriageReturns(readRange(path, 0, size));
		return { text, totalBytes: size, totalLines: countLines(text), sampled: false };
	}
	const half = Math.floor(cap / 2);
	const head = collapseCarriageReturns(readRange(path, 0, half));
	const tail = collapseCarriageReturns(readRange(path, size - half, half));
	const text = `${head}\n[... middle sampled out ...]\n${tail}`;
	return { text, totalBytes: size, totalLines: countFileLines(path, size), sampled: true };
}

async function runShell(
	command: string,
	cwd: string,
	timeoutS: number,
	cfg: OppiConfig,
	abort: AbortSignal | undefined,
	onUpdate: unknown,
	env: NodeJS.ProcessEnv,
): Promise<ShellRun> {
	mkdirSync(cfg.outputDir, { recursive: true, mode: 0o700 });
	try { chmodSync(cfg.outputDir, 0o700); } catch {}
	sweepStaleOutputs(cfg.outputDir);
	// Per-run private subdir (mkdtemp is 0700): no predictable path a local
	// attacker can pre-plant as a symlink in shared /tmp.
	const runDir = mkdtempSync(join(cfg.outputDir, "run-"));
	const outputFile = join(runDir, "output.log");
	const fd = openSync(outputFile, "w", 0o600);
	const started = Date.now();
	// stdout and stderr go to a file, not a pipe: a background job that keeps
	// the descriptor can write to it forever without blocking this call or
	// getting SIGPIPE when the call returns.
	const child = spawn("bash", ["-c", command], { cwd, detached: true, stdio: ["ignore", fd, fd], env });
	closeSync(fd);
	let exited = false;
	let timedOut = false;
	let aborted = false;
	const done = new Promise<{ code: number | null; sig: NodeJS.Signals | null }>((resolve, reject) => {
		child.once("error", reject);
		child.once("exit", (code, sig) => {
			exited = true;
			resolve({ code, sig });
		});
	});
	const pgid = child.pid as number;
	const timer = setTimeout(() => {
		timedOut = true;
		void stopForeground(pgid, () => exited);
	}, timeoutS * 1000);
	const onAbort = () => {
		aborted = true;
		// Same foreground-only stop as timeout: background jobs survive.
		void stopForeground(pgid, () => exited);
	};
	abort?.addEventListener("abort", onAbort, { once: true });
	// Opt-in throttled partial updates (bounded tail read); default off.
	let updateTimer: ReturnType<typeof setInterval> | undefined;
	const emit = onUpdate as ((u: unknown) => void) | undefined;
	if (cfg.streamUpdates && typeof emit === "function") {
		updateTimer = setInterval(() => {
			try {
				const size = statSync(outputFile).size;
				const tail = size > 4096 ? readRange(outputFile, size - 4096, 4096) : readRange(outputFile, 0, size);
				emit({ content: [{ type: "text", text: collapseCarriageReturns(tail) }], details: {} });
			} catch {}
		}, 2000);
	}
	try {
		const { code, sig } = await done;
		return {
			exitCode: code,
			signal: sig,
			timedOut,
			aborted,
			seconds: (Date.now() - started) / 1000,
			outputFile,
		};
	} finally {
		clearTimeout(timer);
		if (updateTimer) clearInterval(updateTimer);
		abort?.removeEventListener("abort", onAbort);
	}
}

function formatSeconds(s: number): string {
	return s < 60 ? `${s.toFixed(1)}s` : `${Math.floor(s / 60)}m${String(Math.round(s % 60)).padStart(2, "0")}s`;
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

/** Structural stand-in for a Pi ToolDefinition, so wrappers stay version-tolerant. */
export type ToolDefinitionLike = {
	name: string;
	label: string;
	description: string;
	// `any`, not `unknown`: Pi's ToolDefinition<TParams> requires a TSchema,
	// and the concrete schemas are the base definitions' own.
	parameters: any;
	execute: (...args: any[]) => Promise<any>;
	prepareArguments?: (args: any) => any;
	[key: string]: any;
};

/** Details carried by the oppi bash tool; superset of Pi's BashToolDetails. */
export interface OppiBashDetails {
	exitCode: number | null;
	timedOut: boolean;
	seconds: number;
	aborted?: boolean;
	fullOutputPath?: string;
	fullOutputError?: string;
	/** Pi TruncationResult-shaped, present when the model-facing text was cut. */
	truncation?: {
		content: string;
		truncated: boolean;
		truncatedBy: "bytes";
		totalLines: number;
		totalBytes: number;
		outputLines: number;
		outputBytes: number;
		lastLinePartial: boolean;
		firstLineExceedsLimit: boolean;
		maxLines: number;
		maxBytes: number;
	};
}

const bashSchema = Type.Object({
	command: Type.String({ description: "Bash command to run" }),
	timeout: Type.Optional(Type.Number({ description: "Timeout in seconds (default 300)" })),
});

// Same shape as Pi 1.10's stock bash output schema: codemode scripts read
// structuredContent and must not notice the executor changed underneath.
const bashOutputSchema = Type.Object({
	output: Type.String({ description: "Combined stdout and stderr, possibly truncated" }),
	truncated: Type.Boolean(),
	full_output_path: Type.Optional(Type.String({ description: "Full output, when truncated" })),
	full_output_error: Type.Optional(Type.String({ description: "Why the full output could not be saved, when truncated and saving failed" })),
	exit_code: Type.Number(),
	wall_time_seconds: Type.Number(),
});

export function createOppiBashDefinition(cwd: string): ToolDefinitionLike {
	const cfg = resolveOppiConfig();
	return {
		name: "bash",
		label: "bash",
		description: `Run a bash command in a fresh shell in the working directory and return its combined stdout and stderr. Stopped after ${cfg.bashTimeoutS}s unless timeout is set; background jobs (cmd > log 2>&1 &) keep running. Output over ${cfg.maxOutputChars} chars keeps the start and end, and the full output is saved to a file.`,
		promptSnippet: "Run bash commands",
		promptGuidelines: [
			`Each bash call runs in a fresh shell; cd does not carry over. Commands stop after ${cfg.bashTimeoutS}s unless timeout is set.`,
			"Start servers and long jobs in the background: nohup CMD > /tmp/NAME.log 2>&1 &. They keep running after the call returns.",
		],
		parameters: bashSchema,
		outputSchema: bashOutputSchema,
		prepareArguments: (args: unknown) => {
			const out = aliasArgs(args, {
				cmd: "command",
				script: "command",
				timeout_seconds: "timeout",
				timeoutSeconds: "timeout",
				timeout_sec: "timeout",
			}) as Record<string, unknown>;
			if (out && typeof out.timeout === "string" && /^\d+(\.\d+)?$/.test(out.timeout)) out.timeout = Number(out.timeout);
			return requireArgs("bash", out, { command: "string", timeout: "seconds" }, ["command"]);
		},
		async execute(
			_id: string,
			params: { command: string; timeout?: number },
			abort: AbortSignal | undefined,
			onUpdate: unknown,
			ctx: (BashEnvContext & { cwd?: string }) | undefined,
		) {
			const live = resolveOppiConfig();
			const requested = params.timeout;
			if (requested !== undefined && (!Number.isFinite(requested) || requested <= 0)) {
				throw new Error(
					`Invalid timeout ${requested}: give a positive number of seconds (default ${live.bashTimeoutS}, max ${MAX_TIMEOUT_S}).`,
				);
			}
			const timeoutS = Math.min(requested ?? live.bashTimeoutS, MAX_TIMEOUT_S);
			const runCwd = ctx?.cwd || cwd || process.cwd();
			if (!existsSync(runCwd)) throw new Error(`Working directory does not exist: ${runCwd}`);
			if (abort?.aborted) {
				return {
					content: [{ type: "text" as const, text: "(no output)\n[command aborted]" }],
					details: { exitCode: null, timedOut: false, seconds: 0, aborted: true } as OppiBashDetails,
					structuredContent: { output: "", truncated: false, exit_code: -1, wall_time_seconds: 0 },
					isError: true,
				};
			}
			const run = await runShell(params.command, runCwd, timeoutS, live, abort, onUpdate, buildBashEnv(ctx));
			const bounded = readBoundedOutput(run.outputFile, live.maxOutputChars);
			let fullPath: string | undefined;
			let fullOutputError: string | undefined;
			if (bounded.text.length > live.maxOutputChars || bounded.sampled) {
				const candidate = run.outputFile.replace(/\.log$/, ".full.log");
				try {
					copyFileSync(run.outputFile, candidate); // snapshot: background jobs may still append to the original
					fullPath = candidate;
				} catch (err) {
					fullOutputError = err instanceof Error ? err.message : String(err);
				}
			}
			try {
				unlinkSync(run.outputFile);
				rmdirSync(join(run.outputFile, ".."));
			} catch {}
			const stats: TruncateStats = { totalLines: bounded.totalLines, totalChars: bounded.totalBytes };
			const shaped = truncateMiddle(bounded.text, live.maxOutputChars, fullPath, bounded.sampled ? stats : undefined);
			const notes: string[] = [];
			if (run.aborted) notes.push("[command aborted]");
			else if (run.timedOut)
				notes.push(
					`[timed out after ${formatSeconds(timeoutS)}: the command was stopped; background jobs it started are still running. If it needs longer, run it again with a larger timeout (seconds), or in the background (nohup CMD > /tmp/NAME.log 2>&1 &) and check the log.]`,
				);
			else if (run.exitCode !== 0)
				notes.push(run.exitCode === null ? `[killed by ${run.signal}]` : `[exit code ${run.exitCode}]`);
			if (fullOutputError) notes.push(`[could not save the full output: ${fullOutputError}]`);
			if (!run.timedOut && run.seconds >= 30) notes.push(`[took ${formatSeconds(run.seconds)}]`);
			const body = bounded.text.trim() === "" ? "(no output)" : shaped.text.replace(/\n+$/, "");
			const text = notes.length ? `${body}\n${notes.join(" ")}` : body;
			const details: OppiBashDetails = {
				exitCode: run.exitCode,
				timedOut: run.timedOut,
				seconds: run.seconds,
				...(run.aborted ? { aborted: true } : {}),
				...(fullPath ? { fullOutputPath: fullPath } : {}),
				...(fullOutputError ? { fullOutputError } : {}),
				...(shaped.truncated
					? {
							truncation: {
								content: shaped.text,
								truncated: true,
								truncatedBy: "bytes" as const,
								totalLines: bounded.totalLines,
								totalBytes: bounded.totalBytes,
								outputLines: countLines(shaped.text),
								outputBytes: Buffer.byteLength(shaped.text),
								lastLinePartial: false,
								firstLineExceedsLimit: false,
								maxLines: 0,
								maxBytes: live.maxOutputChars,
							},
						}
					: {}),
			};
			return {
				content: [{ type: "text" as const, text }],
				details,
				structuredContent: {
					output: bounded.text,
					truncated: shaped.truncated,
					...(fullPath ? { full_output_path: fullPath } : {}),
					...(fullOutputError ? { full_output_error: fullOutputError } : {}),
					exit_code: run.exitCode ?? -1,
					wall_time_seconds: Math.round(run.seconds * 10) / 10,
				},
				isError: run.aborted || run.timedOut || run.exitCode !== 0,
			};
		},
	};
}

export function wrapOppiRead(base: ToolDefinitionLike): ToolDefinitionLike {
	return {
		...base,
		description:
			"Read a text file (up to 2000 lines or 50KB per call; use offset/limit for more) or an image (jpg, png, gif, webp, bmp), which is returned with its path.",
		prepareArguments: (args: unknown) => {
			const aliased = requireArgs(
				"read",
				aliasArgs(args, { ...PATH_ALIASES, start_line: "offset", line: "offset", lines: "limit", max_lines: "limit" }),
				{ path: "string", offset: "first line, 1-based", limit: "number of lines" },
				["path"],
			);
			return base.prepareArguments ? base.prepareArguments(aliased) : aliased;
		},
		async execute(...a: any[]) {
			const params = a[1] as { path: string };
			const result = await base.execute(...a);
			const content = (result.content ?? []).map((block: any) =>
				block.type === "text" && typeof block.text === "string" && block.text.startsWith("Read image file [")
					? { ...block, text: block.text.replace(/^Read image file \[/, `Image ${params.path} [`) }
					: block,
			);
			return { ...result, content };
		},
	};
}

export function wrapOppiEdit(base: ToolDefinitionLike): ToolDefinitionLike {
	return {
		...base,
		description:
			"Edit one file by exact text replacement. Each edits[].oldText must match exactly once in the original file (keep it small but unique); edits must not overlap. Put all changes to one file in a single call. The result shows the changed lines.",
		prepareArguments: (args: unknown) => {
			let out = aliasArgs(args, PATH_ALIASES) as Record<string, any>;
			out = aliasArgs(out, { old_string: "oldText", new_string: "newText", old_str: "oldText", new_str: "newText", old: "oldText", new: "newText" }) as Record<
				string,
				any
			>;
			if (Array.isArray(out?.edits))
				out.edits = out.edits.map((e: unknown) =>
					aliasArgs(e, { old_string: "oldText", new_string: "newText", old_str: "oldText", new_str: "newText", old: "oldText", new: "newText" }),
				);
			// Pi's own prepareArguments maps the single-edit {oldText,newText} shim.
			const prepared = base.prepareArguments ? base.prepareArguments(out) : out;
			return requireArgs("edit", prepared, { path: "string", edits: "list of {oldText, newText}" }, ["path", "edits"]);
		},
		async execute(...a: any[]) {
			const params = a[1] as { path: string; edits?: unknown[] };
			const result: any = await base.execute(...a);
			const diff: string = result.details?.diff ?? "";
			let snippet = diff.length > EDIT_SNIPPET_CHARS ? `${diff.slice(0, EDIT_SNIPPET_CHARS)}\n[... diff cut; read the file to see the rest]` : diff;
			snippet = snippet ? `\n${snippet}` : "";
			const n = params.edits?.length ?? 1;
			return {
				...result,
				content: [{ type: "text", text: `Edited ${params.path} (${n} replacement${n === 1 ? "" : "s"}). Changed lines (- old, + new):${snippet}` }],
			};
		},
	};
}

export function wrapOppiWrite(base: ToolDefinitionLike): ToolDefinitionLike {
	return {
		...base,
		prepareArguments: (args: unknown) => {
			const aliased = requireArgs(
				"write",
				aliasArgs(args, { ...PATH_ALIASES, contents: "content", text: "content", data: "content" }),
				{ path: "string", content: "string" },
				["path", "content"],
			);
			return base.prepareArguments ? base.prepareArguments(aliased) : aliased;
		},
		async execute(...a: any[]) {
			const params = a[1] as { path: string; content?: string };
			const result: any = await base.execute(...a);
			const content: string = params.content ?? "";
			const lines = countLines(content);
			return {
				...result,
				content: [{ type: "text", text: `Wrote ${params.path} (${lines} line${lines === 1 ? "" : "s"}, ${Buffer.byteLength(content)} bytes).` }],
			};
		},
	};
}
