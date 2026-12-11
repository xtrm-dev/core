// Ported from the project-management pack's hooks/operator-questions.py and
// hooks/promise-check.py: the same patterns, ids and keys, so a qid here is the
// qid pm_question.py files.

// Python's \b and \w are Unicode-aware; JavaScript's are ASCII. Sources here
// spell them {B} (a word boundary), {W} (a word character) and {w} (the same,
// inside a character class).
const WORD = '\\p{L}\\p{N}_'
const B = `(?:(?<=[${WORD}])(?![${WORD}])|(?<![${WORD}])(?=[${WORD}]))`
const U = (src: string, flags = ''): RegExp =>
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- `src` is always a pattern literal from this file; the tokens expand to constant classes.
  new RegExp(src.replaceAll('{B}', B).replaceAll('{W}', `[${WORD}]`).replaceAll('{w}', WORD), `${flags}u`)

const Q_CAP = 300
const P_CAP = 200
const MAX_REPORTED = 3

const ADDRESS_RE = U(
  '{B}(operator|' +
    'do you (?:want|prefer|agree|approve)|would you (?:like|prefer|rather)|will you{B}|should (?:we|i){B}|shall (?:we|i){B}|may i{B}|can i{B}|' +
    'want me|would you like|ok to|okay to|go ahead|thoughts|approve|confirm|proceed|prefer|authori[sz]e|' +
    'is (?:that|this|it) (?:ok|okay|fine|good)|ok for you|your (?:call|ok|go|decision|ruling|word)|' +
    'what do you (?:think|prefer|want)|which (?:one|option)|' +
    'vuoi|puoi|preferisci|confermi|approvi|autorizzi|posso|procedo|procediamo|dimmi|scegli|ti va|decidi|' +
    'decidiamo|che ne dici|cosa ne pensi|va bene (?:così|se|per te)|ti va bene|lo faccio|devo|ok per te|tuo ok|tuo via|tua parola|mi dai|dammi){B}',
  'i',
)
const NOT_A_DECISION_RE = U('{B}(anything else|something else|else you need|let me know|altro da|altro che){B}', 'i')
const CHOICE_WORDS_RE = U('\\?|{B}(choose|pick|which|decide|option|scegli|quale|decid{W}+|opzion{W}+|rec{B})', 'i')
const OPTION_RE = /^\s*(?:[-*]\s*)?[(*[]*([A-Ca-c1-3])[)\].:*]+\s+\S/
const FENCE_RE = /```[\s\S]*?```/g
const SENT_RE = /[^.?!\n]*\?/g

const PROMISE_RE = U(
  "{B}(?:I(?:'ll| will| am going to| shall|'m going to)|we(?:'ll| will| shall)){B}|{B}(?:ti|vi)\\s+(?:chiedo|dico|avviso|confermo|scrivo|aggiorno|faccio sapere){B}|{B}ti aggiorno{B}|{B}vi aggiorno{B}",
  'i',
)
const TIME_WORD_RE = U(
  "{B}\\d{1,2}:\\d{2}(?::\\d{2})?\\s*(?:Z|UTC){B}" +
    "|{B}(?:by|at|after|before|entro|dopo|alle|verso)\\s+(?:the\\s+)?\\d{1,2}(?::\\d{2})?{B}" +
    "|{B}after\\s+(?:the\\s+)?[{w}:.'-]+|{B}before\\s+(?:the\\s+)?[{w}:.'-]+" +
    '|{B}when\\s+{W}+|{B}once\\s+{W}+|{B}as soon as{B}' +
    '|{B}tonight{B}|{B}tomorrow{B}|{B}next\\s+{W}+|{B}this\\s+(?:evening|afternoon|morning){B}' +
    "|{B}dopo\\s+(?:le?\\s+)?[{w}:.'-]+|{B}quando\\s+{W}+",
  'i',
)
const CLOCK_RE = U('{B}\\d{1,2}:\\d{2}(?::\\d{2})?\\s*(?:Z|UTC){B}', 'i')
const SENT_SPLIT_RE = /(?<=[.!?;])\s+|\n+/

const squash = (s: string): string => s.replace(/\s+/g, ' ').trim()

// Python: re.sub(r"[^\w]+", " ", text.lower()).strip(), then sha1[:8].
async function hashId(prefix: string, text: string): Promise<string> {
  const norm = String(text)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_]+/gu, ' ')
    .trim()
  const digest = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(norm))
  const hex = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')

  return `${prefix}${hex.slice(0, 8)}`
}

export const questionId = (text: string): Promise<string> => hashId('q-', text)
export const promiseId = (text: string): Promise<string> => hashId('p-', text)

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export async function detectQuestions(
  text: string,
  operatorNames: readonly string[] = [],
): Promise<{ qid: string; q: string }[]> {
  const names = operatorNames.filter(n => n.length > 2)
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- every name passes through escapeRe, so it matches as plain text.
  const nameRe = names.length ? new RegExp(`\\b(${names.map(escapeRe).join('|')})\\b`, 'i') : null
  const body = String(text ?? '').replace(FENCE_RE, ' ')
  const lines = body
    .split('\n')
    .filter(ln => !ln.trimStart().startsWith('>'))
    .slice(-80)
  const found: string[] = []
  const leads: string[] = []
  let i = 0
  while (i < lines.length) {
    const m = OPTION_RE.test(lines[i] ?? '')
    let j = i
    while (m && j < lines.length && OPTION_RE.test(lines[j] ?? '')) j += 1
    if (m && j - i >= 2) {
      const before = lines.slice(Math.max(0, i - 3), i)
      const around = [...before, ...lines.slice(j, j + 2)]
      const lead = [...before].reverse().find(ln => ln.trim()) ?? ''
      if (around.some(ln => CHOICE_WORDS_RE.test(ln))) {
        const opts = lines.slice(i, j).map(squash).join(' | ')
        leads.push(lead)
        found.push(squash(`${lead.replace(/^[*# ]+|[*# ]+$/g, '')} ${opts}`).slice(0, Q_CAP))
      }
      i = j
    } else {
      i += 1
    }
  }
  for (const ln of lines) {
    if (OPTION_RE.test(ln)) continue
    for (const sent of ln.match(SENT_RE) ?? []) {
      const s = squash(sent.replace(/^[\s>*#\-\d.)]+/, ''))
      if (
        s.length > 8 &&
        (ADDRESS_RE.test(s) || (nameRe?.test(s) ?? false)) &&
        !NOT_A_DECISION_RE.test(s) &&
        !leads.some(ld => ld.includes(s))
      ) {
        found.push(s.slice(0, Q_CAP))
      }
    }
  }
  const out: { qid: string; q: string }[] = []
  const seen = new Set<string>()
  for (const q of found) {
    const qid = await questionId(q)
    if (!seen.has(qid)) {
      seen.add(qid)
      out.push({ qid, q })
    }
  }

  return out.slice(0, MAX_REPORTED)
}

export function promiseKey(sentence: string, m: RegExpExecArray): string {
  const clock = CLOCK_RE.exec(sentence)
  if (clock) return clock[0].trim()
  const tail = (sentence.slice(m.index + m[0].length).match(U("[{w}:.'\\u2019-]+", 'g')) ?? []).slice(0, 4)

  return [m[0].trim(), ...tail]
    .join(' ')
    .trim()
    .replace(/[.,;:)'"]+$/, '')
}

export async function extractPromises(text: string): Promise<{ qid: string; text: string; key: string }[]> {
  const out: { qid: string; text: string; key: string }[] = []
  for (const chunk of String(text ?? '').replace(FENCE_RE, ' ').split(SENT_SPLIT_RE)) {
    const s = squash(chunk ?? '').replace(/^[ >*#\-\t]+|[ >*#\-\t]+$/g, '')
    if (s.length < 12 || !PROMISE_RE.test(s)) continue
    const m = TIME_WORD_RE.exec(s)
    if (!m) continue
    out.push({ qid: await promiseId(s), text: s.slice(0, P_CAP), key: promiseKey(s, m) })
  }

  return out
}

// Due time of a promise whose key names a clock time: the next such UTC time
// after it was made. Null for an event-bound promise.
export function dueAt(key: string, madeAt: number): number | null {
  const m = /^(\d{1,2}):(\d{2})/.exec(key)
  if (!m || !CLOCK_RE.test(key)) return null
  const d = new Date(madeAt)
  const due = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), Number(m[1]), Number(m[2]))

  return due >= madeAt ? due : due + 86_400_000
}

// Prompts that arrive as the person's but are injected (tmux send-keys, cron,
// stop-hook feedback, goal check-ins).
const INJECTED_PREFIXES = [
  '<cross-session-message', '<task-notification', '<system-reminder', '<channel', '<local-command',
  '<user-prompt-submit-hook', '[cross-session delivery notice]', '[system notification',
  '[cron', '<<autonomous-loop', '[operator-desk]', 'stop hook feedback', '[stop hook', 'stop hook:',
]
const INJECTED_RES = [
  /^\[?goal[\s-]*(check-?in|condition|not (yet )?met|reminder)/i,
  /^\/goal\b/i,
  /^(scheduled|cron)[\s-]*(task|prompt|trigger)\b/i,
]

export function isInjectedText(text: string): boolean {
  const t = String(text ?? '').trimStart()
  if (!t) return true
  const low = t.toLowerCase()

  return INJECTED_PREFIXES.some(p => low.startsWith(p)) || INJECTED_RES.some(r => r.test(t))
}

// The agent's answer to a promise reminder: kept, dropped, or neither.
const KEPT_RE = U("{B}(?:is|was|been|already)\\s+(?:kept|done|delivered|reported|fulfilled){B}|{B}(?:it'?s|that'?s)\\s+kept{B}|{B}promise\\s+(?:is\\s+)?kept{B}|{B}kept{B}", 'i')
const DROPPED_RE = U('{B}(?:dropped|no longer (?:needed|applies|relevant)|cancel+ed|withdrawn){B}', 'i')

export function promiseVerdict(answer: string): 'kept' | 'dropped' | null {
  const text = String(answer ?? '')
  if (DROPPED_RE.test(text)) return 'dropped'
  if (KEPT_RE.test(text)) return 'kept'

  return null
}

export const shellQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`
