import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnRunner, type Runner } from './runner.js';
import {
    DEFAULT_BUDGET_MS,
    defaultScratch,
    makeTreeExtractor,
    readDiff,
    repoRootOf,
    resolveSubject,
    type ReviewContext,
} from './context.js';
import { summarizeDiff } from './diff.js';
import { runCiStep } from './ci.js';
import { ocrScriptCandidates, runOcrStep } from './ocr.js';
import { analyzeSymbols, runImpactStep, type SymbolAnalysis } from './impact.js';
import { runDeadCodeStep } from './deadcode.js';
import { scanMarkers } from './markers.js';
import { redactDeep, redactText } from './redact.js';
import { renderSummary } from './summary.js';
import { BUNDLE_SCHEMA_ID, ReviewInputError, type NotRun, type ReviewBundle, type StepResult } from './types.js';

export interface PrepareOptions {
    cwd: string;
    pr?: number;
    from?: string;
    to?: string;
    repo?: string;
    out?: string;
    version?: string | null;
    run?: Runner;
    now?: () => number;
    budgetMs?: number;
    /** Override the OCR script lookup (tests). */
    ocrScripts?: string[];
}

export interface PrepareResult {
    outDir: string;
    bundlePath: string;
    summaryPath: string;
    bundle: ReviewBundle;
}

export function validateInputs(o: Pick<PrepareOptions, 'pr' | 'from' | 'to'>): void {
    const hasPr = o.pr !== undefined;
    const hasRange = o.from !== undefined || o.to !== undefined;
    if (hasPr && hasRange) throw new ReviewInputError('give either <pr> or --from/--to, not both');
    if (!hasPr && !hasRange) throw new ReviewInputError('give a pull request number, or --from <base> --to <head>');
    if (hasPr && (!Number.isInteger(o.pr) || (o.pr as number) <= 0)) throw new ReviewInputError(`invalid pull request number: ${o.pr}`);
    if (hasRange && (!o.from || !o.to)) throw new ReviewInputError('--from and --to must be given together');
}

/** Contain a step: an exception becomes a not_run entry, never an abort. */
function guarded<T>(fn: () => StepResult<T>): StepResult<T> {
    try {
        return fn();
    } catch (e) {
        return { status: 'not_run', reason: `error: ${(e as Error).message}`.slice(0, 300) };
    }
}

function defaultOutDir(subject: ReviewBundle['subject']): string {
    const name = subject.pr ? `pr-${subject.pr}-${subject.head.slice(0, 8)}` : `range-${subject.base.slice(0, 8)}-${subject.head.slice(0, 8)}`;
    return path.join(os.homedir(), '.xtrm', 'cache', 'review-prepare', name);
}

export function prepareReview(opts: PrepareOptions): PrepareResult {
    validateInputs(opts);
    const run = opts.run ?? spawnRunner;
    const now = opts.now ?? (() => Date.now());
    const repoRoot = repoRootOf(run, opts.cwd);
    const { subject, pr } = resolveSubject(run, repoRoot, { pr: opts.pr, from: opts.from, to: opts.to, repo: opts.repo });
    const outDir = path.resolve(opts.out ?? defaultOutDir(subject));
    fs.mkdirSync(outDir, { recursive: true });
    const scratch = defaultScratch();

    try {
        const ctx: ReviewContext = {
            run, repoRoot, scratch, outDir, now,
            deadline: now() + (opts.budgetMs ?? DEFAULT_BUDGET_MS),
            subject, pr, files: [], ghRepo: opts.repo ?? null,
            tree: makeTreeExtractor(run, repoRoot, scratch),
            ocrScriptCandidates: opts.ocrScripts ?? ocrScriptCandidates(repoRoot),
        };

        let diff: ReviewBundle['diff'];
        let diffError: string | null = null;
        try {
            ctx.files = readDiff(run, repoRoot, subject);
            diff = summarizeDiff(ctx.files);
        } catch (e) {
            diffError = `diff unavailable: ${(e as Error).message}`.slice(0, 300);
            diff = { status: 'not_run', reason: diffError };
        }
        const needsDiff = <T>(fn: () => StepResult<T>): StepResult<T> => (diffError ? { status: 'not_run', reason: diffError } : guarded(fn));

        // Serial on purpose: one heavy process at a time.
        const ci = guarded(() => runCiStep(ctx));
        const ocr = needsDiff(() => runOcrStep(ctx));

        let analysis: SymbolAnalysis | { error: string };
        try {
            if (diffError) throw new Error(diffError);
            analysis = analyzeSymbols(ctx);
        } catch (e) {
            analysis = { error: `error: ${(e as Error).message}`.slice(0, 300) };
        }
        const impact = 'error' in analysis
            ? ({ status: 'not_run', reason: analysis.error } as NotRun)
            : guarded(() => runImpactStep(ctx, analysis as SymbolAnalysis));
        const deadCode = needsDiff(() => runDeadCodeStep(ctx, analysis));
        const markers = needsDiff(() => scanMarkers(ctx.files));

        const roots = { repoRoot, scratch };
        const raw: ReviewBundle = {
            schema: BUNDLE_SCHEMA_ID,
            generated_at: new Date(now()).toISOString(),
            tool: { name: 'xt review prepare', version: opts.version ?? null },
            subject, diff,
            steps: { ci, ocr, impact, dead_code: deadCode, markers },
        };
        const bundle = redactDeep(raw, roots);
        const bundlePath = path.join(outDir, 'bundle.json');
        const summaryPath = path.join(outDir, 'summary.md');
        fs.writeFileSync(bundlePath, `${JSON.stringify(bundle, null, 2)}\n`);
        fs.writeFileSync(summaryPath, redactText(renderSummary(bundle), roots));
        return { outDir, bundlePath, summaryPath, bundle };
    } finally {
        fs.rmSync(scratch, { recursive: true, force: true });
    }
}
