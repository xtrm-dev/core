import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { failureReason, firstLine, toolPresent } from './runner.js';
import { timeoutFor, type ReviewContext } from './context.js';
import type { OcrStep } from './types.js';

const SCRIPT_REL = path.join('.xtrm', 'skills', 'default', 'engineering-quality', 'scripts', 'ocr-preflight.mjs');

export function ocrScriptCandidates(repoRoot: string): string[] {
    return [path.join(repoRoot, SCRIPT_REL), path.join(os.homedir(), SCRIPT_REL)];
}

/** OCR preflight through the existing engineering-quality script; the bundle keeps its digest. */
export function runOcrStep(ctx: ReviewContext): OcrStep {
    const script = ctx.ocrScriptCandidates.find(p => fs.existsSync(p));
    if (!script) return { status: 'not_run', reason: 'ocr-preflight.mjs not found (engineering-quality skill not installed)' };
    if (!toolPresent(ctx.run, 'ocr')) return { status: 'not_run', reason: 'ocr is not installed' };

    const outDir = path.join(ctx.outDir, 'ocr');
    fs.mkdirSync(outDir, { recursive: true });
    const r = ctx.run(
        process.execPath,
        [script, 'preflight', '--repo', ctx.repoRoot, '--from', ctx.subject.base, '--to', ctx.subject.head, '--out', outDir],
        { cwd: ctx.repoRoot, timeoutMs: timeoutFor(ctx, 60_000) },
    );
    if (r.status !== 0) return { status: 'not_run', reason: failureReason(r, 'ocr-preflight') };

    let digest: Record<string, unknown>;
    try {
        digest = JSON.parse(r.stdout) as Record<string, unknown>;
    } catch {
        return { status: 'not_run', reason: `ocr-preflight output is not JSON: ${firstLine(r.stdout)}` };
    }
    const groups = Array.isArray(digest.rule_groups) ? (digest.rule_groups as Array<Record<string, unknown>>) : [];
    return {
        status: 'ok',
        mode: typeof digest.mode === 'string' ? digest.mode : null,
        reviewable: Array.isArray(digest.reviewable) ? (digest.reviewable as unknown[]).map(String) : [],
        excluded_by_reason: (digest.excluded_by_reason as Record<string, number>) ?? {},
        rule_groups: groups.map(g => ({
            group_id: g.group_id,
            source: g.source,
            pattern: g.pattern,
            files: g.files,
            rule_head: String(g.rule_head ?? ''),
        })),
        artifacts: { preview: 'ocr/preview.json', rules: 'ocr/rules.json' },
    };
}
