import type { FileDiff } from './diff.js';
import type { MarkersStep } from './types.js';

/** Marker words are assembled so this file does not match its own scan. */
const WORDS = ['TO' + 'DO', 'FIX' + 'ME', 'HA' + 'CK', 'X' + 'XX'];
const MARKER = new RegExp(`\\b(${WORDS.join('|')})\\b`);
const MAX_MARKERS = 100;
const MAX_TEXT = 200;
const SKIP_PATH = /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock)$|(^|\/)(dist|node_modules)\//;

/** Markers on lines the diff adds. Pre-existing markers are never reported. */
export function scanMarkers(files: FileDiff[]): MarkersStep {
    const hits: Array<{ file: string; line: number; marker: string; text: string }> = [];
    let total = 0;
    for (const f of files) {
        if (f.binary || f.status === 'deleted' || SKIP_PATH.test(f.path)) continue;
        for (const l of f.added) {
            const m = MARKER.exec(l.text);
            if (!m) continue;
            total += 1;
            if (hits.length < MAX_MARKERS) {
                hits.push({ file: f.path, line: l.line, marker: m[1], text: l.text.trim().slice(0, MAX_TEXT) });
            }
        }
    }
    return { status: 'ok', total, markers: hits, truncated: total - hits.length };
}
