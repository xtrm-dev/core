/**
 * Expected-skip config for `xt review merge-ready` (CORE-2989).
 *
 * A repository may declare, per PR base branch, check names that are expected
 * to be SKIPPED on every PR to that branch (for example a job-level `if:` that
 * only runs on promotion PRs). The file lives at
 * `.xtrm/config/merge-ready.json` and is read from the PR's base branch, never
 * from the PR head, so a PR cannot whitelist its own skips.
 *
 * Every failure path fails closed: a missing, unreadable or invalid config
 * yields no expected skips.
 */

import type { Runner } from './review-prepare/runner.js';

export const MERGE_READY_CONFIG_PATH = '.xtrm/config/merge-ready.json';

export interface MergeReadyConfig {
    /** Base branch name -> check names that are expected to be skipped. */
    expectedSkips: Record<string, string[]>;
}

/** Parse and validate the config. Returns null on invalid JSON or shape. */
export function parseMergeReadyConfig(raw: string): MergeReadyConfig | null {
    let data: unknown;
    try {
        data = JSON.parse(raw);
    } catch {
        return null;
    }
    if (data === null || typeof data !== 'object' || Array.isArray(data)) return null;
    const expected = (data as { expectedSkips?: unknown }).expectedSkips;
    if (expected === undefined) return { expectedSkips: {} };
    if (expected === null || typeof expected !== 'object' || Array.isArray(expected)) return null;
    // Null-prototype: a branch named `__proto__` must land as an own key,
    // not through the Object.prototype setter (CORE-2990).
    const expectedSkips: Record<string, string[]> = Object.create(null) as Record<string, string[]>;
    for (const [branch, names] of Object.entries(expected as Record<string, unknown>)) {
        if (!Array.isArray(names) || names.some((name) => typeof name !== 'string' || name.trim() === '')) return null;
        expectedSkips[branch] = names.slice() as string[];
    }
    return { expectedSkips };
}

/** The expected-skip names declared for one base branch; empty when absent or invalid. Never throws. */
export function expectedSkipsForBranch(config: MergeReadyConfig | null, branch: string): Set<string> {
    if (!config) return new Set();
    // Own-key lookup only (CORE-2990): on a plain object, `constructor` /
    // `toString` / `__proto__` resolve through the prototype chain, and
    // `new Set(<function>)` throws, breaking the never-throws contract.
    if (!Object.hasOwn(config.expectedSkips, branch)) return new Set();
    const names = config.expectedSkips[branch];
    return new Set(Array.isArray(names) ? names : []);
}

/**
 * Read `.xtrm/config/merge-ready.json` from the PR's base branch through `gh api`.
 * Returns an empty set when the file is missing, unreadable or invalid.
 */
export function readExpectedSkips(
    run: Runner,
    cwd: string,
    repo: string,
    base: string,
    timeoutMs: number,
): Set<string> {
    const endpoint = `repos/${repo}/contents/${MERGE_READY_CONFIG_PATH}?ref=${encodeURIComponent(base)}`;
    const r = run('gh', ['api', '-H', 'Accept: application/vnd.github.raw', endpoint], { cwd, timeoutMs });
    if (r.status !== 0) return new Set();
    return expectedSkipsForBranch(parseMergeReadyConfig(r.stdout), base);
}
