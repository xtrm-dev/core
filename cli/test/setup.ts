import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach } from 'vitest';

import { needsTmpGitGuard } from '../src/tests/tmp-git-guard.js';

const tempRoot = path.resolve(os.tmpdir());
const runnerCwd = path.resolve(process.cwd());
const tmpGitPath = path.join(tempRoot, '.git');


// xtrm-on2mk: TREE-HASH LEAK GUARD.
// The prior mtime-only detector could not catch a wipe that leaves
// state.json alone. When an operator ran vitest from a repo root whose glob
// reached older worktree copies of init-phases (pre-xtrm-8zsi1), those
// tests wiped ~/.xtrm/{hooks/*,skills/default/*} because they resolved
// os.homedir() live and state.json's mtime did not change in the same
// process. Hash the whole ~/.xtrm/{hooks,skills/default} tree at module
// load and again in afterEach; throw and name the offender if it drifted.
const realHome = process.env.HOME ?? os.homedir();
const guardedTrees = [
  path.join(realHome, '.xtrm', 'hooks'),
  path.join(realHome, '.xtrm', 'skills', 'default'),
];

// CORE-2412: the CLI suite must never touch the operator's real home.
// Snapshot the two load-bearing settings files before any test runs and
// fail the suite if a test rewrites them. The writer on 2026-10-17 was
// cli/test/pi-runtime.test.ts via updatePiSettings →
// ensureGlobalDeclaresExtensionPackage, which resolved PI_AGENT_DIR once at
// import time (cli/src/core/pi-runtime.ts:124) before the test set any env.
const guardedFiles = [
  path.join(realHome, '.pi', 'agent', 'settings.json'),
  path.join(realHome, '.claude', 'settings.json'),
];

function fileSnapshot(file: string): string {
  try {
    const stat = fsSync.statSync(file);
    const content = fsSync.readFileSync(file);
    const hash = crypto.createHash('sha256').update(content).digest('hex');
    return `${stat.mtimeMs}:${stat.size}:${hash}`;
  } catch {
    return 'missing';
  }
}

const initialFileSnapshots = new Map<string, string>();
for (const file of guardedFiles) {
  initialFileSnapshots.set(file, fileSnapshot(file));
}

async function treeHash(dir: string): Promise<string> {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const parts: string[] = [];
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      // eslint-disable-next-line no-await-in-loop
      const stat = await fs.stat(full).catch(() => null);
      if (!stat) continue;
      if (stat.isDirectory()) {
        // eslint-disable-next-line no-await-in-loop
        parts.push(`${entry.name}/${await treeHash(full)}`);
      } else {
        parts.push(`${entry.name}:${stat.size}:${stat.mtimeMs}`);
      }
    }
    return crypto.createHash('sha256').update(parts.join('\n')).digest('hex');
  } catch {
    return 'missing';
  }
}

const initialTreeHashes = new Map<string, string>();
for (const tree of guardedTrees) {
  // eslint-disable-next-line no-await-in-loop
  initialTreeHashes.set(tree, await treeHash(tree));
}

async function assertRealHomeUntouched(): Promise<void> {
  for (const tree of guardedTrees) {
    // eslint-disable-next-line no-await-in-loop
    const now = await treeHash(tree);
    const initial = initialTreeHashes.get(tree) ?? 'missing';
    if (now !== initial) {
      initialTreeHashes.set(tree, now);
      throw new Error(
        `test setup: real user's ${tree} tree was modified during a test `
        + `(hash ${initial.slice(0, 12)} -> ${now.slice(0, 12)}). This is the class of `
        + `leak that wiped ~/.xtrm/{hooks,skills/default} during xtrm-on2mk. `
        + `Sandbox HOME in this test's beforeEach: `
        + `previousHome = process.env.HOME; process.env.HOME = fs.mkdtempSync(...); `
        + `and restore in afterEach. If your code path uses os.homedir(), also `
        + `vi.spyOn(os, 'homedir').mockReturnValue(sandboxHome).`,
      );
    }
  }
  for (const file of guardedFiles) {
    const now = fileSnapshot(file);
    const initial = initialFileSnapshots.get(file) ?? 'missing';
    if (now !== initial) {
      initialFileSnapshots.set(file, now);
      throw new Error(
        `test setup: real user's ${file} was modified during a test `
        + `(snapshot ${initial.slice(0, 24)} -> ${now.slice(0, 24)}). `
        + `This is the CORE-2412 class of leak (2026-10-17 rewrite of `
        + `~/.pi/agent/settings.json via import-time PI_AGENT_DIR). `
        + `Sandbox HOME/PI_AGENT_DIR/CLAUDE_CONFIG_DIR in this test's beforeEach, `
        + `or rely on the suite sandbox in cli/test/setup.ts. `
        + `Never write the operator's real ~/.pi/agent/settings.json.`,
      );
    }
  }
}

// CORE-2412: isolate agent dir and HOME per test file. This setup file runs
// before every test file, so exporting a sandbox HOME/PI_AGENT_DIR/
// CLAUDE_CONFIG_DIR here keeps the whole suite off the operator's real
// ~/.pi, ~/.claude and ~/.xtrm even when a single test forgets its own
// sandbox. Per-test sandboxes (beforeEach mkdtemp) still win where present;
// this is the backstop, not a replacement.
// CORE-2612: capture the caller's environment so afterAll can restore it before
// removing the sandbox. Before this, every test file left an xtrm-cli-home-*
// directory in the OS temp dir (179 per full run, each tens of MB after an npm
// install).
const savedEnv: Record<string, string | undefined> = {
  HOME: process.env.HOME,
  PI_AGENT_DIR: process.env.PI_AGENT_DIR,
  PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
  CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
  npm_config_cache: process.env.npm_config_cache,
  NPM_CONFIG_CACHE: process.env.NPM_CONFIG_CACHE,
  TMUX_TMPDIR: process.env.TMUX_TMPDIR,
  // CORE-2802: the placement rule resolves the caller's session from the environment, so a
  // developer shell that exports a tmux identity (or a test runner started from inside a
  // pane) would decide where a launch goes. CI inherits none of these, so CI alone cannot
  // catch it; the scrub happens for every run.
  TMUX: process.env.TMUX,
  TMUX_PANE: process.env.TMUX_PANE,
  XTRM_SESSION_ID: process.env.XTRM_SESSION_ID,
  XTRM_SESSION_NAME: process.env.XTRM_SESSION_NAME,
  XTRM_SESSION_SOCKET: process.env.XTRM_SESSION_SOCKET,
  XTRM_PARENT_SESSION_ID: process.env.XTRM_PARENT_SESSION_ID,
  XTRM_PARENT_PANE_ID: process.env.XTRM_PARENT_PANE_ID,
  // Placement v2 (CORE-2897): a launched seat is recognised by its identity, and a seat that
  // dispatches places its child beside itself instead of in its own pane. A test runner
  // started from an agent seat inherited SUBSTRATE_HOLDER and friends, so its launches looked
  // dispatched and landed where the suite never asked. Same leak, same scrub.
  SUBSTRATE_HOLDER: process.env.SUBSTRATE_HOLDER,
  XTRM_AGENT_NAME: process.env.XTRM_AGENT_NAME,
  XTRM_DISPATCHER_NAME: process.env.XTRM_DISPATCHER_NAME,
  XTRM_DISPATCHER_ADDRESS: process.env.XTRM_DISPATCHER_ADDRESS,
  XTRM_DISPATCHER_PARTICIPANT: process.env.XTRM_DISPATCHER_PARTICIPANT,
  // CORE-2920: the launcher refuses on the host's live readings; the suite must not depend on them.
  XTRM_HOST_BUDGET_CONFIG: process.env.XTRM_HOST_BUDGET_CONFIG,
  XTRM_HOST_BUDGET_OVERRIDE: process.env.XTRM_HOST_BUDGET_OVERRIDE,
  XTRM_HOST_BUDGET_QUIET: process.env.XTRM_HOST_BUDGET_QUIET,
};

const placementIdentityKeys = [
  'TMUX',
  'TMUX_PANE',
  'XTRM_SESSION_ID',
  'XTRM_SESSION_NAME',
  'XTRM_SESSION_SOCKET',
  'XTRM_PARENT_SESSION_ID',
  'XTRM_PARENT_PANE_ID',
  'SUBSTRATE_HOLDER',
  'XTRM_AGENT_NAME',
  'XTRM_DISPATCHER_NAME',
  'XTRM_DISPATCHER_ADDRESS',
  'XTRM_DISPATCHER_PARTICIPANT',
];
for (const key of placementIdentityKeys) delete process.env[key];

const sandboxHome = fsSync.mkdtempSync(path.join(tempRoot, 'xtrm-cli-home-'));
fsSync.mkdirSync(path.join(sandboxHome, '.pi', 'agent'), { recursive: true });
fsSync.mkdirSync(path.join(sandboxHome, '.claude'), { recursive: true });
fsSync.mkdirSync(path.join(sandboxHome, '.xtrm'), { recursive: true });
process.env.HOME = sandboxHome;
process.env.PI_AGENT_DIR = path.join(sandboxHome, '.pi', 'agent');
process.env.PI_CODING_AGENT_DIR = process.env.PI_AGENT_DIR;
process.env.CLAUDE_CONFIG_DIR = path.join(sandboxHome, '.claude');
// CORE-2612: a spawned real npm wrote its cache to the shared temp dir. Point the
// cache inside the sandbox so it disappears with it.
process.env.npm_config_cache = path.join(sandboxHome, '.npm-cache');
process.env.NPM_CONFIG_CACHE = process.env.npm_config_cache;
// CORE-2612: any tmux client call creates $TMUX_TMPDIR/tmux-<uid> and never
// removes it. With the default that lands in /tmp: on the hosted runner (where
// the run's own uid is 1001) the suite's tmux spawns left tmux-1001 behind and
// the temp-dir guard failed on it in run 43051889519. Pointing TMUX_TMPDIR into
// the sandbox puts the socket directory inside a tree this file removes, and it
// also keeps test tmux calls off an operator's real server.
process.env.TMUX_TMPDIR = path.join(sandboxHome, '.tmux');
fsSync.mkdirSync(process.env.TMUX_TMPDIR, { recursive: true });

// CORE-2920: every launch runs the host budget gate on the machine's live /proc readings. A
// launcher test must not pass or fail on how busy the developer's host or the hosted runner is,
// so the suite points the gate at a config with limits no host reaches. Gate tests pass their
// own procRoot and thresholds and never read this file.
delete process.env.XTRM_HOST_BUDGET_OVERRIDE;
const suiteBudgetConfig = path.join(sandboxHome, 'host-budget.json');
fsSync.writeFileSync(
  suiteBudgetConfig,
  JSON.stringify({
    psiFullAvg10Max: 100, memAvailableMinGb: 0, load1Max: 1e9, agentCap: 1e9,
    // A runner without PSI (a kernel built without it, some containers) has no pressure file: nothing is read.
    notApplicable: ['psi', 'memAvailable', 'load1', 'agents'],
  }),
);
process.env.XTRM_HOST_BUDGET_CONFIG = suiteBudgetConfig;
// The suite skips every reading, so the launcher's one-line notice would land in every captured stderr.
process.env.XTRM_HOST_BUDGET_QUIET = '1';

// The guard (test/tmp-leak-guard.ts) sweeps anything this run registered but a
// file could not remove itself: a skipped file never runs afterAll, and a
// daemonised child (bd's eventkit) can recreate its home after the file ends.
const registry = process.env.XTRM_TMP_REGISTRY;
if (registry) {
  try {
    fsSync.appendFileSync(registry, `${sandboxHome}\n`);
  } catch { /* the guard reports the leak instead */ }
}

afterAll(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fsSync.rmSync(sandboxHome, { recursive: true, force: true });
});

// CORE-2450: a real `npm install -g @jaggerxtrm/substrate` once landed
// cli/bin/sb and cli/lib/node_modules in checkouts during suite runs. Fail the
// suite the moment either path appears; the test that created it is blamed.
const cliDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const strayInstallPaths = [path.join(cliDir, 'bin'), path.join(cliDir, 'lib', 'node_modules')];

function assertNoStrayGlobalInstall(): void {
  const found = strayInstallPaths.filter(p => fsSync.existsSync(p));
  if (found.length > 0) {
    throw new Error(
      `test setup: ${found.join(', ')} appeared during the suite. A test ran a real `
      + '`npm install -g` with an npm prefix inside the repo (CORE-2450). Stub npm '
      + 'or inject the runner; never allow a real global install in tests.',
    );
  }
}

// A stale /tmp/.git makes git treat /tmp as a project root. FAIL-CLOSED guard
// (exact-06ca security): the test setup must never MUTATE the host — it
// asserts /tmp/.git is absent (a stale one fails the suite loudly, telling the
// operator to remove it manually). Only a runner rooted at the exact host temp
// directory is exempt; projects below that directory remain guarded.
async function assertNoTmpGitPollution(): Promise<void> {
  if (needsTmpGitGuard(runnerCwd, tempRoot) && fsSync.existsSync(tmpGitPath)) {
    throw new Error(
      `test setup: stale host-global ${tmpGitPath} exists. This test suite never `
      + 'mutates the host: remove the stale directory manually, then rerun.',
    );
  }
}

await assertNoTmpGitPollution();

// xtrm-on2mk: operators using the global migration export
// XTRM_GLOBAL_HOOKS=1 and XTRM_GLOBAL_SKILLS=1 in their shell. Vitest
// inherits the parent env, which forces tests that assume the pre-global
// branches (registry-scaffold, prune-retired-managed-skills, update,
// claude-runtime-sync-global-guard, ...) down code paths they never seed.
// Tests that want the global branches set the env var explicitly inside
// their own beforeEach.
delete process.env.XTRM_GLOBAL_HOOKS;
delete process.env.XTRM_GLOBAL_SKILLS;

beforeEach(() => {
  delete process.env.XTRM_GLOBAL_HOOKS;
  delete process.env.XTRM_GLOBAL_SKILLS;
  // A test that sets a placement identity may leak it to the next one: clear it here too.
  for (const key of placementIdentityKeys) delete process.env[key];
  delete process.env.XTRM_HOST_BUDGET_OVERRIDE;
  // Backstop: a test that restores the real HOME (or unsets the sandbox)
  // goes straight back to the sandbox. Per-test temp HOME dirs are left
  // alone — only the real home is forbidden.
  if (!process.env.HOME || process.env.HOME === realHome) {
    process.env.HOME = sandboxHome;
  }
  const sandboxAgent = path.join(sandboxHome, '.pi', 'agent');
  if (!process.env.PI_AGENT_DIR || process.env.PI_AGENT_DIR === path.join(realHome, '.pi', 'agent')) {
    process.env.PI_AGENT_DIR = sandboxAgent;
  }
  if (!process.env.PI_CODING_AGENT_DIR || process.env.PI_CODING_AGENT_DIR === path.join(realHome, '.pi', 'agent')) {
    process.env.PI_CODING_AGENT_DIR = process.env.PI_AGENT_DIR;
  }
  if (!process.env.CLAUDE_CONFIG_DIR || process.env.CLAUDE_CONFIG_DIR === path.join(realHome, '.claude')) {
    process.env.CLAUDE_CONFIG_DIR = path.join(sandboxHome, '.claude');
  }
  return assertNoTmpGitPollution();
});
afterEach(async () => {
  await assertNoTmpGitPollution();
  assertNoStrayGlobalInstall();
  await assertRealHomeUntouched();
});
