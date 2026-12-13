import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseUnifiedDiff, summarizeDiff } from '../core/review-prepare/diff.js';
import { scanMarkers } from '../core/review-prepare/markers.js';
import { classifyRollupItem, excerptFailedLog, runCiStep } from '../core/review-prepare/ci.js';
import { runOcrStep } from '../core/review-prepare/ocr.js';
import { chooseMethod } from '../core/review-prepare/impact.js';
import { parseCargo, parseKnip, parseVulture, runDeadCodeStep } from '../core/review-prepare/deadcode.js';
import { redactDeep, redactText } from '../core/review-prepare/redact.js';
import type { ReviewContext } from '../core/review-prepare/context.js';
import type { RunResult, Runner } from '../core/review-prepare/runner.js';

const MARKER_WORD = 'TO' + 'DO';
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);

const done = (stdout = '', status = 0, stderr = ''): RunResult => ({ status, stdout, stderr, error: null, timedOut: false });
const missing = (cmd: string): RunResult => ({ status: null, stdout: '', stderr: '', error: `${cmd} not found on PATH`, timedOut: false });

type Handler = (cmd: string, args: string[]) => RunResult | undefined;
function fakeRunner(handler: Handler): Runner & { calls: string[] } {
    const calls: string[] = [];
    const fn = ((cmd: string, args: string[]) => {
        calls.push(`${cmd} ${args.join(' ')}`);
        return handler(cmd, args) ?? missing(cmd);
    }) as Runner & { calls: string[] };
    fn.calls = calls;
    return fn;
}

let scratch = '';
beforeEach(() => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-steps-'));
});
afterEach(() => {
    fs.rmSync(scratch, { recursive: true, force: true });
});

function makeCtx(overrides: Partial<ReviewContext> = {}): ReviewContext {
    return {
        run: fakeRunner(() => undefined),
        repoRoot: scratch,
        scratch,
        outDir: path.join(scratch, 'out'),
        deadline: Date.now() + 100_000,
        now: () => Date.now(),
        subject: { mode: 'range', repo: null, pr: null, title: null, url: null, state: null, base: SHA_A, head: SHA_B, merge_base: SHA_A },
        pr: null,
        files: [],
        ghRepo: null,
        tree: () => { throw new Error('no tree in this test'); },
        ocrScriptCandidates: [],
        ...overrides,
    };
}

describe('parseUnifiedDiff', () => {
    const diff = [
        'diff --git a/src/a.ts b/src/a.ts',
        'index 111..222 100644',
        '--- a/src/a.ts',
        '+++ b/src/a.ts',
        '@@ -3,2 +3,3 @@ context',
        '-old one',
        '-old two',
        '+new one',
        `+// ${MARKER_WORD} later`,
        '+new three',
        '@@ -20 +21,0 @@',
        '-gone',
        'diff --git a/src/new.py b/src/new.py',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/src/new.py',
        '@@ -0,0 +1,2 @@',
        '+def f(): pass',
        '+',
        'diff --git a/old.js b/old.js',
        'deleted file mode 100644',
        '--- a/old.js',
        '+++ /dev/null',
        '@@ -1 +0,0 @@',
        '-x',
        'diff --git a/img.png b/img.png',
        'Binary files a/img.png and b/img.png differ',
    ].join('\n');

    it('numbers added lines in head and removed lines in base, with new-side ranges', () => {
        const files = parseUnifiedDiff(diff);
        expect(files.map(f => [f.path, f.status])).toEqual([
            ['src/a.ts', 'modified'], ['src/new.py', 'added'], ['old.js', 'deleted'], ['img.png', 'modified'],
        ]);
        const a = files[0];
        expect(a.added.map(l => l.line)).toEqual([3, 4, 5]);
        expect(a.removed.map(l => l.line)).toEqual([3, 4, 20]);
        expect(a.newRanges).toEqual([[3, 5]]);
        expect(files[2].removed).toHaveLength(1);
        expect(files[3].binary).toBe(true);
    });

    it('summarizes totals', () => {
        const s = summarizeDiff(parseUnifiedDiff(diff));
        expect(s.files_total).toBe(4);
        expect(s.added_total).toBe(5);
        expect(s.removed_total).toBe(4);
    });
});

describe('scanMarkers', () => {
    it('reports markers on added lines only, never pre-existing ones', () => {
        const files = parseUnifiedDiff([
            'diff --git a/a.ts b/a.ts',
            '--- a/a.ts',
            '+++ b/a.ts',
            '@@ -1,2 +1,2 @@',
            `-// ${MARKER_WORD} removed marker`,
            `+// ${MARKER_WORD}: new marker`,
            ' // untouched',
            '+const ok = 1;',
        ].join('\n'));
        const res = scanMarkers(files);
        expect(res).toMatchObject({ status: 'ok', total: 1, truncated: 0 });
        if (res.status !== 'ok') throw new Error('unreachable');
        expect(res.markers).toEqual([{ file: 'a.ts', line: 1, marker: MARKER_WORD, text: `// ${MARKER_WORD}: new marker` }]);
    });

    it('skips lock files and build output', () => {
        const files = parseUnifiedDiff([
            'diff --git a/package-lock.json b/package-lock.json',
            '--- a/package-lock.json',
            '+++ b/package-lock.json',
            '@@ -0,0 +1 @@',
            `+"x": "${MARKER_WORD}"`,
            'diff --git a/cli/dist/index.cjs b/cli/dist/index.cjs',
            '--- a/cli/dist/index.cjs',
            '+++ b/cli/dist/index.cjs',
            '@@ -0,0 +1 @@',
            `+// ${MARKER_WORD}`,
        ].join('\n'));
        expect(scanMarkers(files)).toMatchObject({ status: 'ok', total: 0 });
    });
});

describe('ci step', () => {
    it('is not_run outside a pull request', () => {
        expect(runCiStep(makeCtx())).toEqual({ status: 'not_run', reason: 'no pull request in --from/--to mode' });
    });

    it('classifies rollup items', () => {
        expect(classifyRollupItem({ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' }).state).toBe('success');
        expect(classifyRollupItem({ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'TIMED_OUT' }).state).toBe('failure');
        expect(classifyRollupItem({ __typename: 'CheckRun', status: 'IN_PROGRESS' }).state).toBe('pending');
        expect(classifyRollupItem({ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SKIPPED' }).state).toBe('skipped');
        expect(classifyRollupItem({ __typename: 'StatusContext', context: 'ci', state: 'ERROR' })).toMatchObject({ state: 'failure', kind: 'status_context' });
    });

    it('trims a failed log to the tail without prefixes or colour codes', () => {
        const raw = Array.from({ length: 200 }, (_, i) => `job\tstep\t2026-12-13T03:46:55.000Z \u001b[31mline ${i}\u001b[0m`).join('\n');
        const { excerpt, truncated } = excerptFailedLog(raw);
        const lines = excerpt.split('\n');
        expect(lines).toHaveLength(60);
        expect(lines[59]).toBe('line 199');
        expect(truncated).toBe(true);
    });

    function prCtx(run: Runner, rollup: unknown[]): ReviewContext {
        return makeCtx({
            run,
            pr: { number: 7, title: 't', url: 'u', state: 'OPEN', baseOid: SHA_A, headOid: SHA_B, rollup },
            ghRepo: 'o/r',
        });
    }

    it('lists conclusions, flags required checks and attaches the failing-step log', () => {
        const run = fakeRunner((cmd, args) => {
            if (args[0] === 'pr' && args[1] === 'checks') return done(JSON.stringify([{ name: 'test' }]));
            if (args[0] === 'run' && args[1] === 'view') return done('job\tstep\t2026-12-13T03:46:55Z boom: expected 1 got 2\n');
            return undefined;
        });
        const res = runCiStep(prCtx(run, [
            { __typename: 'CheckRun', name: 'test', workflowName: 'CI', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://github.com/o/r/actions/runs/11/job/22' },
            { __typename: 'CheckRun', name: 'lint', workflowName: 'CI', status: 'COMPLETED', conclusion: 'SUCCESS', detailsUrl: 'https://github.com/o/r/actions/runs/11/job/23' },
        ]));
        if (res.status !== 'ok') throw new Error(res.reason);
        expect(res.counts).toMatchObject({ success: 1, failure: 1 });
        expect(res.checks.find(c => c.name === 'test')).toMatchObject({ state: 'failure', required: true });
        expect(res.checks.find(c => c.name === 'lint')).toMatchObject({ required: false });
        expect(res.failing_logs).toEqual([{ check: 'test', excerpt: 'boom: expected 1 got 2', truncated: false, unavailable_reason: null }]);
        expect(run.calls).toContain('gh run view 11 --log-failed --job 22 --repo o/r');
    });

    it('keeps the step ok when the log or the required-check query fails', () => {
        const run = fakeRunner(() => done('', 1, 'HTTP 403'));
        const res = runCiStep(prCtx(run, [
            { __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://github.com/o/r/actions/runs/11/job/22' },
        ]));
        if (res.status !== 'ok') throw new Error(res.reason);
        expect(res.required_known).toBe(false);
        expect(res.checks[0].required).toBeNull();
        expect(res.failing_logs[0].excerpt).toBeNull();
        expect(res.failing_logs[0].unavailable_reason).toMatch(/gh run view --log-failed exited 1/);
    });

    it('treats "no required checks" as a known empty set', () => {
        const run = fakeRunner((_c, args) => (args[1] === 'checks' ? done('', 1, "no required checks reported on the 'x' branch") : undefined));
        const res = runCiStep(prCtx(run, [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' }]));
        if (res.status !== 'ok') throw new Error(res.reason);
        expect(res.required_known).toBe(true);
        expect(res.checks[0].required).toBe(false);
    });
});

describe('ocr step', () => {
    it('is not_run when the preflight script is not installed', () => {
        expect(runOcrStep(makeCtx({ ocrScriptCandidates: [path.join(scratch, 'nope.mjs')] })))
            .toEqual({ status: 'not_run', reason: 'ocr-preflight.mjs not found (engineering-quality skill not installed)' });
    });

    it('is not_run when ocr itself is missing', () => {
        const script = path.join(scratch, 'ocr-preflight.mjs');
        fs.writeFileSync(script, '');
        const res = runOcrStep(makeCtx({ ocrScriptCandidates: [script], run: fakeRunner(() => undefined) }));
        expect(res).toEqual({ status: 'not_run', reason: 'ocr is not installed' });
    });

    it('turns the preflight digest into the bundle entry and drops host paths', () => {
        const script = path.join(scratch, 'ocr-preflight.mjs');
        fs.writeFileSync(script, '');
        const digest = {
            mode: 'branch',
            reviewable: ['modified a.ts'],
            excluded_by_reason: { default_path: 2 },
            rule_groups: [{ group_id: 1, source: 'system', pattern: '*.ts', files: ['a.ts'], rule_head: '#### Typos', rule: 'long text' }],
            files: { preview: `${scratch}/ocr/preview.json`, rules: `${scratch}/ocr/rules.json` },
        };
        const run = fakeRunner(cmd => (cmd === 'ocr' ? done('ocr v1') : cmd === process.execPath ? done(JSON.stringify(digest)) : undefined));
        const res = runOcrStep(makeCtx({ ocrScriptCandidates: [script], run }));
        if (res.status !== 'ok') throw new Error(res.reason);
        expect(res.reviewable).toEqual(['modified a.ts']);
        expect(res.excluded_by_reason).toEqual({ default_path: 2 });
        expect(res.rule_groups[0]).toEqual({ group_id: 1, source: 'system', pattern: '*.ts', files: ['a.ts'], rule_head: '#### Typos' });
        expect(res.artifacts).toEqual({ preview: 'ocr/preview.json', rules: 'ocr/rules.json' });
        expect(JSON.stringify(res)).not.toContain(scratch);
    });

    it('is not_run with the reason when the preflight fails', () => {
        const script = path.join(scratch, 'ocr-preflight.mjs');
        fs.writeFileSync(script, '');
        const run = fakeRunner(cmd => (cmd === 'ocr' ? done('ocr v1') : done('', 1, 'ocr delegate preview failed: bad ref')));
        const res = runOcrStep(makeCtx({ ocrScriptCandidates: [script], run }));
        expect(res).toMatchObject({ status: 'not_run' });
        expect((res as { reason: string }).reason).toMatch(/bad ref/);
    });
});

describe('impact method gate', () => {
    /**
     * `codegraph status` as commander parses it: only --strict and --json are options, the project
     * path is a positional argument, and any other flag exits 1 with "unknown option".
     */
    const STATUS_OPTIONS = new Set(['--strict', '--json']);
    function codegraphStatus(args: string[], ok: (args: string[]) => RunResult): RunResult {
        if (args[0] !== 'status') return ok(args);
        const unknown = args.slice(1).find(a => a.startsWith('-') && !STATUS_OPTIONS.has(a));
        return unknown ? done('', 1, `error: unknown option '${unknown}'`) : ok(args);
    }

    it('falls back to the sweep when codegraph is not installed', () => {
        const c = chooseMethod(makeCtx({ run: fakeRunner(() => undefined) }));
        expect(c).toMatchObject({ method: 'ast-grep-sweep', index: null });
        expect(c.reason).toMatch(/codegraph unavailable/);
    });

    it('falls back when codegraph status --strict does not exit 0', () => {
        const c = chooseMethod(makeCtx({ run: fakeRunner(cmd => (cmd === 'codegraph' ? done('', 1) : undefined)) }));
        expect(c.method).toBe('ast-grep-sweep');
        expect(c.reason).toMatch(/status --strict exited 1/);
    });

    it('keeps codegraph\'s own error, so a rejected argument is not reported as a stale index', () => {
        const run = fakeRunner(cmd => (cmd === 'codegraph' ? done('', 1, "error: unknown option '--path'\n") : undefined));
        const c = chooseMethod(makeCtx({ run }));
        expect(c.method).toBe('ast-grep-sweep');
        expect(c.reason).toBe("codegraph status --strict exited 1: error: unknown option '--path'");
    });

    it('falls back when the index is fresh but the checkout is not the commit under review', () => {
        const run = fakeRunner((cmd, args) => {
            if (cmd === 'codegraph') return codegraphStatus(args, () => done(''));
            if (cmd === 'git' && args.includes('rev-parse')) return done(`${SHA_A}\n`);
            if (cmd === 'git') return done('');
            return undefined;
        });
        const c = chooseMethod(makeCtx({ run }));
        expect(c.method).toBe('ast-grep-sweep');
        expect(c.reason).toMatch(/not the commit under review/);
    });

    it('uses codegraph, with the index commit, when strict passes on the reviewed commit', () => {
        const run = fakeRunner((cmd, args) => {
            if (cmd === 'codegraph') {
                return codegraphStatus(args, a => (a.includes('--json') ? done(JSON.stringify({ lastIndexed: '2026-12-13T00:00:00Z' })) : done('')));
            }
            if (cmd === 'git' && args.includes('rev-parse')) return done(`${SHA_B}\n`);
            if (cmd === 'git') return done('');
            return undefined;
        });
        const ctx = makeCtx({ run });
        expect(chooseMethod(ctx)).toEqual({
            method: 'codegraph', reason: null, index: { commit: SHA_B, lastIndexed: '2026-12-13T00:00:00Z' },
        });
        // The project path is the positional argument; --path is not a status option (CORE-2915 review F1).
        expect(run.calls.filter(c => c.startsWith('codegraph status'))).toEqual([
            `codegraph status --strict ${ctx.repoRoot}`,
            `codegraph status --json ${ctx.repoRoot}`,
        ]);
    });
});

describe('dead-code parsers', () => {
    it('parses knip json: unused files, exports and types', () => {
        const out = parseKnip(JSON.stringify({ issues: [
            { file: 'a.ts', files: [{ name: 'a.ts' }], exports: [{ name: 'foo', line: 3 }], types: [{ name: 'T', line: 9 }] },
            { file: 'b.ts', files: [], exports: [], types: [] },
        ] }));
        expect(out?.map(f => [f.kind, f.name, f.file, f.line])).toEqual([
            ['unused_file', 'a.ts', 'a.ts', null], ['unused_export', 'foo', 'a.ts', 3], ['unused_type', 'T', 'a.ts', 9],
        ]);
        expect(parseKnip('not json')).toBeNull();
    });

    it('parses vulture lines', () => {
        const out = parseVulture("pkg/a.py:12: unused function 'helper' (60% confidence)\nnoise\npkg/b.py:3: unused import 'os' (90% confidence)\n");
        expect(out.map(f => [f.kind, f.name, f.file, f.line])).toEqual([
            ['unused_function', 'helper', 'pkg/a.py', 12], ['unused_import', 'os', 'pkg/b.py', 3],
        ]);
    });

    it('keeps cargo dead_code and unused_* diagnostics only', () => {
        const msg = (code: string, text: string) => JSON.stringify({
            reason: 'compiler-message',
            message: { code: { code }, message: text, spans: [{ file_name: 'src/lib.rs', line_start: 5, is_primary: true }] },
        });
        const out = parseCargo([
            msg('dead_code', 'function `helper` is never used'),
            msg('unused_imports', 'unused import: `std::fmt`'),
            msg('E0308', 'mismatched types'),
            JSON.stringify({ reason: 'build-finished' }),
        ].join('\n'));
        expect(out.map(f => [f.kind, f.name])).toEqual([['dead_code', 'helper'], ['unused_imports', 'std::fmt']]);
    });
});

describe('dead-code step', () => {
    const noAnalysis = { error: 'impact analysis unavailable' };

    it('records every missing tool as not_run with its reason and still succeeds', () => {
        const files = parseUnifiedDiff([
            'diff --git a/a.ts b/a.ts', '--- a/a.ts', '+++ b/a.ts', '@@ -1 +1 @@', '+x',
            'diff --git a/b.py b/b.py', '--- a/b.py', '+++ b/b.py', '@@ -1 +1 @@', '+x',
            'diff --git a/c.rs b/c.rs', '--- a/c.rs', '+++ b/c.rs', '@@ -1 +1 @@', '+x',
        ].join('\n'));
        const res = runDeadCodeStep(makeCtx({ files, run: fakeRunner(() => undefined) }), noAnalysis);
        if (res.status !== 'ok') throw new Error(res.reason);
        expect(res.tools).toEqual([
            { tool: 'knip', status: 'not_run', reason: 'knip is not installed', base_findings: 0, head_findings: 0, new_findings: 0 },
            { tool: 'vulture', status: 'not_run', reason: 'vulture is not installed', base_findings: 0, head_findings: 0, new_findings: 0 },
            { tool: 'cargo', status: 'not_run', reason: 'cargo is not installed', base_findings: 0, head_findings: 0, new_findings: 0 },
        ]);
        expect(res.orphans).toEqual([]);
        expect(res.orphans_not_run).toBe('impact analysis unavailable');
    });

    it('does not run tools for languages the diff does not touch', () => {
        const files = parseUnifiedDiff(['diff --git a/README.md b/README.md', '--- a/README.md', '+++ b/README.md', '@@ -1 +1 @@', '+x'].join('\n'));
        const run = fakeRunner(() => done('x 1'));
        const res = runDeadCodeStep(makeCtx({ files, run }), noAnalysis);
        if (res.status !== 'ok') throw new Error(res.reason);
        expect(res.tools.every(t => t.reason === 'the diff touches no files of this language')).toBe(true);
        expect(run.calls).toEqual([]);
    });

    it('reports knip as not run, with the stderr reason, when it exits 2 on a config load error (review F2)', () => {
        const files = parseUnifiedDiff(['diff --git a/a.ts b/a.ts', '--- a/a.ts', '+++ b/a.ts', '@@ -1 +1 @@', '+x'].join('\n'));
        const headDir = path.join(scratch, 'head');
        fs.mkdirSync(headDir);
        fs.writeFileSync(path.join(headDir, 'package.json'), '{}');
        const run: Runner = (cmd, args) => {
            if (cmd === 'knip' && args[0] === '--version') return done('6.55.0');
            if (cmd === 'knip') {
                // knip still prints a JSON report on stdout while the workspace config fails to load.
                return done(JSON.stringify({ issues: [{ file: 'a.ts', exports: [{ name: 'noise', line: 1 }] }] }), 2,
                    'ERROR: Error loading cli/vitest.config.ts (Cannot find module \'vitest/config\')\n');
            }
            return missing(cmd);
        };
        const res = runDeadCodeStep(makeCtx({ files, run, tree: () => headDir }), noAnalysis);
        if (res.status !== 'ok') throw new Error(res.reason);
        const knip = res.tools.find(t => t.tool === 'knip');
        expect(knip).toMatchObject({ status: 'not_run', head_findings: 0, new_findings: 0 });
        expect(knip?.reason).toMatch(/^knip exited 2: ERROR: Error loading cli\/vitest\.config\.ts/);
        expect(res.findings).toEqual([]);
    });

    it('reports only findings that head has and base does not', () => {
        const files = parseUnifiedDiff(['diff --git a/m.py b/m.py', '--- a/m.py', '+++ b/m.py', '@@ -1 +1 @@', '+x'].join('\n'));
        const headDir = path.join(scratch, 'head');
        const baseDir = path.join(scratch, 'base');
        fs.mkdirSync(headDir);
        fs.mkdirSync(baseDir);
        const headFindings = "m.py:1: unused function 'old_unused' (60% confidence)\nm.py:9: unused function 'new_unused' (60% confidence)\n";
        const baseFindings = "m.py:1: unused function 'old_unused' (60% confidence)\n";
        const cwdSeen: string[] = [];
        const run: Runner = (cmd, args, opts) => {
            if (cmd === 'vulture' && args[0] === '--version') return done('vulture 2.16');
            if (cmd === 'vulture') {
                cwdSeen.push(opts?.cwd ?? '');
                return done(opts?.cwd === headDir ? headFindings : baseFindings, 3);
            }
            return missing(cmd);
        };
        const ctx = makeCtx({ files, run, tree: sha => (sha === SHA_B ? headDir : baseDir) });
        const res = runDeadCodeStep(ctx, noAnalysis);
        if (res.status !== 'ok') throw new Error(res.reason);
        expect(res.tools.find(t => t.tool === 'vulture')).toMatchObject({ status: 'ok', head_findings: 2, base_findings: 1, new_findings: 1 });
        expect(res.findings.map(f => f.name)).toEqual(['new_unused']);
        expect(cwdSeen).toEqual([headDir, baseDir]);
    });
});

describe('redaction', () => {
    it('replaces host paths and secret-shaped tokens', () => {
        const roots = { repoRoot: '/work/repo', scratch: '/tmp/rp-x' };
        const text = [
            'at /work/repo/src/a.ts and /tmp/rp-x/tree/b.ts',
            `home ${os.homedir()}/secret/file and /home/someone/else`,
            'token ghp_abcdefghijklmnopqrstuvwxyz0123456789',
            'password=hunter2hunter2 Bearer abcdefghijklmnopqrstuvwxyz',
        ].join('\n');
        const out = redactText(text, roots);
        expect(out).toContain('<repo>/src/a.ts');
        expect(out).toContain('<tmp>/tree/b.ts');
        expect(out).not.toContain(os.homedir() + '/');
        expect(out).not.toContain('/home/someone');
        expect(out).not.toContain('ghp_abc');
        expect(out).not.toContain('hunter2');
        expect(out).toContain('password=<redacted>');
        expect(out).toContain('Bearer <redacted>');
        expect(redactDeep({ a: ['/work/repo/x', 3, null] }, roots)).toEqual({ a: ['<repo>/x', 3, null] });
    });
});

describe('summary table cells', () => {
    it('escapes the backslash before the pipe so a name cannot break out of a table row', async () => {
        const { renderSummary } = await import('../core/review-prepare/summary.js');
        const bundle = {
            schema: 'xt.review.bundle/1', generated_at: 'now', tool: { name: 'xt review prepare', version: null },
            subject: { mode: 'range', repo: null, pr: null, title: null, url: null, state: null, base: SHA_A, head: SHA_B, merge_base: SHA_A },
            diff: { status: 'not_run', reason: 'x' },
            steps: {
                ci: { status: 'not_run', reason: 'x' }, ocr: { status: 'not_run', reason: 'x' },
                impact: { status: 'not_run', reason: 'x' }, markers: { status: 'not_run', reason: 'x' },
                dead_code: {
                    status: 'ok', tools: [], findings: [{ tool: 'knip', language: 'typescript', kind: 'unused_export', name: 'a\\|b', file: 'f.ts', line: 1, detail: null }],
                    findings_truncated: 0, orphans: [], orphans_method: null, orphans_not_run: 'x',
                },
            },
        } as unknown as Parameters<typeof renderSummary>[0];
        // name is: a \ | b  ->  cell is: a \\ \| b (backslash doubled, then the pipe escaped)
        expect(renderSummary(bundle)).toContain('| knip | unused_export | ' + ['a', '\\\\', '\\|', 'b'].join('') + ' |');
    });
});
