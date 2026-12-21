import type { EngineInterface } from 'claude-code'

// Substrate runs on a server (`sb remote`): every sb call is forwarded there
// and answered from the live store, never from a local state.db. sb resolves
// the server checkout from the folder it runs in, so it runs in a checkout the
// server knows: the session's folder when it is one, else a known checkout.

type SbEnvelope<T> = { ok: boolean; data?: T; error?: string }

// $.process.run env replaces the whole environment, so an override must
// carry the session values sb cannot run without: PATH finds the bare `sb`
// (and sb's own subprocesses), HOME finds its config, SUBSTRATE_HOLDER
// names the journal participant. The caller's override wins over all three.
// The names are read literally: the host lists a module's env reads at load.

export async function sbJson<T>(
  $: EngineInterface,
  args: readonly string[],
  cwd: string | undefined,
  env?: Readonly<Record<string, string>>,
): Promise<T> {
  let merged: Record<string, string> | undefined
  if (env) {
    merged = { ...env }
    for (const [name, value] of [
      ['PATH', await $.env.get('PATH')],
      ['HOME', await $.env.get('HOME')],
      ['SUBSTRATE_HOLDER', await $.env.get('SUBSTRATE_HOLDER')],
    ] as const) {
      if (value !== undefined && !(name in merged)) merged[name] = value
    }
  }
  const run = await $.process.run(['sb', ...args, '--json'], {
    timeoutMs: 30_000,
    ...(cwd ? { cwd } : {}),
    ...(merged ? { env: merged } : {}),
  })
  let parsed: SbEnvelope<T> | null = null
  try {
    parsed = JSON.parse(run.stdout) as SbEnvelope<T>
  } catch {
    parsed = null
  }
  if (!parsed) throw new Error((run.stderr || run.stdout).trim().slice(0, 300) || `sb exited ${run.exitCode}`)
  if (!parsed.ok) throw new Error(String(parsed.error ?? 'sb refused').slice(0, 300))

  return parsed.data as T
}

type RemoteConfig = { checkouts?: Record<string, { root?: string; projectId?: string }> }

type Root = { root: string; projectId: string }

// The checkouts the sb server maps, or null when sb runs locally (no remote config).
async function mappedRoots($: EngineInterface, home: string): Promise<Root[] | null> {
  try {
    const cfg = JSON.parse(await $.fs.read(`${home}/.xtrm/config/substrate.json`)) as RemoteConfig

    return Object.values(cfg.checkouts ?? {})
      .filter(c => typeof c.root === 'string')
      .map(c => ({ root: String(c.root), projectId: String(c.projectId ?? '') }))
  } catch {
    return null
  }
}

// The folder sb runs in: `override` when set; the session's folder when it lies
// in a checkout the server maps; else the checkout of `preferProject` (the
// session's SUBSTRATE_PROJECT when set, so an inherited SUBSTRATE_PROJECT never
// contradicts the folder: CORE-2903), else the first mapped one.
export async function sbPlace(
  $: EngineInterface,
  sessionCwd: string | undefined,
  override: string,
  preferProject?: string,
): Promise<string | undefined> {
  const home = (await $.env.get('HOME')) ?? ''
  if (override) return override.replace(/^~(?=\/)/, home)
  const roots = await mappedRoots($, home)
  // No remote config: sb runs locally and any folder will do.
  if (!roots) return sessionCwd
  if (sessionCwd && roots.some(r => sessionCwd === r.root || sessionCwd.startsWith(`${r.root}/`))) return sessionCwd
  const prefer = preferProject || (await $.env.get('SUBSTRATE_PROJECT')) || 'prj_core'

  return (roots.find(r => r.projectId === prefer) ?? roots[0])?.root ?? sessionCwd
}

// The mapped checkout of one project, so a write to that project's issue runs
// where sb resolves that project, whatever folder the session is in (CORE-2903).
// Undefined when sb runs locally or no checkout maps the project.
export async function sbPlaceOf($: EngineInterface, projectId: string): Promise<string | undefined> {
  const home = (await $.env.get('HOME')) ?? ''
  const roots = await mappedRoots($, home)

  return roots?.find(r => r.projectId === projectId)?.root
}
