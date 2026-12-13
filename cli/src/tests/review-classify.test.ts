// CORE-2916: the risk classifier that gates the auto-merge sweep. Doubt resolves
// toward `high`; these cases pin the paths that must never come out `standard`.

import { describe, expect, it } from 'vitest';

import { classifyPullRequest, FILE_LIST_CAP, parseScrutiny, type ChangedFile, type Scrutiny } from '../core/review-classify.js';

const f = (path: string, additions = 10, deletions = 2, previousPath?: string): ChangedFile => ({ path, additions, deletions, ...(previousPath ? { previousPath } : {}) });
const cls = (files: ChangedFile[], scrutiny: Scrutiny | null = 'MEDIUM') => classifyPullRequest({ files, scrutiny }).class;

describe('classifyPullRequest', () => {
    it.each([
        'docs/plans/pm-doctrine-v2/README.md',
        '.xtrm/skills/optional/project-management/project-management/references/lead.md',
        'skills/foo/SKILL.md',
        'CHANGELOG.md',
        'docs/diagram.svg',
    ])('classes the docs path %s low', (path) => {
        expect(cls([f(path)], 'HIGH')).toBe('low');
    });

    it('classes a tests-only PR standard under LOW or MEDIUM scrutiny and high under HIGH, CRITICAL or unknown (tests are executable code, CORE-2908 seq 3)', () => {
        const files = [f('cli/src/tests/thing.test.ts')];
        expect(cls(files, 'LOW')).toBe('standard');
        expect(cls(files, 'MEDIUM')).toBe('standard');
        expect(cls(files, 'HIGH')).toBe('high');
        expect(cls(files, 'CRITICAL')).toBe('high');
        expect(cls(files, null)).toBe('high');
    });

    it.each([
        'cli/src/core/merge-ready.ts',
        'cli/src/core/review-classify.ts',
        'cli/src/core/review-posting.ts',
        'cli/src/core/pr-issue-link.ts',
        'cli/src/core/sb-receipt.ts',
        'cli/src/core/gh-pr-link.ts',
        'cli/src/core/gh-argv.ts',
        'cli/src/core/reviewer-routing.ts',
        'cli/src/core/review-prepare/ci.ts',
        'cli/src/core/review-prepare/runner.ts',
        'cli/src/tests/review-prepare-steps.test.ts',
        'cli/src/commands/review.ts',
        'cli/src/commands/identity.ts',
        'cli/src/tests/merge-ready.test.ts',
        'cli/src/tests/review-classify.test.ts',
        'cli/src/tests/review-command.test.ts',
    ])('classes the merge-permission path %s high even under LOW scrutiny', (path) => {
        expect(cls([f(path)], 'LOW')).toBe('high');
    });

    it.each([
        'docs/tools/gen.go',
        'docs/tools/check.rb',
        'references/build.rs',
        'docs/tools/run.bash',
        'docs/app/x.jsx',
        'plans/x.mts',
        'cli/src/core/doc/render.cts',
        'requirements.txt',
        'CMakeLists.txt',
        'changelog/cliff.toml',
        'docs/tools/gen.py',
        'docs/data/config.yaml',
        'docs/unknown.bin',
    ])('classes the executable or unknown file %s high under HIGH scrutiny, never low', (path) => {
        expect(cls([f(path)], 'HIGH')).toBe('high');
        expect(classifyPullRequest({ files: [f(path)], scrutiny: 'MEDIUM' }).class).not.toBe('low');
    });

    it.each(['x.md', 'x.mdx', 'x.rst', 'x.adoc', 'x.png', 'x.svg'])('only allowlisted doc extensions are docs: docs/%s is low', (name) => {
        expect(cls([f(`docs/${name}`)], 'HIGH')).toBe('low');
    });

    it('classes a rename high when the OLD path was a high path, whatever the new path is', () => {
        expect(cls([f('lib/x.mjs', 3, 1, 'hooks/x.mjs')], 'LOW')).toBe('high');
        expect(cls([f('lib/neutral.ts', 3, 1, 'cli/src/core/merge-guard.ts')], 'LOW')).toBe('high');
    });

    it('classes a rename of an ordinary file by its new path', () => {
        expect(cls([f('cli/src/core/b.ts', 3, 1, 'cli/src/core/a.ts')], 'MEDIUM')).toBe('standard');
    });

    it('does not class a rename from code into a doc path as low', () => {
        expect(cls([f('docs/notes.md', 3, 1, 'cli/src/core/a.ts')], 'MEDIUM')).toBe('standard');
    });

    it.each([
        ['cli/src/core/merge-guard.ts', 'guard'],
        ['cli/src/core/gh-shim.ts', 'shim'],
        ['cli/src/core/identity-roles.ts', 'identity'],
        ['cli/src/core/github-apps.ts', 'credentials'],
        ['cli/src/core/agent-host-auth.ts', 'auth'],
        ['hooks/pre-commit.mjs', 'hooks'],
        ['policies/merge.json', 'policies'],
        ['.xtrm/config/hooks.json', 'managed config'],
        ['.claude/settings.json', 'claude settings'],
        ['.specialists/user/reviewer.specialist.json', 'specialist config'],
        ['db/migrations/001_init.sql', 'migration'],
        ['packages/x/schema.ts', 'schema'],
        ['.github/workflows/ci.yml', 'workflow'],
        ['Makefile', 'makefile'],
        ['deploy/prod.yaml', 'deploy'],
        ['scripts/install.sh', 'install'],
        ['scripts/release.mjs', 'release'],
        ['package.json', 'dependencies'],
        ['cli/package-lock.json', 'lockfile'],
        ['.env.production', 'secrets'],
        ['cli/src/tests/merge-guard.test.ts', 'tests of a guard'],
    ])('classes %s (%s) high', (path) => {
        expect(cls([f(path)], 'LOW')).toBe('high');
    });

    it('one high path makes the whole PR high', () => {
        expect(cls([f('cli/src/core/a.ts'), f('cli/src/core/merge-guard.ts')], 'LOW')).toBe('high');
    });

    it('classes an ordinary executable change standard under LOW and MEDIUM scrutiny', () => {
        expect(cls([f('cli/src/core/review-thing.ts')], 'MEDIUM')).toBe('standard');
        expect(cls([f('cli/src/core/review-thing.ts')], 'LOW')).toBe('standard');
    });

    it('classes an executable change high under HIGH, CRITICAL or unknown scrutiny', () => {
        expect(cls([f('cli/src/core/review-thing.ts')], 'HIGH')).toBe('high');
        expect(cls([f('cli/src/core/review-thing.ts')], 'CRITICAL')).toBe('high');
        expect(cls([f('cli/src/core/review-thing.ts')], null)).toBe('high');
    });

    it('classes a big or wide executable change high', () => {
        expect(cls([f('cli/src/core/a.ts', 401, 0)])).toBe('high');
        expect(cls([f('cli/src/core/a.ts', 400, 0)])).toBe('standard');
        expect(cls(Array.from({ length: 26 }, (_, i) => f(`cli/src/core/m${i}.ts`, 1, 0)))).toBe('high');
        expect(cls(Array.from({ length: 25 }, (_, i) => f(`cli/src/core/m${i}.ts`, 1, 0)))).toBe('standard');
    });

    it('classes an empty or possibly truncated file list high', () => {
        expect(cls([])).toBe('high');
        expect(cls(Array.from({ length: FILE_LIST_CAP }, (_, i) => f(`docs/d${i}.md`, 1, 0)), 'LOW')).toBe('high');
    });

    it('parseScrutiny accepts only the four tiers', () => {
        expect(parseScrutiny('high')).toBe('HIGH');
        expect(parseScrutiny('urgent')).toBeNull();
        expect(parseScrutiny(undefined)).toBeNull();
    });
});
