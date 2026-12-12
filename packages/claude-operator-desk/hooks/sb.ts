import type { EngineInterface } from 'claude-code'

// Substrate runs on a server (`sb remote`): every sb call is forwarded there
// and answered from the live store, never from a local state.db. sb resolves
// the server checkout from the folder it runs in, so it runs in a checkout the
// server knows: the session's folder when it is one, else a known checkout.

type SbEnvelope<T> = { ok: boolean; data?: T; error?: string }

export async function sbJson<T>(
  $: EngineInterface,
  args: readonly string[],
  cwd: string | undefined,
  env?: Readonly<Record<string, string>>,
): Promise<T> {
  const run = await $.process.run(['sb', ...args, '--json'], {
    timeoutMs: 30_000,
    ...(cwd ? { cwd } : {}),
    ...(env ? { env } : {}),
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

// The folder sb runs in: `override` when set; the session's folder when it lies
// in a checkout the server maps; else the checkout of `preferProject`, else the
// first mapped one.
export async function sbPlace(
  $: EngineInterface,
  sessionCwd: string | undefined,
  override: string,
  preferProject?: string,
): Promise<string | undefined> {
  const home = (await $.env.get('HOME')) ?? ''
  if (override) return override.replace(/^~(?=\/)/, home)
  let roots: { root: string; projectId: string }[] = []
  try {
    const cfg = JSON.parse(await $.fs.read(`${home}/.xtrm/config/substrate.json`)) as RemoteConfig
    roots = Object.values(cfg.checkouts ?? {})
      .filter(c => typeof c.root === 'string')
      .map(c => ({ root: String(c.root), projectId: String(c.projectId ?? '') }))
  } catch {
    // No remote config: sb runs locally and any folder will do.
    return sessionCwd
  }
  if (sessionCwd && roots.some(r => sessionCwd === r.root || sessionCwd.startsWith(`${r.root}/`))) return sessionCwd

  // The session's SUBSTRATE_PROJECT first, so an inherited project never
  // contradicts the folder sb runs in (CORE-2903).
  const prefer = preferProject || (await $.env.get('SUBSTRATE_PROJECT')) || 'prj_core'

  return (roots.find(r => r.projectId === prefer) ?? roots[0])?.root ?? sessionCwd
}
