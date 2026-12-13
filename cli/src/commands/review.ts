import { Command } from 'commander';
import kleur from 'kleur';
import { prepareReview } from '../core/review-prepare/prepare.js';
import { ReviewInputError } from '../core/review-prepare/types.js';
import { spawnRunner } from '../core/review-prepare/runner.js';
import { DEFAULT_API_BASE, GitHubAppError, mintInstallationToken, repoOwner } from '../core/github-apps.js';
import { appSlugForRole, explainAgentRole, loadRoleMap } from '../core/identity-roles.js';
import { findRealGh } from '../core/gh-shim.js';
import { mergeGuardEnabled } from '../core/merge-guard.js';
import { mergeReadySweep, readHostMemory, type MergeReadyDeps, type SweepResult } from '../core/merge-ready.js';
import type { RiskClass } from '../core/review-classify.js';

interface PrepareCliOptions {
    repo?: string;
    from?: string;
    to?: string;
    out?: string;
    json?: boolean;
}

function parsePr(raw: string | undefined): number | undefined {
    if (raw === undefined) return undefined;
    const cleaned = raw.replace(/^#/, '');
    if (!/^\d+$/.test(cleaned)) throw new ReviewInputError(`invalid pull request number: ${raw}`);
    return Number(cleaned);
}

interface MergeReadyCliOptions {
    repo?: string;
    dryRun?: boolean;
    method: string;
    classes: string;
    json?: boolean;
}

function parsePrList(raw: string[]): number[] {
    return raw.map((value) => {
        const n = parsePr(value);
        if (n === undefined) throw new ReviewInputError(`invalid pull request number: ${value}`);
        return n;
    });
}

function parseClasses(raw: string): RiskClass[] {
    const classes = raw.split(',').map((c) => c.trim().toLowerCase()).filter(Boolean);
    for (const c of classes) {
        if (c !== 'low' && c !== 'standard' && c !== 'high') throw new ReviewInputError(`unknown risk class: ${c}`);
    }
    if (classes.length === 0) throw new ReviewInputError('--classes needs at least one class');
    return classes as RiskClass[];
}

function renderSweep(result: SweepResult): void {
    console.log(kleur.bold(`xt review merge-ready ${result.repo}`));
    if (result.error) console.log(`  ${kleur.red('✗')} ${result.error}`);
    for (const o of result.outcomes) {
        const mark = o.status === 'merged' ? kleur.green('✓')
            : o.status === 'would_merge' ? kleur.cyan('→')
                : o.status === 'error' ? kleur.red('✗') : kleur.yellow('○');
        console.log(`  ${mark} #${o.pr} ${o.code}: ${o.detail}`);
        if (o.receiptError) console.log(`    ${kleur.yellow('warning')}: merged, but the Journal receipt failed: ${o.receiptError}`);
    }
    if (!result.error && result.outcomes.length === 0) console.log('  no open pull requests');
}

export function createReviewCommand(version: string | null = null): Command {
    const review = new Command('review').description('Deterministic review support for pull requests');

    review
        .command('prepare [pr]')
        .description('Write a review evidence bundle (bundle.json + summary.md): CI, OCR preflight, impact, dead code introduced by the diff, markers')
        .option('--repo <owner/repo>', 'Repository for the pull request (default: inferred by gh)')
        .option('--from <base>', 'Base ref for a commit range (use with --to instead of <pr>)')
        .option('--to <head>', 'Head ref for a commit range')
        .option('--out <dir>', 'Output directory (default: ~/.xtrm/cache/review-prepare/<name>)')
        .option('--json', 'Print the bundle to stdout instead of the summary path', false)
        .action((prArg: string | undefined, opts: PrepareCliOptions) => {
            try {
                const result = prepareReview({
                    cwd: process.cwd(),
                    pr: parsePr(prArg),
                    from: opts.from,
                    to: opts.to,
                    repo: opts.repo,
                    out: opts.out,
                    version,
                });
                if (opts.json) {
                    console.log(JSON.stringify(result.bundle, null, 2));
                    return;
                }
                const steps = Object.entries(result.bundle.steps)
                    .map(([name, s]) => `${s.status === 'ok' ? kleur.green('✓') : kleur.yellow('○')} ${name}${s.status === 'ok' ? '' : kleur.dim(` (${s.reason})`)}`);
                console.log(kleur.bold('xt review prepare'));
                for (const line of steps) console.log(`  ${line}`);
                console.log(`  bundle:  ${result.bundlePath}`);
                console.log(`  summary: ${result.summaryPath}`);
            } catch (error) {
                if (error instanceof ReviewInputError) {
                    console.error(kleur.red(`xt review prepare: ${error.message}`));
                    process.exitCode = 2;
                    return;
                }
                throw error;
            }
        });

    review
        .command('merge-ready [prs...]')
        .description('Merge low and standard PRs that xtrm-reviewer[bot] approved at the current head with green CI, through the merge guard (CORE-2916)')
        .option('--repo <owner/repo>', 'Repository (default: inferred by gh)')
        .option('--dry-run', 'Report what would merge; merge nothing', false)
        .option('--method <method>', 'merge | squash | rebase', 'merge')
        .option('--classes <list>', 'Risk classes that may merge (high never does)', 'low,standard')
        .option('--json', 'Print the result as JSON', false)
        .action(async (prArgs: string[], opts: MergeReadyCliOptions) => {
            try {
                if (!['merge', 'squash', 'rebase'].includes(opts.method)) throw new ReviewInputError(`unknown merge method: ${opts.method}`);
                const classes = parseClasses(opts.classes);
                const prs = parsePrList(prArgs ?? []);
                const run = spawnRunner;
                const env = process.env;
                let repo = (opts.repo ?? '').trim();
                if (!repo) {
                    const inferred = run('gh', ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'], { cwd: process.cwd(), timeoutMs: 30_000 });
                    repo = inferred.status === 0 ? inferred.stdout.trim() : '';
                }
                if (!repoOwner(repo)) throw new ReviewInputError('pass --repo <owner/repo>; it could not be inferred');

                const map = loadRoleMap();
                if (!map) throw new ReviewInputError('the role map is invalid; the guard fails closed');
                // The reviewer role may not merge, and an unresolved role is treated like it.
                const { role, source } = explainAgentRole(env, map);
                if (role === 'reviewer' || source === 'unknown') {
                    throw new ReviewInputError(`the ${role ?? 'unresolved'} role may not merge`);
                }

                let token = '';
                if (mergeGuardEnabled(env)) {
                    try {
                        const account = repoOwner(repo) as string;
                        token = (await mintInstallationToken({ slug: appSlugForRole('reviewer', map), account }, { apiBase: DEFAULT_API_BASE })).token;
                    } catch (error) {
                        const detail = error instanceof GitHubAppError ? error.message : (error as Error).message;
                        throw new ReviewInputError(`cannot mint the reviewer token: ${detail}; the guard fails closed`);
                    }
                }
                const deps: MergeReadyDeps = {
                    run,
                    cwd: process.cwd(),
                    ghBinary: findRealGh() ?? 'gh',
                    env,
                    readMemory: readHostMemory,
                    guard: {
                        token,
                        apiBase: DEFAULT_API_BASE,
                        reviewerSlug: appSlugForRole('reviewer', map),
                        roleMap: map,
                        env,
                        cwd: process.cwd(),
                    },
                };
                const result = await mergeReadySweep({ repo, prs, dryRun: opts.dryRun === true, method: opts.method as 'merge' | 'squash' | 'rebase', classes }, deps);
                if (opts.json) console.log(JSON.stringify(result, null, 2));
                else renderSweep(result);
                if (result.error || result.outcomes.some((o) => o.status === 'error')) process.exitCode = 1;
            } catch (error) {
                if (error instanceof ReviewInputError) {
                    console.error(kleur.red(`xt review merge-ready: ${error.message}`));
                    process.exitCode = 2;
                    return;
                }
                throw error;
            }
        });

    return review;
}
