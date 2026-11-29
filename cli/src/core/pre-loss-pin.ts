/**
 * The pane identity a pre-loss snapshot pinned for a worktree (CORE-2812).
 *
 * A tmux server loss discards every pane option (`@agent_role`,
 * `@agent_issue`) while the launch ledger only exists for launches this CLI
 * made. XTMUX-493/496 pins the pane rows before a server loss under
 * `$XDG_STATE_HOME/xtmux/sessions/pinned/pre-loss-<stamp>.json`; this module
 * reads the newest one that names the worktree's launch slug, so `xt attach`
 * can restore identity the ledger does not hold.
 *
 * The pin is a fallback, never a source of truth: the caller consults the
 * ledger first, and every field is optional. XTMUX-496 adds `agentRole` and
 * `agentIssue` per pane, so a pin written before that field existed (or one
 * whose row names neither) answers "nothing", not an error. Unparsable pins
 * are skipped the same way: recovery must not fail because one file is torn.
 */

import { readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { isValidRoleName } from './launch-identity.js';

/** The snapshot schema the pins use; a pin that claims another one is not ours. */
const PIN_SCHEMA = 'xtmux.session-snapshot.v1';

/** `pre-loss-2026-11-27T11-38-01-233Z.json`; the same instant as `capturedAtMs`. */
const PIN_NAME = /^pre-loss-(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z\.json$/;

/**
 * Any pin this reader will open. Looser than `PIN_NAME` on purpose: a writer
 * that normalises the stamp differently must not make recovery silently empty
 * when `capturedAtMs` still orders the file correctly.
 */
const PIN_FILE = /^pre-loss-.*\.json$/;

/**
 * The issue grammar the attach pane option accepts. Bounded because the value
 * comes from a file this process does not write.
 */
const PIN_ISSUE_REF = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** The identity fields a pin may carry. A missing field is normal, never an error. */
export interface PreLossPaneIdentity {
    readonly role?: string;
    readonly issue?: string;
}

interface PinDocument {
    readonly file: string;
    readonly sortKey: number;
    readonly panes: readonly unknown[];
}

/** The directory XTMUX-493 writes pre-loss pins to. */
function preLossPinDir(): string {
    const state = process.env.XDG_STATE_HOME ?? join(homedir(), '.local', 'state');
    return join(state, 'xtmux', 'sessions', 'pinned');
}

/**
 * `@agent_role` and `@agent_issue` from the newest pre-loss pin whose pane row
 * names `slug`, or null when no pin answers. The first matching row wins even
 * when it carries neither field: that pin is the worktree's last known state.
 */
export function readPreLossPaneIdentity(
    slug: string,
    pinDir: string = preLossPinDir(),
): PreLossPaneIdentity | null {
    if (!slug) return null;
    for (const pin of listPinsNewestFirst(pinDir)) {
        const row = pin.panes.find(pane => slugOf(pane) === slug);
        if (row !== undefined) return identityOf(row);
    }
    return null;
}

/** Every readable pin, newest `capturedAtMs` first, ties broken by filename. */
function listPinsNewestFirst(pinDir: string): PinDocument[] {
    let names: string[];
    try {
        names = readdirSync(pinDir).filter(name => PIN_FILE.test(name));
    } catch {
        return [];
    }
    const pins: PinDocument[] = [];
    for (const file of names) {
        const document = readPinDocument(join(pinDir, file));
        if (document) pins.push({ file, sortKey: sortKeyOf(document, file), panes: document.panes });
    }
    return pins.sort((a, b) => b.sortKey - a.sortKey || (a.file < b.file ? 1 : a.file > b.file ? -1 : 0));
}

function readPinDocument(filePath: string): { capturedAtMs?: unknown; panes: readonly unknown[] } | null {
    try {
        const raw: unknown = JSON.parse(readFileSync(filePath, 'utf8'));
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
        const document = raw as { schema?: unknown; capturedAtMs?: unknown; panes?: unknown };
        // Absent schema is a pre-schema pin, which the pane fields can still answer.
        if (document.schema !== undefined && document.schema !== PIN_SCHEMA) return null;
        if (!Array.isArray(document.panes)) return null;
        return { capturedAtMs: document.capturedAtMs, panes: document.panes };
    } catch {
        return null;
    }
}

function sortKeyOf(document: { capturedAtMs?: unknown }, file: string): number {
    if (typeof document.capturedAtMs === 'number' && Number.isFinite(document.capturedAtMs)) {
        return document.capturedAtMs;
    }
    // A pin whose body lost or never had the timestamp still sorts by the
    // instant baked into its name, so the newest file stays the newest.
    const match = PIN_NAME.exec(file);
    if (!match) return 0;
    return Date.UTC(
        Number(match[1]), Number(match[2]) - 1, Number(match[3]),
        Number(match[4]), Number(match[5]), Number(match[6]), Number(match[7]),
    );
}

function slugOf(pane: unknown): string | null {
    if (!pane || typeof pane !== 'object' || Array.isArray(pane)) return null;
    const slug = (pane as { attachSlug?: unknown }).attachSlug;
    return typeof slug === 'string' ? slug.trim() || null : null;
}

function identityOf(pane: unknown): PreLossPaneIdentity | null {
    const row = pane as { agentRole?: unknown; agentIssue?: unknown };
    const identity: { role?: string; issue?: string } = {};
    const role = cleanField(row.agentRole);
    if (role && isValidRoleName(role)) identity.role = role;
    const issue = cleanField(row.agentIssue);
    if (issue && PIN_ISSUE_REF.test(issue)) identity.issue = issue;
    return identity.role || identity.issue ? identity : null;
}

function cleanField(value: unknown): string | null {
    return typeof value === 'string' ? value.trim() || null : null;
}
