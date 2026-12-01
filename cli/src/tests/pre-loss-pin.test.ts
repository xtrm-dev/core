/**
 * CORE-2812: `xt attach` reads a worktree's pre-loss pane identity from the
 * newest pin XTMUX-493 wrote, as a fallback behind the launch ledger. These are
 * the reader's rules: newest pin first, first matching `attachSlug` row wins,
 * and a missing field is normal.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { readPreLossPaneIdentity } from '../core/pre-loss-pin.js';

const PIN_SCHEMA = 'xtmux.session-snapshot.v1';

describe('CORE-2812 pre-loss pin identity', () => {
    let pinDir = '';

    beforeEach(() => {
        pinDir = mkdtempSync(join(tmpdir(), 'xtrm-pre-loss-pin-'));
    });

    afterEach(() => {
        rmSync(pinDir, { recursive: true, force: true });
    });

    function writePin(file: string, panes: readonly unknown[], capturedAtMs?: number | string): void {
        mkdirSync(pinDir, { recursive: true });
        writeFileSync(join(pinDir, file), JSON.stringify({
            schema: PIN_SCHEMA,
            ...(capturedAtMs === undefined ? {} : { capturedAtMs }),
            panes,
        }));
    }

    function pane(slug: string, fields: Record<string, unknown> = {}): Record<string, unknown> {
        return {
            session: 'xx',
            windowIndex: 1,
            windowName: 'threads',
            paneId: '%0',
            currentCommand: 'node',
            cwd: '/repo/.xtrm/worktrees/repo-xt-pi-demo',
            branch: 'xt/demo',
            attachSlug: slug,
            agentStateRaw: 'running',
            ...fields,
        };
    }

    it('reads the role and issue off the row that names the slug', () => {
        writePin('pre-loss-2026-11-27T11-38-01-233Z.json', [
            pane('other', { agentRole: 'reviewer', agentIssue: 'CORE-1' }),
            pane('demo', { agentRole: 'lead', agentIssue: 'CORE-2812' }),
        ]);
        expect(readPreLossPaneIdentity('demo', pinDir)).toEqual({ role: 'lead', issue: 'CORE-2812' });
    });

    it('prefers the highest capturedAtMs over the filename stamp', () => {
        writePin('pre-loss-2026-11-27T23-59-59-999Z.json', [pane('demo', { agentRole: 'worker' })], 100);
        writePin('pre-loss-2026-11-26T00-00-00-000Z.json', [pane('demo', { agentRole: 'lead' })], 200);
        expect(readPreLossPaneIdentity('demo', pinDir)?.role).toBe('lead');
    });

    it('breaks a capturedAtMs tie with the later filename', () => {
        writePin('pre-loss-2026-11-27T11-00-00-000Z.json', [pane('demo', { agentRole: 'worker' })], 500);
        writePin('pre-loss-2026-11-27T12-00-00-000Z.json', [pane('demo', { agentRole: 'lead' })], 500);
        expect(readPreLossPaneIdentity('demo', pinDir)?.role).toBe('lead');
    });

    it('falls back to the filename stamp when capturedAtMs is not a number', () => {
        writePin('pre-loss-2026-11-26T00-00-00-000Z.json', [pane('demo', { agentRole: 'worker' })], 'not-a-number');
        writePin('pre-loss-2026-11-27T00-00-00-000Z.json', [pane('demo', { agentRole: 'lead' })]);
        expect(readPreLossPaneIdentity('demo', pinDir)?.role).toBe('lead');
    });

    it('matches attachSlug, never the cwd', () => {
        writePin('pre-loss-2026-11-27T11-38-01-233Z.json', [
            pane('other', { agentRole: 'worker' }),
            pane('demo', { agentRole: 'lead' }),
        ]);
        expect(readPreLossPaneIdentity('demo', pinDir)?.role).toBe('lead');
        expect(readPreLossPaneIdentity('third', pinDir)).toBeNull();
    });

    it('stops at the newest pin that names the slug, even when its row carries no fields', () => {
        writePin('pre-loss-2026-11-27T11-00-00-000Z.json', [pane('demo', { agentRole: 'worker' })], 100);
        writePin('pre-loss-2026-11-27T12-00-00-000Z.json', [pane('demo')], 200);
        expect(readPreLossPaneIdentity('demo', pinDir)).toBeNull();
    });

    it('walks past a newer pin that does not name the slug', () => {
        writePin('pre-loss-2026-11-27T12-00-00-000Z.json', [pane('other', { agentRole: 'worker' })], 200);
        writePin('pre-loss-2026-11-27T11-00-00-000Z.json', [pane('demo', { agentRole: 'lead' })], 100);
        expect(readPreLossPaneIdentity('demo', pinDir)?.role).toBe('lead');
    });

    it('skips a corrupt pin and reads the next one', () => {
        mkdirSync(pinDir, { recursive: true });
        writeFileSync(join(pinDir, 'pre-loss-2026-11-27T12-00-00-000Z.json'), '{"schema":');
        writePin('pre-loss-2026-11-27T11-00-00-000Z.json', [pane('demo', { agentRole: 'lead' })], 100);
        expect(readPreLossPaneIdentity('demo', pinDir)?.role).toBe('lead');
    });

    it('skips a pin whose panes are not a list', () => {
        mkdirSync(pinDir, { recursive: true });
        writeFileSync(join(pinDir, 'pre-loss-2026-11-27T12-00-00-000Z.json'), JSON.stringify({ schema: PIN_SCHEMA, panes: {} }));
        writePin('pre-loss-2026-11-27T11-00-00-000Z.json', [pane('demo', { agentRole: 'lead' })], 100);
        expect(readPreLossPaneIdentity('demo', pinDir)?.role).toBe('lead');
    });

    it('ignores a field that does not follow the launch grammar', () => {
        writePin('pre-loss-2026-11-27T11-38-01-233Z.json', [
            pane('demo', { agentRole: '../root', agentIssue: '--force' }),
        ]);
        expect(readPreLossPaneIdentity('demo', pinDir)).toBeNull();
    });

    it('reads a pin whose stamp is not the canonical form when capturedAtMs orders it', () => {
        writePin('pre-loss-2026-11-27T11.38.01.233Z.json', [pane('demo', { agentRole: 'lead' })], 900);
        expect(readPreLossPaneIdentity('demo', pinDir)?.role).toBe('lead');
    });

    it('answers nothing when the pin directory does not exist', () => {
        expect(readPreLossPaneIdentity('demo', join(pinDir, 'missing'))).toBeNull();
        expect(readPreLossPaneIdentity('', pinDir)).toBeNull();
    });
});
