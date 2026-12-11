import fs from 'fs-extra';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Launcher-boundary propagation proof (XTRM-252.4 R4): the SAME session
// identity the launcher holds crosses every process boundary (spawn env,
// `tmux new-session -e`, `tmux set-environment`, role payload) and unknown
// values stay absent instead of being fabricated. Real launchWorktreeSession
// with a hermetic mocked spawnSync surface; no real tmux/git/worktree moves.

const mocked = vi.hoisted(() => ({ spawnSync: vi.fn() }));

vi.mock('node:child_process', () => ({ spawnSync: mocked.spawnSync }));

vi.mock('../core/skills-scaffold.js', () => ({
  ensureAgentsSkillsSymlink: vi.fn(async () => undefined),
}));

// CORE-2727 (D7): the pane-unset assertions are written against the key list the
// launcher itself uses, so a key added there cannot quietly skip the unset.
import { DISPATCHER_ENV_KEYS } from '../core/dispatcher-identity.js';

const ROLE_SPEC = JSON.stringify({
  specialist: {
    metadata: { name: 'testrole', version: '1.0.0', category: 'testing', description: 'd' },
    execution: { mode: 'tool' },
    prompt: { system: 'You are the test role.' },
    skills: { paths: [] },
  },
});

interface Harness {
  repoRoot: string;
  newSessionArgs: string[] | null;
  setEnvCalls: string[][];
  loadedPayload: Record<string, unknown> | null;
  piSpawnEnv: Record<string, string> | null;
  newWindowArgs?: string[] | null;
}

function installMock(h: Harness, opts: { sessionIdAnswer?: string | null; gitEmail?: string; knownTargets?: string[] } = {}): void {
  const { repoRoot } = h;
  const answer = opts.sessionIdAnswer === undefined ? '$7' : opts.sessionIdAnswer;
  mocked.spawnSync.mockImplementation((command: string, args: string[] = [], mo: Record<string, unknown> = {}) => {
    // CORE-2802: the socket liveness check, answered before the binding is stripped.
    if (command === 'tmux' && args[0] === '-S' && args.includes('#{pid}')) return { status: 0, stdout: '4242\n', stderr: '' };
      // CORE-2802: the launcher binds tmux to the caller's socket; the verb is args[0] again.
            // CORE-2802 review (finding 5): the binding is asserted, never merely stripped.
      if (command === 'tmux' && args[0] === '-S') { expect(args[1]).toMatch(/^(?:\/|tmux-)/); args = args.slice(2); }
    const joined = args.join(' ');
    if (command === 'git' && joined === 'rev-parse --show-toplevel') return { status: 0, stdout: `${repoRoot}\n`, stderr: '' };
    if (command === 'git' && joined === 'rev-parse --git-common-dir') return { status: 0, stdout: '.git\n', stderr: '' };
    if (command === 'git' && args[0] === 'fetch') return { status: 0, stdout: '', stderr: '' };
    if (command === 'git' && args[0] === 'symbolic-ref') return { status: 0, stdout: 'origin/main\n', stderr: '' };
    if (command === 'git' && args[0] === 'rev-parse' && args[1] === '--verify' && args[2] === '--quiet' && (args[3] ?? '').startsWith('origin/')) return { status: 0, stdout: '', stderr: '' };
    if (command === 'git' && args[0] === 'rev-parse') return { status: 1, stdout: '', stderr: '' };
    if (command === 'git' && joined.includes('remote get-url origin')) {
      return { status: 0, stdout: 'https://github.com/xtrm-dev/core.git\n', stderr: '' };
    }
    if (command === 'git' && args[0] === 'config') {
      return opts.gitEmail
        ? { status: 0, stdout: `${opts.gitEmail}\n`, stderr: '' }
        : { status: 1, stdout: '', stderr: '' };
    }
    if (command === 'git' && args[0] === 'ls-files') return { status: 0, stdout: '', stderr: '' };
    if (command === 'git' && args[0] === 'worktree' && args[1] === 'add') {
      const wtPath = args.find((a) => a.startsWith(repoRoot));
      if (wtPath) fs.ensureDirSync(wtPath);
      return { status: 0, stdout: '', stderr: '' };
    }
    if (command === 'bd') return { status: 1, stdout: '', stderr: 'no bd' };
    if (command === 'sp' && args[0] === 'view') return { status: 0, stdout: ROLE_SPEC, stderr: '' };
    if (command === 'sp' && args[0] === 'render-skill-prefix' && args[1] === '--help') {
      return { status: 0, stdout: '', stderr: '' };
    }
    if (command === 'sp' && args[0] === 'render-skill-prefix') {
      return { status: 0, stdout: JSON.stringify({ ok: true, skill_prefix: '' }), stderr: '' };
    }
    if (command === 'tmux' && args[0] === 'has-session') return { status: 1, stdout: '', stderr: '' };
    if (command === 'tmux' && args[0] === 'new-session') {
      h.newSessionArgs = [...args];
      return { status: 0, stdout: '', stderr: '' };
    }
    if (command === 'tmux' && args[0] === 'new-window') {
      h.newWindowArgs = [...args];
      return { status: 0, stdout: '%21\n', stderr: '' };
    }
    if (command === 'tmux' && args[0] === 'display-message') {
      if (joined.includes('#{pane_id}')) return { status: 0, stdout: '%9\n', stderr: '' };
      // CORE-2802: the session-identity probe asks for the id and the name together.
      // CORE-2802 review (finding 8): with `knownTargets`, only a session that exists answers,
      // so a stale identity must fall through instead of being placed in.
      const target = args.includes('-t') ? args[args.indexOf('-t') + 1] : undefined;
      const unknown = target !== undefined && opts.knownTargets !== undefined && !opts.knownTargets.includes(target);
      if (joined.includes('#{session_id}|#{session_name}')) {
        return unknown
          ? { status: 1, stdout: '', stderr: 'no session' }
          : { status: 0, stdout: `${answer ?? '$3'}|cur-sess\n`, stderr: '' };
      }
      if (args.includes('-t')) {
        return answer === null || unknown
          ? { status: 1, stdout: '', stderr: 'no session' }
          : { status: 0, stdout: `${answer}\n`, stderr: '' };
      }
      if (joined.includes('#{session_id}')) return { status: 0, stdout: '$3\n', stderr: '' };
      if (joined.includes('#{session_name}')) return { status: 0, stdout: 'cur-sess\n', stderr: '' };
      return { status: 1, stdout: '', stderr: '' };
    }
    if (command === 'tmux' && args[0] === 'list-panes') return { status: 0, stdout: '%17\n', stderr: '' };
    if (command === 'tmux' && args[0] === 'set-environment') {
      h.setEnvCalls.push([...args]);
      return { status: 0, stdout: '', stderr: '' };
    }
    if (command === 'tmux' && args[0] === 'load-buffer') {
      const input = (mo as { input?: string }).input;
      if (typeof input === 'string') {
        try { h.loadedPayload = JSON.parse(input) as Record<string, unknown>; } catch { h.loadedPayload = null; }
      }
      return { status: 0, stdout: '', stderr: '' };
    }
    if (command === 'tmux') return { status: 0, stdout: '', stderr: '' };
    if ((command === 'pi' || command === 'claude') && Array.isArray(args)) {
      h.piSpawnEnv = { ...((mo as { env?: Record<string, string> }).env ?? {}) };
      return { status: 0, stdout: '', stderr: '', pid: 0, output: [], signal: null };
    }
    return { status: 0, stdout: '', stderr: '' };
  });
}

function sessionNameFromNewSession(args: string[] | null): string {
  expect(args).not.toBeNull();
  const idx = (args ?? []).indexOf('-s');
  expect(idx).toBeGreaterThanOrEqual(0);
  return (args ?? [])[idx + 1];
}

function envPairs(args: string[] | null): Record<string, string> {
  const out: Record<string, string> = {};
  const list = args ?? [];
  for (let i = 0; i < list.length; i++) {
    if (list[i] === '-e' && i + 1 < list.length) {
      const eq = list[i + 1].indexOf('=');
      out[list[i + 1].slice(0, eq)] = list[i + 1].slice(eq + 1);
    }
  }
  return out;
}

describe('xt/tmux launcher session-identity propagation', () => {
  let tempRoot = '';
  let repoRoot = '';
  let homeRoot = '';
  let previousCwd = '';
  let previousHome: string | undefined;
  let previousTmux: string | undefined;
  let previousCompat: string | undefined;
  let previousDispatchEnv: Record<string, string | undefined> = {};
  let h: Harness;
  // XTRM_SESSION_ID/NAME are here because an agent shell exports them: without
  // the delete, a direct launch inherits the caller's session and the
  // non-fabrication test fails for the environment, not for the product.
  const DISPATCH_KEYS = ['SUBSTRATE_HOLDER', 'XTRM_AGENT_NAME', 'XTRM_DISPATCHER_NAME', 'XTRM_DISPATCHER_ADDRESS', 'XTRM_DISPATCHER_PARTICIPANT', 'XTRM_PARENT_SESSION_ID', 'XTRM_PARENT_PANE_ID', 'XTRM_SESSION_ID', 'XTRM_SESSION_NAME', 'TMUX_PANE'];

  // CORE-2390: the test worker's parent pid is a "Claude session" with a
  // socket, and the launching env carries a dispatcher's own holder.
  function armDispatcher(): void {
    const dir = path.join(homeRoot, '.claude', 'sessions');
    fs.ensureDirSync(dir);
    fs.writeJsonSync(path.join(dir, `${process.ppid}.json`), {
      pid: process.ppid, name: 'coord-1', messagingSocketPath: '/run/user/1000/cc-socks/77.sock',
    });
    process.env.SUBSTRATE_HOLDER = 'coord-1-self';
  }

  /**
   * Placement v2 (CORE-2897): a seat that dispatches places its child BESIDE itself, never in
   * its own pane, so a launch takes the caller's pane only when the project asks for it. The
   * cases below pin the identity propagation of that spawn, so they ask for it explicitly.
   */
  function armCallerPane(): void {
    const file = path.join(homeRoot, 'launch-caller-pane.json');
    fs.writeJsonSync(file, { version: 2, placement: { dispatched: 'current' } });
    process.env.XTRM_LAUNCH_CONFIG = file;
  }

  function expectDispatcher(env: Record<string, string> | null | undefined, holder: string): void {
    expect(env?.['SUBSTRATE_HOLDER']).toBe(holder);
    // CORE-2831: the caller's own holder is the declared dispatcher; no live
    // session carries that holder, so the display name is the participant and
    // the address stays absent.
    expect(env?.['XTRM_DISPATCHER_NAME']).toBe('coord-1-self');
    expect(env?.['XTRM_DISPATCHER_PARTICIPANT']).toBe('coord-1-self');
    expect(env?.['XTRM_DISPATCHER_ADDRESS']).toBeUndefined();
  }

  beforeEach(async () => {
    // CORE-2525 review: a GIT_* value exported in the developer's shell must
    // never make these tests pass or fail; the launcher resolves its own.
    for (const key of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL',
      'SPECIALISTS_JOB_ID', 'XTRM_SUPERVISOR_LAUNCH', 'XTRM_ROLE', 'XTRM_SPECIALIST_DEFAULT']) {
      delete process.env[key];
    }
    for (const key of Object.keys(process.env)) {
      if (key === 'GIT_CONFIG_COUNT' || key.startsWith('GIT_CONFIG_KEY_') || key.startsWith('GIT_CONFIG_VALUE_')) delete process.env[key];
    }
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'xtrm-session-id-'));
    repoRoot = path.join(tempRoot, 'repo');
    homeRoot = path.join(tempRoot, 'home');
    await fs.ensureDir(repoRoot);
    await fs.ensureDir(homeRoot);
    previousCwd = process.cwd();
    previousHome = process.env.HOME;
    previousTmux = process.env.TMUX;
    previousCompat = process.env.XTRM_SKIP_RUNTIME_COMPAT;
    previousDispatchEnv = Object.fromEntries(DISPATCH_KEYS.map((k) => [k, process.env[k]]));
    for (const k of DISPATCH_KEYS) delete process.env[k];
    process.env.HOME = homeRoot;
    // XTRM-970: a claude seat's model must be resolvable at launch. The hermetic
    // install declares one where a real install keeps it — CLAUDE_CONFIG_DIR when
    // the harness sandboxes it, otherwise the sandboxed HOME.
    const configDir = process.env.CLAUDE_CONFIG_DIR ?? path.join(process.env.HOME!, '.claude');
    fs.ensureDirSync(configDir);
    fs.writeFileSync(path.join(configDir, 'settings.json'), JSON.stringify({ model: 'claude-opus-5' }));
    process.env.XTRM_SKIP_RUNTIME_COMPAT = '1';
    delete process.env.TMUX;
    delete process.env.TMUX_PANE;
    process.chdir(repoRoot);
    mocked.spawnSync.mockReset();
    vi.resetModules();
    h = { repoRoot, newSessionArgs: null, setEnvCalls: [], loadedPayload: null, piSpawnEnv: null };
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true as never);
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`exit:${code ?? 0}`);
    }) as never);
  });

  afterEach(async () => {
    process.chdir(previousCwd);
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousTmux === undefined) delete process.env.TMUX;
    else process.env.TMUX = previousTmux;
    if (previousCompat === undefined) delete process.env.XTRM_SKIP_RUNTIME_COMPAT;
    else process.env.XTRM_SKIP_RUNTIME_COMPAT = previousCompat;
    delete process.env.XTRM_LAUNCH_CONFIG;
    for (const [k, v] of Object.entries(previousDispatchEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await fs.remove(tempRoot);
    vi.restoreAllMocks();
  });

  // CORE-2802 review (finding 7): K1 pins that a plain launch outside tmux stays silent, and
  // this is that pin at the launcher boundary, where scripts read the streams.
  it('a plain launch outside tmux writes no placement warning (CORE-2802)', async () => {
    installMock(h);
    const written: string[] = [];
    const original = process.stderr.write;
    process.stderr.write = ((chunk: string | Uint8Array) => { written.push(String(chunk)); return true; }) as typeof process.stderr.write;
    try {
      const { launchWorktreeSession } = await import('../utils/worktree-session.js');
      await expect(launchWorktreeSession({ runtime: 'pi', name: 'quiet1', attach: false })).rejects.toThrow('exit:0');
    } finally {
      process.stderr.write = original;
    }
    expect(written.join('')).not.toContain('warning:');
    expect(sessionNameFromNewSession(h.newSessionArgs)).toBe('pi-quiet1');
  });

  // CORE-2802 review (finding 8): the launcher boundary, not only the resolver. A worker
  // shell that still exports a session the server no longer has must not be placed in it.
  it('does not open a window in an identity the server does not answer for (CORE-2802)', async () => {
    process.env.XTRM_SESSION_SOCKET = '/tmp/tmux-1000/coord';
    process.env.XTRM_SESSION_NAME = 'ghost';
    installMock(h, { knownTargets: [] });
    const { launchWorktreeSession } = await import('../utils/worktree-session.js');

    await expect(launchWorktreeSession({ runtime: 'pi', name: 'stale1', attach: false })).rejects.toThrow('exit:0');

    // The stale name was probed on the recorded socket and refused; the launch fell back to a
    // new session instead of opening a window in a session that does not exist.
    expect(h.newWindowArgs).toBeUndefined();
    expect(sessionNameFromNewSession(h.newSessionArgs)).toBe('pi-stale1');
    const probe = mocked.spawnSync.mock.calls.find(
      (call) => call[0] === 'tmux' && Array.isArray(call[1]) && call[1].includes('ghost'),
    );
    expect(probe?.[1].slice(0, 2)).toEqual(['-S', '/tmp/tmux-1000/coord']);
  });

  it('bare pi launch carries the same name via -e and the same id via set-environment', async () => {
    installMock(h);
    const { launchWorktreeSession } = await import('../utils/worktree-session.js');

    await expect(launchWorktreeSession({ runtime: 'pi', name: 'idem1', attach: false })).rejects.toThrow('exit:0');

    const sessionName = sessionNameFromNewSession(h.newSessionArgs);
    expect(sessionName).toBe('pi-idem1');
    // Name rides the spawn boundary (-e); id is server-assigned, published after.
    expect(envPairs(h.newSessionArgs)['XTRM_SESSION_NAME']).toBe(sessionName);
    // CORE-2524.4: the pane gets the launcher's PATH with the gh shim directory
    // first, because a new-session pane inherits the tmux SERVER's PATH.
    expect(envPairs(h.newSessionArgs)['PATH'].startsWith(`${path.join(homeRoot, '.local', 'bin')}${path.delimiter}`)).toBe(true);
    expect(h.setEnvCalls).toContainEqual(['set-environment', '-t', sessionName, 'XTRM_SESSION_ID', '$7']);
    // Same values, no fabrication anywhere on the boundary.
    const eVars = h.newSessionArgs?.filter((a) => a.startsWith('XTRM_SESSION_')) ?? [];
    expect(eVars).not.toContain('XTRM_SESSION_ID=$7');
    expect(eVars).not.toContain('XTRM_SESSION_ID=');
  });

  it('exports XTRM_AGENT_NAME with the full worktree name next to SUBSTRATE_HOLDER (CORE-2606)', async () => {
    // A developer shell that already exports a name must not decide this test.
    process.env.XTRM_AGENT_NAME = 'stale-parent-name';
    installMock(h);
    // CORE-2802: an exported session name is placement identity (the launch would open a
    // window in it instead of a new session). This test measures the launched env, and the
    // file's beforeEach already clears every identity key, so none is inherited here.
    const { launchWorktreeSession } = await import('../utils/worktree-session.js');

    await expect(launchWorktreeSession({ runtime: 'pi', name: 'attr1', attach: false })).rejects.toThrow('exit:0');

    const env = envPairs(h.newSessionArgs);
    expect(env['SUBSTRATE_HOLDER']).toBe('attr1');
    // The full `<repo>-xt-<runtime>-<name>`, not the slug and not the session name.
    expect(env['XTRM_AGENT_NAME']).toBe('repo-xt-pi-attr1');
    expect(env['XTRM_AGENT_NAME']).not.toBe(env['XTRM_SESSION_NAME']);
    expect(env['XTRM_AGENT_NAME']).not.toBe('stale-parent-name');
  });

  it('forwards an inherited merge guard into the tmux -e block (CORE-2528)', async () => {
    // A launched coordinator's guard value must reach the pane explicitly: a new tmux
    // session starts from the server's env, so an inherited value alone never arrives.
    process.env.XTRM_MERGE_GUARD = 'on';
    try {
      installMock(h);
      const { launchWorktreeSession } = await import('../utils/worktree-session.js');
      await expect(launchWorktreeSession({ runtime: 'pi', name: 'guard1', attach: false })).rejects.toThrow('exit:0');
      expect(envPairs(h.newSessionArgs)['XTRM_MERGE_GUARD']).toBe('on');
    } finally {
      delete process.env.XTRM_MERGE_GUARD;
    }
  });

  it('prepends the shim directory when the launcher PATH does not contain it (CORE-2524.4)', async () => {
    const previousPath = process.env.PATH;
    process.env.PATH = `/usr/bin${path.delimiter}/bin`;
    try {
      installMock(h);
      const { launchWorktreeSession } = await import('../utils/worktree-session.js');
      await expect(launchWorktreeSession({ runtime: 'pi', name: 'pp-absent', attach: false })).rejects.toThrow('exit:0');
      expect(envPairs(h.newSessionArgs)['PATH'])
        .toBe(`${path.join(homeRoot, '.local', 'bin')}${path.delimiter}/usr/bin${path.delimiter}/bin`);
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
    }
  });

  it('keeps one shim entry when the launcher PATH already starts with it (CORE-2524.4)', async () => {
    const shimDir = path.join(homeRoot, '.local', 'bin');
    const previousPath = process.env.PATH;
    process.env.PATH = `${shimDir}${path.delimiter}${previousPath ?? ''}`;
    try {
      installMock(h);
      const { launchWorktreeSession } = await import('../utils/worktree-session.js');
      await expect(launchWorktreeSession({ runtime: 'pi', name: 'pp-present', attach: false })).rejects.toThrow('exit:0');
      const pane = envPairs(h.newSessionArgs)['PATH'];
      expect(pane.startsWith(`${shimDir}${path.delimiter}`)).toBe(true);
      expect(pane.split(path.delimiter).filter((entry) => entry === shimDir)).toHaveLength(1);
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
    }
  });

  it('bare claude launch propagates the same identity values', async () => {
    installMock(h);
    const { launchWorktreeSession } = await import('../utils/worktree-session.js');

    await expect(launchWorktreeSession({ runtime: 'claude', name: 'idem2', attach: false })).rejects.toThrow('exit:0');

    const sessionName = sessionNameFromNewSession(h.newSessionArgs);
    expect(sessionName).toBe('claude-idem2');
    expect(envPairs(h.newSessionArgs)['XTRM_SESSION_NAME']).toBe(sessionName);
    expect(h.setEnvCalls).toContainEqual(['set-environment', '-t', sessionName, 'XTRM_SESSION_ID', '$7']);
  });

  it('specialist (role) launch delivers the same identity in the exec payload', async () => {
    installMock(h);
    const { launchWorktreeSession } = await import('../utils/worktree-session.js');

    await expect(launchWorktreeSession({ runtime: 'pi', name: 'spec1', role: 'testrole', attach: false })).rejects.toThrow('exit:0');

    const sessionName = sessionNameFromNewSession(h.newSessionArgs);
    // The consumer execs the runtime after creation, so both values are present.
    expect(h.loadedPayload?.['sessionEnv']).toEqual({
      XTRM_SESSION_ID: '$7',
      XTRM_SESSION_NAME: sessionName,
    });
    // And the session environment carries the identical pair.
    expect(envPairs(h.newSessionArgs)['XTRM_SESSION_NAME']).toBe(sessionName);
    expect(h.setEnvCalls).toContainEqual(['set-environment', '-t', sessionName, 'XTRM_SESSION_ID', '$7']);
  });

  it('current-pane tmux launch puts both observed values in the runtime spawn env', async () => {
    process.env.TMUX = '/tmp/tmux-1000/default,9,0';
    // CORE-2816: the current pane is $TMUX_PANE, never whichever pane the server
    // considers default, so the fixture must publish the variable tmux publishes.
    process.env.TMUX_PANE = '%3';
    installMock(h);
    const { launchWorktreeSession } = await import('../utils/worktree-session.js');

    // A turn-1 body routes a bare launch into the tmux path; inside $TMUX
    // with attach that is current-pane mode — no tmux session is created.
    await expect(launchWorktreeSession({ runtime: 'pi', name: 'cur1', prompt: 'hi' })).rejects.toThrow('exit:0');

    expect(h.newSessionArgs).toBeNull();
    expect(h.piSpawnEnv?.['XTRM_SESSION_ID']).toBe('$3');
    expect(h.piSpawnEnv?.['XTRM_SESSION_NAME']).toBe('cur-sess');
  });

  it('direct plain-runtime launch carries the current session identity in env', async () => {
    process.env.TMUX = '/tmp/tmux-1000/default,9,0';
    installMock(h);
    const { launchWorktreeSession } = await import('../utils/worktree-session.js');

    // No prompt/issue/override: the plain `pi --name` direct-spawn path.
    await expect(launchWorktreeSession({ runtime: 'pi', name: 'plain1' })).rejects.toThrow('exit:0');

    expect(h.newSessionArgs).toBeNull();
    expect(h.piSpawnEnv?.['XTRM_SESSION_ID']).toBe('$3');
    expect(h.piSpawnEnv?.['XTRM_SESSION_NAME']).toBe('cur-sess');
  });

  it('direct launch outside tmux fabricates no session identity', async () => {
    installMock(h);
    const { launchWorktreeSession } = await import('../utils/worktree-session.js');

    await expect(launchWorktreeSession({ runtime: 'pi', name: 'plain2' })).rejects.toThrow('exit:0');

    expect(h.newSessionArgs).toBeNull();
    expect(h.piSpawnEnv).not.toBeNull();
    expect(h.piSpawnEnv?.['XTRM_SESSION_ID']).toBeUndefined();
    expect(h.piSpawnEnv?.['XTRM_SESSION_NAME']).toBeUndefined();
  });

  it('an unresolvable session id stays absent on every boundary (non-fabrication)', async () => {
    installMock(h, { sessionIdAnswer: null });
    const { launchWorktreeSession } = await import('../utils/worktree-session.js');

    await expect(launchWorktreeSession({ runtime: 'pi', name: 'noid1', attach: false })).rejects.toThrow('exit:0');

    const sessionName = sessionNameFromNewSession(h.newSessionArgs);
    // Name still propagates; no id key is invented on any transport.
    expect(envPairs(h.newSessionArgs)['XTRM_SESSION_NAME']).toBe(sessionName);
    expect(h.setEnvCalls).toHaveLength(0);
    const flat = (h.newSessionArgs ?? []).join('\n');
    expect(flat).not.toContain('XTRM_SESSION_ID');
  });

  describe('dispatcher identity (CORE-2390)', () => {
    it('direct spawn carries dispatcher and overrides an inherited SUBSTRATE_HOLDER', async () => {
      armDispatcher();
      installMock(h);
      const { launchWorktreeSession } = await import('../utils/worktree-session.js');

      await expect(launchWorktreeSession({ runtime: 'claude', name: 'dwk1' })).rejects.toThrow('exit:0');

      expect(h.newSessionArgs).toBeNull();
      expectDispatcher(h.piSpawnEnv, 'dwk1');
      // Outside tmux there is no parent pane to name.
      expect(h.piSpawnEnv?.['XTRM_PARENT_PANE_ID']).toBeUndefined();
    });

    it('current-pane tmux launch carries dispatcher and parent pane/session', async () => {
      armDispatcher();
      armCallerPane();
      process.env.TMUX = '/tmp/tmux-1000/default,9,0';
      process.env.TMUX_PANE = '%9';
      installMock(h);
      const { launchWorktreeSession } = await import('../utils/worktree-session.js');

      await expect(launchWorktreeSession({ runtime: 'pi', name: 'dwk2', prompt: 'hi' })).rejects.toThrow('exit:0');

      expectDispatcher(h.piSpawnEnv, 'dwk2');
      expect(h.piSpawnEnv?.['XTRM_PARENT_PANE_ID']).toBe('%9');
      expect(h.piSpawnEnv?.['XTRM_PARENT_SESSION_ID']).toBe('$7');
    });

    it('a child spawn carries no XTMUX_AGENT_* inherited from its parent agent (CORE-2801)', async () => {
      armDispatcher();
      process.env.XTMUX_AGENT_ROLE = 'lead';
      process.env.XTMUX_AGENT_ISSUE = 'PARENT-1';
      process.env.XTMUX_AGENT_BEAD = 'PARENT-1';
      process.env.XTMUX_AGENT_HOLDER = 'parent-holder';
      installMock(h);
      const { launchWorktreeSession } = await import('../utils/worktree-session.js');
      try {
        await expect(launchWorktreeSession({ runtime: 'pi', name: 'child1', prompt: 'hi' })).rejects.toThrow('exit:0');
      } finally {
        for (const key of ['XTMUX_AGENT_ROLE', 'XTMUX_AGENT_ISSUE', 'XTMUX_AGENT_BEAD', 'XTMUX_AGENT_HOLDER']) delete process.env[key];
      }
      for (const key of ['XTMUX_AGENT_ROLE', 'XTMUX_AGENT_ISSUE', 'XTMUX_AGENT_BEAD', 'XTMUX_AGENT_HOLDER']) {
        expect(h.piSpawnEnv?.[key], key).toBeUndefined();
      }
    });

    it('a role launch writes its own holder and dispatcher participant, never the parent\'s issue (CORE-2801)', async () => {
      armDispatcher();
      process.env.XTMUX_AGENT_ISSUE = 'PARENT-1';
      installMock(h);
      const { launchWorktreeSession } = await import('../utils/worktree-session.js');
      try {
        await expect(launchWorktreeSession({ runtime: 'claude', name: 'child2', role: 'testrole', attach: false })).rejects.toThrow('exit:0');
      } finally {
        delete process.env.XTMUX_AGENT_ISSUE;
      }
      const env = envPairs(h.newSessionArgs);
      expect(env['XTMUX_AGENT_HOLDER']).toBe('child2');
      expect(env['XTMUX_AGENT_DISPATCHER']).toBe(env['XTRM_DISPATCHER_PARTICIPANT']);
      expect(env['XTMUX_AGENT_ISSUE']).toBeUndefined();
    });

    it('direct spawn carries the git author identity of the launched holder (CORE-2525)', async () => {
      armDispatcher();
      installMock(h);
      const { launchWorktreeSession } = await import('../utils/worktree-session.js');

      await expect(launchWorktreeSession({ runtime: 'claude', name: 'dwk-git' })).rejects.toThrow('exit:0');

      expect(h.piSpawnEnv?.['GIT_AUTHOR_NAME']).toBe('dwk-git');
      expect(h.piSpawnEnv?.['GIT_COMMITTER_NAME']).toBe('dwk-git');
      // Unknown email = unknown: the names do not invent one.
      expect(h.piSpawnEnv?.['GIT_AUTHOR_EMAIL']).toBeUndefined();
    });

    it('carries the resolved operator email next to the holder name (CORE-2525)', async () => {
      armDispatcher();
      installMock(h, { gitEmail: 'op@example.com' });
      const { launchWorktreeSession } = await import('../utils/worktree-session.js');

      await expect(launchWorktreeSession({ runtime: 'pi', name: 'dwk-mail' })).rejects.toThrow('exit:0');

      expect(h.piSpawnEnv?.['GIT_AUTHOR_EMAIL']).toBe('op@example.com');
      expect(h.piSpawnEnv?.['GIT_COMMITTER_EMAIL']).toBe('op@example.com');
    });

    it('bare and role new-session launches pass the identity with -e', async () => {
      armDispatcher();
      installMock(h);
      const { launchWorktreeSession } = await import('../utils/worktree-session.js');

      await expect(launchWorktreeSession({ runtime: 'pi', name: 'dwk3', attach: false })).rejects.toThrow('exit:0');
      expectDispatcher(envPairs(h.newSessionArgs), 'dwk3');
      // The tmux plan path carries the same git identity and email (CORE-2525).
      expect(envPairs(h.newSessionArgs)['GIT_AUTHOR_NAME']).toBe('dwk3');
      expect(envPairs(h.newSessionArgs)['GIT_COMMITTER_NAME']).toBe('dwk3');

      h.newSessionArgs = null;
      await expect(launchWorktreeSession({ runtime: 'claude', name: 'dwk4', role: 'testrole', attach: false })).rejects.toThrow('exit:0');
      expectDispatcher(envPairs(h.newSessionArgs), 'dwk4');
      // The role payload keeps its XTRM_SESSION_* contract; the holder rides -e only.
      expect(Object.keys((h.loadedPayload?.['sessionEnv'] ?? {}) as object).every((k) => k.startsWith('XTRM_SESSION_'))).toBe(true);
    });

    function writeIdentityConfig(): void {
      // Reviewer-only host: the role map exists and only xtrm-reviewer has an App.
      fs.mkdirSync(path.join(homeRoot, '.xtrm', 'config'), { recursive: true });
      fs.writeFileSync(path.join(homeRoot, '.xtrm', 'config', 'identity-role-map.json'), JSON.stringify({
        version: 1,
        default: 'worker',
        specialists: { 'pr-reviewer': 'reviewer' },
        apps: { worker: 'xtrm-worker', reviewer: 'xtrm-reviewer', coordinator: 'xtrm-coord' },
      }));
      fs.mkdirSync(path.join(homeRoot, '.xtrm', 'identities', 'github-apps', 'xtrm-reviewer'), { recursive: true });
      fs.writeFileSync(
        path.join(homeRoot, '.xtrm', 'identities', 'github-apps', 'xtrm-reviewer', 'app.json'),
        JSON.stringify({ slug: 'xtrm-reviewer', appId: '12345', owner: 'xtrm-dev', installations: { 'xtrm-dev': '42' } }),
      );
    }

    it('exports the reviewer identity on the direct spawn only where the App and installation exist (CORE-2528)', async () => {
      armDispatcher();
      installMock(h);
      writeIdentityConfig();
      const { launchWorktreeSession } = await import('../utils/worktree-session.js');

      // The direct path is a bare launch; the role arrives from the session that
      // launches it (a hand-set XTRM_ROLE, which the launcher never overrides).
      process.env.XTRM_ROLE = 'reviewer';
      try {
        await expect(launchWorktreeSession({ runtime: 'pi', name: 'dwk-id' })).rejects.toThrow('exit:0');
      } finally {
        delete process.env.XTRM_ROLE;
      }
      expect(h.piSpawnEnv?.['XTRM_ROLE']).toBe('reviewer');
      expect(h.piSpawnEnv?.['GIT_CONFIG_COUNT']).toBe('5');
    });

    it('removes nothing the caller inherited and adds nothing for a worker (CORE-2528)', async () => {
      armDispatcher();
      installMock(h);
      writeIdentityConfig();
      const { launchWorktreeSession } = await import('../utils/worktree-session.js');
      const saved = {
        role: process.env.XTRM_ROLE,
        count: process.env.GIT_CONFIG_COUNT,
        key0: process.env.GIT_CONFIG_KEY_0,
        value0: process.env.GIT_CONFIG_VALUE_0,
      };
      // The reviewer's ruling: the launcher touches nothing it does not set. A
      // coordinator's marker and an operator's proxy entry must survive.
      process.env.XTRM_ROLE = 'coordinator';
      process.env.GIT_CONFIG_COUNT = '1';
      process.env.GIT_CONFIG_KEY_0 = 'http.proxy';
      process.env.GIT_CONFIG_VALUE_0 = 'http://proxy:3128';
      try {
        await expect(launchWorktreeSession({ runtime: 'pi', name: 'dwk-w' })).rejects.toThrow('exit:0');
      } finally {
        for (const [key, value] of [['XTRM_ROLE', saved.role], ['GIT_CONFIG_COUNT', saved.count], ['GIT_CONFIG_KEY_0', saved.key0], ['GIT_CONFIG_VALUE_0', saved.value0]] as const) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
      expect(h.piSpawnEnv?.['SUBSTRATE_HOLDER']).toBe('dwk-w');
      // Byte-identity for everything the identity feature could touch.
      expect(h.piSpawnEnv?.['XTRM_ROLE']).toBe('coordinator');
      expect(h.piSpawnEnv?.['GIT_CONFIG_COUNT']).toBe('1');
      expect(h.piSpawnEnv?.['GIT_CONFIG_KEY_0']).toBe('http.proxy');
      expect(h.piSpawnEnv?.['GIT_CONFIG_VALUE_0']).toBe('http://proxy:3128');
      expect(h.piSpawnEnv?.['GIT_CONFIG_KEY_1']).toBeUndefined();
    });

    it('refuses an invalid role name before any worktree exists (CORE-2528)', async () => {
      armDispatcher();
      installMock(h);
      const { launchWorktreeSession } = await import('../utils/worktree-session.js');

      await expect(launchWorktreeSession({ runtime: 'pi', name: 'dwk-bad', role: '../evil' })).rejects.toThrow('exit:1');
      const worktreeCalls = mocked.spawnSync.mock.calls.filter(([, args]) => (args ?? []).includes('worktree') && (args ?? []).includes('add'));
      expect(worktreeCalls).toHaveLength(0);
    });

    it('refuses an unmapped supervisor activation before any worktree exists (CORE-2528)', async () => {
      armDispatcher();
      installMock(h);
      writeIdentityConfig();
      const saved = process.env.SPECIALISTS_JOB_ID;
      process.env.SPECIALISTS_JOB_ID = 'job-1';
      try {
        const { launchWorktreeSession } = await import('../utils/worktree-session.js');
        await expect(launchWorktreeSession({ runtime: 'pi', name: 'dwk-sup', role: 'mystery-specialist' })).rejects.toThrow('exit:1');
      } finally {
        if (saved === undefined) delete process.env.SPECIALISTS_JOB_ID;
        else process.env.SPECIALISTS_JOB_ID = saved;
      }
      const worktreeCalls = mocked.spawnSync.mock.calls.filter(([, args]) => (args ?? []).includes('worktree') && (args ?? []).includes('add'));
      expect(worktreeCalls).toHaveLength(0);
    });

    it('exports and forwards the reviewer identity on the current-pane spawn (CORE-2528)', async () => {
      armDispatcher();
      armCallerPane();
      process.env.TMUX = '/tmp/tmux-1000/default,9,0';
      process.env.TMUX_PANE = '%9';
      installMock(h);
      writeIdentityConfig();
      const saved = { count: process.env.GIT_CONFIG_COUNT, key0: process.env.GIT_CONFIG_KEY_0, value0: process.env.GIT_CONFIG_VALUE_0 };
      process.env.GIT_CONFIG_COUNT = '1';
      process.env.GIT_CONFIG_KEY_0 = 'http.proxy';
      process.env.GIT_CONFIG_VALUE_0 = 'http://proxy:3128';
      try {
        const { launchWorktreeSession } = await import('../utils/worktree-session.js');
        await expect(launchWorktreeSession({ runtime: 'claude', name: 'dwk-cp', role: 'reviewer' })).rejects.toThrow('exit:0');
      } finally {
        for (const [key, value] of [['GIT_CONFIG_COUNT', saved.count], ['GIT_CONFIG_KEY_0', saved.key0], ['GIT_CONFIG_VALUE_0', saved.value0]] as const) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
      // The pane does not inherit xt's env: the forwarded list must be complete.
      expect(h.piSpawnEnv?.['XTRM_ROLE']).toBe('reviewer');
      expect(h.piSpawnEnv?.['GIT_CONFIG_COUNT']).toBe('6');
      expect(h.piSpawnEnv?.['GIT_CONFIG_KEY_0']).toBe('http.proxy');
      expect(h.piSpawnEnv?.['GIT_CONFIG_KEY_1']).toBe('url.https://github.com/.insteadOf');
    });

    it('launches an interactive unmapped role as today and warns on stderr (CORE-2528)', async () => {
      armDispatcher();
      installMock(h);
      writeIdentityConfig();
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      const { launchWorktreeSession } = await import('../utils/worktree-session.js');

      await expect(launchWorktreeSession({ runtime: 'pi', name: 'dwk-cc', role: 'chain-coordinator' })).rejects.toThrow('exit:0');
      const said = stderr.mock.calls.map(([line]) => String(line)).join('');
      expect(said).toMatch(/role chain-coordinator has no identity mapping/);
      expect(h.piSpawnEnv?.['XTRM_ROLE']).toBeUndefined();
      stderr.mockRestore();
    });

    it('exports the reviewer identity in the tmux -e block (CORE-2528)', async () => {
      armDispatcher();
      installMock(h);
      writeIdentityConfig();
      const { launchWorktreeSession } = await import('../utils/worktree-session.js');

      await expect(launchWorktreeSession({ runtime: 'claude', name: 'dwk-tm', role: 'reviewer', attach: false })).rejects.toThrow('exit:0');
      expect(envPairs(h.newSessionArgs)['XTRM_ROLE']).toBe('reviewer');
      expect(envPairs(h.newSessionArgs)['GIT_CONFIG_COUNT']).toBe('5');
    });

    it('carries the resolved operator email on the tmux plan path too (CORE-2525)', async () => {
      armDispatcher();
      installMock(h, { gitEmail: 'op@example.com' });
      const { launchWorktreeSession } = await import('../utils/worktree-session.js');

      await expect(launchWorktreeSession({ runtime: 'pi', name: 'dwk3-mail', attach: false })).rejects.toThrow('exit:0');

      expect(envPairs(h.newSessionArgs)['GIT_AUTHOR_EMAIL']).toBe('op@example.com');
      expect(envPairs(h.newSessionArgs)['GIT_COMMITTER_EMAIL']).toBe('op@example.com');
    });

    it('--window opens a detached window in the caller session with the identity in -e', async () => {
      armDispatcher();
      process.env.TMUX = '/tmp/tmux-1000/default,9,0';
      process.env.TMUX_PANE = '%9';
      installMock(h);
      const { launchWorktreeSession } = await import('../utils/worktree-session.js');

      await expect(launchWorktreeSession({ runtime: 'pi', name: 'dwk5', window: true })).rejects.toThrow('exit:0');

      expect(h.newSessionArgs).toBeNull();
      const args = h.newWindowArgs ?? [];
      // CORE-2802: the caller's PANE decides the session, ahead of the $TMUX client, so a
      // worker of a lead that sits in another session joins the lead's session.
      expect(args.slice(0, 7)).toEqual(['new-window', '-d', '-P', '-F', '#{pane_id}', '-t', '$7:']);
      expect(args[args.indexOf('-n') + 1]).toBe('pi-dwk5');
      const env = envPairs(args);
      expectDispatcher(env, 'dwk5');
      expect(env['XTRM_PARENT_PANE_ID']).toBe('%9');
      expect(env['XTRM_PARENT_SESSION_ID']).toBe('$7');
      // The window lives in the caller's session and says so.
      expect(env['XTRM_SESSION_NAME']).toBe('cur-sess');
      // CORE-2524.4: --window panes get the same PATH fix as new-session panes.
      expect(env['PATH'].startsWith(`${path.join(homeRoot, '.local', 'bin')}${path.delimiter}`)).toBe(true);
      expect(process.stdout.write).toHaveBeenCalledWith('cur-sess:%21\n');
    });

    it('--window outside tmux is refused before any worktree exists', async () => {
      installMock(h);
      const { launchWorktreeSession } = await import('../utils/worktree-session.js');

      await expect(launchWorktreeSession({ runtime: 'pi', name: 'dwk6', window: true })).rejects.toThrow('exit:1');
      expect(mocked.spawnSync.mock.calls.some(([c, a]) => c === 'git' && a?.[0] === 'worktree')).toBe(false);
    });

    it('D7 (CORE-2727): every dispatcher key the launch has no value for is unset in the pane', async () => {
      installMock(h);
      const { launchWorktreeSession } = await import('../utils/worktree-session.js');

      // An unknown dispatcher: nothing resolves, so the launch exports no value for
      // any dispatcher key except the worker's own holder. A tmux `-e` cannot
      // clear one, so the pane command must `env -u` the rest instead of letting
      // the tmux server's environment decide.
      await expect(launchWorktreeSession({
        runtime: 'pi',
        name: 'dwk8',
        attach: false,
        dispatcherDeps: { readProcess: () => null, readEnviron: () => null },
      })).rejects.toThrow('exit:0');

      const args = h.newSessionArgs ?? [];
      const command = args[args.length - 1] ?? '';
      const exported = envPairs(args);
      expect(command.startsWith('env ')).toBe(true);
      for (const key of DISPATCHER_ENV_KEYS) {
        const carried = (exported[key] ?? '').trim() !== '';
        if (carried) expect(command).not.toContain(`-u '${key}'`);
        else expect(command).toContain(`-u '${key}'`);
      }
      // The three dispatch keys of the identity, named explicitly.
      expect(command).toContain("-u 'XTRM_DISPATCHER_NAME'");
      expect(command).toContain("-u 'XTRM_DISPATCHER_ADDRESS'");
      expect(command).toContain("-u 'XTRM_DISPATCHER_PARTICIPANT'");
      // The worker's own holder is exported, so it is never unset.
      expect(exported['SUBSTRATE_HOLDER']).toBe('dwk8');
    });

    it('D7 (CORE-2727): a launch with a value for every key needs no unset prefix', async () => {
      armDispatcher();
      armCallerPane();
      process.env.TMUX = '/tmp/tmux-1000/default,9,0';
      process.env.TMUX_PANE = '%9';
      installMock(h);
      const { launchWorktreeSession } = await import('../utils/worktree-session.js');

      await expect(launchWorktreeSession({ runtime: 'pi', name: 'dwk9', attach: false })).rejects.toThrow('exit:0');

      const args = h.newSessionArgs ?? [];
      const command = args[args.length - 1] ?? '';
      const exported = envPairs(args);
      const absent = DISPATCHER_ENV_KEYS.filter((key) => (exported[key] ?? '').trim() === '');
      // Only the keys this launch genuinely has no value for are unset; the
      // declared participant's name is exported, while its unknown address is
      // cleared instead of being inherited from the pane's process.
      expect(exported['XTRM_DISPATCHER_NAME']).toBe('coord-1-self');
      expect(command).not.toContain("-u 'XTRM_DISPATCHER_NAME'");
      expect(command).not.toContain("-u 'XTRM_DISPATCHER_PARTICIPANT'");
      expect(command).toContain("-u 'XTRM_DISPATCHER_ADDRESS'");
      for (const key of absent) expect(command).toContain(`-u '${key}'`);
    });

    it('CORE-2831: without a flag the caller holder is the declared dispatcher', async () => {
      process.env.SUBSTRATE_HOLDER = 'someone-else';
      installMock(h);
      const { launchWorktreeSession } = await import('../utils/worktree-session.js');

      await expect(launchWorktreeSession({
        runtime: 'pi',
        name: 'dwk7',
        dispatcherDeps: { readProcess: () => null, readEnviron: () => null },
      })).rejects.toThrow('exit:0');

      expect(h.piSpawnEnv?.['SUBSTRATE_HOLDER']).toBe('dwk7');
      expect(h.piSpawnEnv?.['XTRM_DISPATCHER_NAME']).toBe('someone-else');
      expect(h.piSpawnEnv?.['XTRM_DISPATCHER_PARTICIPANT']).toBe('someone-else');
      expect(h.piSpawnEnv?.['XTRM_DISPATCHER_ADDRESS']).toBeUndefined();
    });
  });
});
