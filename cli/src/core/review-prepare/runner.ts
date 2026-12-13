import { spawnSync } from 'node:child_process';

export interface RunResult {
    status: number | null;
    stdout: string;
    stderr: string;
    /** Set when the process could not start or was killed (ENOENT, timeout). */
    error: string | null;
    timedOut: boolean;
}

export interface RunOpts {
    cwd?: string;
    timeoutMs?: number;
    env?: NodeJS.ProcessEnv;
}

/** Synchronous by design: the command runs one heavy process at a time. */
export type Runner = (cmd: string, args: string[], opts?: RunOpts) => RunResult;

const MAX_BUFFER = 256 * 1024 * 1024;

export const spawnRunner: Runner = (cmd, args, opts = {}) => {
    const r = spawnSync(cmd, args, {
        cwd: opts.cwd,
        env: opts.env ?? process.env,
        encoding: 'utf8',
        stdio: 'pipe',
        timeout: opts.timeoutMs,
        maxBuffer: MAX_BUFFER,
    });
    const err = r.error as (NodeJS.ErrnoException | undefined);
    const timedOut = err?.code === 'ETIMEDOUT';
    return {
        status: r.status,
        stdout: r.stdout ?? '',
        stderr: r.stderr ?? '',
        error: err ? (err.code === 'ENOENT' ? `${cmd} not found on PATH` : timedOut ? `${cmd} timed out` : err.message) : null,
        timedOut,
    };
};

export function firstLine(text: string): string {
    return (text.split('\n').find(l => l.trim()) ?? '').trim().slice(0, 300);
}

/** Short reason for a failed run: the process error, else the first line of stderr. */
export function failureReason(r: RunResult, what: string): string {
    if (r.error) return `${what}: ${r.error}`;
    const line = firstLine(r.stderr) || firstLine(r.stdout);
    return `${what} exited ${r.status}${line ? `: ${line}` : ''}`;
}

export function toolPresent(run: Runner, cmd: string, versionArgs: string[] = ['--version']): boolean {
    const r = run(cmd, versionArgs, { timeoutMs: 8000 });
    return !r.error && r.status === 0;
}
