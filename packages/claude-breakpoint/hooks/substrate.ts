import type { EngineInterface } from 'claude-code'

import type { Candidate, Claim, IssueView, JournalRow, PrRow } from '../types'
import { sbJson } from './sb'

// Refs go into argv; anything outside this set is refused.
// A leading letter or digit: a ref never reads as an option.
const SAFE_REF = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/

export const isSafeRef = (ref: string): boolean => SAFE_REF.test(ref)

const toMs = (v: unknown): number | null => {
  if (typeof v === 'number') return v
  if (typeof v === 'string' && v) {
    const n = Number(v)
    if (Number.isFinite(n)) return n
    const t = Date.parse(v)

    return Number.isNaN(t) ? null : t
  }

  return null
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '')

// `sb issue show --json` cuts long summaries with "… (+N chars, …)".
const summaryOf = (v: unknown): string =>
  str(v)
    .replace(/…\s*\(\+\d+ chars[^)]*\)\s*$/, '…')
    .replace(/\s+/g, ' ')
    .trim()

type ShowData = {
  id: string
  humanRef?: string
  locator?: string
  title?: string
  lifecycleState?: string
  priority?: number | null
  contract?: { success?: unknown }
  claim?: { holder?: string; expiresAt?: unknown; releasedAt?: unknown } | null
  operationalContext?: { recent?: { sequence?: number; kind?: string; createdAt?: unknown; summary?: unknown }[] }
  pullRequests?: Record<string, unknown>[]
}

const prefixOf = (ref: string): string => ref.replace(/-[\d.]+$/, '').toUpperCase()

let projects: Map<string, string> | null = null

// Project id by ref prefix, read once: a write names its project explicitly so
// sb accepts a ref from a project other than the checkout's.
export async function projectIdOf($: EngineInterface, place: string | undefined, ref: string): Promise<string | undefined> {
  if (!projects) {
    // A failed read is not cached: the next call asks again.
    const list = await sbJson<{ id: string; prefix: string }[]>($, ['project', 'list'], place).catch(() => null)
    if (!list) return undefined
    projects = new Map(list.map(p => [p.prefix.toUpperCase(), p.id]))
  }

  return projects.get(prefixOf(ref))
}

export async function readIssue(
  $: EngineInterface,
  place: string | undefined,
  ref: string,
  now: number,
): Promise<IssueView | null> {
  if (!isSafeRef(ref)) return null
  let d: ShowData
  try {
    d = await sbJson<ShowData>($, ['issue', 'show', ref], place)
  } catch (error) {
    if (error instanceof Error && /not.found|no such|unknown/i.test(error.message)) return null
    throw error
  }
  const c = d.claim
  const expiresAt = toMs(c?.expiresAt)
  const claim: Claim | null =
    c && c.holder && !c.releasedAt && (expiresAt === null || expiresAt > now)
      ? { holder: c.holder, expiresAt }
      : null
  const humanRef = d.humanRef ?? d.locator ?? ref

  return {
    id: d.id,
    projectId: (await projectIdOf($, place, humanRef)) ?? '',
    ref: humanRef,
    title: str(d.title),
    state: str(d.lifecycleState) || 'open',
    priority: typeof d.priority === 'number' ? d.priority : null,
    success: str(d.contract?.success),
    claim,
    journal: (d.operationalContext?.recent ?? [])
      .map(
        (j): JournalRow => ({
          seq: typeof j.sequence === 'number' ? j.sequence : 0,
          kind: str(j.kind),
          at: toMs(j.createdAt) ?? 0,
          summary: summaryOf(j.summary),
        }),
      )
      .sort((a, b) => b.seq - a.seq)
      .slice(0, 20),
    prs: (d.pullRequests ?? [])
      .map(
        (p): PrRow => ({
          number: Number(p.number ?? 0),
          repository: str(p.repository),
          url: str(p.url),
          state: str(p.state) || null,
          mergedAt: toMs(p.mergedAt ?? p.merged_at),
        }),
      )
      .filter(p => p.number > 0),
    readAt: now,
  }
}

type QueryRow = {
  humanRef?: string
  locator?: string
  title?: string
  lifecycleState?: string
  claimState?: string
  lastActivityAt?: number
}

// Issues worth following when the session is bound to none: in the project of
// the folder sb runs in, claimed ones first, then the most recently active.
export async function candidateIssues(
  $: EngineInterface,
  place: string | undefined,
  projectId: string,
): Promise<Candidate[]> {
  const page = await sbJson<{ rows: QueryRow[] }>(
    $,
    ['issue', 'query', '--project', projectId, '--lifecycle', 'open', '--limit', '60'],
    place,
  )

  return page.rows
    .map(r => ({
      ref: r.humanRef ?? r.locator ?? '',
      title: str(r.title),
      state: str(r.lifecycleState),
      claimedBy: r.claimState && r.claimState !== 'none' ? r.claimState : null,
      at: r.lastActivityAt ?? 0,
    }))
    .filter(r => r.ref)
    .sort((a, b) => Number(b.claimedBy !== null) - Number(a.claimedBy !== null) || b.at - a.at)
    .slice(0, 8)
    .map(({ at: _at, ...c }) => c)
}

export type AppendResult = { ok: true; seq: number | null } | { ok: false; error: string }

export async function appendHandoff(
  $: EngineInterface,
  ref: string,
  semantic: Record<string, unknown>,
  place: string | undefined,
  projectId: string | undefined,
): Promise<AppendResult> {
  if (!isSafeRef(ref)) return { ok: false, error: `unsafe issue ref ${ref}` }
  try {
    // `--project` names the issue's project from any local folder, so the
    // write lands even when that project's mapped checkout does not exist on
    // this machine (CORE-3009); the env value agrees with the flag.
    const data = await sbJson<{ sequence?: number; seq?: number }>(
      $,
      [
        'journal', 'append', ref, '--kind', 'handoff', '--semantic', JSON.stringify(semantic),
        ...(projectId ? ['--project', projectId] : []),
      ],
      place,
      projectId ? { SUBSTRATE_PROJECT: projectId } : undefined,
    )
    const seq = data?.sequence ?? data?.seq

    return { ok: true, seq: typeof seq === 'number' ? seq : null }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

// The open issue whose live claim this holder has, if any. sb has no query by
// holder, so read the claimed rows of the board and match the holder on each.
export async function claimedBy(
  $: EngineInterface,
  place: string | undefined,
  projectId: string,
  holder: string,
  now: number,
): Promise<string | null> {
  const claimed: QueryRow[] = []
  let cursor: string | undefined
  for (let page = 0; page < 3; page++) {
    const args = ['issue', 'query', '--project', projectId, '--lifecycle', 'open', '--limit', '200']
    const got = await sbJson<{ rows: QueryRow[]; nextCursor?: string | null; hasMore?: boolean }>(
      $,
      cursor ? [...args, '--cursor', cursor] : args,
      place,
    )
    claimed.push(...got.rows.filter(r => r.claimState && r.claimState !== 'none'))
    if (!got.hasMore || !got.nextCursor) break
    cursor = got.nextCursor
  }
  // Most recently active first, stopping at the first match.
  claimed.sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0))
  for (const row of claimed.slice(0, 40)) {
    const ref = row.humanRef ?? row.locator ?? ''
    if (!isSafeRef(ref)) continue
    const d = await sbJson<ShowData>($, ['issue', 'show', ref], place).catch(() => null)
    const c = d?.claim
    const expiresAt = toMs(c?.expiresAt)
    if (c?.holder === holder && !c.releasedAt && (expiresAt === null || expiresAt > now)) return ref
  }

  return null
}
