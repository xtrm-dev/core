export async function sbJson($, args, cwd, env) {
    const run = await $.process.run(['sb', ...args, '--json'], {
        timeoutMs: 30000,
        ...(cwd ? { cwd } : {}),
        ...(env ? { env } : {}),
    });
    let parsed = null;
    try {
        parsed = JSON.parse(run.stdout);
    }
    catch {
        parsed = null;
    }
    if (!parsed)
        throw new Error((run.stderr || run.stdout).trim().slice(0, 300) || `sb exited ${run.exitCode}`);
    if (!parsed.ok)
        throw new Error(String(parsed.error ?? 'sb refused').slice(0, 300));
    return parsed.data;
}
// The folder sb runs in: `override` when set; the session's folder when it lies
// in a checkout the server maps; else the checkout of `preferProject`, else the
// first mapped one.
export async function sbPlace($, sessionCwd, override, preferProject = 'prj_core') {
    const home = (await $.env.get('HOME')) ?? '';
    if (override)
        return override.replace(/^~(?=\/)/, home);
    let roots = [];
    try {
        const cfg = JSON.parse(await $.fs.read(`${home}/.xtrm/config/substrate.json`));
        roots = Object.values(cfg.checkouts ?? {})
            .filter(c => typeof c.root === 'string')
            .map(c => ({ root: String(c.root), projectId: String(c.projectId ?? '') }));
    }
    catch {
        // No remote config: sb runs locally and any folder will do.
        return sessionCwd;
    }
    if (sessionCwd && roots.some(r => sessionCwd === r.root || sessionCwd.startsWith(`${r.root}/`)))
        return sessionCwd;
    return (roots.find(r => r.projectId === preferProject) ?? roots[0])?.root ?? sessionCwd;
}
