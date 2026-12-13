import { describe, expect, it } from 'vitest';
import {
    applyScrutinyModel,
    claudeModelForTableEntry,
    parseModelByScrutiny,
    readIssueScrutiny,
    recordLaunchDecision,
    type RecordLaunchDecisionDeps,
    type SbRunner,
} from '../core/role-model-by-scrutiny.js';
import { claudeBridgeModelId, isClaudeRunnableModel, parseSpecialistJson } from '../utils/worktree-session.js';

const TABLE = {
    LOW: 'opencode-go/deepseek-v4.1-flash',
    MEDIUM: 'opencode-go/deepseek-v4.1-flash',
    HIGH: 'anthropic/claude-sonnet-5-5',
    CRITICAL: 'anthropic/claude-sonnet-5-5',
};

const sbReturning = (scrutiny: unknown, status = 0): SbRunner => () => ({
    status,
    stdout: JSON.stringify({ ok: true, data: { contract: { scrutiny } } }),
});

const ROLE = { name: 'worker', model: 'opencode-go/deepseek-v4.1-flash', modelByScrutiny: TABLE };

const apply = (overrides: Partial<Parameters<typeof applyScrutinyModel>[0]>, run: SbRunner, extra: { warnings?: string[]; infos?: string[] } = {}) =>
    applyScrutinyModel(
        {
            role: ROLE, runtime: 'pi', issue: 'SPECIALISTS-1', explicitModel: undefined, cwd: '/x',
            isClaudeRunnable: (m) => isClaudeRunnableModel(m, {}), claudeBridgeModelId, ...overrides,
        },
        {
            run,
            warn: (m) => { extra.warnings?.push(m); },
            info: (m) => { extra.infos?.push(m); },
        },
    );

describe('parseModelByScrutiny', () => {
    it('keeps the four known levels and drops everything else', () => {
        expect(parseModelByScrutiny({ ...TABLE, EXTRA: 'x', LOW: '' })).toEqual({
            MEDIUM: TABLE.MEDIUM, HIGH: TABLE.HIGH, CRITICAL: TABLE.CRITICAL,
        });
    });
    it('reads malformed input as absent', () => {
        for (const raw of [undefined, null, 'x', [], {}, { LOW: 3 }]) expect(parseModelByScrutiny(raw)).toBeUndefined();
    });
});

describe('parseSpecialistJson carries the table from sp view --raw', () => {
    const parse = (execution: unknown) => parseSpecialistJson('worker', JSON.stringify({
        specialist: { prompt: { system: 'x' }, skills: { paths: [] }, execution },
    }));
    it('lifts model_by_scrutiny', () => {
        expect(parse({ model: 'm', model_by_scrutiny: TABLE }).modelByScrutiny).toEqual(TABLE);
    });
    it('leaves it undefined for a spec without the table', () => {
        expect(parse({ model: 'm' }).modelByScrutiny).toBeUndefined();
    });
});

describe('readIssueScrutiny', () => {
    it('reads the level from sb issue show', () => {
        expect(readIssueScrutiny('X-1', '/x', sbReturning('high'))).toEqual({ ok: true, level: 'HIGH' });
    });
    it('reports a failed or unreadable read instead of throwing', () => {
        expect(readIssueScrutiny('X-1', '/x', sbReturning('HIGH', 1)).ok).toBe(false);
        expect(readIssueScrutiny('X-1', '/x', sbReturning(undefined)).ok).toBe(false);
        expect(readIssueScrutiny('X-1', '/x', () => ({ status: 0, stdout: 'nope' })).ok).toBe(false);
        expect(readIssueScrutiny('X-1', '/x', () => { throw new Error('ENOENT'); }).ok).toBe(false);
    });
});

describe('applyScrutinyModel', () => {
    it('pi: HIGH takes the Sonnet entry, LOW the flash entry', () => {
        expect(apply({}, sbReturning('HIGH'))).toEqual({ model: 'anthropic/claude-sonnet-5-5', applied: true });
        expect(apply({}, sbReturning('LOW'))).toEqual({ model: 'opencode-go/deepseek-v4.1-flash', applied: true });
    });

    it('claude: maps the anthropic entry to the bare id and keeps the role model for a flash entry', () => {
        const high = apply({ runtime: 'claude', role: { ...ROLE, model: 'sonnet' } }, sbReturning('CRITICAL'));
        expect(high).toEqual({ model: 'claude-sonnet-5-5', applied: true });
        const warnings: string[] = [];
        const low = apply({ runtime: 'claude', role: { ...ROLE, model: 'sonnet' } }, sbReturning('LOW'), { warnings });
        expect(low).toEqual({ model: 'sonnet', applied: false });
        expect(warnings.join('\n')).toContain('Claude Code cannot run');
    });

    it('keeps the role model when the role has no table or the launch has no Issue', () => {
        expect(apply({ role: { name: 'worker', model: 'm' } }, sbReturning('HIGH'))).toEqual({ model: 'm', applied: false });
        expect(apply({ issue: undefined }, sbReturning('HIGH'))).toEqual({ model: ROLE.model, applied: false });
    });

    it('keeps the role model and warns when the scrutiny cannot be read', () => {
        const warnings: string[] = [];
        expect(apply({}, sbReturning(undefined), { warnings })).toEqual({ model: ROLE.model, applied: false });
        expect(warnings.join('\n')).toContain('model_by_scrutiny not applied');
    });

    it('lets an explicit model win and RETURNS a decision instead of writing one', () => {
        const result = apply({ explicitModel: 'opencode-go/other' }, sbReturning('HIGH'));
        expect(result.model).toBe(ROLE.model);
        expect(result.applied).toBe(false);
        expect(result.decision?.issue).toBe('SPECIALISTS-1');
        expect(result.decision?.summary).toContain('opencode-go/other');
        expect(result.decision?.summary).toContain('HIGH');
        // "requested", not "launched": the launch can still be refused after model selection.
        expect(result.decision?.summary).toContain('launch requested on');
    });

    it('returns no decision when the explicit model equals the table pick', () => {
        expect(apply({ explicitModel: 'anthropic/claude-sonnet-5-5' }, sbReturning('HIGH')).decision).toBeUndefined();
    });

    it('claude: the same model under a different spelling is not a different decision', () => {
        for (const explicit of ['claude-sonnet-5-5', 'anthropic/claude-sonnet-5-5']) {
            expect(apply({ runtime: 'claude', role: { ...ROLE, model: 'sonnet' }, explicitModel: explicit }, sbReturning('HIGH')).decision).toBeUndefined();
        }
        expect(apply({ runtime: 'claude', role: { ...ROLE, model: 'sonnet' }, explicitModel: 'claude-opus-5' }, sbReturning('HIGH')).decision).toBeDefined();
    });

    it('claude: maps a claude-bridge table entry to the bare id', () => {
        const table = { ...TABLE, HIGH: 'claude-bridge/claude-sonnet-5-5' };
        const result = apply({ runtime: 'claude', role: { name: 'worker', model: 'sonnet', modelByScrutiny: table } }, sbReturning('HIGH'));
        expect(result).toEqual({ model: 'claude-sonnet-5-5', applied: true });
    });

    it('reports a normal selection as information, not a warning', () => {
        const warnings: string[] = [];
        const infos: string[] = [];
        apply({}, sbReturning('HIGH'), { warnings, infos });
        expect(warnings).toEqual([]);
        expect(infos.join('\n')).toContain('from HIGH scrutiny of SPECIALISTS-1');
    });
});

describe('recordLaunchDecision', () => {
    const decision = { issue: 'SPECIALISTS-1', summary: 'model_override (xt pi --role worker): ...' };
    const record = (spawn: RecordLaunchDecisionDeps['spawn']) => {
        const warnings: string[] = [];
        const ok = recordLaunchDecision(decision, '/x', { spawn, warn: (m) => warnings.push(m) });
        return { ok, warnings };
    };

    it('appends one decision entry through sb journal append', () => {
        const calls: Array<{ args: string[]; input: string }> = [];
        const { ok, warnings } = record((args, opts) => { calls.push({ args, input: opts.input }); return { status: 0 }; });
        expect(ok).toBe(true);
        expect(warnings).toEqual([]);
        expect(calls).toEqual([{
            args: ['journal', 'append', 'SPECIALISTS-1', '--kind', 'decision', '--summary-file', '-'],
            input: decision.summary,
        }]);
    });

    it('says so when sb is absent, exits non-zero or throws', () => {
        for (const spawn of [
            () => ({ status: null, error: new Error('spawnSync sb ENOENT') }),
            () => ({ status: 1 }),
            () => { throw new Error('boom'); },
        ] as Array<NonNullable<RecordLaunchDecisionDeps['spawn']>>) {
            const { ok, warnings } = record(spawn);
            expect(ok).toBe(false);
            expect(warnings).toHaveLength(1);
            expect(warnings[0]).toContain('could not record the model decision on SPECIALISTS-1');
        }
    });
});

describe('claudeModelForTableEntry', () => {
    it('strips the anthropic prefix only when the bare id is runnable', () => {
        const runnable = (m: string) => isClaudeRunnableModel(m, {});
        expect(claudeModelForTableEntry('anthropic/claude-sonnet-5-5', runnable)).toBe('claude-sonnet-5-5');
        expect(claudeModelForTableEntry('sonnet', runnable)).toBe('sonnet');
        expect(claudeModelForTableEntry('opencode-go/deepseek-v4.1-flash', runnable)).toBeUndefined();
        expect(claudeModelForTableEntry('claude-bridge/claude-sonnet-5-5', runnable, claudeBridgeModelId)).toBe('claude-sonnet-5-5');
        expect(claudeModelForTableEntry('claude-bridge/claude-sonnet-5-5', runnable)).toBeUndefined();
    });
});
