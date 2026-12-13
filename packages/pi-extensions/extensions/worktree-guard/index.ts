/**
 * Worktree liveness guard (CORE-2814).
 *
 * Blocks a Bash tool call that removes a worktree another live process is using:
 * `git worktree remove [--force]`, `rm -r`/`rm -rf`, `find ... -delete` or
 * `find ... -exec rm ...`.
 *
 * Why: on 2026-11-28 a Pi session ran
 *   git worktree list | awk '/xt-pi-/{print $1}' | while read w; do git worktree remove --force "$w"; done
 * and force-removed 16 worktrees, two of them in use by live panes, discarding
 * their uncommitted work.
 *
 * The guard reads the command the way a shell would, as far as a bounded parser
 * can: wrappers (sudo, env, xargs, setsid, flock, parallel, timeout, ...), git
 * global options and same-command aliases, `sh -c` / `eval` / script files,
 * `$(...)` and backtick substitution, `cd` / `pushd` through `&&`, `;` and `||`.
 * A literal target is checked directly. A target the shell resolves at run time
 * is bounded by the directory of its literal prefix, complete components only:
 * `build/$CONFIG` bounds to `build`, and a bound that merely contains a nested
 * live worktree is not at risk, so `rm -rf dist/*` is allowed in any tree. `$HOME`
 * and `~` are expanded from the environment, so they are literal. A
 * bare `$X` cannot be bounded and blocks while any live worktree exists.
 * Removal is recognised at token level, never by raw text. `env -C` and
 * `git -C` change the directory following targets are relative to. Being inside
 * your own worktree exempts only your own pid ancestry, never another holder in
 * the same tree.
 *
 * Known limits, by design: an interpreter the parser cannot read (`python -c
 * ...shutil.rmtree`, `perl -e unlink`, `node -e ...`, `rsync --delete`, a
 * compiled binary) is invisible unless its text names a removal verb. An
 * executable or script the guard cannot read is treated as unknown and allowed.
 * Script fan-out keeps a visited set and a 40 ms parse budget. The guard is
 * defence in depth, not a sandbox.
 *
 * `git worktree prune` is allowed by design: it removes metadata of missing
 * directories and never a live tree.
 *
 * The guard fails open. A command with no removal shape is allowed before any
 * /proc or tmux scan; a detection error that has already blocked nothing allows
 * the command.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isToolCallEventType } from "@earendil-works/pi-coding-agent";
import { spawnSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

import {
	callerProcessIds,
	canonicalPath,
	expandHome,
	expandTrailingGlob,
	formatWorktreeHolders,
	globBoundDir,
	readProcessCommand,
	readProcessCwds,
	readTmuxPanes,
	removalOperations,
	targetBound,
	isDirectory,
	targetIsUnresolved,
	type WorktreeHolder,
} from "../../src/core/worktree-liveness.ts";

function gitOutput(args: string[], cwd: string): string | null {
	const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", timeout: 1500 });
	if (result.error || result.status !== 0) return null;
	return result.stdout ?? "";
}

function worktreeRoot(cwd: string): string | null {
	const root = gitOutput(["rev-parse", "--show-toplevel"], cwd)?.trim();
	return root ? canonicalPath(root) : null;
}

function registeredWorktrees(cwd: string): string[] {
	const out = gitOutput(["worktree", "list", "--porcelain"], cwd);
	if (!out) return [];
	return out
		.split("\n")
		.filter((line) => line.startsWith("worktree "))
		.map((line) => line.slice("worktree ".length).trim())
		.filter(Boolean);
}

function isInside(child: string, parent: string): boolean {
	return child === parent || child.startsWith(`${parent}/`);
}

/** A refusal is read by an agent with a small budget: ten holders name every
 * culprit, and the rest is a count. An uncapped listing ran to 150 lines in one
 * incident (CORE-2911). */
const MAX_LISTED_HOLDERS = 10;

function blockReason(holderLines: readonly string[], detail: string | null, warnings: readonly string[]): string {
	const lines = ["🚫 Worktree liveness guard (CORE-2814): this command removes a worktree a live process is using."];
	if (holderLines.length > 0) {
		lines.push("", ...holderLines.slice(0, MAX_LISTED_HOLDERS));
		const hidden = holderLines.length - MAX_LISTED_HOLDERS;
		if (hidden > 0) lines.push(`… and ${hidden} more holder${hidden === 1 ? "" : "s"} (${holderLines.length} total)`);
	}
	if (detail) lines.push("", detail);
	lines.push(
		"",
		"Removing a live worktree discards another session's uncommitted work.",
		"Stop the holder first, or target a worktree that is not in use.",
	);
	if (warnings.length > 0) lines.push("", ...warnings.map((warning) => `note: ${warning}`));
	return lines.join("\n");
}

export interface WorktreeGuardOptions {
	/** tmux sockets to read; tests pass `[]` so ambient servers cannot decide the answer. */
	tmuxSockets?: string[];
	/** Tests inject a private process view; production reads /proc. */
	cwds?: Map<string, number[]>;
	panes?: Array<{ paneId?: string; panePid?: number; paneCommand?: string; panePath?: string; agentWorktree?: string; socket?: string }>;
}

interface EvaluationContext {
	cwd: string;
	ownRoot: string | null;
	holders: WorktreeHolder[];
	describe: (holders: readonly WorktreeHolder[]) => string[];
	holdersInside: (path: string) => WorktreeHolder[];
	atRisk: (bound: string) => WorktreeHolder[];
	livePaths: string[];
	globalLiveHolders: WorktreeHolder[];
	liveTreeHolders: (dir: string | null) => WorktreeHolder[];
	warnings: string[];
}

function evaluateCommand(command: string, ctx: EvaluationContext): string | null {
	const parsed = removalOperations(command, 0, ctx.cwd);
	if (parsed.length === 0) return null;
	ctx.warnings.push(...parsed.filter((operation) => operation.kind === "warning").map((operation) => operation.warning ?? "parse warning"));
	const operations = parsed.filter((operation) => operation.kind !== "warning");
	if (operations.length === 0) return null;

	const check = (rawTarget: string, opCwd: string | null, kind: string): string | null => {
		const target = expandHome(rawTarget);
		if (targetIsUnresolved(target)) {
			// A glob in the final component names real files: each match is a literal.
			const matches = expandTrailingGlob(target ?? "", opCwd);
			const bound = matches !== null ? globBoundDir(target ?? "", opCwd) : targetBound(target, opCwd);
			if (matches !== null && matches.length > 0) {
				// A holder whose cwd IS the glob's bound directory loses whatever the
				// glob matches there: removing a directory takes that session's work
				// with it, while plain files are only files (F-1). This separates
				// `rm -rf ./*` (blocks) from `rm -rf ./*.log` (allows) at a live root.
				const atBound = bound === null ? [] : ctx.holders.filter((holder) => holder.path === bound);
				if (atBound.length > 0) {
					const directories = matches.filter(isDirectory);
					if (directories.length > 0) {
						return blockReason(
							ctx.describe(atBound),
							`${kind} would remove ${directories.length} director${directories.length === 1 ? "y" : "ies"} inside ${bound}, where a live process is working.`,
							ctx.warnings,
						);
					}
					return null;
				}
				for (const match of matches) {
					const reason = check(match, opCwd, kind);
					if (reason !== null) return reason;
				}
				return null;
			}
			if (bound === null) {
				// A target with no bound can reach any tree (F-2).
				if (ctx.globalLiveHolders.length === 0) return null;
				return blockReason(
					ctx.describe(ctx.globalLiveHolders),
					`The target ${JSON.stringify(target)} cannot be bounded statically: use a literal path, or stop the live holder first.`,
					ctx.warnings,
				);
			}
			// Any holder under the bound, or a live worktree inside it, is at risk.
			// A bound that merely contains a nested live worktree is not (N1, N5, R1).
			const found = ctx.atRisk(bound);
			if (found.length === 0) return null;
			return blockReason(ctx.describe(found), `The target ${JSON.stringify(target)} resolves inside or around ${bound}.`, ctx.warnings);
		}
		const resolved = isAbsolute(target ?? "") ? canonicalPath(target ?? "") : opCwd ? canonicalPath(resolve(opCwd, target ?? "")) : null;
		if (!resolved) {
			const liveTreeHolders = ctx.liveTreeHolders(opCwd);
			if (liveTreeHolders.length === 0) return null;
			return blockReason(
				[],
				`The target ${JSON.stringify(target)} is relative to a directory the guard could not resolve: use a literal path.`,
				ctx.warnings,
			);
		}
		// Another holder inside the target blocks, even when the target is the
		// caller's own worktree: only an empty own worktree may be removed.
		const found = ctx.holdersInside(resolved);
		if (found.length > 0) return blockReason(ctx.describe(found), `${kind} would remove ${resolved}.`, ctx.warnings);
		// A path inside a live worktree is that session's working tree too.
		const insideLive = ctx.livePaths.filter((path) => isInside(resolved, path));
		const nested = insideLive.flatMap((path) => ctx.holdersInside(path));
		if (nested.length > 0) {
			return blockReason(ctx.describe(nested), `${kind} would remove ${resolved}, inside the live worktree ${insideLive.join(", ")}.`, ctx.warnings);
		}
		return null;
	};

	for (const operation of operations) {
		const opCwd = operation.cwd === undefined ? ctx.cwd : operation.cwd;
		if (operation.targets.length === 0) {
			if (ctx.globalLiveHolders.length === 0) continue;
			return blockReason(
				ctx.describe(ctx.globalLiveHolders),
				`${operation.kind} has no statically known target: use a literal path.`,
				ctx.warnings,
			);
		}
		for (const target of operation.targets) {
			const reason = check(target, opCwd, operation.kind);
			if (reason) return reason;
		}
	}

	return null;
}

/**
 * Decide one Bash command. Returns null to allow, or the block reason.
 * Exported so the tests exercise the guard without a Pi runtime.
 */
export function worktreeGuardReason(
	command: string,
	cwd: string = process.cwd(),
	options: WorktreeGuardOptions = {},
): string | null {
	if (!command || command.trim() === "") return null;
	// Fast path: no removal shape, so /proc and tmux are never touched.
	if (removalOperations(command, 0, cwd).length === 0) return null;

	const ownPids = callerProcessIds();
	const ownRoot = worktreeRoot(cwd);
	const cwds = options.cwds ?? readProcessCwds("/proc");
	const { panes, warnings } = options.panes
		? { panes: options.panes, warnings: [] as string[] }
		: readTmuxPanes({ procRoot: "/proc", tmuxSockets: options.tmuxSockets });
	// Every holder, whatever repository it works in: a target is judged against the
	// holders themselves, never against a list from the caller's repo, so a
	// removal aimed at another repo's worktrees is judged the same (R1).
	const holders: WorktreeHolder[] = [];
	const seen = new Set<string>();
	const addHolder = (holder: WorktreeHolder) => {
		// A pane holder and its process holder share pid and path; the kind keeps both.
		const key = `${holder.kind}\0${holder.pid}\0${holder.path}`;
		if (seen.has(key)) return;
		seen.add(key);
		holders.push(holder);
	};
	// readProcessCwds keys by cwd path and holds the pids seen there.
	for (const [path, pids] of cwds) {
		for (const pid of pids) {
			if (ownPids.has(pid)) continue;
			addHolder({ kind: "process", pid, command: "", path });
		}
	}
	for (const pane of panes) {
		if (pane.panePid && ownPids.has(pane.panePid)) continue;
		for (const path of [pane.panePath, pane.agentWorktree]) {
			if (!path) continue;
			addHolder({
				kind: "pane",
				pid: pane.panePid ?? 0,
				command: pane.paneCommand ?? "",
				pane: pane.paneId,
				path,
				socket: pane.socket,
			});
		}
	}
	// The command line of a holder is read only when a block is built. Sorted by
	// pid so the ten lines a refusal keeps name the same culprits every time
	// (CORE-2911).
	const describe = (list: readonly WorktreeHolder[]) =>
		formatWorktreeHolders(
			[...list]
				.sort((a, b) => a.pid - b.pid)
				.map((holder) => (holder.command ? holder : { ...holder, command: readProcessCommand(holder.pid) })),
		);
	const holdersInside = (path: string) => holders.filter((holder) => isInside(holder.path, path));
	// The worktrees that are live now: this repo's registered worktrees, every
	// pane's agent worktree, and any worktree a holder's cwd names. A worktree is
	// live when a holder works inside it, and a holder in a nested worktree does
	// not make its parent live (N1).
	const worktreePaths = new Set(panes.map((pane) => pane.agentWorktree).filter(Boolean));
	const derived: string[] = [];
	for (const holder of holders) {
		const match = holder.path.match(/^(.*\/\.xtrm\/worktrees\/[^/]+)(?:\/|$)/);
		if (match) derived.push(match[1]);
	}
	// A linked worktree has a `.git` file; a main checkout has a `.git` directory
	// and is never disposable, so it is not live for a bounded target (N1).
	const isLinked = (path: string) => {
		try {
			return lstatSync(`${path}/.git`).isFile();
		} catch {
			return false;
		}
	};
	const managed = (path: string) => isLinked(path) || derived.some((worktree) => canonicalPath(worktree) === path);
	const registeredCache = new Map<string, string[]>();
	const ownRootCache = new Map<string, string | null>();
	const registeredFor = (dir: string) => {
		if (!registeredCache.has(dir)) registeredCache.set(dir, registeredWorktrees(dir).map((path) => canonicalPath(path)));
		return registeredCache.get(dir) ?? [];
	};
	const ownRootFor = (dir: string) => {
		if (!ownRootCache.has(dir)) ownRootCache.set(dir, worktreeRoot(dir));
		return ownRootCache.get(dir) ?? null;
	};
	const candidates = [...new Set([...registeredFor(cwd), ...[...worktreePaths], ...derived])].map((path) => canonicalPath(path));
	// Only the caller's own process chain is exempt (the holders list already
	// excludes ownPids). Another session's holder inside the caller's own worktree
	// still makes that tree live: `rm -rf ./dist/$CONFIG` must see it (review
	// follow-up).
	const livePaths = candidates.filter((path) => managed(path)
		&& holders.some((holder) => isInside(holder.path, path)));
	const globalLiveHolders = [...new Set(livePaths.flatMap((path) => holdersInside(path)))];
	// A target with no bound is checked against the worktrees the command itself
	// reaches: the list of the repo it runs in (`git -C other`, `env -C`) and the
	// panes. Outside a repo there is no list, so any live managed worktree is
	// reachable (R1, F-2).
	const liveTreeHolders = (dir: string | null) => {
		const registered = registeredFor(dir ?? cwd);
		const localLive = registered.length > 0 || ownRootFor(dir ?? cwd) !== null
			? livePaths.filter((path) => registered.includes(path) || worktreePaths.has(path))
			: livePaths;
		return [...new Set(localLive.flatMap((path) => holdersInside(path)))];
	};
	// A bound is at risk when a holder works under it, or when it is, contains, or
	// is contained by a live worktree (R1). A tree that only contains a nested live
	// worktree is not at risk: `rm -rf dist/*` is allowed anywhere.
	const atRisk = (bound: string) =>
		holders.filter((holder) =>
			isInside(holder.path, bound)
			|| livePaths.some((path) => (isInside(bound, path) || isInside(path, bound)) && isInside(holder.path, path)));

	const ctx: EvaluationContext = {
		cwd,
		ownRoot,
		holders,
		describe,
		holdersInside,
		atRisk,
		livePaths,
		globalLiveHolders,
		liveTreeHolders,
		warnings,
	};
	return evaluateCommand(command, ctx);
}

export default function worktreeGuardExtension(pi: ExtensionAPI): void {
	pi.on("tool_call", async (event, ctx) => {
		if (!isToolCallEventType("bash", event)) return;
		try {
			const reason = worktreeGuardReason(event.input.command, ctx.cwd);
			if (reason) return { block: true, reason };
		} catch {
			// Fail open on a detection error: the guard must never wedge a session.
		}
		return;
	});
}
