import { firstLine } from './runner.js';
import { git, timeoutFor, type ReviewContext } from './context.js';
import type { FileDiff } from './diff.js';
import {
    scopedRefs,
    findDefinitions,
    findReferences,
    isImplicitName,
    isTestPath,
    langOf,
    type SymbolDef,
} from './symbols.js';
import type { ImpactCaller, ImpactMethod, ImpactStep, ImpactSymbol, Orphan } from './types.js';

const MAX_SYMBOLS = 40;
const MAX_CALLERS = 12;
const CALL_TOKEN = /\b([A-Za-z_$][\w$]{2,})\s*\(/g;
const KEYWORDS = new Set([
    'if', 'for', 'while', 'switch', 'catch', 'function', 'return', 'typeof', 'await', 'async', 'import', 'require', 'super', 'new', 'def', 'fn', 'match',
    'print', 'len', 'str', 'int', 'list', 'dict', 'set', 'range', 'isinstance', 'push', 'map', 'filter', 'join', 'split', 'slice', 'some', 'every', 'then',
]);

export interface IndexInfo {
    commit: string;
    lastIndexed: string | null;
}

export interface SymbolAnalysis {
    method: ImpactMethod;
    fallbackReason: string | null;
    index: IndexInfo | null;
    /** Every symbol the diff defines, changes or removes, with caller evidence. */
    symbols: ImpactSymbol[];
    /** Symbols whose last caller the diff removed, with zero callers now. */
    lastCallerRemoved: Orphan[];
}

/**
 * Decide the impact method. codegraph is used only when `codegraph status --strict`
 * exits 0 AND the index was verified at the commit under review; any other state
 * falls back to the ast-grep sweep and says why.
 */
export function chooseMethod(ctx: ReviewContext): { method: ImpactMethod; reason: string | null; index: IndexInfo | null } {
    const strict = ctx.run('codegraph', ['status', '--strict', ctx.repoRoot], { cwd: ctx.repoRoot, timeoutMs: timeoutFor(ctx, 20_000) });
    if (strict.error) return { method: 'ast-grep-sweep', reason: `codegraph unavailable: ${strict.error}`, index: null };
    if (strict.status !== 0) {
        // codegraph reports a stale index on stdout and a rejected argument on stderr: keep stderr so the two stay apart.
        const detail = firstLine(strict.stderr);
        const reason = detail
            ? `codegraph status --strict exited ${strict.status}: ${detail}`
            : `codegraph status --strict exited ${strict.status} (index missing or stale)`;
        return { method: 'ast-grep-sweep', reason, index: null };
    }
    const headRev = git(ctx.run, ctx.repoRoot, ['rev-parse', 'HEAD'], 10_000).stdout.trim();
    const porcelain = git(ctx.run, ctx.repoRoot, ['status', '--porcelain', '--untracked-files=no'], 20_000).stdout.trim();
    if (headRev !== ctx.subject.head || porcelain !== '') {
        return { method: 'ast-grep-sweep', reason: 'codegraph index is current but the checkout is not the commit under review', index: null };
    }
    let lastIndexed: string | null = null;
    const js = ctx.run('codegraph', ['status', '--json', ctx.repoRoot], { cwd: ctx.repoRoot, timeoutMs: timeoutFor(ctx, 20_000) });
    try {
        const parsed = JSON.parse(js.stdout) as { lastIndexed?: string };
        lastIndexed = parsed.lastIndexed ?? null;
    } catch {
        lastIndexed = null;
    }
    return { method: 'codegraph', reason: null, index: { commit: headRev, lastIndexed } };
}

function changedSourceFiles(files: FileDiff[], deleted: boolean): string[] {
    return files.filter(f => !f.binary && (f.status === 'deleted') === deleted && langOf(f.path)).map(f => f.path);
}

interface CodegraphCallers {
    callers: ImpactCaller[];
    total: number;
    impacted: number | null;
}

function codegraphEvidence(ctx: ReviewContext, def: SymbolDef): CodegraphCallers | null {
    const common = ['--json', '--path', ctx.repoRoot, '--file', def.file];
    const c = ctx.run('codegraph', ['callers', def.name, ...common, '--limit', '50'], { cwd: ctx.repoRoot, timeoutMs: timeoutFor(ctx, 20_000) });
    if (c.status !== 0) return null;
    let callers: ImpactCaller[] = [];
    let total = 0;
    try {
        const parsed = JSON.parse(c.stdout) as { callers?: Array<{ name?: string; filePath?: string; lines?: number[]; startLine?: number }>; total?: number };
        callers = (parsed.callers ?? []).map(x => ({ name: x.name ?? null, file: x.filePath ?? '', line: x.lines?.[0] ?? x.startLine ?? null }));
        total = typeof parsed.total === 'number' ? parsed.total : callers.length;
    } catch {
        return null;
    }
    let impacted: number | null = null;
    const im = ctx.run('codegraph', ['impact', def.name, ...common, '--depth', '2'], { cwd: ctx.repoRoot, timeoutMs: timeoutFor(ctx, 20_000) });
    if (im.status === 0) {
        try {
            const parsed = JSON.parse(im.stdout) as { affected?: unknown[]; nodeCount?: number };
            impacted = Array.isArray(parsed.affected) ? parsed.affected.length : typeof parsed.nodeCount === 'number' ? parsed.nodeCount : null;
        } catch {
            impacted = null;
        }
    }
    return { callers, total, impacted };
}

function removedCallNames(files: FileDiff[]): Set<string> {
    const names = new Set<string>();
    for (const f of files) {
        if (f.binary || !langOf(f.path)) continue;
        for (const l of f.removed) {
            for (const m of l.text.matchAll(CALL_TOKEN)) {
                if (!KEYWORDS.has(m[1])) names.add(m[1]);
            }
        }
    }
    return names;
}

/** One analysis shared by the impact step and the orphan check. */
export function analyzeSymbols(ctx: ReviewContext): SymbolAnalysis {
    const choice = chooseMethod(ctx);
    const headDir = ctx.tree(ctx.subject.head);
    const baseDir = ctx.tree(ctx.subject.merge_base ?? ctx.subject.base);
    const present = changedSourceFiles(ctx.files, false);
    const gone = changedSourceFiles(ctx.files, true);
    const sgTimeout = timeoutFor(ctx, 40_000);

    const headDefs = findDefinitions(ctx.run, headDir, present, sgTimeout);
    const baseDefs = findDefinitions(ctx.run, baseDir, [...present.filter(p => ctx.files.find(f => f.path === p)?.status !== 'added'), ...gone], sgTimeout);
    const key = (d: SymbolDef) => `${d.file}\u0000${d.name}`;
    const baseKeys = new Set(baseDefs.map(key));
    const headKeys = new Set(headDefs.map(key));
    const rangesOf = new Map(ctx.files.map(f => [f.path, f.newRanges]));

    const tagged: Array<{ def: SymbolDef; change: ImpactSymbol['change'] }> = [];
    for (const d of headDefs) {
        const hit = (rangesOf.get(d.file) ?? []).some(([a, b]) => a <= d.endLine && b >= d.line);
        if (!hit) continue;
        tagged.push({ def: d, change: baseKeys.has(key(d)) ? 'modified' : 'defined' });
    }
    for (const d of baseDefs) {
        if (!headKeys.has(key(d))) tagged.push({ def: d, change: 'removed' });
    }

    // Candidates for "last caller removed": called in removed lines, still defined in head.
    const tagKeys = new Set(tagged.map(t => key(t.def)));
    const candidateNames = [...removedCallNames(ctx.files)].filter(n => !isImplicitName(n));
    const candidateDefs: SymbolDef[] = candidateNames.length
        ? findDefinitions(ctx.run, headDir, null, sgTimeout).filter(d => candidateNames.includes(d.name) && !tagKeys.has(key(d)))
        : [];

    // Reference sweep over the head tree for every name we need counts for.
    const sweepNames = [...new Set([...tagged.map(t => t.def.name), ...candidateDefs.map(d => d.name)])];
    const sweepLangs = [...new Set([...tagged.map(t => t.def.lang), ...candidateDefs.map(d => d.lang)])];
    const refs = findReferences(ctx.run, headDir, sweepNames, sweepLangs, sgTimeout);

    const fileCache = new Map<string, string>();
    const evidenceFor = (def: SymbolDef, change: ImpactSymbol['change']): ImpactSymbol => {
        if (choice.method === 'codegraph' && change !== 'removed') {
            const cg = codegraphEvidence(ctx, def);
            if (cg) {
                return {
                    name: def.name, kind: def.kind, file: def.file, line: def.line, change, method: 'codegraph',
                    caller_count: cg.total, callers: cg.callers.slice(0, MAX_CALLERS), callers_truncated: cg.callers.length > MAX_CALLERS || cg.total > cg.callers.length,
                    impacted_count: cg.impacted,
                };
            }
        }
        const list = change === 'removed'
            ? scopedRefs(headDir, { ...def, endLine: 0 }, refs.get(def.name) ?? [], fileCache)
            : scopedRefs(headDir, def, refs.get(def.name) ?? [], fileCache);
        const callers = list.slice(0, MAX_CALLERS).map(r => ({ name: null, file: r.file, line: r.line }));
        return {
            name: def.name, kind: def.kind, file: def.file, line: def.line, change, method: 'ast-grep-sweep',
            caller_count: list.length, callers, callers_truncated: list.length > MAX_CALLERS, impacted_count: null,
        };
    };

    const symbols = tagged.map(t => evidenceFor(t.def, t.change));

    const lastCallerRemoved: Orphan[] = [];
    for (const d of candidateDefs) {
        if (isTestPath(d.file)) continue;
        const sweepCount = scopedRefs(headDir, d, refs.get(d.name) ?? [], fileCache).length;
        let count = sweepCount;
        let method: ImpactMethod = 'ast-grep-sweep';
        if (choice.method === 'codegraph') {
            const cg = codegraphEvidence(ctx, d);
            if (cg) {
                count = cg.total;
                method = 'codegraph';
            }
        }
        if (count === 0) {
            lastCallerRemoved.push({ name: d.name, kind: d.kind, file: d.file, line: d.line, reason: 'last_caller_removed', method });
        }
    }

    return { method: choice.method, fallbackReason: choice.reason, index: choice.index, symbols, lastCallerRemoved };
}

const CHANGE_ORDER: Record<ImpactSymbol['change'], number> = { removed: 0, modified: 1, defined: 2 };

export function runImpactStep(ctx: ReviewContext, analysis: SymbolAnalysis): ImpactStep {
    const sorted = [...analysis.symbols].sort((a, b) =>
        CHANGE_ORDER[a.change] - CHANGE_ORDER[b.change] || b.caller_count - a.caller_count || a.file.localeCompare(b.file));
    return {
        status: 'ok',
        method: analysis.method,
        fallback_reason: analysis.fallbackReason,
        index_commit: analysis.index?.commit ?? null,
        index_last_indexed: analysis.index?.lastIndexed ?? null,
        symbols: sorted.slice(0, MAX_SYMBOLS),
        symbols_total: sorted.length,
    };
}

/** Symbols the diff defines or changes that have no caller. Removed symbols are not orphans. */
export function orphansOf(analysis: SymbolAnalysis): Orphan[] {
    const out: Orphan[] = [];
    for (const s of analysis.symbols) {
        if (s.change === 'removed' || s.caller_count > 0) continue;
        if (isImplicitName(s.name) || isTestPath(s.file) || s.kind === 'method') continue;
        out.push({
            name: s.name, kind: s.kind, file: s.file, line: s.line,
            reason: s.change === 'defined' ? 'defined_by_diff' : 'changed_by_diff',
            method: s.method,
        });
    }
    return [...out, ...analysis.lastCallerRemoved];
}
