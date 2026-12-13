import { BUNDLE_SCHEMA_ID } from './types.js';

const notRun = {
    type: 'object',
    required: ['status', 'reason'],
    properties: { status: { const: 'not_run' }, reason: { type: 'string', minLength: 1 } },
    additionalProperties: false,
};

const step = (okProps: Record<string, unknown>, required: string[]) => ({
    oneOf: [
        {
            type: 'object',
            required: ['status', ...required],
            properties: { status: { const: 'ok' }, ...okProps },
            additionalProperties: false,
        },
        notRun,
    ],
});

const str = { type: 'string' };
const nullableStr = { type: ['string', 'null'] };
const int = { type: 'integer' };
const nullableInt = { type: ['integer', 'null'] };
const method = { enum: ['codegraph', 'ast-grep-sweep'] };

/** JSON Schema (draft-07 compatible) for bundle.json, version 1. */
export const BUNDLE_JSON_SCHEMA = {
    $schema: 'http://json-schema.org/draft-07/schema#',
    $id: BUNDLE_SCHEMA_ID,
    type: 'object',
    required: ['schema', 'generated_at', 'tool', 'subject', 'diff', 'steps'],
    additionalProperties: false,
    properties: {
        schema: { const: BUNDLE_SCHEMA_ID },
        generated_at: str,
        tool: {
            type: 'object',
            required: ['name', 'version'],
            additionalProperties: false,
            properties: { name: { const: 'xt review prepare' }, version: nullableStr },
        },
        subject: {
            type: 'object',
            required: ['mode', 'repo', 'pr', 'title', 'url', 'state', 'base', 'head', 'merge_base'],
            additionalProperties: false,
            properties: {
                mode: { enum: ['pr', 'range'] },
                repo: nullableStr,
                pr: nullableInt,
                title: nullableStr,
                url: nullableStr,
                state: nullableStr,
                base: str,
                head: str,
                merge_base: nullableStr,
            },
        },
        diff: {
            oneOf: [
                {
                    type: 'object',
                    required: ['files', 'files_total', 'added_total', 'removed_total'],
                    additionalProperties: false,
                    properties: {
                        files: {
                            type: 'array',
                            items: {
                                type: 'object',
                                required: ['path', 'status', 'added', 'removed', 'binary'],
                                additionalProperties: false,
                                properties: { path: str, status: { enum: ['added', 'deleted', 'modified'] }, added: int, removed: int, binary: { type: 'boolean' } },
                            },
                        },
                        files_total: int,
                        added_total: int,
                        removed_total: int,
                    },
                },
                notRun,
            ],
        },
        steps: {
            type: 'object',
            required: ['ci', 'ocr', 'impact', 'dead_code', 'markers'],
            additionalProperties: false,
            properties: {
                ci: step({
                    required_known: { type: 'boolean' },
                    counts: {
                        type: 'object',
                        required: ['success', 'failure', 'pending', 'neutral', 'skipped'],
                        additionalProperties: false,
                        properties: { success: int, failure: int, pending: int, neutral: int, skipped: int },
                    },
                    checks: {
                        type: 'array',
                        items: {
                            type: 'object',
                            required: ['name', 'workflow', 'kind', 'state', 'conclusion', 'required', 'url'],
                            additionalProperties: false,
                            properties: {
                                name: str, workflow: nullableStr, kind: { enum: ['check_run', 'status_context'] },
                                state: { enum: ['success', 'failure', 'pending', 'neutral', 'skipped'] },
                                conclusion: nullableStr, required: { type: ['boolean', 'null'] }, url: nullableStr,
                            },
                        },
                    },
                    failing_logs: {
                        type: 'array',
                        items: {
                            type: 'object',
                            required: ['check', 'excerpt', 'truncated', 'unavailable_reason'],
                            additionalProperties: false,
                            properties: { check: str, excerpt: nullableStr, truncated: { type: 'boolean' }, unavailable_reason: nullableStr },
                        },
                    },
                }, ['required_known', 'counts', 'checks', 'failing_logs']),
                ocr: step({
                    mode: nullableStr,
                    reviewable: { type: 'array', items: str },
                    excluded_by_reason: { type: 'object', additionalProperties: int },
                    rule_groups: {
                        type: 'array',
                        items: {
                            type: 'object',
                            required: ['rule_head'],
                            properties: { rule_head: str },
                        },
                    },
                    artifacts: { type: 'object', required: ['preview', 'rules'], additionalProperties: false, properties: { preview: str, rules: str } },
                }, ['mode', 'reviewable', 'excluded_by_reason', 'rule_groups', 'artifacts']),
                impact: step({
                    method,
                    fallback_reason: nullableStr,
                    index_commit: nullableStr,
                    index_last_indexed: nullableStr,
                    symbols: {
                        type: 'array',
                        items: {
                            type: 'object',
                            required: ['name', 'kind', 'file', 'line', 'change', 'method', 'caller_count', 'callers', 'callers_truncated', 'impacted_count'],
                            additionalProperties: false,
                            properties: {
                                name: str, kind: str, file: str, line: int, change: { enum: ['defined', 'modified', 'removed'] }, method,
                                caller_count: int,
                                callers: {
                                    type: 'array',
                                    items: {
                                        type: 'object',
                                        required: ['name', 'file', 'line'],
                                        additionalProperties: false,
                                        properties: { name: nullableStr, file: str, line: nullableInt },
                                    },
                                },
                                callers_truncated: { type: 'boolean' },
                                impacted_count: nullableInt,
                            },
                        },
                    },
                    symbols_total: int,
                }, ['method', 'fallback_reason', 'index_commit', 'index_last_indexed', 'symbols', 'symbols_total']),
                dead_code: step({
                    tools: {
                        type: 'array',
                        items: {
                            type: 'object',
                            required: ['tool', 'status', 'reason', 'base_findings', 'head_findings', 'new_findings'],
                            additionalProperties: false,
                            properties: {
                                tool: { enum: ['knip', 'vulture', 'cargo'] }, status: { enum: ['ok', 'not_run'] }, reason: nullableStr,
                                base_findings: int, head_findings: int, new_findings: int,
                            },
                        },
                    },
                    findings: {
                        type: 'array',
                        items: {
                            type: 'object',
                            required: ['tool', 'language', 'kind', 'name', 'file', 'line', 'detail'],
                            additionalProperties: false,
                            properties: {
                                tool: { enum: ['knip', 'vulture', 'cargo'] }, language: { enum: ['typescript', 'python', 'rust'] },
                                kind: str, name: str, file: str, line: nullableInt, detail: nullableStr,
                            },
                        },
                    },
                    findings_truncated: int,
                    orphans: {
                        type: 'array',
                        items: {
                            type: 'object',
                            required: ['name', 'kind', 'file', 'line', 'reason', 'method'],
                            additionalProperties: false,
                            properties: {
                                name: str, kind: str, file: str, line: int,
                                reason: { enum: ['defined_by_diff', 'changed_by_diff', 'last_caller_removed'] }, method,
                            },
                        },
                    },
                    orphans_method: { oneOf: [method, { type: 'null' }] },
                    orphans_not_run: nullableStr,
                }, ['tools', 'findings', 'findings_truncated', 'orphans', 'orphans_method', 'orphans_not_run']),
                markers: step({
                    total: int,
                    markers: {
                        type: 'array',
                        items: {
                            type: 'object',
                            required: ['file', 'line', 'marker', 'text'],
                            additionalProperties: false,
                            properties: { file: str, line: int, marker: str, text: str },
                        },
                    },
                    truncated: int,
                }, ['total', 'markers', 'truncated']),
            },
        },
    },
} as const;
