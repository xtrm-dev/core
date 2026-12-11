import { expect, test } from 'claude-code/testing'

import { claimIn, commandWords, mergeIn, splitCommands } from './shell'

const claim = (line: string) => claimIn(splitCommands(line))
const merge = (line: string) => mergeIn(splitCommands(line))

// The command shape CORE-2898 was observed with: a worker dispatch prompt that
// carries the claim text as an argument to another program.
const DISPATCH =
  "xt claude --role w6542 --prompt 'Work as w6542 on MMD-6542: run sb issue claim MMD-6542 --holder w6542, then read the contract.'"

test('CORE-2898: a claim named inside a quoted argument is not a command of its own', () => {
  expect(claim(DISPATCH)).toBeNull()
  expect(claim('echo "sb issue claim CORE-1 --holder me"')).toBeNull()
  expect(claim("sh -c 'sb issue claim CORE-1'")).toBeNull()
  expect(claim('gh pr comment 12 --body "sb issue claim CORE-1"')).toBeNull()
})

test('CORE-2898: a claim named inside a heredoc is not a command of its own', () => {
  const heredoc = ["cat > /tmp/note <<'EOF'", 'sb issue claim MMD-6542 --holder w6542', 'EOF', 'echo written'].join('\n')
  expect(claim(heredoc)).toBeNull()
  // A real claim on the same line as a heredoc still counts.
  const mixed = ['cat <<-EOF > /tmp/note', '\tsb issue claim MMD-1', '\tEOF', 'sb issue claim CORE-9 --holder h'].join('\n')
  expect(claim(mixed)).toEqual({ ref: 'CORE-9', holder: 'h' })
})

test('CORE-2898: a real claim still reads as one, behind an assignment or a separator', () => {
  expect(claim('_ZO_DOCTOR=0 sb issue claim CORE-9 --holder w2w9')).toEqual({ ref: 'CORE-9', holder: 'w2w9' })
  expect(claim('cd /tmp && sb issue claim CORE-9')).toEqual({ ref: 'CORE-9', holder: null })
  expect(claim('sb issue claim CORE-9; echo done')).toEqual({ ref: 'CORE-9', holder: null })
  expect(claim('sb issue claim --holder h CORE-9')).toBeNull()
  expect(claim('sb issue claim')).toBeNull()
})

test('CORE-2898: the words keep quotes and escapes apart', () => {
  expect(commandWords(['A=1', 'B=x y', 'command', 'sb', 'issue'])).toEqual(['sb', 'issue'])
  expect(splitCommands(`a "b c" 'd e' f`)).toEqual([['a', 'b c', 'd e', 'f']])
  expect(splitCommands(`a b\\ c "d\\"e"`)).toEqual([['a', 'b c', 'd"e']])
  expect(splitCommands(`a && b | c; d & (e)`)).toEqual([['a'], ['b'], ['c'], ['d'], ['e']])
  expect(splitCommands(`a # sb issue claim CORE-1`)).toEqual([['a']])
})

test('CORE-2898: a merge named inside a quoted argument is not a command of its own', () => {
  expect(merge(DISPATCH)).toBeNull()
  expect(merge("xt claude --prompt 'then run gh pr merge 4321 --squash'")).toBeNull()
  expect(merge('gh pr merge 4321 --squash')).toEqual({ number: '4321' })
  expect(merge('gh pr merge https://github.com/acme/app/pull/99')).toEqual({ number: '99' })
  expect(merge('gh pr merge --squash')).toEqual({ number: null })
})
