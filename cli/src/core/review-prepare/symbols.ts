import fs from 'node:fs';
import path from 'node:path';
import { failureReason, type Runner } from './runner.js';

/** Languages the symbol sweep understands: ast-grep language id and file extensions. */
export interface LangSpec {
    id: 'typescript' | 'tsx' | 'javascript' | 'python' | 'rust';
    sg: string;
    exts: string[];
}

export const LANGS: LangSpec[] = [
    { id: 'typescript', sg: 'typescript', exts: ['.ts', '.mts', '.cts'] },
    { id: 'tsx', sg: 'tsx', exts: ['.tsx'] },
    { id: 'javascript', sg: 'javascript', exts: ['.js', '.mjs', '.cjs', '.jsx'] },
    { id: 'python', sg: 'python', exts: ['.py'] },
    { id: 'rust', sg: 'rust', exts: ['.rs'] },
];

/** Build output and vendored code: tracked in some repos, never reviewed as source. */
const GENERATED_PATH = /(^|\/)(dist|build|target|node_modules|vendor|\.next|coverage)\//;

export function isGeneratedPath(file: string): boolean {
    return GENERATED_PATH.test(file) || /\.min\.[cm]?js$/.test(file);
}

export function langOf(file: string): LangSpec | null {
    const lower = file.toLowerCase();
    if (lower.endsWith('.d.ts') || isGeneratedPath(lower)) return null;
    const ext = path.extname(lower);
    return LANGS.find(l => l.exts.includes(ext)) ?? null;
}

export interface SymbolDef {
    name: string;
    kind: string;
    file: string;
    /** 1-based first and last line of the definition. */
    line: number;
    endLine: number;
    lang: LangSpec['id'];
}

export interface Ref {
    file: string;
    line: number;
}

const EXCLUDE_GLOBS = ['!**/node_modules/**', '!**/dist/**', '!**/build/**', '!**/target/**', '!**/.git/**', '!**/*.min.js', '!**/*.d.ts'];

interface KindRule {
    id: string;
    kind: string;
    extra?: string;
    name: RegExp;
}

const JS_NAME = {
    function: /function\s*\*?\s*([A-Za-z_$][\w$]*)/,
    class: /class\s+([A-Za-z_$][\w$]*)/,
    method: /^(?:(?:public|private|protected|static|async|readonly|override|get|set|abstract|declare)\s+)*\*?\s*(#?[A-Za-z_$][\w$]*)/,
    variable: /^([A-Za-z_$][\w$]*)/,
};

const RULES: Record<LangSpec['id'], KindRule[]> = {
    typescript: tsRules(),
    tsx: tsRules(),
    javascript: tsRules(),
    python: [
        { id: 'function', kind: 'function_definition', name: /def\s+([A-Za-z_]\w*)/ },
        { id: 'class', kind: 'class_definition', name: /class\s+([A-Za-z_]\w*)/ },
    ],
    rust: [
        { id: 'function', kind: 'function_item', name: /fn\s+([A-Za-z_]\w*)/ },
        { id: 'struct', kind: 'struct_item', name: /struct\s+([A-Za-z_]\w*)/ },
        { id: 'enum', kind: 'enum_item', name: /enum\s+([A-Za-z_]\w*)/ },
    ],
};

function tsRules(): KindRule[] {
    return [
        { id: 'function', kind: 'function_declaration', name: JS_NAME.function },
        { id: 'function', kind: 'generator_function_declaration', name: JS_NAME.function },
        { id: 'class', kind: 'class_declaration', name: JS_NAME.class },
        { id: 'method', kind: 'method_definition', name: JS_NAME.method },
        {
            id: 'function',
            kind: 'variable_declarator',
            extra: '  has:\n    field: value\n    any:\n      - kind: arrow_function\n      - kind: function_expression\n',
            name: JS_NAME.variable,
        },
    ];
}

/** Names that are entry points or framework hooks: never reported as orphans. */
const IMPLICIT_NAMES = /^(main|constructor|default|__\w+__|setUp|tearDown|test_\w*|Test\w*|new|drop|fmt|from|into|eq|hash|clone|render|toString|toJSON)$/;
const TEST_PATH = /(^|\/)(tests?|__tests__|spec|fixtures?)\/|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)test_[^/]+\.py$|_test\.(py|rs)$/;

export function isImplicitName(name: string): boolean {
    return IMPLICIT_NAMES.test(name);
}

export function isTestPath(file: string): boolean {
    return TEST_PATH.test(file);
}

function defRulesYaml(lang: LangSpec): string {
    return RULES[lang.id]
        .map((r, i) => `id: d${i}\nlanguage: ${lang.sg}\nrule:\n  kind: ${r.kind}\n${r.extra ?? ''}`)
        .join('---\n');
}

function refRuleYaml(lang: LangSpec, names: string[]): string {
    const alternatives = names.map(n => n.replace(/[$.*+?^{}()|[\]\\]/g, '\\$&')).join('|');
    const kinds = lang.id === 'python'
        ? ['identifier']
        : lang.id === 'rust'
            ? ['identifier', 'type_identifier', 'field_identifier']
            : lang.id === 'javascript'
                ? ['identifier', 'property_identifier', 'shorthand_property_identifier']
                : ['identifier', 'property_identifier', 'type_identifier', 'shorthand_property_identifier'];
    const importKinds = lang.id === 'python'
        ? ['import_statement', 'import_from_statement']
        : lang.id === 'rust'
            ? ['use_declaration']
            : ['import_statement'];
    // An import is not a use: a symbol that is only imported is still uncalled.
    return [
        'id: refs',
        `language: ${lang.sg}`,
        'rule:',
        '  all:',
        '    - any:',
        ...kinds.map(k => `        - kind: ${k}`),
        `    - regex: '^(${alternatives})$'`,
        '    - not:',
        '        inside:',
        '          stopBy: end',
        '          any:',
        ...importKinds.map(k => `            - kind: ${k}`),
        '',
    ].join('\n');
}

interface SgMatch {
    text: string;
    file: string;
    ruleId: string;
    range: { start: { line: number }; end: { line: number } };
}

function runScan(run: Runner, cwd: string, yaml: string, targets: string[], timeoutMs: number, globs = true): SgMatch[] {
    const args = ['scan', '--inline-rules', yaml, '--json=compact'];
    if (globs) for (const g of EXCLUDE_GLOBS) args.push('--globs', g);
    args.push(...targets);
    const r = run('ast-grep', args, { cwd, timeoutMs });
    if (r.status !== 0 && !r.stdout.trim()) throw new Error(failureReason(r, 'ast-grep scan'));
    try {
        return JSON.parse(r.stdout || '[]') as SgMatch[];
    } catch {
        throw new Error('ast-grep scan: output is not JSON');
    }
}

function chunk<T>(items: T[], size: number): T[][] {
    const out: T[][] = [];
    for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
    return out;
}

/** Definitions in `files` (paths relative to `root`), or in the whole tree when `files` is null. */
export function findDefinitions(run: Runner, root: string, files: string[] | null, timeoutMs: number): SymbolDef[] {
    const out: SymbolDef[] = [];
    for (const lang of LANGS) {
        const scoped = files === null ? null : files.filter(f => langOf(f)?.id === lang.id);
        if (scoped !== null && scoped.length === 0) continue;
        const targets = scoped === null ? ['.'] : scoped;
        const batches = scoped === null ? [targets] : chunk(targets, 150);
        for (const batch of batches) {
            const matches = runScan(run, root, defRulesYaml(lang), batch, timeoutMs, scoped === null);
            for (const m of matches) {
                const rule = RULES[lang.id][Number(m.ruleId.slice(1))];
                if (!rule) continue;
                const first = m.text.split('\n')[0];
                const nm = rule.name.exec(first);
                if (!nm) continue;
                out.push({
                    name: nm[1],
                    kind: rule.id,
                    file: m.file.replace(/^\.\//, ''),
                    line: m.range.start.line + 1,
                    endLine: m.range.end.line + 1,
                    lang: lang.id,
                });
            }
        }
    }
    return out;
}

/** Identifier occurrences of any of `names`, grouped by name. One scan per language. */
export function findReferences(run: Runner, root: string, names: string[], langs: Array<LangSpec['id']>, timeoutMs: number): Map<string, Ref[]> {
    const refs = new Map<string, Ref[]>();
    if (names.length === 0) return refs;
    // TypeScript, TSX and JavaScript call into each other: sweep the whole family.
    const family: Array<LangSpec['id']> = ['typescript', 'tsx', 'javascript'];
    const wanted = new Set(langs);
    if (family.some(l => wanted.has(l))) for (const l of family) wanted.add(l);
    for (const lang of LANGS.filter(l => wanted.has(l.id))) {
        for (const batch of chunk(names, 200)) {
            const matches = runScan(run, root, refRuleYaml(lang, batch), ['.'], timeoutMs);
            for (const m of matches) {
                const list = refs.get(m.text) ?? [];
                list.push({ file: m.file.replace(/^\.\//, ''), line: m.range.start.line + 1 });
                refs.set(m.text, list);
            }
        }
    }
    return refs;
}

/** References that are real uses: not the definition's own span and not inside it (recursion). */
export function externalRefs(def: SymbolDef, refs: Ref[]): Ref[] {
    return refs.filter(r => !(r.file === def.file && r.line >= def.line && r.line <= def.endLine));
}

function moduleNames(file: string): string[] {
    const base = path.basename(file).replace(/\.d\.ts$/, '').replace(/\.[^.]+$/, '');
    const names = [base];
    if (base === 'index' || base === 'mod' || base === '__init__' || base === 'lib') names.push(path.basename(path.dirname(file)));
    return names.filter(n => n && n !== '.');
}

/**
 * Does `refFile` import the module that holds `defFile`? The sweep matches by
 * name, so a reference in a file that never imports the defining module is a
 * different symbol of the same name.
 */
function importsModule(root: string, refFile: string, defFile: string, cache: Map<string, string>): boolean {
    let text = cache.get(refFile);
    if (text === undefined) {
        try {
            text = fs.readFileSync(path.join(root, refFile), 'utf8');
        } catch {
            text = '';
        }
        cache.set(refFile, text);
    }
    const lines = text.split('\n').filter(l => /\b(import|from|require|use|mod|export)\b/.test(l));
    return moduleNames(defFile).some(m => lines.some(l => containsWord(l, m)));
}

const isWordChar = (c: string | undefined) => c !== undefined && /\w/.test(c);

/** `needle` in `line` with no word character on either side (a module name may contain a hyphen). */
function containsWord(line: string, needle: string): boolean {
    for (let at = line.indexOf(needle); at !== -1; at = line.indexOf(needle, at + 1)) {
        if (!isWordChar(line[at - 1]) && !isWordChar(line[at + needle.length])) return true;
    }
    return false;
}

/**
 * References that can resolve to `def`: same-file uses outside its own span, plus
 * uses in files that import the defining module. `root` is the tree holding the
 * referencing files.
 */
export function scopedRefs(root: string, def: SymbolDef, refs: Ref[], cache: Map<string, string>): Ref[] {
    return refs.filter(r => {
        if (r.file === def.file) return !(r.line >= def.line && r.line <= def.endLine);
        return importsModule(root, r.file, def.file, cache);
    });
}
