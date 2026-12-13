import os from 'node:os';

/** Secret-shaped tokens that can appear in CI logs or added lines. */
const SECRET_PATTERNS: Array<[RegExp, string]> = [
    [/gh[pousr]_[A-Za-z0-9]{20,}/g, '<redacted>'],
    [/github_pat_[A-Za-z0-9_]{20,}/g, '<redacted>'],
    [/\bAKIA[0-9A-Z]{16}\b/g, '<redacted>'],
    [/\bsk-[A-Za-z0-9_-]{20,}/g, '<redacted>'],
    [/xox[abprs]-[A-Za-z0-9-]{10,}/g, '<redacted>'],
    [/-----BEGIN [A-Z ]*PRIVATE KEY-----/g, '<redacted>'],
    [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}/g, '$1 <redacted>'],
    [/((?:token|secret|password|passwd|api[_-]?key)["']?\s*[:=]\s*["']?)[^\s"',;]{8,}/gi, '$1<redacted>'],
];

const HOME_PATTERNS: RegExp[] = [/\/home\/[A-Za-z0-9._-]+/g, /\/Users\/[A-Za-z0-9._-]+/g, /[A-Za-z]:\\Users\\[A-Za-z0-9._-]+/g];

export interface RedactionRoots {
    repoRoot: string;
    scratch: string;
}

function escapeRe(s: string): string {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Strip secrets and absolute host paths from one string. Longest roots first. */
export function redactText(text: string, roots: RedactionRoots): string {
    let out = text;
    const literal: Array<[string, string]> = [
        [roots.scratch, '<tmp>'],
        [roots.repoRoot, '<repo>'],
        [os.tmpdir(), '<tmp>'],
        [os.homedir(), '~'],
    ];
    literal.sort((a, b) => b[0].length - a[0].length);
    for (const [from, to] of literal) {
        if (from && from.length > 1) out = out.replace(new RegExp(escapeRe(from), 'g'), to);
    }
    for (const re of HOME_PATTERNS) out = out.replace(re, '~');
    for (const [re, to] of SECRET_PATTERNS) out = out.replace(re, to);
    return out;
}

/** Redact every string inside a JSON-compatible value. */
export function redactDeep<T>(value: T, roots: RedactionRoots): T {
    if (typeof value === 'string') return redactText(value, roots) as unknown as T;
    if (Array.isArray(value)) return value.map(v => redactDeep(v, roots)) as unknown as T;
    if (value && typeof value === 'object') {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = redactDeep(v, roots);
        return out as T;
    }
    return value;
}
