import type { DiffFileSummary, DiffSummary } from './types.js';

export interface DiffLine {
    line: number;
    text: string;
}

export interface FileDiff {
    path: string;
    status: 'added' | 'deleted' | 'modified';
    binary: boolean;
    /** Added lines, numbered in the head file. */
    added: DiffLine[];
    /** Removed lines, numbered in the base file. */
    removed: DiffLine[];
    /** New-side hunk ranges [start, end] (inclusive) in the head file. */
    newRanges: Array<[number, number]>;
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** Parse `git diff --unified=0 --no-renames` output. */
export function parseUnifiedDiff(text: string): FileDiff[] {
    const files: FileDiff[] = [];
    let cur: FileDiff | null = null;
    let oldLine = 0;
    let newLine = 0;
    let inHunk = false;

    for (const raw of text.split('\n')) {
        if (raw.startsWith('diff --git ')) {
            const m = /^diff --git a\/(.+) b\/(.+)$/.exec(raw);
            cur = { path: m ? m[2] : raw.slice(11), status: 'modified', binary: false, added: [], removed: [], newRanges: [] };
            files.push(cur);
            inHunk = false;
            continue;
        }
        if (!cur) continue;
        if (!inHunk) {
            if (raw.startsWith('new file mode')) cur.status = 'added';
            else if (raw.startsWith('deleted file mode')) cur.status = 'deleted';
            else if (raw.startsWith('Binary files ') || raw.startsWith('GIT binary patch')) cur.binary = true;
            else if (raw.startsWith('+++ ') && raw !== '+++ /dev/null') {
                const p = raw.slice(4).replace(/^b\//, '').replace(/\t.*$/, '');
                if (p) cur.path = p;
            } else if (raw.startsWith('--- ') && cur.status === 'deleted') {
                const p = raw.slice(4).replace(/^a\//, '').replace(/\t.*$/, '');
                if (p && p !== '/dev/null') cur.path = p;
            }
        }
        const h = HUNK.exec(raw);
        if (h) {
            inHunk = true;
            oldLine = Number(h[1]);
            newLine = Number(h[3]);
            const newCount = h[4] === undefined ? 1 : Number(h[4]);
            if (newCount > 0) cur.newRanges.push([newLine, newLine + newCount - 1]);
            continue;
        }
        if (!inHunk) continue;
        if (raw.startsWith('+')) {
            cur.added.push({ line: newLine, text: raw.slice(1) });
            newLine += 1;
        } else if (raw.startsWith('-')) {
            cur.removed.push({ line: oldLine, text: raw.slice(1) });
            oldLine += 1;
        }
    }
    return files;
}

const MAX_FILE_ROWS = 200;

export function summarizeDiff(files: FileDiff[]): DiffSummary {
    const rows: DiffFileSummary[] = files.map(f => ({
        path: f.path,
        status: f.status,
        added: f.added.length,
        removed: f.removed.length,
        binary: f.binary,
    }));
    return {
        files: rows.slice(0, MAX_FILE_ROWS),
        files_total: rows.length,
        added_total: rows.reduce((n, f) => n + f.added, 0),
        removed_total: rows.reduce((n, f) => n + f.removed, 0),
    };
}
