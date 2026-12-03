export const DEFAULTS = {
    floorPercent: 40,
    coldFloorPercent: 25,
    ceilingPercent: 75,
    cooldownMinutes: 60,
    cooldownTurns: 15,
    cacheTtlMinutes: 60,
    ceilingFallback: true,
    pollSeconds: 120,
    substrateCwd: '',
};
export function settingsFrom(options) {
    const o = (options ?? {});
    const num = (k, min, max) => {
        const v = o[k];
        const d = DEFAULTS[k];
        return typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : d;
    };
    return {
        floorPercent: num('floorPercent', 0, 100),
        coldFloorPercent: num('coldFloorPercent', 0, 100),
        ceilingPercent: num('ceilingPercent', 1, 100),
        cooldownMinutes: num('cooldownMinutes', 0, 24 * 60),
        cooldownTurns: num('cooldownTurns', 0, 1000),
        cacheTtlMinutes: num('cacheTtlMinutes', 1, 24 * 60),
        ceilingFallback: typeof o.ceilingFallback === 'boolean' ? o.ceilingFallback : DEFAULTS.ceilingFallback,
        pollSeconds: num('pollSeconds', 15, 3600),
        substrateCwd: typeof o.substrateCwd === 'string' ? o.substrateCwd : '',
    };
}
// A score of 2 makes a break: one strong signal, or two milestones.
export const WEIGHTS = {
    result: 2,
    handoff: 2,
    'pr-merged': 2,
    'issue-closed': 2,
    'claim-released': 2,
    milestone: 1,
};
export const BREAK_SCORE = 2;
export const scoreOf = (breaks, since) => breaks.filter(b => since === null || b.at > since).reduce((n, b) => n + b.weight, 0);
export function evaluate(p, breaks, s, now, sessionStartedAt) {
    const score = scoreOf(breaks, p.lastCompactAt);
    const isCold = p.lastActivityAt !== null && now - p.lastActivityAt > s.cacheTtlMinutes * 60000;
    const floor = isCold ? s.coldFloorPercent : s.floorPercent;
    const since = p.lastCompactAt ?? sessionStartedAt;
    const cooldownLeftMs = Math.max(0, s.cooldownMinutes * 60000 - (now - since));
    const turnsLeft = Math.max(0, s.cooldownTurns - p.turnsSince);
    const pct = p.percent ?? 0;
    const holdLeftMs = p.holdUntil != null ? Math.max(0, p.holdUntil - now) : 0;
    const base = { score, floor, isCold, cooldownLeftMs, turnsLeft, holdLeftMs };
    // A hold (a production window) outranks everything, the ceiling included.
    if (holdLeftMs > 0)
        return { ...base, state: 'held' };
    if (pct >= s.ceilingPercent)
        return { ...base, state: 'ceiling' };
    if (score < BREAK_SCORE)
        return { ...base, state: 'no-break' };
    if (pct < floor)
        return { ...base, state: 'below-floor' };
    if (cooldownLeftMs > 0 || turnsLeft > 0)
        return { ...base, state: 'cooldown' };
    return { ...base, state: 'ready' };
}
// `/breakpoint hold` takes `HH:MMZ` (the next such UTC time) or a number of
// minutes. Returns epoch ms, or null when the argument is neither.
export function parseHold(arg, now) {
    const a = arg.trim();
    const clock = a.match(/^([01]?\d|2[0-3]):([0-5]\d)\s*Z$/i);
    if (clock) {
        const d = new Date(now);
        let t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), Number(clock[1]), Number(clock[2]));
        if (t <= now)
            t += 24 * 60 * 60000;
        return t;
    }
    const mins = a.match(/^(\d{1,4})\s*(m|min|minutes?)?$/i);
    if (mins && Number(mins[1]) > 0)
        return now + Number(mins[1]) * 60000;
    return null;
}
export const hhmmZ = (t) => new Date(t).toISOString().slice(11, 16) + 'Z';
export const ago = (ms) => {
    const m = Math.max(0, Math.round(ms / 60000));
    if (m < 1)
        return 'just now';
    if (m < 60)
        return `${m}m ago`;
    const h = Math.floor(m / 60);
    if (h < 48)
        return `${h}h ${String(m % 60).padStart(2, '0')}m ago`;
    return `${Math.floor(h / 24)}d ago`;
};
export const span = (ms) => {
    const m = Math.max(0, Math.round(ms / 60000));
    if (m < 60)
        return `${m}m`;
    const h = Math.floor(m / 60);
    if (h < 48)
        return `${h}h ${String(m % 60).padStart(2, '0')}m`;
    return `${Math.floor(h / 24)}d`;
};
export const kTokens = (n) => n === null ? '?' : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);
