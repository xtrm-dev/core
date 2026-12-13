import { afterEach, describe, expect, it, vi } from 'vitest';
import { createReviewCommand } from '../commands/review.js';

describe('xt review prepare command', () => {
    const exitBefore = process.exitCode;
    afterEach(() => {
        process.exitCode = exitBefore;
        vi.restoreAllMocks();
    });

    it('registers prepare under review', () => {
        const review = createReviewCommand('1.2.3');
        expect(review.name()).toBe('review');
        const prepare = review.commands.find(c => c.name() === 'prepare');
        expect(prepare).toBeDefined();
        const flags = prepare!.options.map(o => o.long);
        expect(flags).toEqual(expect.arrayContaining(['--repo', '--from', '--to', '--out', '--json']));
    });

    it.each([
        [['prepare'], /give a pull request number/],
        [['prepare', 'abc'], /invalid pull request number/],
        [['prepare', '5', '--from', 'a', '--to', 'b'], /either <pr> or --from\/--to/],
        [['prepare', '--from', 'a'], /--from and --to must be given together/],
    ])('exits 2 with a message for invalid input %j', async (args, message) => {
        const errors: string[] = [];
        vi.spyOn(console, 'error').mockImplementation((...v: unknown[]) => { errors.push(v.map(String).join(' ')); });
        process.exitCode = 0;
        await createReviewCommand().parseAsync(['node', 'xt-review', ...args]);
        expect(process.exitCode).toBe(2);
        expect(errors.join('\n')).toMatch(message);
    });
});
