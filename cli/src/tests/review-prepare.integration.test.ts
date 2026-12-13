import AjvImport from 'ajv';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { prepareReview, validateInputs } from '../core/review-prepare/prepare.js';
import { BUNDLE_JSON_SCHEMA } from '../core/review-prepare/schema.js';
import { spawnRunner, type RunResult, type Runner } from '../core/review-prepare/runner.js';
import { ReviewInputError, type ReviewBundle } from '../core/review-prepare/types.js';

const MARKER_WORD = 'TO' + 'DO';
// The cli workspace ships ast-grep as a devDependency, so these tests run for real in CI.
const BIN_DIRS = [path.resolve(__dirname, '../../node_modules/.bin'), path.resolve(__dirname, '../../../node_modules/.bin')];

const hermeticEnv = { ...process.env, PATH: `${BIN_DIRS.join(path.delimiter)}${path.delimiter}${process.env.PATH ?? ''}` };
const hasAstGrep = spawnRunner('ast-grep', ['--version'], { env: hermeticEnv }).status === 0;

const MISSING = (cmd: string): RunResult => ({ status: null, stdout: '', stderr: '', error: `${cmd} not found on PATH`, timedOut: false });

/** Real git/tar/ast-grep; every other tool is absent, so the run does not depend on the host. */
function hermeticRunner(gh?: (args: string[]) => RunResult | undefined): Runner {
    return (cmd, args, opts) => {
        if (cmd === 'gh') return gh?.(args) ?? MISSING('gh');
        if (['git', 'tar', 'ast-grep'].includes(cmd)) return spawnRunner(cmd, args, { ...opts, env: hermeticEnv });
        return MISSING(cmd);
    };
}

let repo = '';
let baseSha = '';
let headSha = '';
let outRoot = '';

const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();
const write = (rel: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
    fs.writeFileSync(path.join(repo, rel), text);
};

beforeAll(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-fixture-'));
    outRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-out-'));
    git('init', '-q', '-b', 'main');
    write('src/lib.ts', [
        'export function helper(n: number): number {',
        '  return n + 1;',
        '}',
        '',
        'export function preExistingUnused(): number {',
        '  return 42;',
        '}',
        '',
    ].join('\n'));
    write('src/main.ts', [
        "import { helper } from './lib';",
        '',
        'export function run(): number {',
        '  return helper(1);',
        '}',
        '',
        'export function entry(): number {',
        '  return run();',
        '}',
        '',
    ].join('\n'));
    git('add', '-A');
    git('commit', '-q', '-m', 'base');
    baseSha = git('rev-parse', 'HEAD');

    // Head: run() stops calling helper (its last caller), lib.ts gains a function nobody calls, and a marker is added.
    write('src/main.ts', [
        "import { helper } from './lib';",
        '',
        'export function run(): number {',
        `  return 2; // ${MARKER_WORD}: restore the helper call`,
        '}',
        '',
        'export function entry(): number {',
        '  return run();',
        '}',
        '',
    ].join('\n'));
    write('src/lib.ts', [
        'export function helper(n: number): number {',
        '  return n + 1;',
        '}',
        '',
        'export function preExistingUnused(): number {',
        '  return 42;',
        '}',
        '',
        'export function freshUnused(): number {',
        '  return 7;',
        '}',
        '',
    ].join('\n'));
    git('add', '-A');
    git('commit', '-q', '-m', 'head');
    headSha = git('rev-parse', 'HEAD');
});

afterAll(() => {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(outRoot, { recursive: true, force: true });
});

// ajv ships as CJS; under NodeNext the default export is the constructor at runtime.
type AjvValidate = ((data: unknown) => boolean) & { errors?: unknown };
type AjvCtor = new (opts?: Record<string, unknown>) => { compile: (schema: unknown) => AjvValidate };
const Ajv = AjvImport as unknown as AjvCtor;
const ajv = new Ajv({ allErrors: true, strict: false });
const validate = ajv.compile(BUNDLE_JSON_SCHEMA);

function expectValid(bundle: unknown): void {
    const ok = validate(bundle);
    expect(ok ? [] : validate.errors, 'bundle.json must validate against the schema').toEqual([]);
}

describe.skipIf(!hasAstGrep)('xt review prepare on a fixture repository', () => {
    it('reports the function whose last caller the diff removed and the new unused function, not the pre-existing one', () => {
        const res = prepareReview({ cwd: repo, from: baseSha, to: headSha, out: path.join(outRoot, 'range'), run: hermeticRunner(), ocrScripts: [] });
        const dc = res.bundle.steps.dead_code;
        if (dc.status !== 'ok') throw new Error(dc.reason);
        const byName = Object.fromEntries(dc.orphans.map(o => [o.name, o]));
        expect(byName.helper).toMatchObject({ reason: 'last_caller_removed', file: 'src/lib.ts', method: 'ast-grep-sweep' });
        expect(byName.freshUnused).toMatchObject({ reason: 'defined_by_diff', file: 'src/lib.ts' });
        expect(dc.orphans.map(o => o.name)).not.toContain('preExistingUnused');
        // run() was modified and entry() still calls it: not an orphan.
        expect(dc.orphans.map(o => o.name)).not.toContain('run');
        expect(dc.orphans_method).toBe('ast-grep-sweep');
    });

    it('lists the changed symbols with their callers and says the impact came from the sweep', () => {
        const res = prepareReview({ cwd: repo, from: baseSha, to: headSha, out: path.join(outRoot, 'range2'), run: hermeticRunner(), ocrScripts: [] });
        const im = res.bundle.steps.impact;
        if (im.status !== 'ok') throw new Error(im.reason);
        expect(im.method).toBe('ast-grep-sweep');
        expect(im.fallback_reason).toMatch(/codegraph unavailable/);
        expect(im.index_commit).toBeNull();
        const run = im.symbols.find(s => s.name === 'run');
        expect(run).toMatchObject({ change: 'modified', caller_count: 1 });
        expect(run?.callers[0]).toMatchObject({ file: 'src/main.ts' });
        expect(im.symbols.find(s => s.name === 'freshUnused')).toMatchObject({ change: 'defined', caller_count: 0 });
    });

    it('writes a schema-valid bundle.json and a summary.md that lists every step, with the missing tools as not_run', () => {
        const res = prepareReview({ cwd: repo, from: baseSha, to: headSha, out: path.join(outRoot, 'range3'), run: hermeticRunner(), ocrScripts: [], version: '9.9.9' });
        const onDisk = JSON.parse(fs.readFileSync(res.bundlePath, 'utf8')) as ReviewBundle;
        expectValid(onDisk);
        expect(onDisk.schema).toBe('xt.review.bundle/1');
        expect(onDisk.tool.version).toBe('9.9.9');
        expect(onDisk.steps.ci).toEqual({ status: 'not_run', reason: 'no pull request in --from/--to mode' });
        expect(onDisk.steps.ocr).toMatchObject({ status: 'not_run' });
        const tools = onDisk.steps.dead_code.status === 'ok' ? onDisk.steps.dead_code.tools : [];
        expect(tools.map(t => t.tool)).toEqual(['knip', 'vulture', 'cargo']);
        expect(onDisk.steps.markers).toMatchObject({ status: 'ok', total: 1 });
        const summary = fs.readFileSync(res.summaryPath, 'utf8');
        for (const heading of ['## CI', '## OCR preflight', '## Impact', '## Dead code introduced by the diff', '## Markers added by the diff', '## Steps not run']) {
            expect(summary).toContain(heading);
        }
        expect(summary).toContain('last_caller_removed');
        expect(summary).toContain('ast-grep caller sweep');
    });

    it('keeps secrets and absolute host paths out of bundle.json and summary.md', () => {
        const res = prepareReview({ cwd: repo, from: baseSha, to: headSha, out: path.join(outRoot, 'range4'), run: hermeticRunner(), ocrScripts: [] });
        for (const file of [res.bundlePath, res.summaryPath]) {
            const text = fs.readFileSync(file, 'utf8');
            expect(text).not.toContain(repo);
            expect(text).not.toContain(os.tmpdir());
            expect(text).not.toContain(os.homedir());
            expect(text).not.toMatch(/\/(home|Users)\/[A-Za-z0-9._-]+/);
        }
    });

    it('does not write into the repository it reviews', () => {
        const before = git('status', '--porcelain') + git('rev-parse', 'HEAD') + git('stash', 'list');
        prepareReview({ cwd: repo, from: baseSha, to: headSha, out: path.join(outRoot, 'range5'), run: hermeticRunner(), ocrScripts: [] });
        expect(git('status', '--porcelain') + git('rev-parse', 'HEAD') + git('stash', 'list')).toBe(before);
    });

    it('runs the pull-request mode through gh: CI rollup, required flag and failing log', () => {
        const gh = (args: string[]): RunResult | undefined => {
            const ok = (stdout: string): RunResult => ({ status: 0, stdout, stderr: '', error: null, timedOut: false });
            if (args[0] === 'pr' && args[1] === 'view') {
                return ok(JSON.stringify({
                    number: 12, title: 'fixture change', url: 'https://github.com/o/r/pull/12', state: 'MERGED',
                    baseRefOid: baseSha, headRefOid: headSha,
                    statusCheckRollup: [
                        { __typename: 'CheckRun', name: 'test', workflowName: 'CI', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://github.com/o/r/actions/runs/5/job/6' },
                        { __typename: 'CheckRun', name: 'lint', workflowName: 'CI', status: 'COMPLETED', conclusion: 'SUCCESS', detailsUrl: 'https://github.com/o/r/actions/runs/5/job/7' },
                    ],
                }));
            }
            if (args[0] === 'pr' && args[1] === 'checks') return ok(JSON.stringify([{ name: 'test' }]));
            if (args[0] === 'run' && args[1] === 'view') return ok(`test\tRun tests\t2026-12-13T00:00:00Z AssertionError: expected 1 to be 2\n  at ${repo}/src/main.ts:4\n`);
            return undefined;
        };
        const res = prepareReview({ cwd: repo, pr: 12, repo: 'o/r', out: path.join(outRoot, 'pr'), run: hermeticRunner(gh), ocrScripts: [] });
        expectValid(res.bundle);
        expect(res.bundle.subject).toMatchObject({ mode: 'pr', pr: 12, base: baseSha, head: headSha, state: 'MERGED' });
        const ci = res.bundle.steps.ci;
        if (ci.status !== 'ok') throw new Error(ci.reason);
        expect(ci.counts).toMatchObject({ success: 1, failure: 1 });
        expect(ci.checks.find(c => c.name === 'test')).toMatchObject({ required: true, state: 'failure' });
        expect(ci.failing_logs[0].excerpt).toContain('AssertionError: expected 1 to be 2');
        expect(ci.failing_logs[0].excerpt).toContain('<repo>/src/main.ts:4');
        expect(fs.readFileSync(res.summaryPath, 'utf8')).toContain('### Failing log: test');
    });

    it('survives a tool crash: a failing step becomes not_run and the run still exits cleanly', () => {
        const crashing: Runner = (cmd, args, opts) => {
            if (cmd === 'ast-grep') return { status: 2, stdout: '', stderr: 'segfault', error: null, timedOut: false };
            return hermeticRunner()(cmd, args, opts);
        };
        const res = prepareReview({ cwd: repo, from: baseSha, to: headSha, out: path.join(outRoot, 'crash'), run: crashing, ocrScripts: [] });
        expectValid(res.bundle);
        expect(res.bundle.steps.impact).toMatchObject({ status: 'not_run' });
        expect(res.bundle.steps.markers).toMatchObject({ status: 'ok', total: 1 });
        const dc = res.bundle.steps.dead_code;
        if (dc.status !== 'ok') throw new Error(dc.reason);
        expect(dc.orphans_not_run).toMatch(/ast-grep/);
    });
});

describe('xt review prepare input validation', () => {
    it('rejects missing, conflicting and half-given inputs', () => {
        expect(() => validateInputs({})).toThrow(ReviewInputError);
        expect(() => validateInputs({ pr: 3, from: 'a', to: 'b' })).toThrow(/either/);
        expect(() => validateInputs({ from: 'a' })).toThrow(/together/);
        expect(() => validateInputs({ pr: 0 })).toThrow(/invalid pull request/);
        expect(() => validateInputs({ pr: 5 })).not.toThrow();
        expect(() => validateInputs({ from: 'a', to: 'b' })).not.toThrow();
    });

    it('raises an input error for an unresolvable ref', () => {
        expect(() => prepareReview({ cwd: os.tmpdir(), from: 'nope', to: 'nope2', run: hermeticRunner() })).toThrow(ReviewInputError);
    });
});
