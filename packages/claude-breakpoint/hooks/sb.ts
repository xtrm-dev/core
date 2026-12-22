import type { EngineInterface } from 'claude-code'

// Substrate runs on a server (`sb remote`): every sb call is forwarded there
// and answered from the live store, never from a local state.db. sb resolves
// the server checkout from the folder it runs in, so it runs in a checkout the
// server knows: the session's folder when it is one, else a known checkout.
// A mapped root is a path on the server and may not exist on this machine;
// sb is then never started there (a missing cwd spawns as ENOENT on `sb`).
// Writes name their project with `--project`, which sb accepts from any
// local folder, so a missing mapped root costs nothing but the folder.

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
  // The session values an env override must carry (see the header note).
  // The names are read literally: the host lists a module's env reads at load.
  const carried = async (): Promise<Record<string, string>> => {
    const base: Record<string, string> = {}
    for (const [name, value] of [
      ['PATH', await $.env.get('PATH')],
      ['HOME', await $.env.get('HOME')],
      ['SUBSTRATE_HOLDER', await $.env.get('SUBSTRATE_HOLDER')],
      ['SSH_AUTH_SOCK', await $.env.get('SSH_AUTH_SOCK')],
    ] as const) {
      if (value !== undefined) base[name] = value
    }

    return base
  }
  let merged: Record<string, string> | undefined
  if (env) {
    merged = { ...(await carried()), ...env }
  } else if (cwd) {
    // An inherited SUBSTRATE_PROJECT that contradicts the mapped checkout in
    // cwd makes sb refuse every call (CORE-2903). That now happens when the
    // session's own checkout is missing locally and sbPlace fell back to
    // another project's checkout that exists. Name the folder's project
    // instead: reads resolve their project from the ref, writes pass
    // `--project` explicitly.
    const home = (await $.env.get('HOME')) ?? ''
    const roots = home ? await mappedRoots($, home) : null
    const at = roots?.find(r => cwd === r.root || cwd.startsWith(`${r.root}/`))
    const sessionProject = at ? await $.env.get('SUBSTRATE_PROJECT') : undefined
    if (at?.projectId && sessionProject !== undefined && sessionProject !== at.projectId) {
      merged = { ...(await carried()), SUBSTRATE_PROJECT: at.projectId }
    }
  }
  const run = await $.process.run(['sb', ...args, '--json'], {
    timeoutMs: 30_000,
    ...(cwd ? { cwd } : {}),
    ...(merged ? { env: merged } : {}),
  }).catch((error: unknown) => {
    // A spawn failure (ENOENT for a missing cwd) reads as if `sb` itself were
    // missing. Name the folder sb was asked to run in.
    throw new Error(
      `sb could not start${cwd ? ` in folder ${cwd}` : ''}: ${error instanceof Error ? error.message : String(error)}`,
    )
  })
  let parsed: SbEnvelope<T> | null = null
  try {
    parsed = JSON.parse(run.stdout) as SbEnvelope<T>
  } catch {
    parsed = null
  }
  if (!parsed) {
    const text = (run.stderr || run.stdout).trim().slice(0, 300)
    throw new Error(text || `sb exited ${run.exitCode}${cwd ? ` in folder ${cwd}` : ''}`)
  }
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

// Only mapped roots that exist on this machine may be used (see the header).
// An existence answer that cannot be read keeps the root, preserving the
// pre-filter behaviour rather than discarding every checkout on a host quirk.
async function localRoots($: EngineInterface, roots: Root[]): Promise<Root[]> {
  const kept: Root[] = []
  for (const r of roots) {
    let exists = true
    try {
      exists = Boolean(await $.fs.exists(r.root))
    } catch {
      exists = true
    }
    if (exists) kept.push(r)
  }

  return kept
}

// The folder sb runs in: `override` when set; the session's folder when it lies
// in a mapped checkout that exists locally; else the existing checkout of
// `preferProject` (the session's SUBSTRATE_PROJECT when set, so an inherited
// SUBSTRATE_PROJECT never contradicts the folder: CORE-2903), else the first
// existing mapped one, else the session's folder (writes still reach sb
// through `--project`; reads say so themselves when no checkout resolves).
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
  const local = await localRoots($, roots)
  if (sessionCwd && local.some(r => sessionCwd === r.root || sessionCwd.startsWith(`${r.root}/`))) return sessionCwd
  const prefer = preferProject || (await $.env.get('SUBSTRATE_PROJECT')) || 'prj_core'

  return (local.find(r => r.projectId === prefer) ?? local[0])?.root ?? sessionCwd
}

// The mapped checkout of one project, so a write to that project's issue runs
// where sb resolves that project, whatever folder the session is in (CORE-2903).
// Undefined when sb runs locally, no checkout maps the project, or the mapped
// root does not exist on this machine; the caller then falls back and names
// the project with `--project` instead (CORE-3009).
export async function sbPlaceOf($: EngineInterface, projectId: string): Promise<string | undefined> {
  const home = (await $.env.get('HOME')) ?? ''
  const roots = await mappedRoots($, home)
  if (!roots) return undefined
  const local = await localRoots($, roots)

  return local.find(r => r.projectId === projectId)?.root
}
