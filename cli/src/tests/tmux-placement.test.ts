import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    defaultTmuxSocketPath,
    PANE_TARGET_REQUIRES_SESSION,
    placementCreateArgs,
    placementTargetRefusal,
    parseLaunchPlacementConfig,
    WINDOW_NAME_REQUIRES_SESSION_CODE,
    WORKERS_REQUIRES_SESSION,
    resolvePlacement,
    resolveSocketBinding,
    validateLayout,
    WINDOWS_LISTING_FORMAT,
} from '../utils/tmux-placement.js';
import type { PlacementDeps } from '../utils/tmux-placement.js';

// CORE-2802: the target session is resolved in one order (docs/tmux-placement.md). Every
// case passes the environment explicitly, so a test never depends on whether the host that
// runs it is inside tmux.
const NO_TMUX: NodeJS.ProcessEnv = {};

afterEach(() => {
    vi.restoreAllMocks();
});

function config(value: unknown): Pick<PlacementDeps, 'exists' | 'readFile'> {
    return { exists: () => true, readFile: () => JSON.stringify(value) };
}

describe('tmux placement', () => {
    it('parses the versioned launch config and rejects invalid values', () => {
        expect(parseLaunchPlacementConfig({ version: 1, placement: { worker: 'workers' } })).toMatchObject({
            version: 1,
            workersMaxPanes: 4,
            placement: { worker: 'workers' },
        });
        expect(() => parseLaunchPlacementConfig({ version: 3, placement: {} })).toThrow(/version must be 1 or 2/);
        expect(() => parseLaunchPlacementConfig({ version: 1, placement: { worker: 'bogus' } })).toThrow(/unsupported value/);
    });

    it('gives explicit placement precedence over role defaults', () => {
        const result = resolvePlacement({ role: 'worker', pane: '%7', insideTmux: true }, {
            env: NO_TMUX,
            exists: () => true,
            readFile: () => JSON.stringify({ version: 1, placement: { worker: 'workers' } }),
            tmux: () => ({ status: 0, stdout: 'dev' }),
        });
        expect(result.kind).toBe('pane');
        expect(result.target).toBe('%7');
    });

    it('resolves a configured pane target against the selected session', () => {
        const result = resolvePlacement({ role: 'board-helper', insideTmux: true }, {
            env: NO_TMUX,
            exists: () => true,
            readFile: () => JSON.stringify({ version: 1, session: 'project', placement: { 'board-helper': 'pane:manager' } }),
        });
        expect(result).toMatchObject({ kind: 'pane', session: 'project', target: 'project:manager', layout: 'tiled' });
    });

    it('selects a workers window with capacity and lays it out', () => {
        const result = resolvePlacement({ workers: true, session: 'project', insideTmux: true, layout: 'even-horizontal' }, {
            env: NO_TMUX,
            exists: () => false,
            tmux: (args) => args[0] === 'list-windows'
                ? { status: 0, stdout: '@1|workers|2\n@2|workers-2|4' }
                : { status: 0, stdout: '' },
        });
        expect(result).toMatchObject({ kind: 'workers', target: '@1', existingWindow: true, layout: 'even-horizontal' });
    });

    it('honors --session as the target while keeping workers placement', () => {
        const result = resolvePlacement({ role: 'worker', workers: true, session: 'project', insideTmux: false }, {
            env: NO_TMUX,
            exists: () => true,
            readFile: () => JSON.stringify({ version: 1, placement: { worker: 'workers' } }),
            tmux: (args) => args[0] === 'list-windows' ? { status: 0, stdout: '@1|workers|1' } : { status: 0, stdout: '' },
        });
        expect(result).toMatchObject({ kind: 'workers', session: 'project', target: '@1' });
    });

    it('creates the base workers window before numbered rollover windows', () => {
        const result = resolvePlacement({ workers: true, session: 'project', insideTmux: true }, {
            env: NO_TMUX,
            exists: () => false,
            tmux: (args) => args[0] === 'list-windows' ? { status: 0, stdout: '@1|main|1' } : { status: 0, stdout: '' },
        });
        expect(result).toMatchObject({ kind: 'workers', target: 'project:', windowName: 'workers', existingWindow: false });
    });

    it('parses window:<name> rules and a follow opt-out', () => {
        expect(parseLaunchPlacementConfig({
            version: 1,
            follow: false,
            placement: { lead: 'window:coordinators' },
        })).toMatchObject({
            version: 1,
            follow: false,
            placement: { lead: 'window:coordinators' },
        });
        expect(() => parseLaunchPlacementConfig({ version: 1, placement: { lead: 'window:' } }))
            .toThrow(/window name is empty/);
        expect(() => parseLaunchPlacementConfig({ version: 1, follow: 'no', placement: {} }))
            .toThrow(/follow must be a boolean/);
    });

    it('joins a named window with capacity and splits a pane into it', () => {
        const result = resolvePlacement({ role: 'lead', session: 'operator', insideTmux: true }, {
            env: NO_TMUX,
            exists: () => true,
            readFile: () => JSON.stringify({ version: 1, workersMaxPanes: 4, placement: { lead: 'window:coordinators' } }),
            tmux: (args) => args[0] === 'list-windows'
                ? { status: 0, stdout: '@1|coordinators|2\n@2|workers|1' }
                : { status: 0, stdout: '' },
        });
        expect(result).toMatchObject({
            kind: 'named-window',
            session: 'operator',
            target: '@1',
            windowName: 'coordinators',
            existingWindow: true,
            layout: 'tiled',
        });
        expect(placementCreateArgs(result, {
            targetSession: 'operator',
            windowName: 'fallback',
            worktreePath: '/repo/.xtrm/worktrees/lead',
            newSessionName: 'lead',
        })).toEqual([
            'split-window', '-d', '-P', '-F', '#{pane_id}', '-t', '@1',
            '-c', '/repo/.xtrm/worktrees/lead',
        ]);
    });

    it('creates a missing named window through a new-window verb', () => {
        const result = resolvePlacement({ role: 'lead', session: 'operator', insideTmux: true }, {
            env: NO_TMUX,
            exists: () => true,
            readFile: () => JSON.stringify({ version: 1, placement: { lead: 'window:coordinators' } }),
            tmux: (args) => args[0] === 'list-windows'
                ? { status: 0, stdout: '@1|workers|1' }
                : { status: 0, stdout: '' },
        });
        expect(result).toMatchObject({
            kind: 'named-window',
            session: 'operator',
            target: 'operator:',
            windowName: 'coordinators',
            existingWindow: false,
        });
        expect(placementCreateArgs(result, {
            targetSession: 'operator',
            windowName: 'fallback',
            worktreePath: '/repo/.xtrm/worktrees/lead',
            newSessionName: 'lead',
        })).toEqual([
            'new-window', '-d', '-P', '-F', '#{pane_id}', '-t', 'operator:',
            '-n', 'coordinators', '-c', '/repo/.xtrm/worktrees/lead',
        ]);
    });

    it('overflows a full named window to <name>-2 and honors workersMaxPanes', () => {
        const result = resolvePlacement({ windowName: 'coordinators', session: 'operator', insideTmux: true }, {
            env: NO_TMUX,
            exists: () => false,
            tmux: (args) => args[0] === 'list-windows'
                ? { status: 0, stdout: '@1|coordinators|4\n@2|coordinators-2|1' }
                : { status: 0, stdout: '' },
        });
        expect(result).toMatchObject({
            kind: 'named-window',
            target: '@2',
            windowName: 'coordinators-2',
            existingWindow: true,
        });
    });

    it('keeps --window --window-name as a new window rather than a named-window join', () => {
        const result = resolvePlacement({ window: true, windowName: 'coordinators', session: 'operator', insideTmux: true }, {
            env: NO_TMUX,
            exists: () => false,
        });
        expect(result).toMatchObject({ kind: 'window', windowName: 'coordinators' });
    });

    it('refuses --window-name with no session, but keeps the configured fallback', () => {
        const refused = resolvePlacement({ windowName: 'coordinators', insideTmux: false }, {
            env: NO_TMUX,
            exists: () => false,
        });
        expect(refused.kind).toBe('refused');
        expect(refused.refusal?.reasonCode).toBe(WINDOW_NAME_REQUIRES_SESSION_CODE);

        const written: string[] = [];
        vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string) => {
            written.push(String(chunk));
            return true;
        }) as never);
        const configured = resolvePlacement({ role: 'lead', insideTmux: false }, {
            env: NO_TMUX,
            exists: () => true,
            readFile: () => JSON.stringify({ version: 1, placement: { lead: 'window:coordinators' } }),
        });
        expect(configured.kind).toBe('session');
        expect(written.join('')).toContain('no tmux session to place this launch in');
    });

    it('defaults follow to true and lets a flag or the config opt out', () => {
        const base = { env: NO_TMUX, exists: () => true, readFile: () => JSON.stringify({ version: 1, placement: {} }) };
        expect(resolvePlacement({ workers: true, session: 'operator', insideTmux: true }, {
            ...base,
            tmux: () => ({ status: 0, stdout: '' }),
        }).follow).toBe(true);
        expect(resolvePlacement({ follow: false, workers: true, session: 'operator', insideTmux: true }, {
            ...base,
            tmux: () => ({ status: 0, stdout: '' }),
        }).follow).toBe(false);
        expect(resolvePlacement({ workers: true, session: 'operator', insideTmux: true }, {
            ...base,
            readFile: () => JSON.stringify({ version: 1, follow: false, placement: {} }),
            tmux: () => ({ status: 0, stdout: '' }),
        }).follow).toBe(false);
    });

    it('makes --new-session override configured workers placement', () => {
        const result = resolvePlacement({ role: 'worker', newSession: true, insideTmux: true }, {
            env: NO_TMUX,
            exists: () => true,
            readFile: () => JSON.stringify({ version: 1, placement: { worker: 'workers' } }),
        });
        expect(result.kind).toBe('session');
    });

    it('rolls over to workers-2 and workers-3 at the cap', () => {
        const deps = { env: NO_TMUX, exists: () => false, tmux: () => ({ status: 0, stdout: '@1|workers|4\n@2|other|1' }) };
        expect(resolvePlacement({ workers: true, session: 'project', insideTmux: true }, deps)).toMatchObject({ windowName: 'workers-2' });
        const deps3 = { env: NO_TMUX, exists: () => false, tmux: () => ({ status: 0, stdout: '@1|workers|4\n@2|workers-2|4' }) };
        expect(resolvePlacement({ workers: true, session: 'project', insideTmux: true }, deps3)).toMatchObject({ windowName: 'workers-3' });
    });

    it('resolves current placement without reading the host config', () => {
        expect(resolvePlacement({ insideTmux: true }, { env: NO_TMUX, exists: () => false })).toMatchObject({ kind: 'current' });
    });

    it('rejects bad config naming the file', () => {
        expect(() => resolvePlacement({ insideTmux: true }, { env: NO_TMUX, exists: () => true, readFile: () => '{bad', home: '/tmp/test-home' })).toThrow(/invalid launch config/);
    });

    it('honors workersMaxPanes', () => {
        const result = resolvePlacement({ workers: true, session: 'project', insideTmux: true }, {
            env: NO_TMUX,
            exists: () => true,
            readFile: () => JSON.stringify({ version: 1, workersMaxPanes: 2, placement: {} }),
            tmux: () => ({ status: 0, stdout: '@1|workers|2' }),
        });
        expect(result.windowName).toBe('workers-2');
    });

    it('preserves outside-tmux defaults unless an explicit session exists', () => {
        // The flag names a target, so with no session it is refused without announcing a
        // session it will not create; a configured rule states a preference and falls back.
        expect(resolvePlacement({ window: true, insideTmux: false }, { env: NO_TMUX, exists: () => false })).toMatchObject({
            kind: 'refused',
            refusal: { reasonCode: 'window_requires_session', placement: 'window' },
        });
        expect(resolvePlacement({ role: 'lead', insideTmux: false }, {
            env: NO_TMUX,
            ...config({ version: 1, placement: { lead: 'window' } }),
        })).toMatchObject({ kind: 'session' });
        expect(resolvePlacement({ role: 'lead', insideTmux: false }, { env: NO_TMUX, exists: () => false })).toMatchObject({ kind: 'session' });
        expect(resolvePlacement({ role: 'lead', insideTmux: false }, {
            env: NO_TMUX,
            ...config({ version: 1, session: 'project', placement: { lead: 'window' } }),
        })).toMatchObject({ kind: 'window', session: 'project' });
    });

    it('validates layouts', () => {
        expect(() => validateLayout('tiled')).not.toThrow();
        expect(() => validateLayout('bad layout')).toThrow(/invalid tmux layout/);
    });
});

// The resolution order: explicit --session, the caller's own session (pane id, then $TMUX,
// then the launcher's exports), the configured session, a new session announced on stderr.
// Every identity probe carries the socket the identity came from (CORE-2802 review): a pane
// id or a session id is unique only per server, so an unbound probe can answer for another.
describe('placement session resolution order (CORE-2802)', () => {
    const SOCKET = '/tmp/tmux-1000/private';
    const withSocket = { XTRM_SESSION_SOCKET: SOCKET };

    /** The socket liveness check (`-S <socket> display-message -p '#{pid}'`). */
    const isSocketCheck = (args: string[]): boolean => args[0] === '-S' && args[2] === 'display-message' && args.includes('#{pid}');

    /** tmux stub: records the raw argv, answers the socket check and -t from `valid`. */
    const sessionProbe = (valid: string[], answer = '$3', socketAnswers = true) => {
        const calls: string[][] = [];
        const tmux = (args: string[]): { status: number | null; stdout?: string } => {
            calls.push(args);
            if (isSocketCheck(args)) return socketAnswers ? { status: 0, stdout: '4242' } : { status: 1, stdout: '' };
            const bare = args[0] === '-S' ? args.slice(2) : args;
            if (bare[0] === 'list-windows') return { status: 0, stdout: '@1|workers|1' };
            const at = bare.indexOf('-t');
            if (at === -1) return { status: 0, stdout: answer };
            return valid.includes(bare[at + 1]) ? { status: 0, stdout: answer } : { status: 1, stdout: '' };
        };
        return { calls, tmux };
    };

    it('places a caller without $TMUX in its pane session, in the workers window of that session', () => {
        const { calls, tmux } = sessionProbe(['%5']);
        const result = resolvePlacement({ role: 'worker', insideTmux: false }, {
            env: { TMUX_PANE: '%5', ...withSocket },
            ...config({ version: 1, session: 'fallback', placement: { worker: 'workers' } }),
            tmux,
        });
        expect(result).toMatchObject({ kind: 'workers', session: '$3', target: '@1', socketArgs: ['-S', SOCKET] });
        expect(calls.find(args => !isSocketCheck(args))).toEqual(['-S', SOCKET, 'display-message', '-p', '-t', '%5', '#{session_id}']);
    });

    it('binds every probe to the $TMUX socket, which wins over the recorded one', () => {
        expect(resolveSocketBinding({ env: { TMUX: '/tmp/tmux-1000/default,1,0', XTRM_SESSION_SOCKET: '/tmp/other/sock' } }))
            .toEqual({ args: ['-S', '/tmp/tmux-1000/default'] });
        expect(resolveSocketBinding({ env: {} })).toEqual({ args: [] });
    });

    it('confirms a recorded socket before trusting it', () => {
        const calls: string[][] = [];
        const live = resolveSocketBinding({
            env: { XTRM_SESSION_SOCKET: '/tmp/other/sock' },
            tmux: (args) => {
                calls.push(args);
                return { status: 0, stdout: '4242' };
            },
        });
        expect(live).toEqual({ args: ['-S', '/tmp/other/sock'] });
        expect(calls).toEqual([['-S', '/tmp/other/sock', 'display-message', '-p', '#{pid}']]);
    });

    it('drops a recorded socket that no server answers on, instead of creating one there', () => {
        const written: string[] = [];
        vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
            written.push(String(chunk));
            return true;
        }) as never);
        const dead = '/tmp/tmux-1000/gone';
        const binding = resolveSocketBinding({
            env: { XTRM_SESSION_SOCKET: dead },
            tmux: () => ({ status: 1, stdout: '' }),
        });
        expect(binding).toEqual({ args: [], stale: dead });
        expect(written.join('')).toContain(`${dead} is recorded as this seat's tmux server, but nothing answers there`);

        // CORE-2802 review: the resolution and the create verb must agree. A dead socket is not
        // carried into the verb, so the launch cannot start a second server at that path.
        written.length = 0;
        const result = resolvePlacement({ role: 'worker', insideTmux: false }, {
            env: { XTRM_SESSION_SOCKET: dead, XTRM_SESSION_ID: '$9' },
            ...config({ version: 1, session: 'project', placement: { worker: 'workers' } }),
            tmux: (args) => (args[0] === '-S'
                ? { status: 1, stdout: '' }
                : args[0] === 'list-windows' ? { status: 0, stdout: '@1|workers|1' } : { status: 1, stdout: '' }),
        });
        expect(result).toMatchObject({ kind: 'workers', session: 'project', socketArgs: [] });
        // One note, not two: the dropped socket already explains why the identity was not used.
        expect(written.join('').match(/warning:/g)?.length).toBe(1);
    });

    it('does not trust a pane id when the server it belongs to is unknown', () => {
        const written: string[] = [];
        vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
            written.push(String(chunk));
            return true;
        }) as never);
        const calls: string[][] = [];
        const result = resolvePlacement({ role: 'worker', insideTmux: false }, {
            env: { TMUX_PANE: '%0' },
            ...config({ version: 1, session: 'project', placement: { worker: 'workers' } }),
            tmux: (args) => {
                calls.push(args);
                return { status: 0, stdout: '@1|workers|1' };
            },
        });
        expect(result).toMatchObject({ kind: 'workers', session: 'project' });
        expect(calls.every(args => args[0] === 'list-windows')).toBe(true);
        expect(written.join('')).toContain('%0 names a tmux session, but the server it belongs to is unknown');
    });

    it('does not trust an exported session id without a socket either', () => {
        vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never);
        const result = resolvePlacement({ window: true, insideTmux: false }, {
            env: { XTRM_SESSION_ID: '$9' },
            ...config({ version: 1, session: 'project', placement: {} }),
        });
        expect(result).toMatchObject({ kind: 'window', session: 'project' });
    });

    it('places a caller without $TMUX in a window of its pane session when no role rule applies', () => {
        const { tmux } = sessionProbe(['%5']);
        expect(resolvePlacement({ insideTmux: false }, { env: { TMUX_PANE: '%5', ...withSocket }, exists: () => false, tmux }))
            .toMatchObject({ kind: 'window', session: '$3' });
    });

    it('prefers the caller pane over $TMUX and over the exported identity', () => {
        const calls: string[][] = [];
        const tmux = (args: string[]): { status: number | null; stdout?: string } => {
            calls.push(args);
            const bare = args[0] === '-S' ? args.slice(2) : args;
            if (bare[0] === 'list-windows') return { status: 0, stdout: '@1|workers|1' };
            const target = bare[bare.indexOf('-t') + 1];
            if (target === '%5') return { status: 0, stdout: '$3' };
            if (target === undefined) return { status: 0, stdout: '$4' };
            return { status: 0, stdout: '$9' };
        };
        const result = resolvePlacement({ workers: true, insideTmux: true }, {
            env: { TMUX: '/tmp/tmux-1000/default,1,0', TMUX_PANE: '%5', XTRM_SESSION_ID: '$9' },
            exists: () => false,
            tmux,
        });
        expect(result).toMatchObject({ kind: 'workers', session: '$3' });
        expect(calls.some(args => args.includes('%5'))).toBe(true);
    });

    it('falls back to $TMUX, then XTRM_SESSION_ID, XTRM_SESSION_NAME, XTRM_PARENT_SESSION_ID and XTRM_PARENT_PANE_ID', () => {
        const tmuxSession = sessionProbe(['$4'], '$4');
        expect(resolvePlacement({ window: true, insideTmux: false }, {
            env: { TMUX: '/tmp/tmux-1000/default,1,0' },
            exists: () => false,
            tmux: tmuxSession.tmux,
        })).toMatchObject({ kind: 'window', session: '$4' });

        const fromId = sessionProbe(['$9'], '$9');
        expect(resolvePlacement({ window: true, insideTmux: false }, {
            env: { XTRM_SESSION_ID: '$9', ...withSocket },
            exists: () => false,
            tmux: fromId.tmux,
        })).toMatchObject({ kind: 'window', session: '$9' });

        const fromName = sessionProbe(['lead'], '$4');
        expect(resolvePlacement({ window: true, insideTmux: false }, {
            env: { XTRM_SESSION_ID: '$9', XTRM_SESSION_NAME: 'lead', ...withSocket },
            exists: () => false,
            tmux: fromName.tmux,
        })).toMatchObject({ kind: 'window', session: '$4' });

        const fromParent = sessionProbe(['$2'], '$2');
        expect(resolvePlacement({ window: true, insideTmux: false }, {
            env: { XTRM_PARENT_SESSION_ID: '$2', ...withSocket },
            exists: () => false,
            tmux: fromParent.tmux,
        })).toMatchObject({ kind: 'window', session: '$2' });
    });

    it('resolves the dispatcher session from the parent pane id a worker shell carries', () => {
        const { calls, tmux } = sessionProbe(['%12']);
        expect(resolvePlacement({ role: 'worker', insideTmux: false }, {
            env: { XTRM_PARENT_PANE_ID: '%12', ...withSocket },
            ...config({ version: 1, placement: { worker: 'workers' } }),
            tmux,
        })).toMatchObject({ kind: 'workers', session: '$3' });
        expect(calls.find(args => !isSocketCheck(args))).toEqual(['-S', SOCKET, 'display-message', '-p', '-t', '%12', '#{session_id}']);
    });

    it('ignores a stale identity and uses the configured session instead', () => {
        const { calls, tmux } = sessionProbe(['$9']);
        const result = resolvePlacement({ role: 'worker', insideTmux: false }, {
            env: { XTRM_SESSION_ID: '$8', ...withSocket },
            ...config({ version: 1, session: 'project', placement: { worker: 'workers' } }),
            tmux,
        });
        expect(result).toMatchObject({ kind: 'workers', session: 'project', target: '@1' });
        expect(calls).toEqual([
            ['-S', SOCKET, 'display-message', '-p', '#{pid}'],
            ['-S', SOCKET, 'display-message', '-p', '-t', '$8', '#{session_id}'],
            ['-S', SOCKET, 'list-windows', '-t', 'project', '-F', WINDOWS_LISTING_FORMAT],
        ]);
    });

    it('reads a window name that holds the field separator without shifting the pane count (CORE-2811)', () => {
        // The listing is quoted, so a decorated window name stays one column: if it were
        // split, "workers|custom" would report one pane and be reused as a workers window.
        const calls: string[][] = [];
        const result = resolvePlacement({ role: 'worker', insideTmux: false }, {
            env: NO_TMUX,
            ...config({ version: 1, session: 'project', placement: { worker: 'workers' } }),
            tmux: (args) => {
                calls.push(args);
                return { status: 0, stdout: '@1|workers\\|custom|1\n@2|workers|1' };
            },
        });
        expect(result).toMatchObject({ kind: 'workers', session: 'project', target: '@2' });
        expect(calls.at(-1)).toEqual(['list-windows', '-t', 'project', '-F', WINDOWS_LISTING_FORMAT]);
    });

    it('uses the configured session without probing tmux when the caller has no identity', () => {
        const calls: string[][] = [];
        const result = resolvePlacement({ role: 'worker', insideTmux: false }, {
            env: NO_TMUX,
            ...config({ version: 1, session: 'project', placement: { worker: 'workers' } }),
            tmux: (args) => {
                calls.push(args);
                return { status: 0, stdout: '@1|workers|1' };
            },
        });
        expect(result).toMatchObject({ kind: 'workers', session: 'project', target: '@1' });
        expect(calls.every(args => args[0] === 'list-windows')).toBe(true);
    });

    it('gives the explicit --session flag the last word over the caller identity', () => {
        const calls: string[][] = [];
        const result = resolvePlacement({ workers: true, session: 'explicit', insideTmux: false }, {
            env: { TMUX_PANE: '%5', ...withSocket },
            exists: () => false,
            tmux: (args) => {
                calls.push(args);
                return { status: 0, stdout: '@1|workers|1' };
            },
        });
        expect(result).toMatchObject({ kind: 'workers', session: 'explicit' });
        expect(calls.some(args => args.includes('%5'))).toBe(false);
    });

    it('turns the current-pane rule into a window of the caller session when $TMUX is absent', () => {
        const { tmux } = sessionProbe(['%5']);
        expect(resolvePlacement({ role: 'worker', insideTmux: false }, {
            env: { TMUX_PANE: '%5', ...withSocket },
            ...config({ version: 1, placement: { worker: 'current' } }),
            tmux,
        })).toMatchObject({ kind: 'window', session: '$3' });
    });

    // CORE-2826: the app host calls with --no-attach --json and no tmux client at all, so it
    // has no session of its own. `<session>:<window>` names the session it lands in, and the
    // flag must not be replaced by a new session.
    it('takes the session of a <session>:<window> pane target from the target itself', () => {
        const written: string[] = [];
        vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
            written.push(String(chunk));
            return true;
        }) as never);
        const result = resolvePlacement({ pane: 'operator:workers', insideTmux: false }, { env: NO_TMUX, exists: () => false });
        expect(result).toMatchObject({ kind: 'pane', session: 'operator', target: 'operator:workers' });
        expect(written).toEqual([]);
    });

    it('keeps an absolute pane id independent of any session', () => {
        const result = resolvePlacement({ pane: '%7', insideTmux: false }, { env: NO_TMUX, exists: () => false });
        expect(result).toMatchObject({ kind: 'pane', target: '%7' });
        expect(result.session).toBeUndefined();
    });

    // CORE-2826 review: a bare window name names a window of a session, and with no session
    // resolved the launch has no target. Creating a new session instead would be the same
    // silent substitution the <session>:<window> fix removed, reported as status ok.
    it('refuses a bare window name with no session instead of creating a new session', () => {
        const written: string[] = [];
        vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
            written.push(String(chunk));
            return true;
        }) as never);
        const result = resolvePlacement({ pane: 'workers', insideTmux: false }, { env: NO_TMUX, exists: () => false });
        expect(result.kind).toBe('refused');
        expect(result.refusal).toEqual({
            reasonCode: 'pane_target_requires_session',
            message: PANE_TARGET_REQUIRES_SESSION,
            // The outcome names a pane, so a --pane refusal reports one.
            placement: 'pane',
        });
        // A refusal states itself; it is not announced as a fallback session.
        expect(written).toEqual([]);
    });

    // CORE-2826 review: --workers names a window of a session; with no session resolved it is
    // the same silent substitution as a bare --pane window, and refused with its own code.
    it('refuses --workers with no session instead of creating a new session', () => {
        const written: string[] = [];
        vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
            written.push(String(chunk));
            return true;
        }) as never);
        const result = resolvePlacement({ workers: true, insideTmux: false }, { env: NO_TMUX, exists: () => false });
        expect(result.kind).toBe('refused');
        expect(result.refusal).toEqual({
            reasonCode: 'workers_requires_session',
            message: WORKERS_REQUIRES_SESSION,
            // --workers asked for a window, so its refusal reports a window.
            placement: 'window',
        });
        expect(written).toEqual([]);
    });

    it('keeps the announced fallback for a configured workers rule with no session', () => {
        const written: string[] = [];
        vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
            written.push(String(chunk));
            return true;
        }) as never);
        // A role rule states a preference; only the flag the caller names is refused.
        const result = resolvePlacement({ role: 'worker', insideTmux: false }, {
            ...config({ version: 1, placement: { worker: 'workers' } }),
            env: NO_TMUX,
        });
        expect(result.kind).toBe('session');
        expect(written.join('')).toContain('no tmux session to place this launch in');
    });

    it('announces the new session on stderr only as a last resort', () => {
        const written: string[] = [];
        vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
            written.push(String(chunk));
            return true;
        }) as never);
        // A role rule of 'current' with no caller session is the fallback this warning exists
        // for: the rule asked for the caller's own pane, which this launch does not have.
        const result = resolvePlacement({ role: 'worker', insideTmux: false }, {
            ...config({ version: 1, placement: { worker: 'current' } }),
            env: NO_TMUX,
        });
        expect(result.kind).toBe('session');
        expect(written.join('')).toContain('no tmux session to place this launch in');
    });

    it('keeps a plain launch outside tmux silent: there the new session is the product', () => {
        const written: string[] = [];
        vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
            written.push(String(chunk));
            return true;
        }) as never);
        const result = resolvePlacement({ insideTmux: false }, { env: NO_TMUX, exists: () => false });
        expect(result).toMatchObject({ kind: 'session' });
        expect(written).toEqual([]);
    });
});

// CORE-2827 review: a probe that cannot answer is not a missing target. tmux's own wording
// is the only evidence the target is gone, so an unreachable server or a transient failure
// gets a different reason than a genuinely absent session, window or pane.
describe('placement target refusal distinguishes an absent target from a failed probe', () => {
    const placement = (): Parameters<typeof placementTargetRefusal>[0] => ({
        kind: 'pane',
        session: 'operator',
        target: 'operator:1',
        maxPanes: 4,
        follow: true,
        socketArgs: [],
    });

    it('reports a target tmux says it cannot find as absent, naming the socket it checked', () => {
        const refusal = placementTargetRefusal(placement(), {
            env: {},
            tmux: () => ({ status: 1, stdout: '', stderr: "can't find session: operator" }),
        });
        expect(refusal).toBe(`tmux target 'operator:1' does not exist on the tmux server at ${defaultTmuxSocketPath({})}; nothing was created`);
    });

    it('reports an unreachable server as an inspection failure, not a missing target', () => {
        const refusal = placementTargetRefusal(placement(), {
            env: {},
            tmux: () => ({ status: 1, stdout: '', stderr: 'no server running on /tmp/tmux-1000/default' }),
        });
        expect(refusal).toContain(`could not inspect tmux target 'operator:1' on the tmux server at ${defaultTmuxSocketPath({})}`);
        expect(refusal).toContain('no server running');
        expect(refusal).not.toContain('does not exist');
    });

    it('treats a probe with no answer at all as an inspection failure', () => {
        const refusal = placementTargetRefusal(placement(), { env: {}, tmux: () => ({ status: null }) });
        expect(refusal).toContain('could not inspect tmux target');
        expect(refusal).not.toContain('does not exist');
    });

    // CORE-2837: a named target that another server holds is a socket mismatch, not an
    // absent target. The refusal must name the socket this launch checked and the one that
    // holds the target, so a displaced XTRM_SESSION_SOCKET or TMUX_TMPDIR is visible.
    it('reports a target held by the default server as a socket mismatch when bound to another socket', () => {
        const bound = '/tmp/tmux-1000/private';
        const home = defaultTmuxSocketPath({});
        const refusal = placementTargetRefusal({ ...placement(), socketArgs: ['-S', bound] }, {
            env: {},
            tmux: (args) => {
                const socket = args[0] === '-S' ? args[1] : bound;
                if (socket === bound) return { status: 1, stdout: '', stderr: "can't find session: operator" };
                if (socket === home) return { status: 0, stdout: '%4\n' };
                return { status: 1, stdout: '', stderr: `no server running on ${socket}` };
            },
        });
        expect(refusal).toContain(`is not on the socket this launch is bound to (${bound})`);
        expect(refusal).toContain(`it is on the tmux server at ${home}`);
        expect(refusal).toContain('nothing was created');
        expect(refusal).toContain('XTRM_SESSION_SOCKET and TMUX_TMPDIR');
        expect(refusal).not.toContain('does not exist');
    });

    it('reports a target held by the /tmp server as a socket mismatch when TMUX_TMPDIR names another server', () => {
        const env = { TMUX_TMPDIR: '/tmp/xtrm-seat' };
        const bound = defaultTmuxSocketPath(env);
        const home = defaultTmuxSocketPath({});
        const refusal = placementTargetRefusal(placement(), {
            env,
            tmux: (args) => {
                const socket = args[0] === '-S' ? args[1] : bound;
                if (socket === bound) return { status: 1, stdout: '', stderr: "can't find window: 1" };
                if (socket === home) return { status: 0, stdout: '%4\n' };
                return { status: 1, stdout: '', stderr: `no server running on ${socket}` };
            },
        });
        expect(refusal).toContain(`is not on the socket this launch is bound to (${bound})`);
        expect(refusal).toContain(`it is on the tmux server at ${home}`);
    });

    it('keeps a target absent from every server as a missing target', () => {
        const refusal = placementTargetRefusal(placement(), {
            env: {},
            tmux: () => ({ status: 1, stdout: '', stderr: "can't find session: operator" }),
        });
        expect(refusal).toContain(`does not exist on the tmux server at ${defaultTmuxSocketPath({})}`);
        expect(refusal).not.toContain('is not on the socket');
    });
});

// placement v2 (operator decisions 2026-12-10): a dispatch joins its dispatcher's window by
// default, every role is configurable, pools other than `workers` exist, and one bad rule is
// reported and skipped instead of failing every launch.
describe('placement v2', () => {
    const TMUX_AT = '/tmp/tmux-1000/default,1700,0';
    const SOCKET = '/tmp/tmux-1000/default';

    /** One fake server: a caller window, its session id, and the session's window listing. */
    function server(opts: { window?: string; sessionId?: string; windows?: string } = {}) {
        return (args: string[]) => {
            if (args.includes('display-message')) {
                const format = args[args.length - 1] ?? '';
                if (format.includes('window_id')) return { status: 0, stdout: opts.window ?? '@9|chains|1' };
                if (format.includes('session_id')) return { status: 0, stdout: opts.sessionId ?? '$3' };
                return { status: 0, stdout: '1700' };
            }
            if (args.includes('list-windows')) return { status: 0, stdout: opts.windows ?? '' };
            return { status: 0, stdout: '' };
        };
    }

    function seat(env: NodeJS.ProcessEnv, read: unknown, tmux: ReturnType<typeof server>): PlacementDeps {
        return { env, exists: () => true, readFile: () => JSON.stringify(read), tmux };
    }

    const SEAT_ENV: NodeJS.ProcessEnv = { TMUX: TMUX_AT, TMUX_PANE: '%7', XTRM_SESSION_ID: '$3', SUBSTRATE_HOLDER: 'lead-a' };

    it('parses version 2 with same-window, new-window, group pools and per-group limits', () => {
        expect(parseLaunchPlacementConfig({
            version: 2,
            placement: { 'pr-reviewer': 'same-window', worker: 'new-window', lead: 'group:leads' },
            groups: { leads: { maxPanes: 3, layout: 'even-horizontal' } },
        })).toMatchObject({
            version: 2,
            placement: { 'pr-reviewer': 'same-window', worker: 'window', lead: 'group:leads' },
            groups: { leads: { maxPanes: 3, layout: 'even-horizontal' } },
            warnings: [],
        });
    });

    it('reports a bad rule and keeps the rest of the file (lenient load)', () => {
        const placement = resolvePlacement({ role: 'worker', insideTmux: true }, seat({
            TMUX: TMUX_AT, TMUX_PANE: '%7',
        }, { version: 2, placement: { 'pr-reviewer': 'same-window', worker: 'bogus', default: 'window' } }, server()));
        expect(placement.kind).toBe('window');
        expect(placement.warnings).toHaveLength(1);
        expect(placement.warnings?.[0]).toMatchObject({
            code: 'invalid_launch_config_value',
            key: 'placement.worker',
            value: 'bogus',
        });
    });

    it('reports a bad group entry and keeps the valid ones', () => {
        const parsed = parseLaunchPlacementConfig({
            version: 2,
            placement: {},
            groups: { leads: { maxPanes: 0 }, specialists: { maxPanes: 2 } },
        }, '<test>', { lenient: true });
        expect(parsed.warnings).toHaveLength(1);
        expect(parsed.warnings[0]).toMatchObject({ code: 'invalid_launch_config_group', key: 'groups.leads' });
        expect(parsed.groups).toEqual({ specialists: { maxPanes: 2 } });
    });

    it('joins the dispatcher window for same-window', () => {
        const placement = resolvePlacement({ role: 'pr-reviewer', insideTmux: true }, seat(SEAT_ENV, {
            version: 2,
            placement: { 'pr-reviewer': 'same-window' },
        }, server({ window: '@9|chains|3' })));
        expect(placement).toMatchObject({
            kind: 'same-window',
            session: '$3',
            target: '@9',
            windowName: 'chains',
            callerWindowId: '@9',
            existingWindow: true,
            layout: 'tiled',
        });
    });

    it('prefers the exact role name to its identity role, then falls back to the identity role', () => {
        const exact = resolvePlacement({ role: 'pr-reviewer', roleKind: 'reviewer', session: 'project', insideTmux: true }, seat({
            TMUX: TMUX_AT, TMUX_PANE: '%7',
        }, {
            version: 2,
            placement: { 'pr-reviewer': 'new-window', reviewer: 'group:reviewers' },
        }, server({ windows: '@1|reviewers|1' })));
        expect(exact.kind).toBe('window');
        const family = resolvePlacement({ role: 'seconder', roleKind: 'reviewer', session: 'project', insideTmux: true }, seat({
            TMUX: TMUX_AT, TMUX_PANE: '%7',
        }, {
            version: 2,
            placement: { reviewer: 'group:reviewers' },
        }, server({ windows: '@1|reviewers|1' })));
        expect(family).toMatchObject({ kind: 'workers', target: '@1', windowName: 'reviewers' });
    });

    it('applies the dispatched rule to a launched seat and the default rule to the operator', () => {
        const read = { version: 2, placement: { dispatched: 'same-window', default: 'window' } };
        const child = resolvePlacement({ insideTmux: true }, seat(SEAT_ENV, read, server({ window: '@9|chains|2' })));
        expect(child.kind).toBe('same-window');
        const operator = resolvePlacement({ insideTmux: true }, seat({
            TMUX: TMUX_AT, TMUX_PANE: '%7',
        }, read, server()));
        expect(operator.kind).toBe('window');
    });

    it('joins the dispatcher window by default when a seat dispatches with no config at all', () => {
        // The rule the operator asked for, without a launch.json: a dispatch never takes the
        // dispatcher's pane. Absent file means no rules, so only the built-in default decides.
        const placement = resolvePlacement({ insideTmux: true }, {
            env: SEAT_ENV,
            exists: () => false,
            readFile: () => '',
            tmux: server({ window: '@9|chains|2' }),
        });
        expect(placement).toMatchObject({ kind: 'same-window', target: '@9', session: '$3' });
    });

    it('keeps the in-place pane for an operator who typed the launch, with no config', () => {
        const placement = resolvePlacement({ insideTmux: true }, {
            env: { TMUX: TMUX_AT, TMUX_PANE: '%7' },
            exists: () => false,
            readFile: () => '',
            tmux: server(),
        });
        expect(placement.kind).toBe('current');
    });

    it('pools any named group window and honours its own capacity', () => {
        const placement = resolvePlacement({ role: 'lead', session: 'project', insideTmux: true }, seat({
            TMUX: TMUX_AT, TMUX_PANE: '%7',
        }, {
            version: 2,
            placement: { lead: 'group:leads' },
            groups: { leads: { maxPanes: 2, layout: 'even-horizontal' } },
        }, server({ windows: '@4|leads|2\n@5|leads-2|1' })));
        expect(placement).toMatchObject({
            kind: 'workers',
            target: '@5',
            windowName: 'leads-2',
            layout: 'even-horizontal',
            maxPanes: 2,
        });
    });

    it('overflows a full same-window into the same name, numbered', () => {
        const placement = resolvePlacement({ role: 'worker', insideTmux: true }, seat(SEAT_ENV, {
            version: 2,
            placement: { worker: 'same-window' },
            groups: { 'same-window': { maxPanes: 2 } },
        }, server({ window: '@9|chains|2', windows: '@9|chains|2' })));
        expect(placement).toMatchObject({
            kind: 'named-window',
            windowName: 'chains-2',
            target: '$3:',
            existingWindow: false,
        });
    });

    it('falls back inside the resolved session and says why when no dispatcher window is known', () => {
        const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
        const placement = resolvePlacement({ role: 'worker', insideTmux: true }, {
            env: { TMUX_PANE: '%7' },
            exists: () => true,
            readFile: () => JSON.stringify({ version: 2, session: 'project', placement: { worker: 'same-window' } }),
            tmux: () => ({ status: 0, stdout: '' }),
        });
        expect(placement.kind).toBe('window');
        expect(placement.session).toBe('project');
        expect(write.mock.calls.map(call => String(call[0])).join('')).toMatch(/no dispatcher window to join/);
    });

    it('creates a same-window placement by splitting the dispatcher window', () => {
        expect(placementCreateArgs({
            kind: 'same-window',
            target: '@9',
            maxPanes: 4,
            follow: true,
            existingWindow: true,
            socketArgs: ['-S', SOCKET],
        }, { targetSession: 'project', windowName: 'chains', worktreePath: '/wt', newSessionName: 'seat' }))
            .toEqual(['-S', SOCKET, 'split-window', '-d', '-P', '-F', '#{pane_id}', '-t', '@9', '-c', '/wt']);
    });
});
