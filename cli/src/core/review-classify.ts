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
    /** The old path of a renamed file. A rename is classified by BOTH paths. */
    previousPath?: string;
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
/** The REST files endpoint lists at most 3000 files; a list at the cap may be cut short. */
export const FILE_LIST_CAP = 3000;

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
    { reason: 'merge-permission path (the auto-merge sweep, its classifier, the review and Issue-link modules the guard trusts, and the review-prepare CI predicate it imports)', test: /(merge-ready|review-classify|review-posting|review-command|pr-issue-link|sb-receipt|gh-pr-link|gh-argv|reviewer-routing|review-prepare|(^|\/)commands\/(review|identity)\.)/i },
    { reason: 'release or install path', test: /(^|\/)cliff\.toml$|(^|[/._-])(release|releases|publish|install|installer|bootstrap|updater?)([/._-]|$)|(^|\/)(package(-lock)?\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$/i },
];

/**
 * Documentation is an ALLOWLIST of extensions. Everything else, including a file
 * of an unknown type under a docs directory, counts as executable: a path the
 * classifier does not recognise must never come out `low`.
 */
const DOC_EXTENSIONS = /\.(md|mdx|rst|adoc|png|jpg|jpeg|gif|svg)$/i;

/** A documentation, skill-text or plan file: no executable change. */
export function isDocPath(file: string): boolean {
    return DOC_EXTENSIONS.test(file);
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

    const highs = files
        .flatMap((f) => [highReason(f.path), f.previousPath ? highReason(f.previousPath) : null])
        .filter((r): r is string => r !== null);
    if (highs.length > 0) return { class: 'high', reasons: highs.slice(0, 5) };

    // A file is documentation only when its new AND old path are documentation.
    const isDocFile = (f: ChangedFile) => isDocPath(f.path) && (!f.previousPath || isDocPath(f.previousPath));
    const changed = files.reduce((sum, f) => sum + Math.max(0, f.additions) + Math.max(0, f.deletions), 0);

    // Low means no executable change (CORE-2908 seq 3). A tests-only PR changes
    // executable code, so it is at best standard and follows the Issue scrutiny.
    if (files.every(isDocFile)) return { class: 'low', reasons: ['docs, skills or plans only'] };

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
