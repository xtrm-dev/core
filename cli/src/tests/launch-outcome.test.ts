import { describe, expect, it } from 'vitest';
import { validate } from '@xtrm/contracts';

import {
    buildDetachedLaunchOutcome,
    checkStructuredLaunchOptions,
    parseLiveTmuxSessionId,
    parseLiveTmuxSessionListing,
    renderOutcomeArgv,
    sanitizeRuntimeVersion,
} from '../core/launch-outcome.js';

describe('detached launch command outcome', () => {
    it.each(['pi', 'claude'] as const)('builds a valid %s outcome with exact next actions', (runtime) => {
        const outcome = buildDetachedLaunchOutcome({
            runtime,
            runtimeVersion: runtime === 'pi' ? '0.74.2' : '2.1.0',
            sessionSlug: 'codex-k2',
            sessionName: `${runtime}-codex-k2`,
            tmuxSessionId: '$42',
            paneId: '%17',
            worktreePath: '/srv/project/.xtrm/worktrees/project-xt-codex-k2',
            branchName: 'xt/codex-k2',
            metadataPersisted: true,
        });

        expect(validate('xtrm.command-outcome.v1', outcome)).toMatchObject({ valid: true, errors: [] });
        expect(outcome).toMatchObject({
            schema_version: 'xtrm.command-outcome.v1',
            status: 'ok',
            reason_code: 'session_created_readiness_unverified',
            runtime: { name: runtime },
            identity: {
                thread_id: null,
                session_name: `${runtime}-codex-k2`,
                tmux_session_id: '$42',
                pane_id: '%17',
            },
            worktree: {
                path: '/srv/project/.xtrm/worktrees/project-xt-codex-k2',
                branch: 'xt/codex-k2',
                owner: 'core',
            },
            readiness: { status: 'unverified', source: 'tmux-pane' },
            persistence: { completed: true, kind: 'worktree.session-metadata' },
            authoritative_mutation: { completed: true, kind: 'interactive-session.created' },
        });

        expect(outcome.next_actions.map((action) => action.argv)).toEqual([
            ['tmux', 'attach-session', '-t', `${runtime}-codex-k2`],
            ['xt', 'attach', 'xt/codex-k2'],
            ['xt', 'doctor'],
            ['xt', 'end'],
        ]);
        expect(outcome.next_actions.every((action) => action.display === renderOutcomeArgv(action.argv))).toBe(true);
        expect(JSON.stringify(outcome)).not.toMatch(/prompt|credential|transcript|terminal[_-]?capture/i);
    });

    it('keeps Pi and Claude safety profiles distinct without weakening hook trust', () => {
        const base = {
            runtimeVersion: null,
            sessionSlug: 'safe',
            tmuxSessionId: '$1',
            paneId: '%2',
            worktreePath: '/srv/project/.xtrm/worktrees/project-xt-safe',
            branchName: 'xt/safe',
            metadataPersisted: true,
        };
        const pi = buildDetachedLaunchOutcome({ ...base, runtime: 'pi', sessionName: 'pi-safe' });
        const claude = buildDetachedLaunchOutcome({ ...base, runtime: 'claude', sessionName: 'claude-safe' });

        expect(pi.safety_profile).toEqual({
            name: 'pi-native',
            sandbox: 'runtime-defined',
            approvals: 'runtime-defined',
            hook_trust: 'preserved',
        });
        expect(claude.safety_profile).toEqual({
            name: 'claude-bypass-permissions',
            sandbox: 'disabled',
            approvals: 'bypassed',
            hook_trust: 'preserved',
        });
    });

    it('switches the current tmux client instead of advertising a nested attach', () => {
        const outcome = buildDetachedLaunchOutcome({
            runtime: 'pi',
            runtimeVersion: '0.74.2',
            sessionSlug: 'inside-tmux',
            sessionName: 'pi-inside-tmux',
            tmuxSessionId: '$42',
            paneId: '%17',
            worktreePath: '/srv/project/.xtrm/worktrees/project-xt-inside-tmux',
            branchName: 'xt/inside-tmux',
            metadataPersisted: true,
            insideTmux: true,
        });

        expect(outcome.next_actions[0]?.argv).toEqual([
            'tmux', 'switch-client', '-t', 'pi-inside-tmux',
        ]);
    });

    it('uses the created branch as the exact resume selector', () => {
        const outcome = buildDetachedLaunchOutcome({
            runtime: 'pi',
            runtimeVersion: '0.74.2',
            sessionSlug: 'xt/foo',
            sessionName: 'pi-xt-foo',
            tmuxSessionId: '$42',
            paneId: '%17',
            worktreePath: '/srv/project/.xtrm/worktrees/project-xt-pi-xt/foo',
            branchName: 'xt/xt/foo',
            metadataPersisted: true,
        });

        expect(outcome.next_actions.find((action) => action.kind === 'resume')?.argv).toEqual([
            'xt', 'attach', 'xt/xt/foo',
        ]);
    });

    it('shell-quotes display text while preserving argv as the authority', () => {
        expect(renderOutcomeArgv(['xt', 'attach', "name with 'quotes'"])).toBe(
            "xt attach 'name with '\"'\"'quotes'\"'\"''",
        );
        expect(renderOutcomeArgv(['printf', '$USER'])).toBe("printf '$USER'");
    });

    it('requires a live tmux session id before emitting a successful outcome', () => {
        expect(parseLiveTmuxSessionId(0, '$42\n')).toEqual({ ok: true, sessionId: '$42' });
        expect(parseLiveTmuxSessionId(1, '')).toEqual({
            ok: false,
            error: 'detached tmux session is no longer live',
        });
        expect(parseLiveTmuxSessionId(0, 'hostile')).toEqual({
            ok: false,
            error: 'detached tmux session returned an invalid identity',
        });
        expect(parseLiveTmuxSessionListing(0, 'other|$41\nexact|$42\n', 'exact')).toEqual({
            ok: true,
            sessionId: '$42',
        });
        // A session name that itself contains the separator arrives quoted, so it is one
        // field and the id stays in field two (CORE-2811 review).
        expect(parseLiveTmuxSessionListing(0, 'team\\|exact|$42\n', 'team|exact')).toEqual({
            ok: true,
            sessionId: '$42',
        });
        // The same name in the older shell-quoted shape tmux emits before 3.0.
        expect(parseLiveTmuxSessionListing(0, "'team|exact'|'$42'\n", 'team|exact')).toEqual({
            ok: true,
            sessionId: '$42',
        });
        // An unquoted row that gained a column is not an identity: never a shifted match.
        expect(parseLiveTmuxSessionListing(0, 'team|exact|$42\n', 'team|exact')).toEqual({
            ok: false,
            error: 'detached tmux session is no longer live',
        });
        // CORE-2811: tmux 3.8 rewrites the old TAB separator, so a collapsed row is not a match.
        expect(parseLiveTmuxSessionListing(0, 'exact_$42\n', 'exact')).toEqual({
            ok: false,
            error: 'detached tmux session is no longer live',
        });
        expect(parseLiveTmuxSessionListing(0, 'exact-suffix|$41\n', 'exact')).toEqual({
            ok: false,
            error: 'detached tmux session is no longer live',
        });
        expect(parseLiveTmuxSessionListing(0, 'exact|hostile\n', 'exact')).toEqual({
            ok: false,
            error: 'detached tmux session returned an invalid identity',
        });
    });

    it('rejects structured output modes that cannot produce one deterministic result', () => {
        expect(checkStructuredLaunchOptions({ json: false, attach: true, reuse: true })).toEqual({ ok: true });
        expect(checkStructuredLaunchOptions({ json: true, attach: true, reuse: false })).toEqual({
            ok: false,
            error: '--json requires --no-attach',
        });
        expect(checkStructuredLaunchOptions({ json: true, attach: false, reuse: true })).toEqual({
            ok: false,
            error: '--json cannot be combined with --reuse',
        });
        expect(checkStructuredLaunchOptions({ json: true, attach: false, reuse: false })).toEqual({ ok: true });
        expect(checkStructuredLaunchOptions({
            json: true,
            attach: false,
            reuse: false,
            sessionSlug: `group/${'a'.repeat(251)}`,
        })).toEqual({
            ok: false,
            error: 'xtrm.command-outcome.v1: invalid sessionSlug',
        });
    });

    // CORE-2826: a role launch inside tmux refuses --no-attach because there is no session of
    // its own to leave; an explicit pane or window target is exactly that session-independent
    // transport, so the refusal must not fire for it.
    it('accepts a targeted placement instead of demanding a new session', () => {
        expect(checkStructuredLaunchOptions({
            json: true, attach: false, reuse: false, role: true, insideTmux: true,
        })).toEqual({
            ok: false,
            error: '--no-attach requires --new-session for role launches inside tmux',
        });
        expect(checkStructuredLaunchOptions({
            json: true, attach: false, reuse: false, role: true, insideTmux: true, targeted: true,
        })).toEqual({ ok: true });
    });

    // CORE-2826: the placement outcome must describe what happened — a pane in an existing
    // session, not a new session — and still validate against the packaged schema.
    it('reports a targeted placement without claiming a created session', () => {
        for (const placement of ['pane', 'window'] as const) {
            const outcome = buildDetachedLaunchOutcome({
                runtime: 'pi',
                runtimeVersion: '0.74.2',
                sessionSlug: 'placed',
                sessionName: 'operator',
                tmuxSessionId: '$3',
                paneId: '%12',
                worktreePath: '/srv/project/.xtrm/worktrees/project-xt-placed',
                branchName: 'xt/placed',
                metadataPersisted: true,
                placement,
            });
            expect(validate('xtrm.command-outcome.v1', outcome)).toMatchObject({ valid: true, errors: [] });
            expect(outcome).toMatchObject({
                status: 'ok',
                identity: { session_name: 'operator', tmux_session_id: '$3', pane_id: '%12' },
                authoritative_mutation: { completed: true, kind: 'interactive-session.pane-placed' },
            });
            expect(outcome.side_effects).toContainEqual({ kind: `tmux.${placement}.created`, status: 'ok', id: '%12' });
            expect(outcome.side_effects).not.toContainEqual(expect.objectContaining({ kind: 'tmux.session.created' }));
            expect(outcome.summary).toContain('requested tmux');
        }
        const session = buildDetachedLaunchOutcome({
            runtime: 'claude',
            runtimeVersion: null,
            sessionSlug: 'plain',
            sessionName: 'claude-plain',
            tmuxSessionId: '$4',
            paneId: '%13',
            worktreePath: '/srv/project/.xtrm/worktrees/project-claude-plain',
            branchName: 'xt/plain',
            metadataPersisted: true,
        });
        expect(session.side_effects).toContainEqual({ kind: 'tmux.session.created', status: 'ok', id: '$4' });
        expect(session.authoritative_mutation).toEqual({ completed: true, kind: 'interactive-session.created' });
    });

    it('rejects control characters instead of emitting an invalid or injectable outcome', () => {
        expect(() => buildDetachedLaunchOutcome({
            runtime: 'pi',
            runtimeVersion: '0.74.2\u001b[31m',
            sessionSlug: 'safe',
            sessionName: 'pi-safe',
            tmuxSessionId: '$1',
            paneId: '%2',
            worktreePath: '/srv/project/.xtrm/worktrees/project-xt-safe',
            branchName: 'xt/safe',
            metadataPersisted: true,
        })).toThrow(/xtrm\.command-outcome\.v1/);
    });

    it('drops an unsafe runtime version instead of invalidating a completed launch', () => {
        expect(sanitizeRuntimeVersion('pi 0.74.2\u001b[31m')).toBeNull();
        expect(sanitizeRuntimeVersion('')).toBeNull();
        expect(sanitizeRuntimeVersion('pi 0.74.2')).toBe('pi 0.74.2');
    });

    it('reports metadata persistence failure without claiming completion', () => {
        const outcome = buildDetachedLaunchOutcome({
            runtime: 'pi',
            runtimeVersion: '0.74.2',
            sessionSlug: 'metadata-failed',
            sessionName: 'pi-metadata-failed',
            tmuxSessionId: '$1',
            paneId: '%2',
            worktreePath: '/srv/project/.xtrm/worktrees/project-xt-metadata-failed',
            branchName: 'xt/metadata-failed',
            metadataPersisted: false,
        });

        expect(outcome.persistence).toEqual({
            completed: false,
            kind: 'worktree.session-metadata',
        });
        expect(outcome).toMatchObject({
            status: 'degraded',
            reason_code: 'session_created_metadata_not_persisted',
        });
        expect(outcome.next_actions.some((next) => next.kind === 'resume')).toBe(false);
        expect(validate('xtrm.command-outcome.v1', outcome)).toMatchObject({ valid: true, errors: [] });
    });

    it('keeps every side-effect identifier within the schema limit for long branch names', () => {
        const sessionSlug = `group/${'a'.repeat(248)}`;
        const outcome = buildDetachedLaunchOutcome({
            runtime: 'pi',
            runtimeVersion: '0.74.2',
            sessionSlug,
            sessionName: 'pi-long-branch',
            tmuxSessionId: '$1',
            paneId: '%2',
            worktreePath: '/srv/project/.xtrm/worktrees/project-xt-long-branch',
            branchName: `xt/${sessionSlug}`,
            metadataPersisted: true,
        });

        expect(outcome.side_effects[0]?.id).toBe(sessionSlug);
        expect(outcome.side_effects.every((effect) => effect.id == null || effect.id.length <= 256)).toBe(true);
        expect(validate('xtrm.command-outcome.v1', outcome)).toMatchObject({ valid: true, errors: [] });
    });
});
