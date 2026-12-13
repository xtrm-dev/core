/**
 * Risk class of a pull request (CORE-2908 decision, journal seq 3): `low`,
 * `standard` or `high`, from the changed paths, the diff size and the Issue's
 * SCRUTINY.
 *
 * This is the input of the auto-merge sweep (`xt review merge-ready`, CORE-2916),
 * so every doubt resolves toward `high`, which never auto-merges:
 *   - an empty or very large file list is `high`;
 *   - a path that matches a sensitive pattern anywhere in the path is `high`;
 *   - an unknown SCRUTINY with an executable change is `high`.
 * The patterns are deliberately broad. A false `high` costs one lead wake; a
 * false `standard` lets an unreviewed-by-a-human permission change land.
 */

export type RiskClass = 'low' | 'standard' | 'high';
export type Scrutiny = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';

export interface ChangedFile {
    path: string;
    additions: number;
    deletions: number;
}

export interface ClassifyInput {
    files: ChangedFile[];
    /** The Issue's SCRUTINY; null when it could not be read (treated as unknown). */
    scrutiny: Scrutiny | null;
}

export interface Classification {
    class: RiskClass;
    /** Short reasons, in the order the rules fired. */
    reasons: string[];
}

/** A standard PR above either bound is `high`: it is too large to wave through on green signals. */
export const STANDARD_MAX_CHANGED_LINES = 400;
export const STANDARD_MAX_FILES = 25;
/** `gh pr view --json files` returns at most 100 files; a list at the cap may be cut short. */
export const FILE_LIST_CAP = 100;

interface PathRule {
    reason: string;
    test: RegExp;
}

/**
 * High paths: production, credentials and secrets, hooks and policies,
 * permissions and guards, migrations and schema, specialist config, release,
 * install and deploy paths, CI workflows. Matched case-insensitively against the
 * whole repo-relative path.
 */
export const HIGH_PATH_RULES: readonly PathRule[] = [
    { reason: 'production or deploy path', test: /(^|[/._-])(prod|production|deploy|deployment|promot(e|ion)|rollout|rollback|helm|k8s|kubernetes|terraform|infra)([/._-]|$)/i },
    { reason: 'container or build entry point', test: /(^|\/)(Dockerfile[^/]*|docker-compose[^/]*|Makefile|GNUmakefile)$/i },
    { reason: 'CI or workflow configuration', test: /(^|\/)\.(github|gitlab|circleci)\// },
    { reason: 'credentials or secrets', test: /(secret|credential|passw(or)?d|private[-_]?key|\.pem$|\.key$|(^|[/._-])\.?env([/._-]|$)|(^|[/._-])(token|tokens|oauth|auth|authn|authz|keychain|vault)([/._-]|$)|github-apps)/i },
    { reason: 'hooks or policies', test: /(^|[/._-])(hook|hooks|polic(y|ies))([/._-]|$)|(^|\/)\.claude\//i },
    { reason: 'permissions, guards or identity', test: /(guard|permission|allowlist|denylist|sandbox|gh-shim|(^|[/._-])(identity|roles?|acl|rbac)([/._-]|$))/i },
    { reason: 'migrations or schema', test: /(migrat|schema|\.sql$|(^|\/)db\/)/i },
    { reason: 'specialist configuration', test: /(^|\/)\.specialists\/|\.specialist\.|(^|\/)specialists?\//i },
    { reason: 'managed configuration', test: /(^|\/)\.xtrm\/(config|registry)|(^|\/)config\/|(^|\/)policies\//i },
    { reason: 'release or install path', test: /(^|[/._-])(release|releases|publish|install|installer|bootstrap|updater?)([/._-]|$)|(^|\/)(package(-lock)?\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$/i },
];

const DOC_EXTENSIONS = /\.(md|mdx|txt|rst|adoc|png|jpg|jpeg|gif|svg)$/i;
const DOC_DIRS = /(^|\/)(docs?|changelog|plans?|references)\//i;
const SKILL_FILE = /(^|\/)(SKILL\.md|skills\/.+\.(md|mdx|txt))$/i;
const TEST_PATH = /(^|\/)(tests?|__tests__|__mocks__|fixtures)\/|\.(test|spec)\.[a-z0-9]+$/i;

/** A documentation, skill-text or plan file: no executable change. */
export function isDocPath(file: string): boolean {
    return SKILL_FILE.test(file) || DOC_EXTENSIONS.test(file) || (DOC_DIRS.test(file) && !/\.(ts|tsx|js|mjs|cjs|py|sh|json|ya?ml)$/i.test(file));
}

/** A test-only file. */
export function isTestPath(file: string): boolean {
    return TEST_PATH.test(file);
}

function highReason(file: string): string | null {
    for (const rule of HIGH_PATH_RULES) {
        if (rule.test.test(file)) return `${rule.reason}: ${file}`;
    }
    return null;
}

export function parseScrutiny(value: unknown): Scrutiny | null {
    const text = typeof value === 'string' ? value.trim().toUpperCase() : '';
    return text === 'LOW' || text === 'MEDIUM' || text === 'HIGH' || text === 'CRITICAL' ? text : null;
}

/** Classify one pull request. Pure: no I/O, no clock. */
export function classifyPullRequest(input: ClassifyInput): Classification {
    const files = input.files;
    if (files.length === 0) return { class: 'high', reasons: ['no changed files were listed; the diff cannot be classified'] };
    if (files.length >= FILE_LIST_CAP) {
        return { class: 'high', reasons: [`${files.length} files: the file list may be truncated`] };
    }

    const highs = files.map((f) => highReason(f.path)).filter((r): r is string => r !== null);
    if (highs.length > 0) return { class: 'high', reasons: highs.slice(0, 5) };

    const nonLow = files.filter((f) => !isDocPath(f.path) && !isTestPath(f.path));
    const docOrTestOnly = nonLow.length === 0;
    const executable = files.filter((f) => !isDocPath(f.path));
    const changed = files.reduce((sum, f) => sum + Math.max(0, f.additions) + Math.max(0, f.deletions), 0);

    if (docOrTestOnly) {
        // Tests are executable code, so a test-only PR under HIGH or CRITICAL
        // scrutiny still gets the full pipeline; docs and skills do not.
        const testsTouched = executable.length > 0;
        if (testsTouched && (input.scrutiny === null || input.scrutiny === 'HIGH' || input.scrutiny === 'CRITICAL')) {
            return { class: 'high', reasons: [`tests-only change under ${input.scrutiny ?? 'unknown'} Issue scrutiny`] };
        }
        return { class: 'low', reasons: [testsTouched ? 'tests and docs only' : 'docs, skills or plans only'] };
    }

    if (input.scrutiny === null) return { class: 'high', reasons: ['the Issue scrutiny is unknown and the change is executable'] };
    if (input.scrutiny === 'HIGH' || input.scrutiny === 'CRITICAL') {
        return { class: 'high', reasons: [`Issue scrutiny ${input.scrutiny} with an executable change`] };
    }
    if (changed > STANDARD_MAX_CHANGED_LINES) {
        return { class: 'high', reasons: [`${changed} changed lines exceed the standard bound of ${STANDARD_MAX_CHANGED_LINES}`] };
    }
    if (files.length > STANDARD_MAX_FILES) {
        return { class: 'high', reasons: [`${files.length} files exceed the standard bound of ${STANDARD_MAX_FILES}`] };
    }
    return { class: 'standard', reasons: [`executable change, ${changed} lines in ${files.length} files, scrutiny ${input.scrutiny}`] };
}
