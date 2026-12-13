import { Command } from 'commander';
import kleur from 'kleur';
import { prepareReview } from '../core/review-prepare/prepare.js';
import { ReviewInputError } from '../core/review-prepare/types.js';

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

    return review;
}
