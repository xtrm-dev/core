import fs from 'node:fs';
import path from 'node:path';
import { failureReason, toolPresent } from './runner.js';
import { remainingMs, timeoutFor, type ReviewContext } from './context.js';
import { langOf } from './symbols.js';
import { orphansOf, type SymbolAnalysis } from './impact.js';
import type { DeadCodeFinding, DeadCodeStep, DeadCodeToolRun } from './types.js';

const MAX_FINDINGS = 100;

type Tool = DeadCodeToolRun['tool'];

interface Collected {
    findings: DeadCodeFinding[];
}

type ToolOutcome = { ok: true; findings: DeadCodeFinding[] } | { ok: false; reason: string };

const idOf = (f: DeadCodeFinding) => `${f.tool}\u0000${f.file}\u0000${f.kind}\u0000${f.name}`;

// ── knip (TypeScript / JavaScript) ────────────────────────────────────────────

interface KnipIssue {
    file?: string;
    files?: Array<{ name?: string }>;
    exports?: Array<{ name?: string; line?: number }>;
    types?: Array<{ name?: string; line?: number }>;
}

export function parseKnip(stdout: string): DeadCodeFinding[] | null {
    let parsed: { issues?: KnipIssue[] };
    try {
        parsed = JSON.parse(stdout) as { issues?: KnipIssue[] };
    } catch {
        return null;
    }
    const out: DeadCodeFinding[] = [];
    for (const issue of parsed.issues ?? []) {
        const file = issue.file ?? '';
        for (const f of issue.files ?? []) {
            out.push({ tool: 'knip', language: 'typescript', kind: 'unused_file', name: f.name ?? file, file: f.name ?? file, line: null, detail: null });
        }
        for (const e of issue.exports ?? []) {
            out.push({ tool: 'knip', language: 'typescript', kind: 'unused_export', name: e.name ?? '', file, line: e.line ?? null, detail: null });
        }
        for (const e of issue.types ?? []) {
            out.push({ tool: 'knip', language: 'typescript', kind: 'unused_type', name: e.name ?? '', file, line: e.line ?? null, detail: null });
        }
    }
    return out;
}

function runKnip(ctx: ReviewContext, dir: string): ToolOutcome {
    if (!fs.existsSync(path.join(dir, 'package.json'))) return { ok: false, reason: 'no package.json in the tree' };
    const r = ctx.run('knip', ['--reporter', 'json', '--no-progress', '--no-exit-code', '--include', 'files,exports,types'], {
        cwd: dir,
        timeoutMs: timeoutFor(ctx, 45_000),
    });
    // With --no-exit-code a clean or dirty run exits 0. A non-zero exit is a degraded run (for example a
    // workspace config that cannot load, exit 2): its findings are not comparable, so the tool is not run.
    if (r.error || r.status !== 0) return { ok: false, reason: failureReason(r, 'knip') };
    const findings = parseKnip(r.stdout);
    if (findings === null) return { ok: false, reason: failureReason(r, 'knip') };
    return { ok: true, findings };
}

// ── vulture (Python) ──────────────────────────────────────────────────────────

const VULTURE_LINE = /^(.+?):(\d+): unused ([a-z ]+?) '([^']+)' \((\d+)% confidence\)$/;

export function parseVulture(stdout: string): DeadCodeFinding[] {
    const out: DeadCodeFinding[] = [];
    for (const line of stdout.split('\n')) {
        const m = VULTURE_LINE.exec(line.trim());
        if (!m) continue;
        out.push({
            tool: 'vulture', language: 'python', kind: `unused_${m[3].replace(/\s+/g, '_')}`,
            name: m[4], file: m[1].replace(/^\.\//, ''), line: Number(m[2]), detail: `${m[5]}% confidence`,
        });
    }
    return out;
}

function runVulture(ctx: ReviewContext, dir: string): ToolOutcome {
    const r = ctx.run('vulture', ['.', '--exclude', '*/node_modules/*,*/dist/*,*/.git/*'], { cwd: dir, timeoutMs: timeoutFor(ctx, 45_000) });
    // vulture exits 0 (clean) or 3 (dead code found); 1 is a usage or syntax error.
    if (r.error || (r.status !== 0 && r.status !== 3)) return { ok: false, reason: failureReason(r, 'vulture') };
    return { ok: true, findings: parseVulture(r.stdout) };
}

// ── cargo (Rust) ──────────────────────────────────────────────────────────────

export function parseCargo(stdout: string): DeadCodeFinding[] {
    const out: DeadCodeFinding[] = [];
    for (const line of stdout.split('\n')) {
        if (!line.startsWith('{')) continue;
        let msg: {
            reason?: string;
            message?: { code?: { code?: string } | null; message?: string; spans?: Array<{ file_name?: string; line_start?: number; is_primary?: boolean }> };
        };
        try {
            msg = JSON.parse(line);
        } catch {
            continue;
        }
        if (msg.reason !== 'compiler-message' || !msg.message) continue;
        const code = msg.message.code?.code ?? '';
        if (code !== 'dead_code' && !code.startsWith('unused_')) continue;
        const span = msg.message.spans?.find(s => s.is_primary) ?? msg.message.spans?.[0];
        const text = msg.message.message ?? '';
        const quoted = /`([^`]+)`/.exec(text);
        out.push({
            tool: 'cargo', language: 'rust', kind: code, name: quoted ? quoted[1] : text.slice(0, 80),
            file: span?.file_name ?? '', line: span?.line_start ?? null, detail: text.slice(0, 160),
        });
    }
    return out;
}

/** Directories holding the Cargo.toml nearest to each changed Rust file. */
function cargoRoots(dir: string, changed: string[]): string[] {
    const roots = new Set<string>();
    for (const file of changed) {
        let cur = path.dirname(file);
        for (;;) {
            if (fs.existsSync(path.join(dir, cur, 'Cargo.toml'))) {
                roots.add(cur);
                break;
            }
            if (cur === '.' || cur === '') break;
            cur = path.dirname(cur);
        }
    }
    return [...roots];
}

function runCargo(ctx: ReviewContext, dir: string, changedRust: string[]): ToolOutcome {
    const roots = cargoRoots(dir, changedRust);
    if (roots.length === 0) return { ok: false, reason: 'no Cargo.toml above the changed Rust files' };
    const all: DeadCodeFinding[] = [];
    for (const root of roots) {
        const r = ctx.run('cargo', ['check', '--message-format', 'json', '--offline', '--quiet'], {
            cwd: path.join(dir, root),
            timeoutMs: timeoutFor(ctx, 60_000),
            env: { ...process.env, CARGO_TARGET_DIR: path.join(ctx.scratch, 'cargo-target') },
        });
        if (r.error) return { ok: false, reason: failureReason(r, 'cargo check') };
        const found = parseCargo(r.stdout);
        if (r.status !== 0 && found.length === 0) return { ok: false, reason: failureReason(r, 'cargo check') };
        for (const f of found) all.push({ ...f, file: path.posix.join(root === '.' ? '' : root, f.file) });
    }
    return { ok: true, findings: all };
}

// ── driver ────────────────────────────────────────────────────────────────────

interface ToolSpec {
    tool: Tool;
    applies: (changed: string[]) => string[];
    present: (ctx: ReviewContext) => boolean;
    missing: string;
    run: (ctx: ReviewContext, dir: string, changed: string[]) => ToolOutcome;
}

const SPECS: ToolSpec[] = [
    {
        tool: 'knip',
        applies: files => files.filter(f => ['typescript', 'tsx', 'javascript'].includes(langOf(f)?.id ?? '')),
        present: ctx => toolPresent(ctx.run, 'knip'),
        missing: 'knip is not installed',
        run: (ctx, dir) => runKnip(ctx, dir),
    },
    {
        tool: 'vulture',
        applies: files => files.filter(f => langOf(f)?.id === 'python'),
        present: ctx => toolPresent(ctx.run, 'vulture'),
        missing: 'vulture is not installed',
        run: (ctx, dir) => runVulture(ctx, dir),
    },
    {
        tool: 'cargo',
        applies: files => files.filter(f => langOf(f)?.id === 'rust'),
        present: ctx => toolPresent(ctx.run, 'cargo'),
        missing: 'cargo is not installed',
        run: (ctx, dir, changed) => runCargo(ctx, dir, changed),
    },
];

/** Run one tool on head, then on base only if head has findings; report what head adds. */
function compareTool(ctx: ReviewContext, spec: ToolSpec, changed: string[]): { run: DeadCodeToolRun; fresh: DeadCodeFinding[] } {
    const notRun = (reason: string) => ({
        run: { tool: spec.tool, status: 'not_run' as const, reason, base_findings: 0, head_findings: 0, new_findings: 0 },
        fresh: [] as DeadCodeFinding[],
    });
    if (!spec.present(ctx)) return notRun(spec.missing);
    if (remainingMs(ctx) < 8000) return notRun('time budget exhausted');
    const head = spec.run(ctx, ctx.tree(ctx.subject.head), changed);
    if (!head.ok) return notRun(head.reason);
    if (head.findings.length === 0) {
        return { run: { tool: spec.tool, status: 'ok', reason: null, base_findings: 0, head_findings: 0, new_findings: 0 }, fresh: [] };
    }
    if (remainingMs(ctx) < 8000) return notRun('time budget exhausted before the base run');
    const base = spec.run(ctx, ctx.tree(ctx.subject.merge_base ?? ctx.subject.base), changed);
    if (!base.ok) return notRun(`base run failed: ${base.reason}`);
    const baseIds = new Set(base.findings.map(idOf));
    const seen = new Set<string>();
    const fresh = head.findings.filter(f => {
        const id = idOf(f);
        if (baseIds.has(id) || seen.has(id)) return false;
        seen.add(id);
        return true;
    });
    return {
        run: { tool: spec.tool, status: 'ok', reason: null, base_findings: base.findings.length, head_findings: head.findings.length, new_findings: fresh.length },
        fresh,
    };
}

export function runDeadCodeStep(ctx: ReviewContext, analysis: SymbolAnalysis | { error: string }): DeadCodeStep {
    const changed = ctx.files.filter(f => !f.binary).map(f => f.path);
    const tools: DeadCodeToolRun[] = [];
    const collected: Collected = { findings: [] };
    for (const spec of SPECS) {
        const touched = spec.applies(changed);
        if (touched.length === 0) {
            tools.push({ tool: spec.tool, status: 'not_run', reason: 'the diff touches no files of this language', base_findings: 0, head_findings: 0, new_findings: 0 });
            continue;
        }
        try {
            const { run, fresh } = compareTool(ctx, spec, touched);
            tools.push(run);
            collected.findings.push(...fresh);
        } catch (e) {
            tools.push({ tool: spec.tool, status: 'not_run', reason: `error: ${(e as Error).message}`, base_findings: 0, head_findings: 0, new_findings: 0 });
        }
    }
    const orphanOk = !('error' in analysis);
    return {
        status: 'ok',
        tools,
        findings: collected.findings.slice(0, MAX_FINDINGS),
        findings_truncated: Math.max(0, collected.findings.length - MAX_FINDINGS),
        orphans: orphanOk ? orphansOf(analysis) : [],
        orphans_method: orphanOk ? analysis.method : null,
        orphans_not_run: orphanOk ? null : analysis.error,
    };
}
