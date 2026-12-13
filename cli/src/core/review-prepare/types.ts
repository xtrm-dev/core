/**
 * `xt review prepare` evidence bundle (CORE-2915).
 *
 * One bundle.json per run. Every step is independent and fail-open: a missing
 * tool, a stale index or an error becomes a `not_run` entry that carries the
 * reason. A step never aborts the run.
 */

export const BUNDLE_SCHEMA_ID = 'xt.review.bundle/1';

export interface NotRun {
    status: 'not_run';
    reason: string;
}

export type StepResult<T> = ({ status: 'ok' } & T) | NotRun;

export interface BundleSubject {
    mode: 'pr' | 'range';
    repo: string | null;
    pr: number | null;
    title: string | null;
    url: string | null;
    state: string | null;
    base: string;
    head: string;
    merge_base: string | null;
}

export interface DiffFileSummary {
    path: string;
    status: 'added' | 'deleted' | 'modified';
    added: number;
    removed: number;
    binary: boolean;
}

export interface DiffSummary {
    files: DiffFileSummary[];
    files_total: number;
    added_total: number;
    removed_total: number;
}

export type CheckState = 'success' | 'failure' | 'pending' | 'neutral' | 'skipped';

export interface CiCheck {
    name: string;
    workflow: string | null;
    kind: 'check_run' | 'status_context';
    state: CheckState;
    conclusion: string | null;
    required: boolean | null;
    url: string | null;
}

export interface CiFailingLog {
    check: string;
    excerpt: string | null;
    truncated: boolean;
    unavailable_reason: string | null;
}

export type CiStep = StepResult<{
    required_known: boolean;
    counts: Record<CheckState, number>;
    checks: CiCheck[];
    failing_logs: CiFailingLog[];
}>;

export interface OcrRuleGroup {
    group_id: unknown;
    source: unknown;
    pattern: unknown;
    files: unknown;
    rule_head: string;
}

export type OcrStep = StepResult<{
    mode: string | null;
    reviewable: string[];
    excluded_by_reason: Record<string, number>;
    rule_groups: OcrRuleGroup[];
    artifacts: { preview: string; rules: string };
}>;

export interface ImpactCaller {
    /** Calling symbol; null when the sweep cannot name the enclosing symbol. */
    name: string | null;
    file: string;
    line: number | null;
}

export interface ImpactSymbol {
    name: string;
    kind: string;
    file: string;
    line: number;
    change: 'defined' | 'modified' | 'removed';
    method: ImpactMethod;
    caller_count: number;
    callers: ImpactCaller[];
    callers_truncated: boolean;
    /** Transitive nodes reached by `codegraph impact` (codegraph method only). */
    impacted_count: number | null;
}

export type ImpactMethod = 'codegraph' | 'ast-grep-sweep';

export type ImpactStep = StepResult<{
    method: ImpactMethod;
    /** Why the command used the sweep instead of codegraph; null for codegraph. */
    fallback_reason: string | null;
    /** Commit that `codegraph status --strict` verified the index against; null for the sweep. */
    index_commit: string | null;
    index_last_indexed: string | null;
    symbols: ImpactSymbol[];
    symbols_total: number;
}>;

export interface DeadCodeFinding {
    tool: 'knip' | 'vulture' | 'cargo';
    language: 'typescript' | 'python' | 'rust';
    kind: string;
    name: string;
    file: string;
    line: number | null;
    detail: string | null;
}

export interface DeadCodeToolRun {
    tool: 'knip' | 'vulture' | 'cargo';
    status: 'ok' | 'not_run';
    reason: string | null;
    base_findings: number;
    head_findings: number;
    new_findings: number;
}

export interface Orphan {
    name: string;
    kind: string;
    file: string;
    line: number;
    reason: 'defined_by_diff' | 'changed_by_diff' | 'last_caller_removed';
    method: ImpactMethod;
}

export type DeadCodeStep = StepResult<{
    tools: DeadCodeToolRun[];
    findings: DeadCodeFinding[];
    findings_truncated: number;
    orphans: Orphan[];
    orphans_method: ImpactMethod | null;
    orphans_not_run: string | null;
}>;

export interface MarkerHit {
    file: string;
    line: number;
    marker: string;
    text: string;
}

export type MarkersStep = StepResult<{
    total: number;
    markers: MarkerHit[];
    truncated: number;
}>;

export interface ReviewBundle {
    schema: typeof BUNDLE_SCHEMA_ID;
    generated_at: string;
    tool: { name: 'xt review prepare'; version: string | null };
    subject: BundleSubject;
    diff: DiffSummary | { status: 'not_run'; reason: string };
    steps: {
        ci: CiStep;
        ocr: OcrStep;
        impact: ImpactStep;
        dead_code: DeadCodeStep;
        markers: MarkersStep;
    };
}

/** Bad inputs (unknown PR, unresolvable ref, conflicting flags): the only reason for a non-zero exit. */
export class ReviewInputError extends Error {}
