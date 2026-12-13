import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocked = vi.hoisted(() => ({
  spawnSync: vi.fn(),
}));

vi.mock('child_process', () => ({
  spawnSync: mocked.spawnSync,
}));

describe('runMachineBootstrapPhase official plugin install', () => {
  beforeEach(() => {
    vi.resetModules();
    mocked.spawnSync.mockReset();
  });

  it('installs context7 without re-enrolling the retired Serena plugin', async () => {
    mocked.spawnSync.mockImplementation((command: string, args: string[]) => {
      const key = `${command} ${args.join(' ')}`;

      if (key === 'claude plugin list --json') {
        return { status: 0, stdout: '[]', stderr: '' };
      }

      if (key === 'claude plugin install context7 --scope user') {
        return { status: 0, stdout: '', stderr: '' };
      }

      return { status: 0, stdout: 'ok', stderr: '' };
    });

    const { runMachineBootstrapPhase } = await import('../core/machine-bootstrap.js');
    await runMachineBootstrapPhase({ dryRun: false });

    const called = mocked.spawnSync.mock.calls.map(([cmd, args]) => `${cmd} ${(args as string[]).join(' ')}`);
    expect(called).toContain('claude plugin list --json');
    expect(called).toContain('claude plugin install context7 --scope user');
    expect(called.some(call => call.includes('claude plugin install serena'))).toBe(false);
  });

  it('skips install when official plugins are already present', async () => {
    mocked.spawnSync.mockImplementation((command: string, args: string[]) => {
      const key = `${command} ${args.join(' ')}`;

      if (key === 'claude plugin list --json') {
        return {
          status: 0,
          stdout: JSON.stringify([
            { name: 'serena@claude-plugins-official' },
            { name: 'context7' },
          ]),
          stderr: '',
        };
      }

      return { status: 0, stdout: 'ok', stderr: '' };
    });

    const { runMachineBootstrapPhase } = await import('../core/machine-bootstrap.js');
    await runMachineBootstrapPhase({ dryRun: false });

    const called = mocked.spawnSync.mock.calls.map(([cmd, args]) => `${cmd} ${(args as string[]).join(' ')}`);
    expect(called).toContain('claude plugin list --json');
    expect(called.some(call => call.includes('claude plugin install serena'))).toBe(false);
    expect(called.some(call => call.includes('claude plugin install context7'))).toBe(false);
  });
});

describe('review tool dependencies (CORE-2915)', () => {
  beforeEach(() => {
    vi.resetModules();
    mocked.spawnSync.mockReset();
  });

  const expected: Record<string, { cli: string; install: string }> = {
    codegraph: { cli: 'codegraph', install: 'npm install -g @colbymchenry/codegraph' },
    'ast-grep': { cli: 'ast-grep', install: 'npm install -g @ast-grep/cli' },
    ocr: { cli: 'ocr', install: 'npm install -g @alibaba-group/open-code-review' },
    vulture: { cli: 'vulture', install: 'pipx install vulture' },
    knip: { cli: 'knip', install: 'npm install -g knip' },
  };

  it('registers codegraph, ast-grep, ocr, vulture and knip as recommended dependencies with install steps', async () => {
    const { getManagedDependencies, REVIEW_TOOL_IDS, installHint } = await import('../core/machine-bootstrap.js');
    expect([...REVIEW_TOOL_IDS].sort()).toEqual(Object.keys(expected).sort());
    for (const [id, want] of Object.entries(expected)) {
      const dep = getManagedDependencies().find(d => d.id === id);
      expect(dep, id).toBeDefined();
      expect(dep!.required, `${id} must be recommended, never required`).toBe(false);
      expect(dep!.cli).toBe(want.cli);
      expect(dep!.versionFlag).toBe('--version');
      expect(installHint(dep!)).toBe(want.install);
    }
    // cargo stays the repository's own toolchain.
    expect(getManagedDependencies().some(d => d.id === 'cargo')).toBe(false);
  });

  it('verifies each review tool with its version flag and reports presence per tool', async () => {
    mocked.spawnSync.mockImplementation((cmd: string) =>
      cmd === 'knip' ? { status: 127, stdout: '', stderr: '' } : { status: 0, stdout: `${cmd} 1.2.3\n`, stderr: '' });
    const { inventoryReviewTools } = await import('../core/machine-bootstrap.js');
    const byId = Object.fromEntries(inventoryReviewTools().map(s => [s.dep.id, s]));
    expect(Object.keys(byId).sort()).toEqual(Object.keys(expected).sort());
    expect(byId.knip.installed).toBe(false);
    expect(byId.codegraph).toMatchObject({ installed: true, version: 'codegraph 1.2.3' });
    const checked = mocked.spawnSync.mock.calls.map(([cmd, args]) => `${cmd} ${(args as string[]).join(' ')}`);
    for (const { cli } of Object.values(expected)) expect(checked).toContain(`${cli} --version`);
  });

  it('keeps init alive when a recommended review tool cannot install', async () => {
    mocked.spawnSync.mockImplementation((cmd: string, args: string[]) => {
      if (args?.[0] === '--version' && Object.values(expected).some(e => e.cli === cmd)) return { status: 1, stdout: '', stderr: '' };
      if (cmd === 'pipx' || (cmd === 'npm' && args?.includes('knip'))) return { status: 1, stdout: '', stderr: 'boom' };
      if (cmd === 'claude') return { status: 0, stdout: '[{"name":"context7"}]', stderr: '' };
      return { status: 0, stdout: 'ok', stderr: '' };
    });
    const { runMachineBootstrapPhase } = await import('../core/machine-bootstrap.js');
    const result = await runMachineBootstrapPhase({ dryRun: false });
    expect(result.failed).toEqual(expect.arrayContaining(['vulture', 'knip']));
    expect(result.installed).toEqual(expect.arrayContaining(['codegraph', 'ast-grep', 'ocr']));
  });
});
