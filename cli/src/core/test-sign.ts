/**
 * `xt identity test-sign`: stamp a finished test-engineer job's new tests
 * on a commit as a GitHub check-run by the `xtrm-test` App (CORE-3019,
 * parent CORE-3016 step 2).
 *
 * Frozen interface v1 (the market-data ci/gate step and the test-engineer
 * specialist build against exactly this):
 *
 * - App slug is fixed: `xtrm-test`. There is deliberately no slug option,
 *   no role-map lookup and no gh-shim involvement: an older `xt` meeting an
 *   unknown role drops the whole role map (CORE-3016 seq 3 B).
 * - The installation id comes only from the recorded `app.json`
 *   (`installationForRepo`); a runtime-discovered installation is a
 *   capability leak and is refused (operator runbook section 1). The mint
 *   itself is the existing `mintInstallationToken` path: one-hour token,
 *   cache mode 600, key must be mode 600 at mint time, token never printed.
 * - Exactly one network write on the happy path:
 *   `POST /repos/{owner}/{repo}/check-runs` (Checks: write) creating a
 *   completed `success` check-run named `xtrm-test signatures`. Its
 *   `output.text` carries one fenced JSON block:
 *   `{version: 1, repo, head_sha, signed: [{name, file, fingerprint,
 *   fault, proof, reason?}]}`.
 * - Report input: `{version?: 1, tests: [...]}` (a bare array is accepted
 *   as the same list). Per test: `name` is the qualified Python test name
 *   (`test_x` or `Class.test_x`; a `file::qualified` prefix is stripped),
 *   `file` is a repo-relative path, `fingerprint` the 64-hex value below,
 *   `fault` a non-empty fault reference, `proof` exactly `pass`, and
 *   `reason` optional. Signing more than 5 tests requires a non-empty
 *   `reason` on every test from the 6th onwards.
 *
 * Fingerprint definition (v1): sha256 hex over the UTF-8 bytes of the
 * LF-normalized source span of the test function. The span is whole lines:
 * from the first decorator line of the function (or its `def` line when it
 * has no decorators) through its last body line, joined with "\n" and no
 * trailing newline. Line endings are normalized to LF first, so a CRLF
 * checkout hashes identically to an LF one. Finding the span is a
 * line scanner (see `testFunctionSpan`): it tracks class/function context
 * by indentation, decorator runs (multi-line ones included), triple-quoted
 * strings and bracket continuation, so a dedented line inside a string or
 * a bracketed expression does not end the span early. The reference
 * values in `cli/src/tests/fixtures/test-sign-fingerprint.py` were derived
 * with Python's `ast` (decorator-aware whole-line span); the market-data
 * side can reproduce them either way.
 *
 * Fail closed: every refusal below throws `TestSignRefused` before any
 * check-run is created, and every check that can be made locally is made
 * before the token is minted, so a local refusal makes zero network calls.
 * The private key and the minted token are never printed, returned or put
 * in an error message.
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import {
    githubRequest,
    installationForRepo,
    mintInstallationToken,
    readAppConfig,
    repoOwner,
    type GitHubAppDeps,
} from './github-apps.js';

export const TEST_SIGN_SLUG = 'xtrm-test';
export const TEST_SIGN_CHECK_NAME = 'xtrm-test signatures';
export const TEST_SIGN_PAYLOAD_VERSION = 1;
/** Tests beyond this count need a per-test `reason` (CORE-3016 seq 3 A4). */
export const MAX_SIGNED_WITHOUT_REASON = 5;
/** GitHub's documented ceiling for a check-run output text. */
export const GITHUB_CHECK_OUTPUT_TEXT_LIMIT = 65535;
/**
 * The signing cap sits well under GitHub's ceiling: a payload over 60000
 * characters of output text is refused locally instead of being sent.
 */
export const TEST_SIGN_TEXT_LIMIT = 60000;

const MAX_NAME_CHARS = 300;
const MAX_FILE_CHARS = 500;
const MAX_FAULT_CHARS = 2000;
const MAX_REASON_CHARS = 500;

export interface SignedTestEntry {
    name: string;
    file: string;
    fingerprint: string;
    fault: string;
    proof: 'pass';
    reason?: string;
}

export interface SignedPayload {
    version: typeof TEST_SIGN_PAYLOAD_VERSION;
    repo: string;
    head_sha: string;
    signed: SignedTestEntry[];
}

export interface CheckRunBody {
    name: string;
    head_sha: string;
    status: 'completed';
    conclusion: 'success';
    output: { title: string; summary: string; text: string };
}

export interface TestSignResult {
    id: number | null;
    url: string | null;
    name: string;
    repo: string;
    headSha: string;
    signedCount: number;
}

export interface TestSignDeps extends GitHubAppDeps {
    /** Reads a test source file; defaults to the filesystem. */
    readTestFile?: (file: string) => string;
}

export class TestSignRefused extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'TestSignRefused';
    }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Report strings land verbatim in the check-run's fenced JSON block, so a
 * value carrying a code fence (or a newline) could forge a second block
 * for the reader to parse. Control characters other than tab, and any
 * triple backtick, are refused.
 */
function checkedText(value: unknown, field: string, where: string, maxChars: number): string {
    if (typeof value !== 'string' || !value.trim()) {
        throw new TestSignRefused(`${where}: '${field}' must be a non-empty string`);
    }
    const text = value.trim();
    if (text.length > maxChars) {
        throw new TestSignRefused(`${where}: '${field}' is ${text.length} characters; the limit is ${maxChars}`);
    }
    if (text.includes('```')) {
        throw new TestSignRefused(`${where}: '${field}' must not contain a code fence (triple backticks)`);
    }
    for (const ch of text) {
        const code = ch.codePointAt(0) ?? 0;
        if ((code < 0x20 && ch !== '\t') || code === 0x7f) {
            throw new TestSignRefused(`${where}: '${field}' must not contain control characters`);
        }
    }
    return text;
}

function qualifiedName(raw: unknown, where: string): string {
    const text = checkedText(raw, 'name', where, MAX_NAME_CHARS);
    // A `file::Class.test_x` name (the ci/gate report form) is accepted and
    // normalised to the qualified name; the file travels in its own field.
    const cut = text.lastIndexOf('::');
    const qualified = cut >= 0 ? text.slice(cut + 2) : text;
    if (!/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/.test(qualified)) {
        throw new TestSignRefused(`${where}: name '${text}' is not a qualified test name (e.g. test_x or Class.test_x)`);
    }
    const bare = qualified.slice(qualified.lastIndexOf('.') + 1);
    if (!bare.startsWith('test_')) {
        throw new TestSignRefused(`${where}: name '${qualified}' does not name a test function (bare name must start with test_)`);
    }
    return qualified;
}

function repoRelativeFile(raw: unknown, where: string): string {
    const text = checkedText(raw, 'file', where, MAX_FILE_CHARS);
    const segments = text.split('/');
    if (
        text.startsWith('/') || /^[A-Za-z]:/.test(text) || text.includes('\\')
        || segments.some((segment) => segment === '' || segment === '.' || segment === '..')
    ) {
        throw new TestSignRefused(`${where}: file '${text}' is not a clean repo-relative path`);
    }
    return text;
}

const ENTRY_FIELDS = new Set(['name', 'file', 'fingerprint', 'fault', 'proof', 'reason']);

/** Parse and validate a test-engineer report. Pure: no filesystem, no network. */
export function parseTestSignReport(reportText: string): SignedTestEntry[] {
    let raw: unknown;
    try {
        raw = JSON.parse(reportText);
    } catch (error) {
        throw new TestSignRefused(`report is not valid JSON: ${(error as Error).message}`);
    }
    let list: unknown;
    if (Array.isArray(raw)) {
        list = raw;
    } else if (isPlainObject(raw)) {
        for (const key of Object.keys(raw)) {
            if (key !== 'version' && key !== 'tests') {
                throw new TestSignRefused(`report: unknown top-level field '${key}' (expected version and tests)`);
            }
        }
        if (raw.version !== undefined && raw.version !== TEST_SIGN_PAYLOAD_VERSION) {
            throw new TestSignRefused(`report: unsupported version ${JSON.stringify(raw.version)}; this tool signs version ${TEST_SIGN_PAYLOAD_VERSION}`);
        }
        list = raw.tests;
    } else {
        throw new TestSignRefused('report must be a JSON object {version, tests} or a bare array of tests');
    }
    if (!Array.isArray(list)) {
        throw new TestSignRefused('report: \'tests\' must be an array');
    }
    if (list.length === 0) {
        throw new TestSignRefused('report lists no tests; refusing to sign an empty list');
    }
    const entries: SignedTestEntry[] = [];
    const seen = new Set<string>();
    list.forEach((item, index) => {
        const where = `report test ${index + 1}`;
        if (!isPlainObject(item)) throw new TestSignRefused(`${where}: each test must be an object`);
        for (const key of Object.keys(item)) {
            if (!ENTRY_FIELDS.has(key)) throw new TestSignRefused(`${where}: unknown field '${key}'`);
        }
        const name = qualifiedName(item.name, where);
        const file = repoRelativeFile(item.file, where);
        const fingerprintRaw = checkedText(item.fingerprint, 'fingerprint', where, 64);
        if (!/^[0-9a-fA-F]{64}$/.test(fingerprintRaw)) {
            throw new TestSignRefused(`${where} (${name}): fingerprint must be 64 hex characters`);
        }
        const fault = checkedText(item.fault, 'fault', where, MAX_FAULT_CHARS);
        const proofRaw = typeof item.proof === 'string' ? item.proof.trim().toLowerCase() : '';
        if (proofRaw !== 'pass') {
            throw new TestSignRefused(
                `${where} (${name}): proof is ${JSON.stringify(item.proof)} not 'pass'; refusing to sign a test without a passing proof`,
            );
        }
        let reason: string | undefined;
        if (item.reason !== undefined && item.reason !== null) {
            reason = checkedText(item.reason, 'reason', where, MAX_REASON_CHARS);
        }
        const key = `${file}\n${name}`;
        if (seen.has(key)) {
            throw new TestSignRefused(`${where}: test ${name} in ${file} is listed twice; refusing to sign a duplicate`);
        }
        seen.add(key);
        entries.push({
            name,
            file,
            fingerprint: fingerprintRaw.toLowerCase(),
            fault,
            proof: 'pass',
            ...(reason !== undefined ? { reason } : {}),
        });
    });
    if (entries.length > MAX_SIGNED_WITHOUT_REASON) {
        const extra = entries[MAX_SIGNED_WITHOUT_REASON];
        const missing = entries.slice(MAX_SIGNED_WITHOUT_REASON).find((entry) => !entry.reason);
        if (missing) {
            throw new TestSignRefused(
                `report signs ${entries.length} tests, more than ${MAX_SIGNED_WITHOUT_REASON}: `
                + `test ${missing.name} (the ${entries.indexOf(missing) + 1}th) carries no reason; `
                + `every test beyond the ${MAX_SIGNED_WITHOUT_REASON}th needs its own reason (first extra: ${extra.name})`,
            );
        }
    }
    return entries;
}

export function buildSignedPayload(input: { repo: string; headSha: string; signed: SignedTestEntry[] }): SignedPayload {
    return {
        version: TEST_SIGN_PAYLOAD_VERSION,
        repo: input.repo,
        head_sha: input.headSha,
        signed: input.signed.map((entry) => ({
            name: entry.name,
            file: entry.file,
            fingerprint: entry.fingerprint,
            fault: entry.fault,
            proof: entry.proof,
            ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
        })),
    };
}

/** The one POST body, size-checked against the signing cap before any call. */
export function buildCheckRunBody(input: { repo: string; headSha: string; signed: SignedTestEntry[] }): CheckRunBody {
    const payload = buildSignedPayload(input);
    const text = `\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\``;
    const noun = input.signed.length === 1 ? 'test' : 'tests';
    const summary = `xtrm-test signed ${input.signed.length} new ${noun} for ${input.repo} at ${input.headSha.slice(0, 12)}.`;
    if (text.length > TEST_SIGN_TEXT_LIMIT) {
        throw new TestSignRefused(
            `check-run output text would be ${text.length} characters, over the ${TEST_SIGN_TEXT_LIMIT}-character signing cap `
            + `(GitHub allows at most ${GITHUB_CHECK_OUTPUT_TEXT_LIMIT}); refusing to create the check-run`,
        );
    }
    if (summary.length > GITHUB_CHECK_OUTPUT_TEXT_LIMIT) {
        throw new TestSignRefused(`check-run output summary would be ${summary.length} characters, over GitHub's ${GITHUB_CHECK_OUTPUT_TEXT_LIMIT} limit`);
    }
    return {
        name: TEST_SIGN_CHECK_NAME,
        head_sha: input.headSha,
        status: 'completed',
        conclusion: 'success',
        output: { title: TEST_SIGN_CHECK_NAME, summary, text },
    };
}

// ---------------------------------------------------------------------------
// Fingerprint span finding (line scanner; see the file header for the
// definition). The scanner blanks string and comment content to get a
// per-line "code" view for bracket counting and header matching, while
// remembering for each line whether it starts inside a triple-quoted
// string. Span text always comes from the raw lines.
// ---------------------------------------------------------------------------

interface ScannedLine {
    raw: string;
    code: string;
    indent: number;
    startsInTriple: boolean;
    bracketDelta: number;
    continuesBackslash: boolean;
    blankCode: boolean;
}

function indentWidth(raw: string): number {
    let width = 0;
    for (const ch of raw) {
        if (ch === ' ') width += 1;
        else if (ch === '\t') width += 8 - (width % 8);
        else break;
    }
    return width;
}

/** The string prefix letters (`r`, `b`, `f`, …) immediately before a quote at `index`. */
function stringPrefix(raw: string, index: number): string {
    const before = raw.slice(0, index);
    const match = /(?:^|[^A-Za-z0-9_])([A-Za-z]{0,3})$/.exec(before);
    return match ? match[1].toLowerCase() : '';
}

function scanLines(sourceLf: string): ScannedLine[] {
    const raws = sourceLf.split('\n');
    const lines: ScannedLine[] = [];
    let triple: string | null = null;
    for (const raw of raws) {
        const startsInTriple = triple !== null;
        let code = '';
        let bracketDelta = 0;
        let lastCodeChar = '';
        let i = 0;
        while (i < raw.length) {
            const ch = raw[i];
            if (triple !== null) {
                if (ch === '\\') { i += 2; continue; }
                if (raw.startsWith(triple, i)) { triple = null; i += 3; continue; }
                i += 1;
                continue;
            }
            if (ch === '#') break;
            if (ch === '"' || ch === "'") {
                const prefix = stringPrefix(raw, i);
                if (raw.startsWith(ch.repeat(3), i)) {
                    void prefix;
                    triple = ch.repeat(3);
                    i += 3;
                    code += ' ';
                    continue;
                }
                // Single-line string: blank it (escapes honoured) so quotes
                // and brackets inside it never read as code.
                i += 1;
                code += ' ';
                while (i < raw.length) {
                    if (raw[i] === '\\') { i += 2; continue; }
                    if (raw[i] === ch) { i += 1; break; }
                    i += 1;
                }
                lastCodeChar = '"';
                continue;
            }
            if (ch === '(' || ch === '[' || ch === '{') bracketDelta += 1;
            if (ch === ')' || ch === ']' || ch === '}') bracketDelta -= 1;
            code += ch;
            if (ch !== ' ' && ch !== '\t') lastCodeChar = ch;
            i += 1;
        }
        lines.push({
            raw,
            code,
            indent: indentWidth(raw),
            startsInTriple,
            bracketDelta,
            continuesBackslash: lastCodeChar === '\\',
            blankCode: code.trim() === '',
        });
    }
    return lines;
}

export interface TestFunctionSpan {
    /** 1-based first line of the span (first decorator line, or the def line). */
    startLine: number;
    /** 1-based last line of the span. */
    endLine: number;
    /** The span lines joined with "\n" (no trailing newline). */
    text: string;
}

type BlockContext =
    | { kind: 'class'; name: string; indent: number }
    | { kind: 'function' | 'opaque'; indent: number };

const CLASS_RE = /^class\s+([A-Za-z_][A-Za-z0-9_]*)\b/;
const DEF_RE = /^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/;
const OPAQUE_RE = /^(?:async\s+)?(?:if|elif|else|for|while|try|except|finally|with|match)\b/;

/**
 * Find the whole-line span of one test function by qualified name
 * (`test_x` or `Class.test_x`). Returns null when no such test function
 * exists at module/class level (a `def` nested inside another function,
 * an `if` block or a string is not a test the report can name). Throws
 * `TestSignRefused` when the name is defined more than once: guessing
 * which definition to fingerprint would sign the wrong text.
 */
export function testFunctionSpan(source: string, qualifiedName: string): TestFunctionSpan | null {
    const cut = qualifiedName.lastIndexOf('::');
    const target = cut >= 0 ? qualifiedName.slice(cut + 2) : qualifiedName;
    const lines = scanLines(source.replace(/\r\n?/g, '\n'));
    const stack: BlockContext[] = [];
    const candidates: Array<{ defLine: number; indent: number; startLine: number }> = [];
    let decoStart: number | null = null;
    let decoIndent = -1;
    let decoDepth = 0;
    let decoBackslash = false;

    lines.forEach((line, index) => {
        if (line.startsInTriple || line.blankCode) return;
        const indent = line.indent;
        const code = line.code.trim();
        while (stack.length && indent <= stack[stack.length - 1].indent) stack.pop();
        const top = stack[stack.length - 1];
        if (top && top.kind !== 'class') {
            // Inside a function or an opaque block: no header here counts,
            // and a decorator run from before must not leak past it.
            decoStart = null; decoDepth = 0; decoBackslash = false;
            return;
        }
        if (decoStart !== null && (decoDepth > 0 || decoBackslash)) {
            decoDepth = Math.max(0, decoDepth + line.bracketDelta);
            decoBackslash = line.continuesBackslash;
            return;
        }
        if (code.startsWith('@')) {
            if (decoStart === null || indent !== decoIndent) {
                decoStart = index; decoIndent = indent; decoDepth = 0;
            }
            decoDepth = Math.max(0, decoDepth + line.bracketDelta);
            decoBackslash = line.continuesBackslash;
            return;
        }
        const classMatch = CLASS_RE.exec(code);
        if (classMatch) {
            stack.push({ kind: 'class', name: classMatch[1], indent });
            decoStart = null; decoDepth = 0; decoBackslash = false;
            return;
        }
        const defMatch = DEF_RE.exec(code);
        if (defMatch) {
            const classes = stack.filter((ctx): ctx is Extract<BlockContext, { kind: 'class' }> => ctx.kind === 'class');
            const qualified = [...classes.map((ctx) => ctx.name), defMatch[1]].join('.');
            if (qualified === target) {
                candidates.push({ defLine: index, indent, startLine: decoStart ?? index });
            }
            stack.push({ kind: 'function', indent });
            decoStart = null; decoDepth = 0; decoBackslash = false;
            return;
        }
        if (OPAQUE_RE.test(code) && code.endsWith(':')) {
            stack.push({ kind: 'opaque', indent });
            decoStart = null; decoDepth = 0; decoBackslash = false;
            return;
        }
        // An ordinary visible line breaks any decorator run.
        decoStart = null; decoDepth = 0; decoBackslash = false;
    });

    if (candidates.length === 0) return null;
    if (candidates.length > 1) {
        throw new TestSignRefused(
            `test function '${target}' is defined ${candidates.length} times in the file; refusing to guess which span to fingerprint`,
        );
    }
    const { defLine, indent: defIndent, startLine } = candidates[0];
    let endLine = defLine;
    let depth = 0;
    let prevBackslash = false;
    for (let j = defLine; j < lines.length; j += 1) {
        const line = lines[j];
        if (j === defLine) {
            depth += line.bracketDelta;
            prevBackslash = line.continuesBackslash;
            continue;
        }
        if (line.startsInTriple) {
            endLine = j;
            depth += line.bracketDelta;
            prevBackslash = line.continuesBackslash;
            continue;
        }
        if (line.blankCode) continue;
        if (line.indent > defIndent || depth > 0 || prevBackslash) {
            endLine = j;
            depth += line.bracketDelta;
            prevBackslash = line.continuesBackslash;
            continue;
        }
        break;
    }
    return {
        startLine: startLine + 1,
        endLine: endLine + 1,
        text: lines.slice(startLine, endLine + 1).map((line) => line.raw).join('\n'),
    };
}

/** sha256 hex of the LF-normalized span, or null when the test is not in the source. */
export function computeTestFingerprint(source: string, qualifiedName: string): string | null {
    const span = testFunctionSpan(source, qualifiedName);
    if (!span) return null;
    return createHash('sha256').update(span.text, 'utf8').digest('hex');
}

/**
 * Verify a report and create the one check-run. Input and local refusals
 * (app.json, recorded installation, report shape, payload size,
 * fingerprints) are all settled before the token is minted; the mint
 * failure refusal makes no check-run call. Returns ids and URLs only.
 */
export async function signNewTests(
    input: { repo: string; headSha: string; reportText: string; cwd?: string },
    deps: TestSignDeps = {},
): Promise<TestSignResult> {
    const repo = input.repo.trim();
    const owner = repoOwner(repo);
    if (!owner) throw new TestSignRefused(`'${repo}' is not an owner/name repository slug`);
    const headSha = input.headSha.trim().toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(headSha)) {
        throw new TestSignRefused(`--head '${input.headSha}' is not a full 40-hex commit SHA`);
    }
    const signed = parseTestSignReport(input.reportText);

    const config = readAppConfig(TEST_SIGN_SLUG, deps);
    if (!config) {
        throw new TestSignRefused(
            'no app.json for xtrm-test (missing or invalid at ~/.xtrm/identities/github-apps/xtrm-test/app.json); '
            + 'the App is not configured on this machine, refusing to sign',
        );
    }
    const installation = installationForRepo(config, repo);
    if (!installation) {
        throw new TestSignRefused(
            `${TEST_SIGN_SLUG} has no recorded installation for account ${owner} (repo ${repo}); `
            + 'refusing to mint for an unrecorded installation',
        );
    }
    const body = buildCheckRunBody({ repo, headSha, signed });

    const cwd = input.cwd ?? process.cwd();
    const readTestFile = deps.readTestFile ?? ((file: string) => readFileSync(file, 'utf8'));
    for (const entry of signed) {
        const filePath = path.resolve(cwd, entry.file);
        let source: string;
        try {
            source = readTestFile(filePath);
        } catch (error) {
            throw new TestSignRefused(`cannot read ${entry.file} for test ${entry.name}: ${(error as Error).message}`);
        }
        const actual = computeTestFingerprint(source, entry.name);
        if (actual === null) {
            throw new TestSignRefused(`test ${entry.name} not found in ${entry.file}; refusing to sign`);
        }
        if (actual !== entry.fingerprint) {
            throw new TestSignRefused(
                `fingerprint mismatch for test ${entry.name} in ${entry.file}: report ${entry.fingerprint}, actual ${actual}; refusing to sign`,
            );
        }
    }

    let token: string;
    try {
        token = (await mintInstallationToken({ slug: TEST_SIGN_SLUG, account: installation.account }, deps)).token;
    } catch (error) {
        throw new TestSignRefused(`cannot mint the ${TEST_SIGN_SLUG} token: ${(error as Error).message}`);
    }
    const [repoOwnerName, repoName] = repo.split('/');
    const created = await githubRequest<{ id?: unknown; html_url?: unknown }>(
        {
            method: 'POST',
            path: `/repos/${encodeURIComponent(repoOwnerName)}/${encodeURIComponent(repoName)}/check-runs`,
            body,
        },
        {
            home: deps.home,
            runtimeDir: deps.runtimeDir,
            env: deps.env,
            now: deps.now,
            fetch: deps.fetch,
            apiBase: deps.apiBase,
            readFile: deps.readFile,
            token,
        },
    ).catch((error: unknown) => {
        throw new TestSignRefused(`check-run creation failed for ${repo} at ${headSha}: ${(error as Error).message}`);
    });
    if (created.status !== 201 && created.status !== 200) {
        throw new TestSignRefused(
            `check-run creation refused (HTTP ${created.status}) for ${repo} at ${headSha}; nothing was signed`,
        );
    }
    return {
        id: typeof created.data.id === 'number' ? created.data.id : null,
        url: typeof created.data.html_url === 'string' ? created.data.html_url : null,
        name: TEST_SIGN_CHECK_NAME,
        repo,
        headSha,
        signedCount: signed.length,
    };
}
