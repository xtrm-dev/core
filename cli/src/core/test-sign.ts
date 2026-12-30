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
 *   (`test_x` or `Class.test_x`; a `file::qualified` name prefix is
 *   accepted only when it equals the entry's `file` field), `file` is a
 *   repo-relative path, `fingerprint` the 64-hex value below, `fault` a
 *   non-empty fault reference, `proof` exactly `pass`, and `reason`
 *   optional. Across all signings on one head, at most 5 unique signed
 *   tests may lack a `reason`; every further unique test needs one.
 * - Fingerprints are verified against the blobs at `--head`
 *   (`git show <head>:<file>` in the `--cwd` checkout, which must be a
 *   checkout of the target repository containing that commit), never
 *   against working-tree text: a signature attests the claimed head.
 * - The cumulative count dedupes by name+file+fingerprint over prior
 *   signings UNION this batch (a reason on any occurrence counts the
 *   tuple as reasoned), reading prior runs with `filter=all&app_id=`
 *   after the mint. Signing is not atomic: signings for one head must
 *   run sequentially (single operator job model) — concurrent signers
 *   can race the cumulative read.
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
 * Known scanner limits. The scanner is line-based, not a Python parser,
 * and every limit below fails closed (refusal or not-found) rather than
 * signing a wrong span:
 * - Test functions must be defined at module or class level. A `def`
 *   inside a function body, an `if`/`try` block or a string is not a
 *   nameable test (the same shapes the Python-side collector skips).
 * - Single-quoted strings may span lines only by backslash-newline
 *   continuation (handled); any other unterminated string is a Python
 *   syntax error and is treated as ending at end-of-line.
 * - F-string expressions containing nested quote or brace characters
 *   can blank incorrectly.
 * - An opaque block (`if`, `for`, `while`, `try`, `with`, `match`, …) is
 *   recognised only when its header line ends in `:`; a condition split
 *   across lines before the `:` is not tracked as opaque.
 * - A decorator run attaches to a following `def`/`class` only when
 *   separated from it by blank lines, comments or string lines;
 *   intervening code breaks the run.
 * - Indentation compares visual width with tab stops of 8.
 * - Bracket counting ignores brackets inside strings and comments;
 *   exotic literals can skew the continuation depth and, in the worst
 *   case, refuse a valid test.
 *
 * Fail closed: every refusal below throws `TestSignRefused` before any
 * check-run is created. Checks that can be made locally are made before
 * the token is minted, so those refusals make zero network calls; the
 * cumulative >5 check runs after the mint and only reads (a refusal
 * there still creates no check-run). The private key and the minted
 * token are never printed, returned or put in an error message.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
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
/**
 * Cumulative ceiling on signed tests without a per-test `reason`,
 * across this invocation and every prior signing on the same head
 * (CORE-3016 seq 3 A4).
 */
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

export type TestSignDeps = GitHubAppDeps;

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

function qualifiedName(raw: unknown, where: string, file: string): string {
    const text = checkedText(raw, 'name', where, MAX_NAME_CHARS);
    // A `file::Class.test_x` name (the ci/gate report form) is accepted only
    // when its file prefix equals the entry's `file` field.
    const cut = text.lastIndexOf('::');
    if (cut >= 0 && text.slice(0, cut) !== file) {
        throw new TestSignRefused(`${where}: name prefix '${text.slice(0, cut)}' does not match file '${file}'`);
    }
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
        const file = repoRelativeFile(item.file, where);
        const name = qualifiedName(item.name, where, file);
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
    startsInString: boolean;
    bracketDelta: number;
    continuesBackslash: boolean;
    blankCode: boolean;
    /** True when the line carries code or a string literal (a bare string statement counts). */
    hasContent: boolean;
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

function scanLines(sourceLf: string): ScannedLine[] {
    const raws = sourceLf.split('\n');
    const lines: ScannedLine[] = [];
    let triple: string | null = null;
    // A single-quoted string continued by a backslash-newline carries its
    // quote char into the next line; the continuation line starts inside
    // the string even when it dedents to column 0.
    let single: string | null = null;
    for (const raw of raws) {
        const startsInString = triple !== null || single !== null;
        let code = '';
        let bracketDelta = 0;
        let lastCodeChar = '';
        let hasString = false;
        let i = 0;
        while (i < raw.length) {
            const ch = raw[i];
            if (triple !== null) {
                if (ch === '\\') { i += 2; continue; }
                if (raw.startsWith(triple, i)) { triple = null; i += 3; continue; }
                i += 1;
                continue;
            }
            if (single !== null) {
                if (ch === '\\') { i += 2; continue; }
                if (ch === single) { single = null; hasString = true; i += 1; code += ' '; lastCodeChar = '"'; continue; }
                i += 1;
                continue;
            }
            if (ch === '#') break;
            if (ch === '"' || ch === "'") {
                hasString = true;
                if (raw.startsWith(ch.repeat(3), i)) {
                    triple = ch.repeat(3);
                    i += 3;
                    code += ' ';
                    continue;
                }
                // Single-line string: blank it (escapes honoured) so quotes
                // and brackets inside it never read as code. A backslash as
                // the last character continues the string on the next line.
                i += 1;
                code += ' ';
                while (i < raw.length) {
                    if (raw[i] === '\\') {
                        if (i + 1 >= raw.length) single = ch;
                        i += 2;
                        continue;
                    }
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
            startsInString,
            bracketDelta,
            continuesBackslash: lastCodeChar === '\\',
            blankCode: code.trim() === '',
            hasContent: code.trim() !== '' || hasString,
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
    // Cumulative bracket depth over visible lines. While it is open (or the
    // previous line ended in a backslash), a line is a continuation: it
    // must neither pop the context stack nor read as a header. That keeps
    // a dedented continuation inside a class from popping the class, a
    // multi-line def's closing `):` from popping its function, and a
    // decorator's closing line (which may start inside a string) from
    // leaving the run open forever.
    let bracketDepth = 0;
    let prevLineBackslash = false;

    lines.forEach((line, index) => {
        if (line.startsInString) {
            bracketDepth = Math.max(0, bracketDepth + line.bracketDelta);
            prevLineBackslash = line.continuesBackslash;
            return;
        }
        if (line.blankCode) return;
        const continuation = bracketDepth > 0 || prevLineBackslash;
        bracketDepth = Math.max(0, bracketDepth + line.bracketDelta);
        prevLineBackslash = line.continuesBackslash;
        if (continuation) return;
        const indent = line.indent;
        const code = line.code.trim();
        while (stack.length && indent <= stack[stack.length - 1].indent) stack.pop();
        const top = stack[stack.length - 1];
        if (top && top.kind !== 'class') {
            // Inside a function or an opaque block: no header here counts,
            // and a decorator run from before must not leak past it.
            decoStart = null;
            return;
        }
        if (code.startsWith('@')) {
            if (decoStart === null || indent !== decoIndent) {
                decoStart = index; decoIndent = indent;
            }
            return;
        }
        const classMatch = CLASS_RE.exec(code);
        if (classMatch) {
            stack.push({ kind: 'class', name: classMatch[1], indent });
            decoStart = null;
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
            decoStart = null;
            return;
        }
        if (OPAQUE_RE.test(code) && code.endsWith(':')) {
            stack.push({ kind: 'opaque', indent });
            decoStart = null;
            return;
        }
        // An ordinary visible line breaks any decorator run.
        decoStart = null;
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
        if (line.startsInString) {
            endLine = j;
            depth += line.bracketDelta;
            prevBackslash = line.continuesBackslash;
            continue;
        }
        if (!line.hasContent) continue;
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
 * Read one reported file's blob at the claimed head via
 * `git show <head>:<file>` in the --cwd checkout. The working tree is
 * never read: a signature attests the text at --head, so a missing git,
 * a non-repository cwd or a missing object all refuse fail-closed. The
 * child git runs with `--no-replace-objects` and a stripped environment
 * (GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE, GIT_OBJECT_DIRECTORY and
 * GIT_ALTERNATE_OBJECT_DIRECTORIES removed; PATH/HOME kept) so ambient
 * git state cannot redirect the read.
 */
function readBlobAtHead(cwd: string, headSha: string, file: string, testName: string): string {
    const env = { ...process.env };
    for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) {
        delete env[key];
    }
    const result = spawnSync('git', ['--no-replace-objects', '-C', cwd, 'show', `${headSha}:${file}`], {
        encoding: 'utf8',
        env,
        maxBuffer: 64 * 1024 * 1024,
    });
    if (result.error) {
        throw new TestSignRefused(
            `cannot run git show for ${file} at ${headSha} (test ${testName}) in ${cwd}: ${result.error.message}; refusing to sign`,
        );
    }
    if (result.status !== 0) {
        const detail = (result.stderr ?? '').trim().split('\n')[0] || `git exited ${result.status}`;
        throw new TestSignRefused(
            `cannot read ${file} at head ${headSha} via git show in ${cwd} (test ${testName}): ${detail}; `
            + 'refusing to sign — run from a checkout of the target repository that contains that commit',
        );
    }
    return result.stdout;
}

/**
 * Read the deduped signed-entry tuples from previously completed
 * `xtrm-test signatures` check-runs on this head by this App id (the
 * cumulative >5 rule: splitting one job into several invocations must
 * not multiply the no-reason allowance). Entries are keyed by
 * name+file+fingerprint; a tuple signed with a reason anywhere counts
 * as reasoned. The list query uses `filter=all` (the default `latest`
 * filter would hide all but the newest run per name) plus `app_id`.
 * Runs whose app.id does not match the configured App id, runs with a
 * different name, and non-completed/non-success runs are ignored. Any
 * read failure, or a malformed payload on a matching run, refuses
 * fail-closed.
 */
async function readPriorSignedTuples(
    input: { repo: string; headSha: string; token: string; appId: string },
    deps: TestSignDeps,
): Promise<Map<string, boolean>> {
    const [repoOwnerName, repoName] = input.repo.split('/');
    const deduped = new Map<string, boolean>();
    const malformed = (): TestSignRefused => new TestSignRefused(
        `existing '${TEST_SIGN_CHECK_NAME}' check-runs on ${input.repo} at ${input.headSha} have a malformed signed payload; refusing to sign fail-closed`,
    );
    const recordEntries = (run: Record<string, unknown>): void => {
        const output = run.output as { text?: unknown } | undefined;
        const text = typeof output?.text === 'string' ? output.text : null;
        const blocks = text === null ? [] : [...text.matchAll(/```json\n([\s\S]*?)\n```/g)];
        if (blocks.length === 0) throw malformed();
        for (const block of blocks) {
            let payload: unknown;
            try {
                payload = JSON.parse(block[1]);
            } catch {
                throw malformed();
            }
            const entries = (payload as { signed?: unknown } | null)?.signed;
            if (!Array.isArray(entries)) throw malformed();
            for (const entry of entries) {
                const e = entry as { name?: unknown; file?: unknown; fingerprint?: unknown; reason?: unknown } | null;
                if (!e || typeof e !== 'object' || typeof e.name !== 'string' || typeof e.file !== 'string' || typeof e.fingerprint !== 'string') {
                    throw malformed();
                }
                const key = `${e.name}\n${e.file}\n${e.fingerprint}`;
                const hasReason = typeof e.reason === 'string' && e.reason.trim() !== '';
                deduped.set(key, (deduped.get(key) ?? false) || hasReason);
            }
        }
    };
    let collected = 0;
    let total: number | null = null;
    for (let page = 1; ; page += 1) {
        if (page > 20) {
            throw new TestSignRefused(
                `too many existing '${TEST_SIGN_CHECK_NAME}' check-runs on ${input.repo} at ${input.headSha} to enumerate; refusing to sign fail-closed`,
            );
        }
        const query = `check_name=${encodeURIComponent(TEST_SIGN_CHECK_NAME)}&filter=all&app_id=${encodeURIComponent(input.appId)}&per_page=100&page=${page}`;
        let response: { status: number; data: { total_count?: unknown; check_runs?: unknown } };
        try {
            response = await githubRequest<{ total_count?: unknown; check_runs?: unknown }>(
                {
                    method: 'GET',
                    path: `/repos/${encodeURIComponent(repoOwnerName)}/${encodeURIComponent(repoName)}/commits/${input.headSha}/check-runs?${query}`,
                },
                {
                    home: deps.home,
                    runtimeDir: deps.runtimeDir,
                    env: deps.env,
                    now: deps.now,
                    fetch: deps.fetch,
                    apiBase: deps.apiBase,
                    readFile: deps.readFile,
                    token: input.token,
                },
            );
        } catch (error) {
            throw new TestSignRefused(
                `cannot read existing '${TEST_SIGN_CHECK_NAME}' check-runs for ${input.repo} at ${input.headSha}: ${(error as Error).message}; refusing to sign fail-closed`,
            );
        }
        if (response.status < 200 || response.status >= 300 || !Array.isArray(response.data.check_runs)) {
            throw new TestSignRefused(
                `cannot read existing '${TEST_SIGN_CHECK_NAME}' check-runs for ${input.repo} at ${input.headSha} (HTTP ${response.status}); refusing to sign fail-closed`,
            );
        }
        if (typeof response.data.total_count === 'number') total = response.data.total_count;
        const runs = response.data.check_runs as Array<Record<string, unknown>>;
        for (const run of runs) {
            if (!run || typeof run !== 'object') continue;
            const app = run.app as { id?: unknown } | undefined;
            if (String(app?.id ?? '') !== String(input.appId) || run.name !== TEST_SIGN_CHECK_NAME || run.status !== 'completed' || run.conclusion !== 'success') continue;
            recordEntries(run);
        }
        collected += runs.length;
        if (runs.length === 0) break;
        if (total !== null && collected >= total) break;
        if (total === null && runs.length < 100) break;
    }
    return deduped;
}

/**
 * Verify a report and create the one check-run. Input and local refusals
 * (app.json, recorded installation, report shape, payload size,
 * fingerprints against the --head blobs) are all settled before the
 * token is minted, so they make zero network calls. After the mint the
 * cumulative >5 rule reads prior signed check-runs on --head (read-only);
 * a refusal there still creates no check-run. Returns ids and URLs only.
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

    const cwd = path.resolve(input.cwd ?? process.cwd());
    for (const entry of signed) {
        const source = readBlobAtHead(cwd, headSha, entry.file, entry.name);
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
    const tuples = await readPriorSignedTuples({ repo, headSha, token, appId: config.appId }, deps);
    for (const entry of signed) {
        const key = `${entry.name}\n${entry.file}\n${entry.fingerprint}`;
        tuples.set(key, (tuples.get(key) ?? false) || Boolean(entry.reason));
    }
    const withoutReason = [...tuples.values()].filter((hasReason) => !hasReason).length;
    if (withoutReason > MAX_SIGNED_WITHOUT_REASON) {
        throw new TestSignRefused(
            `cumulative signing limit: ${withoutReason} unique signed test(s) without a reason on ${repo} at ${headSha} `
            + `(prior signings plus this report) exceeds ${MAX_SIGNED_WITHOUT_REASON}; refusing to create the check-run`,
        );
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
