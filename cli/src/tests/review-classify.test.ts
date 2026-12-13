// CORE-2916: the risk classifier that gates the auto-merge sweep. Doubt resolves
// toward `high`; these cases pin the paths that must never come out `standard`.

import { describe, expect, it } from 'vitest';

import { classifyPullRequest, FILE_LIST_CAP, parseScrutiny, type ChangedFile, type Scrutiny } from '../core/review-classify.js';

const f = (path: string, additions = 10, deletions = 2): ChangedFile => ({ path, additions, deletions });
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

    it('classes a tests-only PR low under LOW or MEDIUM scrutiny and high under HIGH, CRITICAL or unknown', () => {
        const files = [f('cli/src/tests/thing.test.ts')];
        expect(cls(files, 'LOW')).toBe('low');
        expect(cls(files, 'MEDIUM')).toBe('low');
        expect(cls(files, 'HIGH')).toBe('high');
        expect(cls(files, 'CRITICAL')).toBe('high');
        expect(cls(files, null)).toBe('high');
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

    it('treats a script under a docs directory as executable, not as docs', () => {
        expect(cls([f('docs/tools/gen.py')], 'HIGH')).toBe('high');
    });

    it('parseScrutiny accepts only the four tiers', () => {
        expect(parseScrutiny('high')).toBe('HIGH');
        expect(parseScrutiny('urgent')).toBeNull();
        expect(parseScrutiny(undefined)).toBeNull();
    });
});
