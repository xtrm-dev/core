// CORE-3019: `xt identity test-sign` (xtrm-test). Hermetic: a generated RSA
// key at mode 600 in a temp HOME, an injected fetch, and the committed
// Python fixture whose expected hashes were derived with Python's ast
// (decorator-aware whole-line span) — see fixtures/test-sign-fingerprint.py.

import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { githubAppPaths } from '../core/github-apps.js';
import {
    buildCheckRunBody,
    computeTestFingerprint,
    parseTestSignReport,
    signNewTests,
    testFunctionSpan,
    type SignedTestEntry,
} from '../core/test-sign.js';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
const TOKEN = 'ghs_testsign_secret';
let HEAD = ''; // assigned in beforeEach from the temp repo's first commit
const REPO = 'outeredge-sh/market-data';
const FIXTURE = resolve(__dirname, 'fixtures', 'test-sign-fingerprint.py');
const CLI = resolve(__dirname, '..', '..', 'dist', 'index.cjs');

// Independently derived from the fixture with Python ast + sha256 over the
// LF-joined whole-line span (decorators included, no trailing newline).
const HASHES = {
    test_alpha: 'd86bdff21c51d4604f444a62827ae8a48961fc57dbf684a7abe48a531ffd2920',
    beta: '725e3577aba204ad9d4e40bcf253ef34692cf2e3277caebbe521e598fd5d4e80',
    gamma: '7395b433a936ef29ff5a52456a7d8b69c3b9ad2f8ed7e4f7eb06b2ba7bc216a3',
    test_delta: 'b10058cc2183fbd1c8abaaa4a56ef63ef0668dad0f8983080c2abcd491eff394',
};

const created: string[] = [];
function tmpdir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    created.push(dir);
    return dir;
}

let home = '';
let runtimeDir = '';
let repoDir = '';

beforeEach(() => {
    home = tmpdir('xtrm-testsign-home-');
    runtimeDir = tmpdir('xtrm-testsign-run-');
    repoDir = tmpdir('xtrm-testsign-repo-');
    fs.mkdirSync(path.join(repoDir, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'tests', 'test_sample.py'), fs.readFileSync(FIXTURE, 'utf8'));
    git('init', '-q');
    commitAll('sample fixture');
});

function git(...args: string[]): string {
    const result = spawnSync('git', ['-C', repoDir, ...args], { encoding: 'utf8' });
    if (result.status !== 0) throw new Error(`git ${args[0]} failed: ${String(result.stderr ?? '')}`);
    return String(result.stdout ?? '').trim();
}

function commitAll(message: string): string {
    git('add', '-A');
    git('-c', 'user.name=Test Sign', '-c', 'user.email=test@example.invalid', 'commit', '-q', '-m', message);
    HEAD = git('rev-parse', 'HEAD');
    return HEAD;
}

afterEach(() => {
    for (const dir of created.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function writeApp(installations: Record<string, string> = { 'outeredge-sh': '77' }): void {
    const file = githubAppPaths(home, runtimeDir).appFile('xtrm-test');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ slug: 'xtrm-test', appId: '4711', owner: 'outeredge-sh', installations }));
    const keyFile = path.join(home, '.secrets', 'github-apps', 'xtrm-test.pem');
    fs.mkdirSync(path.dirname(keyFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(keyFile, PEM, { mode: 0o600 });
}

type Call = { url: string; method: string; headers: Record<string, string>; body?: string };

function fakeFetch(calls: Call[], opts: { mintStatus?: number; checkStatus?: number; priorRuns?: unknown[]; priorStatus?: number } = {}) {
    return async (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
        const call: Call = { url, method: init?.method ?? 'GET', headers: init?.headers ?? {}, body: init?.body };
        calls.push(call);
        if (url.endsWith('/access_tokens')) {
            const status = opts.mintStatus ?? 201;
            return { status, json: async () => (status < 300 ? { token: TOKEN, expires_at: '2026-11-08T16:00:00Z' } : { message: 'Resource not accessible' }) };
        }
        if ((init?.method ?? 'GET') === 'GET' && url.includes('/commits/')) {
            const status = opts.priorStatus ?? 200;
            let runs = opts.priorRuns ?? [];
            // Honour GitHub's filter semantics: without filter=all only the
            // latest run per check name is returned.
            if (new URL(url).searchParams.get('filter') !== 'all') {
                const latestByName = new Map<string, unknown>();
                for (const run of runs) latestByName.set(String((run as { name?: unknown })?.name ?? ''), run);
                runs = [...latestByName.values()];
            }
            return { status, json: async () => (status < 300 ? { total_count: runs.length, check_runs: runs } : { message: 'boom' }) };
        }
        const status = opts.checkStatus ?? 201;
        return {
            status,
            json: async () => (status < 300
                ? { id: 4242, html_url: 'https://github.com/outeredge-sh/market-data/runs/4242' }
                : { message: 'Validation failed' }),
        };
    };
}

function deps(calls: Call[], opts: { mintStatus?: number; checkStatus?: number; priorRuns?: unknown[]; priorStatus?: number } = {}) {
    return { home, runtimeDir, now: () => 1_700_000_000_000, fetch: fakeFetch(calls, opts) };
}

function entry(over: Partial<SignedTestEntry> = {}): SignedTestEntry {
    return {
        name: 'test_alpha',
        file: 'tests/test_sample.py',
        fingerprint: HASHES.test_alpha,
        fault: 'CORE-1234 wrong total',
        proof: 'pass',
        ...over,
    };
}

function reportOf(entries: unknown[]): string {
    return JSON.stringify({ version: 1, tests: entries });
}

function priorEntry(over: Record<string, unknown> = {}): Record<string, unknown> {
    return { name: 'test_prior', file: 'tests/test_sample.py', fingerprint: 'a'.repeat(64), fault: 'CORE-1', proof: 'pass', ...over };
}

function priorRun(entries: Record<string, unknown>[], over: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        name: 'xtrm-test signatures',
        status: 'completed',
        conclusion: 'success',
        app: { slug: 'xtrm-test', id: 4711 },
        output: { text: '```json\n' + JSON.stringify({ version: 1, repo: REPO, head_sha: HEAD, signed: entries }) + '\n```' },
        ...over,
    };
}

function fivePrior(): Record<string, unknown>[] {
    return Array.from({ length: 5 }, (_, i) => priorEntry({ name: `test_prior${i}`, fingerprint: String(i).repeat(64) }));
}

function createdCheckRunPost(calls: Call[]): boolean {
    return calls.some((c) => c.method === 'POST' && c.url.includes('/check-runs') && !c.url.includes('/commits/'));
}

async function expectRefusal(promise: Promise<unknown>, pattern: RegExp): Promise<Error> {
    let error: Error | null = null;
    try {
        await promise;
    } catch (caught) {
        error = caught as Error;
    }
    expect(error, 'expected a refusal').not.toBeNull();
    expect(error!.message).toMatch(pattern);
    expect(error!.message).not.toContain(TOKEN);
    expect(error!.message).not.toContain('PRIVATE KEY');
    return error!;
}

describe('computeTestFingerprint (fixture, Python-derived hashes)', () => {
    const source = fs.readFileSync(FIXTURE, 'utf8');

    it('reproduces the independently derived hash of every fixture test', () => {
        expect(computeTestFingerprint(source, 'test_alpha')).toBe(HASHES.test_alpha);
        expect(computeTestFingerprint(source, 'TestBeta.test_beta')).toBe(HASHES.beta);
        expect(computeTestFingerprint(source, 'TestBeta.test_gamma')).toBe(HASHES.gamma);
        expect(computeTestFingerprint(source, 'test_delta')).toBe(HASHES.test_delta);
    });

    it('hashes a CRLF checkout identically to the LF text', () => {
        const crlf = source.replace(/\n/g, '\r\n');
        expect(computeTestFingerprint(crlf, 'test_alpha')).toBe(HASHES.test_alpha);
        expect(computeTestFingerprint(crlf, 'TestBeta.test_beta')).toBe(HASHES.beta);
    });

    it('spans from the first decorator line through the last body line', () => {
        expect(testFunctionSpan(source, 'test_alpha')).toMatchObject({ startLine: 12, endLine: 13 });
        expect(testFunctionSpan(source, 'TestBeta.test_beta')).toMatchObject({ startLine: 24, endLine: 30 });
        expect(testFunctionSpan(source, 'test_delta')).toMatchObject({ startLine: 39, endLine: 41 });
    });

    it('does not treat a def nested inside a test as a test', () => {
        expect(computeTestFingerprint(source, 'TestBeta.test_inner_hidden')).toBeNull();
        expect(testFunctionSpan(source, 'TestBeta.test_gamma')?.text).toContain('def test_inner_hidden():');
    });

    it('returns null for an absent name and refuses an ambiguous one', () => {
        expect(computeTestFingerprint(source, 'test_missing')).toBeNull();
        expect(computeTestFingerprint(source, 'WrongClass.test_alpha')).toBeNull();
        const duplicate = 'def test_dup():\n    assert True\n\n\ndef test_dup():\n    assert False\n';
        expect(() => computeTestFingerprint(duplicate, 'test_dup')).toThrow(/defined 2 times/);
    });

    it('keeps a dedented bracket continuation inside the span', () => {
        const text = 'def test_cont():\n    assert (\n1)\n    assert True\n';
        const span = 'def test_cont():\n    assert (\n1)\n    assert True';
        expect(computeTestFingerprint(text, 'test_cont')).toBe(
            createHash('sha256').update(span, 'utf8').digest('hex'),
        );
    });

    it('spans a backslash-continued single-quoted string onto the next line', () => {
        const text = 'def test_s():\n    x = "abc\\\ndef"\n    assert x == "abcdef"\n';
        const span = 'def test_s():\n    x = "abc\\\ndef"\n    assert x == "abcdef"';
        expect(computeTestFingerprint(text, 'test_s')).toBe(
            createHash('sha256').update(span, 'utf8').digest('hex'),
        );
    });

    it('finds a test under a multi-line decorator with a triple-quoted argument', () => {
        const text = [
            'import pytest',
            '',
            '@pytest.mark.parametrize(',
            '    "text",',
            '    ["""one',
            'two"""],',
            ')',
            'def test_a(text):',
            '    assert text',
            '',
        ].join('\n');
        expect(testFunctionSpan(text, 'test_a')).toMatchObject({ startLine: 3, endLine: 9 });
    });

    it('keeps class context through a dedented bracket continuation', () => {
        const text = 'class TestX:\n    values = [\n1,\n2]\n\n    def test_x(self):\n        assert TestX.values == [1, 2]\n';
        expect(computeTestFingerprint(text, 'TestX.test_x')).not.toBeNull();
        expect(computeTestFingerprint(text, 'test_x')).toBeNull();
    });

    it('does not count a nested def under a multi-line signature as module-level', () => {
        const text = 'def test_outer(\n    value=1):\n    def test_inner():\n        return value\n\n    assert test_inner() == 1\n\n\ndef test_inner():\n    assert True\n';
        expect(computeTestFingerprint(text, 'test_inner')).toBe(
            createHash('sha256').update('def test_inner():\n    assert True', 'utf8').digest('hex'),
        );
    });

    it('spans a docstring-only def through the docstring line (Python ast 1-2)', () => {
        const text = 'def test_a():\n    """doc"""\n';
        expect(testFunctionSpan(text, 'test_a')).toMatchObject({ startLine: 1, endLine: 2 });
        expect(computeTestFingerprint(text, 'test_a')).toBe(
            createHash('sha256').update('def test_a():\n    """doc"""', 'utf8').digest('hex'),
        );
    });

    it('spans through a trailing bare string statement (Python ast 1-3)', () => {
        const text = 'def test_a():\n    x = 1\n    "tail"\n';
        expect(testFunctionSpan(text, 'test_a')).toMatchObject({ startLine: 1, endLine: 3 });
        expect(computeTestFingerprint(text, 'test_a')).toBe(
            createHash('sha256').update('def test_a():\n    x = 1\n    "tail"', 'utf8').digest('hex'),
        );
    });

    it('spans a class method whose last statement is a bare string (Python ast 2-3)', () => {
        const text = 'class TestA:\n    def test_m(self):\n        """doc"""\n';
        expect(testFunctionSpan(text, 'TestA.test_m')).toMatchObject({ startLine: 2, endLine: 3 });
        expect(computeTestFingerprint(text, 'TestA.test_m')).toBe(
            createHash('sha256').update('    def test_m(self):\n        """doc"""', 'utf8').digest('hex'),
        );
    });
});

describe('parseTestSignReport', () => {
    it('accepts the canonical object, a bare array, and a file:: prefixed name', () => {
        expect(parseTestSignReport(reportOf([entry()]))).toEqual([entry()]);
        expect(parseTestSignReport(JSON.stringify([entry()]))).toEqual([entry()]);
        const [prefixed] = parseTestSignReport(reportOf([{ ...entry(), name: 'tests/test_sample.py::test_alpha' }]));
        expect(prefixed.name).toBe('test_alpha');
    });

    it('refuses a file:: name prefix that differs from the file field', () => {
        expect(() => parseTestSignReport(reportOf([{ ...entry(), name: 'tests/other.py::test_alpha' }]))).toThrow(
            /name prefix 'tests\/other\.py' does not match file 'tests\/test_sample\.py'/,
        );
    });

    it('normalises fingerprint case and proof case', () => {
        const [parsed] = parseTestSignReport(reportOf([
            { ...entry(), fingerprint: HASHES.test_alpha.toUpperCase(), proof: 'PASS' },
        ]));
        expect(parsed.fingerprint).toBe(HASHES.test_alpha);
        expect(parsed.proof).toBe('pass');
    });

    it('refuses proof other than pass, empty fault, unknown fields and duplicates', () => {
        expect(() => parseTestSignReport(reportOf([{ ...entry(), proof: 'fail' }]))).toThrow(/not 'pass'/);
        expect(() => parseTestSignReport(reportOf([{ ...entry(), fault: '  ' }]))).toThrow(/'fault' must be a non-empty string/);
        expect(() => parseTestSignReport(reportOf([{ ...entry(), extra: 1 }]))).toThrow(/unknown field 'extra'/);
        expect(() => parseTestSignReport(reportOf([entry(), entry()]))).toThrow(/listed twice/);
        expect(() => parseTestSignReport(reportOf([]))).toThrow(/lists no tests/);
        expect(() => parseTestSignReport('{not json')).toThrow(/not valid JSON/);
        expect(() => parseTestSignReport(JSON.stringify({ version: 2, tests: [entry()] }))).toThrow(/unsupported version/);
    });

    it('refuses fence forging, path escape and a non-test name', () => {
        expect(() => parseTestSignReport(reportOf([{ ...entry(), fault: 'x\n```json\n{}' }]))).toThrow(/control characters|code fence/);
        expect(() => parseTestSignReport(reportOf([{ ...entry(), fault: 'see ``` here' }]))).toThrow(/code fence/);
        expect(() => parseTestSignReport(reportOf([{ ...entry(), file: '../outside.py' }]))).toThrow(/not a clean repo-relative path/);
        expect(() => parseTestSignReport(reportOf([{ ...entry(), file: '/abs/test_x.py' }]))).toThrow(/not a clean repo-relative path/);
        expect(() => parseTestSignReport(reportOf([{ ...entry(), name: '_helper_not_a_test' }]))).toThrow(/does not name a test function/);
    });

    it('requires a reason on every test beyond the fifth, and only there', () => {
        const six = Array.from({ length: 6 }, (_, i) => entry({ name: `test_${i}` }));
        expect(() => parseTestSignReport(reportOf(six))).toThrow(/more than 5/);
        expect(parseTestSignReport(reportOf(six.map((e, i) => (i === 5 ? { ...e, reason: 'two behaviours' } : e))))).toHaveLength(6);
        expect(parseTestSignReport(reportOf(six.slice(0, 5)))).toHaveLength(5);
        expect(() => parseTestSignReport(reportOf(six.map((e, i) => (i === 5 ? { ...e, reason: ' ' } : e))))).toThrow(/'reason' must be a non-empty string/);
    });
});

describe('buildCheckRunBody', () => {
    it('builds the frozen completed-success body with one fenced JSON block', () => {
        const body = buildCheckRunBody({
            repo: REPO,
            headSha: HEAD,
            signed: [entry(), entry({ name: 'TestBeta.test_beta', fingerprint: HASHES.beta, reason: 'second behaviour' })],
        });
        expect(body.name).toBe('xtrm-test signatures');
        expect(body.head_sha).toBe(HEAD);
        expect(body.status).toBe('completed');
        expect(body.conclusion).toBe('success');
        expect(body.output.title).toBe('xtrm-test signatures');
        expect(body.output.text.startsWith('```json\n')).toBe(true);
        expect(body.output.text.endsWith('\n```')).toBe(true);
        const payload = JSON.parse(body.output.text.slice('```json\n'.length, -'\n```'.length));
        expect(payload).toEqual({
            version: 1,
            repo: REPO,
            head_sha: HEAD,
            signed: [
                { name: 'test_alpha', file: 'tests/test_sample.py', fingerprint: HASHES.test_alpha, fault: 'CORE-1234 wrong total', proof: 'pass' },
                { name: 'TestBeta.test_beta', file: 'tests/test_sample.py', fingerprint: HASHES.beta, fault: 'CORE-1234 wrong total', proof: 'pass', reason: 'second behaviour' },
            ],
        });
        expect('reason' in payload.signed[0]).toBe(false);
    });

    it('refuses a payload over the signing cap and names both limits', () => {
        const signed = Array.from({ length: 40 }, (_, i) => entry({ name: `test_big${i}`, fault: 'x'.repeat(2000) }));
        expect(() => buildCheckRunBody({ repo: REPO, headSha: HEAD, signed })).toThrow(/60000-character signing cap.*GitHub allows at most 65535/);
    });
});

describe('signNewTests', () => {
    const input = (reportText: string) => ({ repo: REPO, headSha: HEAD, reportText, cwd: repoDir });

    it('happy path: mint then exactly one check-run POST, no secret in the result', async () => {
        writeApp();
        const calls: Call[] = [];
        const result = await signNewTests(
            input(reportOf([entry(), entry({ name: 'TestBeta.test_beta', fingerprint: HASHES.beta })])),
            deps(calls),
        );
        expect(result).toEqual({
            id: 4242,
            url: 'https://github.com/outeredge-sh/market-data/runs/4242',
            name: 'xtrm-test signatures',
            repo: REPO,
            headSha: HEAD,
            signedCount: 2,
        });
        expect(calls).toHaveLength(3);
        expect(calls[0].method).toBe('POST');
        expect(calls[0].url).toBe('https://api.github.com/app/installations/77/access_tokens');
        expect(calls[1].method).toBe('GET');
        expect(calls[1].url).toContain(`/commits/${HEAD}/check-runs?check_name=xtrm-test%20signatures`);
        expect(calls[1].url).toContain('filter=all');
        expect(calls[1].url).toContain('app_id=4711');
        expect(calls[2].method).toBe('POST');
        expect(calls[2].url).toBe('https://api.github.com/repos/outeredge-sh/market-data/check-runs');
        expect(calls[2].headers.Authorization).toBe(`Bearer ${TOKEN}`);
        expect(JSON.stringify(calls.map((c) => c.body ?? ''))).not.toContain('PRIVATE KEY');
        expect(JSON.stringify(calls.map((c) => c.body ?? ''))).not.toContain(TOKEN);
        expect(JSON.stringify(result)).not.toContain(TOKEN);
        expect(JSON.stringify(result)).not.toContain('PRIVATE KEY');
        const posted = JSON.parse(calls[2].body ?? '{}');
        expect(posted.name).toBe('xtrm-test signatures');
        expect(posted.conclusion).toBe('success');
    });

    it('refuses with zero network calls when app.json is missing or invalid', async () => {
        const calls: Call[] = [];
        await expectRefusal(signNewTests(input(reportOf([entry()])), deps(calls)), /no app\.json for xtrm-test/);
        expect(calls).toHaveLength(0);

        const file = githubAppPaths(home, runtimeDir).appFile('xtrm-test');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify({ slug: 'someone-else', appId: '1', installations: {} }));
        await expectRefusal(signNewTests(input(reportOf([entry()])), deps(calls)), /no app\.json for xtrm-test/);
        expect(calls).toHaveLength(0);
    });

    it('refuses an unrecorded installation for the repo owner, with zero calls', async () => {
        writeApp({ 'someone-else': '5' });
        const calls: Call[] = [];
        await expectRefusal(
            signNewTests(input(reportOf([entry()])), deps(calls)),
            /no recorded installation for account outeredge-sh/,
        );
        expect(calls).toHaveLength(0);
    });

    it('refuses fingerprint mismatch and a missing test, with zero calls', async () => {
        writeApp();
        const calls: Call[] = [];
        await expectRefusal(
            signNewTests(input(reportOf([entry({ fingerprint: '0'.repeat(64) })])), deps(calls)),
            new RegExp(`fingerprint mismatch for test test_alpha.*actual ${HASHES.test_alpha}`),
        );
        expect(calls).toHaveLength(0);
        await expectRefusal(
            signNewTests(input(reportOf([entry({ name: 'test_missing' })])), deps(calls)),
            /test test_missing not found in tests\/test_sample\.py/,
        );
        expect(calls).toHaveLength(0);
    });

    it('refuses non-pass proof and a short head before any call', async () => {
        writeApp();
        const calls: Call[] = [];
        await expectRefusal(
            signNewTests(input(reportOf([{ ...entry(), proof: 'fail' }])), deps(calls)),
            /not 'pass'/,
        );
        await expectRefusal(
            signNewTests({ ...input(reportOf([entry()])), headSha: 'abc123' }, deps(calls)),
            /full 40-hex commit SHA/,
        );
        expect(calls).toHaveLength(0);
    });

    it('refuses an oversize payload before any call', async () => {
        writeApp();
        const calls: Call[] = [];
        const big = Array.from({ length: 35 }, (_, i) => entry({ name: `test_big${i}`, fault: 'x'.repeat(2000), reason: 'bulk' }));
        await expectRefusal(signNewTests(input(reportOf(big)), deps(calls)), /signing cap/);
        expect(calls).toHaveLength(0);
    });

    it('a mint failure creates no check-run', async () => {
        writeApp();
        const calls: Call[] = [];
        await expectRefusal(
            signNewTests(input(reportOf([entry()])), deps(calls, { mintStatus: 403 })),
            /cannot mint the xtrm-test token.*HTTP 403/,
        );
        expect(calls).toHaveLength(1);
        expect(calls[0].url).toContain('/access_tokens');
    });

    it('a refused check-run creation signs nothing and echoes no body', async () => {
        writeApp();
        const calls: Call[] = [];
        const error = await expectRefusal(
            signNewTests(input(reportOf([entry()])), deps(calls, { checkStatus: 422 })),
            /check-run creation refused \(HTTP 422\)/,
        );
        expect(error.message).not.toContain('Validation failed');
        expect(calls).toHaveLength(3);
    });

    it('verifies fingerprints against the --head blobs, ignoring a dirty working tree', async () => {
        writeApp();
        // The signed function's own body line differs in the working tree;
        // a working-tree reader would fingerprint the changed text and refuse.
        const file = path.join(repoDir, 'tests', 'test_sample.py');
        fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('assert 1 + 1 == 2', 'assert 1 + 1 == 3'));
        const calls: Call[] = [];
        const result = await signNewTests(input(reportOf([entry()])), deps(calls));
        expect(result.signedCount).toBe(1);
        expect(calls).toHaveLength(3);
    });

    it('refuses a fingerprint that matches only the working tree, not --head', async () => {
        writeApp();
        const head1 = HEAD;
        const modified = fs.readFileSync(FIXTURE, 'utf8').replace('assert 1 + 1 == 2', 'assert 1 + 1 == 3');
        fs.writeFileSync(path.join(repoDir, 'tests', 'test_sample.py'), modified);
        const head2 = commitAll('change assertion');
        const changedHash = computeTestFingerprint(modified, 'test_alpha') ?? '';
        expect(changedHash).not.toBe(HASHES.test_alpha);
        const calls: Call[] = [];
        await expectRefusal(
            signNewTests(
                { repo: REPO, headSha: head1, reportText: reportOf([entry({ fingerprint: changedHash })]), cwd: repoDir },
                deps(calls),
            ),
            new RegExp(`fingerprint mismatch for test test_alpha.*actual ${HASHES.test_alpha}`),
        );
        expect(calls).toHaveLength(0);
        const ok = await signNewTests(
            { repo: REPO, headSha: head2, reportText: reportOf([entry({ fingerprint: changedHash })]), cwd: repoDir },
            deps(calls),
        );
        expect(ok.headSha).toBe(head2);
        expect(calls).toHaveLength(3);
    });

    it('refuses fail-closed when git cannot show the head blob', async () => {
        writeApp();
        const calls: Call[] = [];
        await expectRefusal(
            signNewTests({ ...input(reportOf([entry()])), headSha: 'f'.repeat(40) }, deps(calls)),
            /cannot read tests\/test_sample\.py at head f{40} via git show/,
        );
        await expectRefusal(
            signNewTests({ repo: REPO, headSha: HEAD, reportText: reportOf([entry()]), cwd: home }, deps(calls)),
            /via git show .* refusing to sign/,
        );
        expect(calls).toHaveLength(0);
    });

    it('refuses a key file at mode 644 through the mint, with zero calls', async () => {
        writeApp();
        fs.chmodSync(path.join(home, '.secrets', 'github-apps', 'xtrm-test.pem'), 0o644);
        const calls: Call[] = [];
        await expectRefusal(
            signNewTests(input(reportOf([entry()])), deps(calls)),
            /cannot mint the xtrm-test token.*must be 600/,
        );
        expect(calls).toHaveLength(0);
    });

    it('refuses when prior signings plus this batch exceed 5 without a reason (cumulative)', async () => {
        writeApp();
        const calls: Call[] = [];
        await expectRefusal(
            signNewTests(input(reportOf([entry()])), deps(calls, { priorRuns: [priorRun(fivePrior())] })),
            /cumulative signing limit: 6 unique signed test\(s\) without a reason.*\(prior signings plus this report\) exceeds 5/,
        );
        expect(createdCheckRunPost(calls)).toBe(false);
        expect(calls).toHaveLength(2);
    });

    it('signs a reasoned test on top of 5 prior no-reason signings', async () => {
        writeApp();
        const calls: Call[] = [];
        const result = await signNewTests(
            input(reportOf([entry({ reason: 'justified sixth behaviour' })])),
            deps(calls, { priorRuns: [priorRun(fivePrior())] }),
        );
        expect(result.signedCount).toBe(1);
        expect(calls).toHaveLength(3);
        expect(createdCheckRunPost(calls)).toBe(true);
    });

    it('ignores prior runs from other apps, other names and non-success runs', async () => {
        writeApp();
        const runs = [
            priorRun(fivePrior(), { app: { slug: 'other-app', id: 9999 } }),
            priorRun(fivePrior(), { app: { slug: 'xtrm-test', id: 9999 } }),
            priorRun(fivePrior(), { name: 'other check' }),
            priorRun(fivePrior(), { conclusion: 'failure' }),
            priorRun(fivePrior(), { status: 'in_progress', conclusion: null }),
        ];
        const calls: Call[] = [];
        const result = await signNewTests(input(reportOf([entry()])), deps(calls, { priorRuns: runs }));
        expect(result.signedCount).toBe(1);
        expect(calls).toHaveLength(3);
    });

    it('counts signings from every prior run, not only the latest (filter=all union)', async () => {
        writeApp();
        const p = (i: number) => priorEntry({ name: `test_u${i}`, fingerprint: String(i + 3).repeat(64) });
        const runs = [priorRun([p(0), p(1), p(2)]), priorRun([p(3), p(4), p(0)])];
        const calls: Call[] = [];
        await expectRefusal(
            signNewTests(input(reportOf([entry()])), deps(calls, { priorRuns: runs })),
            /cumulative signing limit: 6 unique signed test\(s\) without a reason/,
        );
        expect(createdCheckRunPost(calls)).toBe(false);
    });

    it('re-signing the same tests passes (idempotent repeats dedupe over the union)', async () => {
        writeApp();
        const batch = [
            entry(),
            entry({ name: 'TestBeta.test_beta', fingerprint: HASHES.beta }),
            entry({ name: 'TestBeta.test_gamma', fingerprint: HASHES.gamma }),
            entry({ name: 'test_delta', fingerprint: HASHES.test_delta }),
        ];
        const priorEntries = [
            ...batch.map((e) => priorEntry({ name: e.name, file: e.file, fingerprint: e.fingerprint })),
            priorEntry({ name: 'test_prior_only', fingerprint: 'e'.repeat(64) }),
        ];
        const calls: Call[] = [];
        const result = await signNewTests(input(reportOf(batch)), deps(calls, { priorRuns: [priorRun(priorEntries)] }));
        expect(result.signedCount).toBe(4);
        expect(calls).toHaveLength(3);
        expect(createdCheckRunPost(calls)).toBe(true);
    });

    it('refuses the third split call in an A/B/C sequence (5 no-reason, 1 reasoned, 5 no-reason distinct)', async () => {
        writeApp();
        const extraSource = Array.from({ length: 7 }, (_, i) => `def test_x${i}():\n    assert ${i} >= 0\n`).join('\n');
        fs.writeFileSync(path.join(repoDir, 'tests', 'test_extra.py'), extraSource);
        commitAll('extra tests');
        const extra = (i: number, over: Partial<SignedTestEntry> = {}) => entry({
            name: `test_x${i}`,
            file: 'tests/test_extra.py',
            fingerprint: computeTestFingerprint(extraSource, `test_x${i}`) ?? '',
            ...over,
        });
        const asPrior = (entries: SignedTestEntry[]) => priorRun(entries.map((e) => priorEntry({
            name: e.name, file: e.file, fingerprint: e.fingerprint, ...(e.reason ? { reason: e.reason } : {}),
        })));
        const batchA = [0, 1, 2, 3, 4].map((i) => extra(i));
        const callsA: Call[] = [];
        const a = await signNewTests(input(reportOf(batchA)), deps(callsA));
        expect(a.signedCount).toBe(5);
        const batchB = [extra(5, { reason: 'sixth behaviour justified' })];
        const callsB: Call[] = [];
        const b = await signNewTests(input(reportOf(batchB)), deps(callsB, { priorRuns: [asPrior(batchA)] }));
        expect(b.signedCount).toBe(1);
        const batchC = [
            extra(6),
            entry(),
            entry({ name: 'TestBeta.test_beta', fingerprint: HASHES.beta }),
            entry({ name: 'TestBeta.test_gamma', fingerprint: HASHES.gamma }),
            entry({ name: 'test_delta', fingerprint: HASHES.test_delta }),
        ];
        const callsC: Call[] = [];
        await expectRefusal(
            signNewTests(input(reportOf(batchC)), deps(callsC, { priorRuns: [asPrior(batchA), asPrior(batchB)] })),
            /cumulative signing limit: 10 unique signed test\(s\) without a reason/,
        );
        expect(createdCheckRunPost(callsC)).toBe(false);
        // One call only: the mint token is cached from call A, so call C is just the prior-runs GET.
        expect(callsC).toHaveLength(1);
    });

    it('refuses fail-closed when reading prior check-runs fails, with zero POSTs', async () => {
        writeApp();
        const calls: Call[] = [];
        await expectRefusal(
            signNewTests(input(reportOf([entry()])), deps(calls, { priorStatus: 500 })),
            /cannot read existing 'xtrm-test signatures' check-runs.*\(HTTP 500\).*refusing to sign fail-closed/,
        );
        expect(createdCheckRunPost(calls)).toBe(false);
        expect(calls).toHaveLength(2);
    });

    it('ignores bogus GIT_DIR/GIT_WORK_TREE env when reading head blobs', async () => {
        writeApp();
        const prevDir = process.env.GIT_DIR;
        const prevWt = process.env.GIT_WORK_TREE;
        process.env.GIT_DIR = path.join(home, 'bogus-git-dir');
        process.env.GIT_WORK_TREE = path.join(home, 'bogus-wt');
        try {
            const calls: Call[] = [];
            const result = await signNewTests(input(reportOf([entry()])), deps(calls));
            expect(result.signedCount).toBe(1);
            expect(calls).toHaveLength(3);
        } finally {
            if (prevDir === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = prevDir;
            if (prevWt === undefined) delete process.env.GIT_WORK_TREE; else process.env.GIT_WORK_TREE = prevWt;
        }
    });

    it('signs six tests when the sixth carries a reason', async () => {
        writeApp();
        const source = Array.from({ length: 6 }, (_, i) => `def test_${i}():\n    assert ${i} >= 0\n`).join('\n');
        fs.writeFileSync(path.join(repoDir, 'tests', 'test_six.py'), source);
        commitAll('six tests');
        const entries = Array.from({ length: 6 }, (_, i) => entry({
            name: `test_${i}`,
            file: 'tests/test_six.py',
            fingerprint: computeTestFingerprint(source, `test_${i}`) ?? '',
            ...(i === 5 ? { reason: 'sixth behaviour' } : {}),
        }));
        const calls: Call[] = [];
        const result = await signNewTests(input(reportOf(entries)), deps(calls));
        expect(result.signedCount).toBe(6);
        expect(calls).toHaveLength(3);
    });
});

describe('xt identity test-sign (built CLI, no App on this machine)', () => {
    it('refuses with no app.json for xtrm-test and writes nothing to stdout', () => {
        const emptyHome = tmpdir('xtrm-testsign-cli-home-');
        const reportFile = path.join(repoDir, 'report.json');
        fs.writeFileSync(reportFile, reportOf([entry()]));
        const result = spawnSync(
            process.execPath,
            [CLI, 'identity', 'test-sign', '--repo', REPO, '--head', HEAD, '--report', reportFile, '--cwd', repoDir],
            { encoding: 'utf8', env: { ...process.env, HOME: emptyHome }, timeout: 15000, killSignal: 'SIGKILL' },
        );
        expect(result.status).toBe(1);
        expect(String(result.stdout ?? '')).toBe('');
        expect(String(result.stderr ?? '')).toMatch(/no app\.json for xtrm-test/);
        expect(String(result.stderr ?? '')).not.toContain('PRIVATE KEY');
    });
});
