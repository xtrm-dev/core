import type { NotRun, ReviewBundle, StepResult } from './types.js';

function notRun(step: NotRun): string {
    return `_not run: ${step.reason}_`;
}

function isNotRun<T>(step: StepResult<T>): step is NotRun {
    return step.status === 'not_run';
}

function cell(text: string | number | null): string {
    return String(text ?? '').replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

const short = (sha: string | null) => (sha ? sha.slice(0, 10) : '-');

export function renderSummary(b: ReviewBundle): string {
    const out: string[] = [];
    const s = b.subject;
    out.push(`# Review evidence${s.pr ? `: PR #${s.pr}` : ''}`, '');
    if (s.title) out.push(`**${s.title}**`, '');
    out.push(`- subject: ${s.mode === 'pr' ? `pull request${s.state ? ` (${s.state})` : ''}` : 'commit range'}${s.repo ? ` in ${s.repo}` : ''}`);
    out.push(`- base \`${short(s.base)}\`, head \`${short(s.head)}\`, merge base \`${short(s.merge_base)}\``);
    if (s.url) out.push(`- ${s.url}`);
    if ('files' in b.diff) {
        out.push(`- diff: ${b.diff.files_total} file(s), +${b.diff.added_total} −${b.diff.removed_total}`);
    } else {
        out.push(`- diff: ${notRun(b.diff)}`);
    }
    out.push(`- generated ${b.generated_at}; schema \`${b.schema}\``, '');

    // CI
    out.push('## CI', '');
    const ci = b.steps.ci;
    if (isNotRun(ci)) out.push(notRun(ci));
    else {
        const c = ci.counts;
        out.push(`${c.success} passed, ${c.failure} failed, ${c.pending} pending, ${c.skipped} skipped, ${c.neutral} neutral.${ci.required_known ? '' : ' Required-check data unavailable.'}`, '');
        const notGreen = ci.checks.filter(x => x.state === 'failure' || x.state === 'pending');
        if (notGreen.length) {
            out.push('| check | workflow | state | required |', '|---|---|---|---|');
            for (const x of notGreen) out.push(`| ${cell(x.name)} | ${cell(x.workflow)} | ${x.state}${x.conclusion ? ` (${x.conclusion})` : ''} | ${x.required === null ? '?' : x.required ? 'yes' : 'no'} |`);
            out.push('');
        } else if (ci.checks.length) out.push('All reported checks are green or skipped.', '');
        for (const log of ci.failing_logs) {
            out.push(`### Failing log: ${log.check}`, '');
            if (log.excerpt === null) out.push(`_unavailable: ${log.unavailable_reason}_`);
            else out.push('```', log.excerpt, '```', log.truncated ? '_(excerpt: last lines only)_' : '');
            out.push('');
        }
    }

    // OCR
    out.push('', '## OCR preflight', '');
    const ocr = b.steps.ocr;
    if (isNotRun(ocr)) out.push(notRun(ocr));
    else {
        const reasons = Object.entries(ocr.excluded_by_reason).map(([k, v]) => `${k}: ${v}`).join(', ') || 'none';
        out.push(`${ocr.reviewable.length} reviewable file(s); excluded — ${reasons}.`, '');
        for (const f of ocr.reviewable.slice(0, 40)) out.push(`- ${f}`);
        if (ocr.reviewable.length > 40) out.push(`- … and ${ocr.reviewable.length - 40} more`);
        out.push('', `${ocr.rule_groups.length} rule group(s) hit:`);
        for (const g of ocr.rule_groups) out.push(`- ${cell(String(g.group_id))} (${cell(String(g.source))}): ${cell(g.rule_head)}`);
        out.push('', `Artifacts for the ledger check: \`${ocr.artifacts.preview}\`, \`${ocr.artifacts.rules}\`.`);
    }

    // Impact
    out.push('', '## Impact', '');
    const im = b.steps.impact;
    if (isNotRun(im)) out.push(notRun(im));
    else {
        if (im.method === 'codegraph') out.push(`Method: codegraph (index verified at \`${short(im.index_commit)}\`${im.index_last_indexed ? `, indexed ${im.index_last_indexed}` : ''}).`);
        else out.push(`Method: **ast-grep caller sweep** (not codegraph) — ${im.fallback_reason ?? 'codegraph not used'}.`);
        out.push('', `${im.symbols_total} symbol(s) defined, changed or removed by the diff${im.symbols_total > im.symbols.length ? ` (top ${im.symbols.length} shown)` : ''}.`, '');
        if (im.symbols.length) {
            out.push('| symbol | change | where | callers | impacted |', '|---|---|---|---|---|');
            for (const x of im.symbols) {
                out.push(`| ${cell(x.name)} | ${x.change} | ${cell(x.file)}:${x.line} | ${x.caller_count}${x.change === 'removed' && x.caller_count > 0 ? ' (still referenced)' : ''} | ${x.impacted_count ?? '-'} |`);
            }
        }
    }

    // Dead code
    out.push('', '## Dead code introduced by the diff', '');
    const dc = b.steps.dead_code;
    if (isNotRun(dc)) out.push(notRun(dc));
    else {
        for (const t of dc.tools) {
            out.push(t.status === 'ok'
                ? `- ${t.tool}: ${t.new_findings} new (head ${t.head_findings}, base ${t.base_findings})`
                : `- ${t.tool}: not run — ${t.reason}`);
        }
        if (dc.findings.length) {
            out.push('', '| tool | kind | name | where |', '|---|---|---|---|');
            for (const f of dc.findings) out.push(`| ${f.tool} | ${f.kind} | ${cell(f.name)} | ${cell(f.file)}${f.line ? `:${f.line}` : ''} |`);
            if (dc.findings_truncated) out.push('', `_${dc.findings_truncated} more not listed._`);
        }
        out.push('', '### Orphans (zero callers)', '');
        if (dc.orphans_not_run) out.push(`_not run: ${dc.orphans_not_run}_`);
        else if (dc.orphans.length === 0) out.push(`None (method: ${dc.orphans_method}).`);
        else {
            out.push(`Method: ${dc.orphans_method}.`, '', '| symbol | reason | where |', '|---|---|---|');
            for (const o of dc.orphans) out.push(`| ${cell(o.name)} | ${o.reason} | ${cell(o.file)}:${o.line} |`);
        }
    }

    // Markers
    out.push('', '## Markers added by the diff', '');
    const mk = b.steps.markers;
    if (isNotRun(mk)) out.push(notRun(mk));
    else if (mk.total === 0) out.push('None.');
    else {
        out.push(`${mk.total} marker(s) on added lines.`, '');
        for (const m of mk.markers) out.push(`- ${m.marker} ${cell(m.file)}:${m.line} — ${cell(m.text)}`);
        if (mk.truncated) out.push(`- … ${mk.truncated} more`);
    }

    const skipped = Object.entries(b.steps).filter(([, v]) => v.status === 'not_run').map(([k, v]) => `${k}: ${(v as NotRun).reason}`);
    out.push('', '## Steps not run', '');
    out.push(skipped.length ? skipped.map(x => `- ${x}`).join('\n') : 'None.');
    out.push('');
    return out.join('\n');
}
