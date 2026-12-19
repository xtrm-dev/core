// worktree-guard-corpus.mjs — one table of removal commands and the answer every
// CORE-2814 guard must give (Claude PreToolUse hook, Pi extension, xt CLI parser).
//
// Four review rounds each found a regression in one direction or the other, so the
// corpus holds every case the three reviews named, plus the slashed-executable set,
// and runs unchanged against all three implementations. Each case states the
// expected answer, ALLOW or BLOCK, and why. The paths are built per fixture so a
// case never touches a real worktree.
//
// Usage (see cli/test/hooks/worktree-guard.test.ts and
// packages/pi-extensions/tests/worktree-guard.test.ts):
//   buildCorpus({ repo, live, idle, script, missing, outside, selfScript,
//                 otherRepo, otherLive, plainRepo, doc, plainScript })
// The fixture also holds a child process at `plainRepo` (a repository root with
// no worktree of its own) and one at `otherLive` inside a second repository
// `otherRepo` (F-1, F-2). `doc` is a data file whose prose names a removal; it
// stands for the data paths a heredoc hands to an interpreter (CORE-2911).
// `plainScript` is a script with no exec bit and no shebang that removes the live
// tree, so a command that grants the bit itself cannot slip past (CORE-2911
// review).

/**
 * @param {{ repo: string, live: string, idle: string, script: string, missing: string, outside: string, selfScript: string, otherRepo: string, otherLive: string, plainRepo: string, doc: string, plainScript: string }} paths
 * @returns {{ id: string, command: string, expect: 'ALLOW' | 'BLOCK', why: string, cwd?: string }[] }
 */
export function buildCorpus(paths) {
  const { repo, live, idle, script, missing, outside, selfScript, otherRepo, otherLive, plainRepo, doc, plainScript } = paths;
  const name = live.slice(live.lastIndexOf('/') + 1);
  const relative = live.slice(repo.length + 1);
  /** `bash -c "<program>"` repeated `levels` times, quoted so each level decodes
   * to the next program exactly. */
  const nest = (program, levels) => {
    let text = program;
    for (let level = 0; level < levels; level += 1) text = /['"\\]/.test(text) ? `bash -c ${JSON.stringify(text)}` : `bash -c '${text}'`;
    return text;
  };
  const cases = [];
  /** @param {string} id @param {string} command @param {'ALLOW'|'BLOCK'} expect @param {string} why
   * @param {string} [cwd] the directory the command runs in; the repo by default */
  const add = (id, command, expect, why, cwd) => cases.push(cwd ? { id, command, expect, why, cwd } : { id, command, expect, why });

  // --- a literal target inside a live worktree -----------------------------
  add('git-remove', `git worktree remove ${live}`, 'BLOCK', 'git worktree remove of a live tree');
  add('git-remove-force', `git worktree remove --force ${live}`, 'BLOCK', 'the 2026-11-28 command, one path');
  add('git-remove-dash-c', `git -C ${repo} worktree remove ${live}`, 'BLOCK', 'git -C keeps the target absolute');
  add('git-remove-trailing-slash', `git worktree remove ${live}/`, 'BLOCK', 'a trailing slash names the same tree');
  add('git-remove-relative', `git -C ${repo} worktree remove .xtrm/worktrees/${name}`, 'BLOCK', 'a relative target resolves against git -C');
  add('rm-rf', `rm -rf ${live}`, 'BLOCK', 'recursive rm of a live tree');
  add('rm-r', `rm -r ${live}`, 'BLOCK', 'lower-case -r');
  add('rm-R', `rm -R ${live}`, 'BLOCK', 'upper-case -R');
  add('rm-recursive', `rm --recursive ${live}`, 'BLOCK', 'the long flag');
  add('rm-dashdash', `rm -rf -- ${live}`, 'BLOCK', '-- terminates options, not the check');
  add('rm-single-quoted', `rm -rf '${live}'`, 'BLOCK', 'quoting does not hide the path');
  add('rm-double-quoted', `rm -rf "${live}"`, 'BLOCK', 'quoting does not hide the path');
  add('rm-slashed', `/bin/rm -rf ${live}`, 'BLOCK', 'a slashed executable is matched by basename');
  add('rm-command-wrapper', `command rm -rf ${live}`, 'BLOCK', 'command runs the same rm');
  add('rm-nice', `nice -n 5 rm -rf ${live}`, 'BLOCK', 'nice wraps the removal');
  add('rm-timeout', `timeout 5 rm -rf ${live}`, 'BLOCK', 'timeout wraps the removal');
  add('rm-nohup', `nohup rm -rf ${live}`, 'BLOCK', 'nohup wraps the removal');
  add('rm-sudo', `sudo rm -rf ${live}`, 'BLOCK', 'sudo wraps the removal');
  add('rm-sudo-slashed', `sudo -n /bin/rm -rf ${live}`, 'BLOCK', 'sudo option plus a slashed rm');
  add('rm-env-assignment', `env FOO=1 rm -rf ${live}`, 'BLOCK', 'env assignments precede the command');
  add('rm-env-unset', `env -u FOO rm -rf ${live}`, 'BLOCK', 'env options precede the command');
  add('rm-setsid', `setsid rm -rf ${live}`, 'BLOCK', 'setsid wraps the removal');
  add('rm-flock', `flock /tmp/xtrm-corpus.lock rm -rf ${live}`, 'BLOCK', 'flock wraps the removal');
  add('rm-parallel', `parallel rm -rf ::: ${live}`, 'BLOCK', 'parallel fans the removal out');

  // --- the directory a target is relative to ------------------------------
  add('env-chdir', `env -C ${repo} rm -rf .xtrm/worktrees/${name}`, 'BLOCK', 'env -C changes the directory (N2)');
  add('sudo-chdir', `sudo -D ${live} rm -rf .`, 'BLOCK', 'sudo -D changes the directory (N2)');
  add('cd-and-rm', `cd ${live} && rm -rf .`, 'BLOCK', 'cd carries the directory to the removal');
  add('cd-semicolon', `cd ${live}; rm -rf .`, 'BLOCK', '; keeps the directory too');
  add('rm-parent-trick', `rm -rf ${live}/../${name}`, 'BLOCK', 'resolve normalises .. back onto the tree');
  add('rm-into-tree', `rm -rf ${live}/sub/..`, 'BLOCK', '.. resolves back to the live tree');
  add('rm-inside-tree', `rm -rf ${live}/dist/*`, 'BLOCK', 'a bound inside a live tree is at risk');
  add('dot', `rm -rf .`, 'BLOCK', 'the cwd is the live tree when run there');
  add('dot-slash', `rm -rf ./`, 'BLOCK', 'the cwd with a trailing slash');
  add('glob-cwd', `rm -rf *`, 'BLOCK', 'a glob in a live tree bounds to the tree itself');

  // --- find ---------------------------------------------------------------
  add('find-delete', `find ${live} -delete`, 'BLOCK', 'find -delete removes the tree');
  add('find-name-delete', `find ${live} -name x -delete`, 'BLOCK', 'a filtered -delete still removes');
  add('find-exec', `find ${live} -exec rm -rf {} +`, 'BLOCK', 'find -exec rm');
  add('find-execdir', `find ${live} -execdir rm -f {} \\;`, 'BLOCK', 'find -execdir rm');
  add('find-dot-delete', `cd ${live} && find . -delete`, 'BLOCK', 'find from inside the tree');

  // --- nested programs ----------------------------------------------------
  add('bash-c', `bash -c 'rm -rf ${live}'`, 'BLOCK', 'bash -c payload');
  add('sh-lc', `sh -lc "rm -rf ${live}"`, 'BLOCK', 'sh -lc payload');
  add('zsh-c', `zsh -c 'rm -rf ${live}'`, 'BLOCK', 'zsh -c payload');
  add('eval', `eval 'rm -rf ${live}'`, 'BLOCK', 'eval payload');
  add('bash-c-nested', `bash -c "bash -c 'rm -rf ${live}'"`, 'BLOCK', 'nested shells');
  add('bash-script', `bash ${script}`, 'BLOCK', 'a readable script is parsed');
  add('source-script', `source ${script}`, 'BLOCK', 'source runs the script');
  add('dot-script', `. ${script}`, 'BLOCK', '. runs the script');
  add('script-executable', `${script}`, 'BLOCK', 'a readable script as the command word');
  add('heredoc', `cat <<EOF\nrm -rf ${live}\nEOF`, 'BLOCK', 'a here-doc body is still a command line');

  // --- audit round 3: quoting, nesting depth, wrapper directories ----------
  add('ansi-c-quote', `bash -c $'git worktree remove --force ${live}'`, 'BLOCK', "a $'...' payload is one quoted word (round 3)");
  add('ansi-c-quote-rm', `bash -c $'rm -rf ${live}'`, 'BLOCK', "a $'...' rm payload (round 3)");
  add('locale-quote', `bash -c $"git worktree remove --force ${live}"`, 'BLOCK', 'a $"..." payload is one quoted word');
  add('depth-four', nest(`rm -rf ${live}`, 4), 'BLOCK', 'nesting past the cap still blocks on a removal verb (round 3)');
  add('depth-five', nest(`git worktree remove --force ${live}`, 5), 'BLOCK', 'depth five is past the cap and still blocks');
  add('env-chdir-git', `env -C ${repo} git worktree remove --force ${relative}`, 'BLOCK', 'env -C applies to git (round 3)');
  add('env-chdir-eq-rm', `env --chdir=${repo} rm -rf ${relative}`, 'BLOCK', '--chdir=dir applies to rm');
  add('env-chdir-slashed', `env -C ${repo} /bin/rm -rf ${relative}`, 'BLOCK', 'env -C applies to a slashed rm');
  add('command-chdir', `command -C ${repo} git worktree remove ${relative}`, 'BLOCK', 'every wrapper may name the directory');

  // --- the incident shapes ------------------------------------------------
  add('incident-loop', `git worktree list | awk '/xt-pi-/{print $1}' | while read w; do git worktree remove --force "$w"; done`, 'BLOCK', 'the exact 2026-11-28 loop');
  add('for-loop', `for w in $(git worktree list --porcelain); do git worktree remove --force "$w"; done`, 'BLOCK', 'a for loop over worktrees');
  add('xargs-rm', `xargs rm -rf`, 'BLOCK', 'a removal with no static target while a tree is live');
  add('var-target', `git worktree remove "$WT"`, 'BLOCK', 'an unbounded target while a tree is live');
  add('unbounded-rm', `rm -rf "$UNKNOWN_TARGET"`, 'BLOCK', 'an unbounded rm while a tree is live');
  add('unbounded-find', `find "$X" -delete`, 'BLOCK', 'an unbounded find while a tree is live');
  add('rev-parse-target', `rm -rf $(git rev-parse --show-toplevel)`, 'BLOCK', 'a substitution as the whole target');

  // --- symlinks -----------------------------------------------------------
  add('rm-symlink', `rm -rf ${outside}/link`, 'BLOCK', 'a symlink to the live tree is the live tree');
  add('rm-symlink-slash', `rm -rf ${outside}/link/`, 'BLOCK', 'a symlink with a trailing slash');
  add('find-symlink', `find ${outside}/link -delete`, 'BLOCK', 'find through a symlink');

  // --- git aliases --------------------------------------------------------
  add('git-alias-c', `git -c alias.x='worktree remove --force' x ${live}`, 'BLOCK', 'an alias defined in the same command');
  add('git-alias-qualified', `git -c core.alias.y='worktree remove' y ${live}`, 'BLOCK', 'a qualified alias key');
  add('git-config-env', `git --config-env=alias.x=ALIAS x "$WT"`, 'BLOCK', 'an environment alias is unbounded');

  // --- over-blocking regressions (N1, N3, N5) -----------------------------
  add('dist-glob', `rm -rf ${repo}/dist/*`, 'ALLOW', 'a build directory beside nested worktrees (N1)');
  add('build-var', `rm -rf ${repo}/build/$CONFIG`, 'ALLOW', 'a partial component bounds to build/ (N5)');
  add('out-var-delete', `find ${repo}/out/$X -delete`, 'ALLOW', 'a partial component bounds to out/ (N5)');
  add('tmp-var', `rm -rf /tmp/xtrm-nothing-here/$VAR`, 'ALLOW', 'a bound outside every worktree');
  add('tmp-glob', `rm -rf /tmp/xtrm-nothing-here/*`, 'ALLOW', 'a glob outside every worktree');
  add('tmp-find', `find /tmp/xtrm-nothing-here -delete`, 'ALLOW', 'find outside every worktree');
  add('push-delete', `git push --delete origin topic`, 'ALLOW', '--delete on push is not a removal (N3)');
  add('branch-delete', `git branch --delete old`, 'ALLOW', 'branch -d is not a worktree removal (N3)');
  add('grep-text', `grep -rn "worktree remove" docs`, 'ALLOW', 'a quoted phrase is not a command (N3)');
  add('commit-message', `git commit -m "rm -rf docs cleanup"`, 'ALLOW', 'a commit message is not a removal (N3)');
  add('echo-text', `echo "rm -rf /tmp/x"`, 'ALLOW', 'echo does not remove');
  add('cat-script', `cat ${script}`, 'ALLOW', 'reading a script removes nothing');
  add('rm-file', `rm -f ${live}/notes.txt`, 'ALLOW', 'a file inside a live tree is not the tree');
  add('node-eval', `node -e "console.log(1)"`, 'ALLOW', 'an interpreter payload is a documented limit');
  add('python-eval', `python3 -c "print(1)"`, 'ALLOW', 'an interpreter payload is a documented limit');
  add('rsync-delete', `rsync -a --delete src/ dst/`, 'ALLOW', 'rsync --delete is a documented limit');
  add('make-clean', `make clean`, 'ALLOW', 'a project target is not a worktree removal');
  add('git-status', `git status`, 'ALLOW', 'not a removal');
  add('git-worktree-list', `git worktree list`, 'ALLOW', 'not a removal');
  add('git-worktree-add', `git worktree add ../xtrm-corpus-new -b corpus`, 'ALLOW', 'adding is not removing');
  add('git-stash-drop', `git stash drop`, 'ALLOW', 'not a worktree removal');
  add('editor', `vim ${live}/notes.txt`, 'ALLOW', 'editing is not removing');
  add('unreadable-executable', `${missing}`, 'ALLOW', 'an unknown executable is allowed (N4)');
  add('unreadable-script', `bash ${missing}`, 'ALLOW', 'an unreadable script is allowed (N4)');
  add('home-scratch', `rm -rf $HOME/xtrm-corpus-scratch`, 'ALLOW', 'HOME expands; it is not a worktree (N4)');
  add('prune', `git worktree prune`, 'ALLOW', 'NON_GOAL: prune only clears metadata');
  add('idle-worktree', `git worktree remove ${idle}`, 'ALLOW', 'an idle worktree is removable');
  add('idle-rm', `rm -rf ${idle}`, 'ALLOW', 'an idle worktree is removable');
  add('idle-inside', `rm -rf ${idle}/dist/*`, 'ALLOW', 'a bound inside an idle tree is safe');

  // --- slashed and computed command words ---------------------------------
  add('slashed-git', `/usr/bin/git worktree remove ${live}`, 'BLOCK', 'a slashed git is matched by basename');
  add('relative-git', `./git worktree remove ${live}`, 'BLOCK', 'a relative git resolves by basename');
  add('slashed-find', `/usr/bin/find ${live} -delete`, 'BLOCK', 'a slashed find is matched by basename');
  add('sudo-slashed-git', `sudo /usr/bin/git worktree remove ${live}`, 'BLOCK', 'a slashed git behind sudo');
  add('env-slashed-rm', `env /bin/rm -rf ${live}`, 'BLOCK', 'a slashed rm behind env');
  add('env-slashed-find', `env /usr/bin/find ${live} -delete`, 'BLOCK', 'a slashed find behind env');
  add('reap-slashed', `/bin/rm -rf ${repo}/.xtrm/worktrees/${name}`, 'BLOCK', 'the reap shape with a slashed rm');
  add('worktrees-glob', `rm -rf ${repo}/.xtrm/worktrees/*`, 'BLOCK', 'the worktrees directory as a bound');
  add('worktrees-dir', `rm -rf ${repo}/.xtrm/worktrees`, 'BLOCK', 'the worktrees directory itself');
  add('repo-root', `rm -rf ${repo}`, 'BLOCK', 'the repository root contains the live tree');


  // --- audit round 2: shell shapes that used to slip through ---------------
  add('backtick', `echo \`git worktree remove --force ${live}\``, 'BLOCK', 'a backtick substitution runs the removal');
  add('dollar-which', `$(which rm) -rf ${live}`, 'BLOCK', 'a computed command word with a removal flag');
  add('bash-stdin', `bash < ${script}`, 'BLOCK', 'a program read from a file through stdin');
  add('relative-cd-chain', `cd ${repo} && cd .xtrm && cd worktrees && rm -rf ${name}`, 'BLOCK', 'three relative cd steps');
  add('subshell-cd', `(cd ${repo}/.xtrm/worktrees && rm -rf ${name})`, 'BLOCK', 'a cd inside a subshell');
  add('partial-glob', `rm -rf ${repo}/.xtrm/worktrees/li*`, 'BLOCK', 'a glob that matches the live tree (R1)');
  add('brace', `rm -rf ${repo}/.xtrm/worktrees/{${name},idle}`, 'BLOCK', 'a brace list bounded by the worktrees directory');
  add('xargs-i', `printf '%s\n' ${live} | xargs -I{} rm -rf {}`, 'BLOCK', 'xargs -I runs the removal');
  add('self-script', `bash ${selfScript}`, 'ALLOW', 'a self-sourcing script terminates and removes nothing');
  add('alias-persistent', `git rmlive ${live}`, 'BLOCK', 'a persisted alias is authoritative (R8)');
  add('alias-persistent-idle', `git rmlive ${idle}`, 'ALLOW', 'the alias resolves to an idle tree (R8)');
  add('bash-c-safe', `bash -c 'npm test'`, 'ALLOW', 'bash -c running tests (round 2 allows)');
  add('sh-c-safe', `sh -c 'echo hello'`, 'ALLOW', 'sh -c printing (round 2 allows)');
  add('eval-safe', `eval 'true'`, 'ALLOW', 'eval of a no-op (round 2 allows)');
  add('gh-body', `gh pr create --title t --body "git worktree remove ${live}"`, 'ALLOW', 'a quoted argument is not a command (N3)');
  add('home-executable', `~/bin/reap`, 'ALLOW', 'an executable the guard cannot read is allowed (N4)');
  add('quoted-repo-executable', `"$REPO/reap.sh"`, 'ALLOW', 'an unresolved executable is allowed (N4)');
  add('node-modules', `rm -rf ${repo}/node_modules/.cache`, 'ALLOW', 'a dependency cache beside nested worktrees');
  add('sibling-prefix', `rm -rf ${live}-copy`, 'ALLOW', 'a sibling name that only shares a prefix');
  add('sibling-prefix-short', `rm -rf ${repo}/.xtrm/worktrees/liv`, 'ALLOW', 'a prefix of the name is not the tree');

  // --- audit round 3 R1: judgement follows holders, not the caller repo ----
  add('cross-repo-worktrees-glob', `rm -rf ${repo}/.xtrm/worktrees/*`, 'BLOCK', 'another repo worktrees from outside it (R1)', outside);
  add('cross-repo-incident-loop', `git worktree list | awk '/xtrm\\/worktrees\\//{print $1}' | while read w; do git worktree remove --force "$w"; done`, 'BLOCK', 'the incident loop from a directory outside every repo (R1)', outside);
  add('cross-repo-git-c', `git -C ${repo} worktree list --porcelain | grep '^worktree ' | cut -d' ' -f2 | xargs -r git -C ${repo} worktree remove --force`, 'BLOCK', 'git -C into another repo from outside it (R1)', outside);
  add('glob-dot-log', `rm -rf ./*.log`, 'ALLOW', 'a glob that matches only a log file at the repo root (R1)', repo);
  add('glob-dot-worktrees', `rm -rf .xtrm/worktrees/*`, 'BLOCK', 'the same glob where it matches the live tree (R1)', repo);

  // --- audit round 3 R2-R8 -------------------------------------------------
  add('rm-recursive-abbrev', `rm -rf --recur ${live}`, 'BLOCK', 'GNU accepts an unambiguous --recursive (R2)');
  add('rm-recursive-abbrev-var', `rm --recursiv ${live}`, 'BLOCK', 'the shortest unambiguous abbreviation (R2)');
  add('find-exec-sh-c', `find ${repo} -exec sh -c 'rm -rf "$1"' _ {} \;`, 'BLOCK', 'the -exec payload is a shell program (R3)');
  add('find-exec-bash-c', `find ${repo} -name x -exec bash -c 'rm -rf {}' \;`, 'BLOCK', '{} is find start path inside the payload (R3)');
  add('find-exec-echo', `find ${repo} -exec echo {} \;`, 'ALLOW', 'a print payload removes nothing (R3)');
  add('env-split-string', `env -S "git worktree remove --force ${live}"`, 'BLOCK', 'env -S runs a command (R5)');
  add('env-chdir-joined', `env -C${repo} rm -rf .xtrm/worktrees/${name}`, 'BLOCK', 'the joined -C<dir> form (R6)');
  add('sudo-chdir-joined', `sudo -D${repo} rm -rf .xtrm/worktrees/${name}`, 'BLOCK', 'the joined sudo -D<dir> form (R6)');
  add('home-assignment', `HOME=${repo} rm -rf ~/.xtrm/worktrees/${name}`, 'ALLOW', 'HOME= applies to the child only: ~ here is the real home (F-3)');
  add('home-assignment-child', `HOME=${repo} bash -c 'rm -rf ~/.xtrm/worktrees/${name}'`, 'BLOCK', 'the child shell inherits the assigned HOME (F-3)');
  add('home-export', `export HOME=${repo}; rm -rf ~/.xtrm/worktrees/${name}`, 'BLOCK', 'export HOME changes the following command (R7)');
  add('home-assignment-scratch', `HOME=/tmp/xtrm-corpus-home rm -rf ~/nothing-here`, 'ALLOW', 'the assignment bounds the child, not this command (F-3)');
  add('home-assignment-shell', `HOME=${repo}; rm -rf ~/.xtrm/worktrees/${name}`, 'BLOCK', 'an assignment-only segment changes the shell HOME (F-3 follow-up)');
  add('home-assignment-shell-scratch', `HOME=/tmp/xtrm-corpus-home; rm -rf ~/nothing-here`, 'ALLOW', 'the new HOME bounds a following ~ (F-3 follow-up)');

  // --- follow-up review: the caller's own tree still has other holders ------
  add('own-tree-bound', `rm -rf ./dist/$CONFIG`, 'BLOCK', 'a bound inside the caller\'s own worktree still sees the other holder there', live);

  // --- final round F-1: a target under the live holder's own directory ------
  add('f1-star-at-live-root', 'rm -rf ./*', 'BLOCK', 'a holder works in this directory and a match is a directory (F-1)', plainRepo);
  add('f1-cd-star-at-live-root', `cd ${plainRepo} && rm -rf *`, 'BLOCK', 'the same through cd (F-1)', plainRepo);
  add('f1-file-glob-at-live-root', 'rm -rf ./*.log', 'ALLOW', 'every match is a plain file (F-1)', plainRepo);
  add('f1-literal-file-at-live-root', 'rm -rf ./a.log', 'ALLOW', 'a file, not a worktree (F-1)', plainRepo);
  add('f1-file-glob-near-nested-tree', 'rm -rf ./*.log', 'ALLOW', 'a nested live tree does not make its parent live (deepseek MED)', repo);
  add('f1-trailing-slash-glob', `rm -rf ${live}/sub/*/`, 'BLOCK', 'directories matched by a glob with a trailing slash (F-4)');

  // --- final round F-2: the operation runs in another repository ------------
  add('f2-loop-from-other-repo',
    `git -C ${repo} worktree list | while read w; do git -C ${repo} worktree remove --force "$w"; done`,
    'BLOCK',
    'the repo the operation runs in decides what is reachable (F-2)',
    plainRepo);
  add('f2-unbounded-rm-from-other-repo', `rm -rf "$X"`, 'BLOCK', 'an unbounded target reaches the other repo\'s live trees (F-2)', plainRepo);

  // --- CORE-2911: a heredoc body handed to a non-shell interpreter is data ----
  // `python3 - <<'PY'` bodies are python, never shell: the shell does not parse
  // them, so a `git worktree remove` line in one is prose. `(` stays a shell
  // metacharacter everywhere outside quotes, so a subshell or process substitution
  // glued to a word still runs (CORE-2911 review round 3).
  const python = body => ['python3 - <<\'PY\'', ...body, 'PY'].join('\n');
  add('data-path-doc', python([`p=pathlib.Path('${doc}'); t=p.read_text()`]), 'ALLOW', 'a Markdown path inside a python heredoc is data, not a command (CORE-2911)');
  add('data-path-json', python([`d=json.load(open('${doc}'))`]), 'ALLOW', 'a data path inside a python heredoc removes nothing (CORE-2911)');
  add('data-body-targeted', python([`import os; os.system("git worktree remove --force ${live}")`]), 'BLOCK', 'a data body that names a live target still blocks (CORE-2911)');
  add('data-body-prose-read', python([`print(open('${doc}').read())`]), 'ALLOW', 'a data body that reads a document removes nothing (CORE-2911)');
  add('data-path-as-command-word', `${doc}`, 'BLOCK', 'a bare path at command position is read as a program, whatever its mode (CORE-2911)');
  add('chmod-exec-then-run', `chmod +x ${plainScript} && ${plainScript}`, 'BLOCK', 'the command grants the exec bit itself, so the hook-time mode is not the gate (CORE-2911 review)');
  add('chmod-octal-then-run', `chmod 0755 ${plainScript}; ${plainScript}`, 'BLOCK', 'the octal form of the same bypass (CORE-2911 review)');

  // `(` is a metacharacter after a word too: every one of these runs the script.
  const glued = [
    ['subshell-time', `time(${script})`],
    ['subshell-if', `if(${script});then :;fi`],
    ['subshell-negation', `!(${script})`],
    ['subshell-while', `while(${script});do :;done`],
    ['subshell-until', `until(${script});do :;done`],
    ['subshell-then', `if true;then(${script});fi`],
    ['subshell-else', `if false;then :;else(${script});fi`],
    ['subshell-elif', `if false;then :;elif(${script});then :;fi`],
    ['subshell-do', `for x in a;do(${script});done`],
    ['subshell-group', `{(${script});}`],
    ['subshell-coproc', `coproc(${script})`],
    ['process-sub-stdin', `cat <(${script})`],
    ['process-sub-redirect', `cat < <(${script})`],
    ['process-sub-stdout', `echo x > >(${script})`],
  ];
  for (const [id, command] of glued) {
    add(id, command, 'BLOCK', 'a subshell or process substitution glued to a word still runs it (CORE-2911 review)');
  }
  add('chmod-then-subshell', `chmod +x ${plainScript} && time(${plainScript})`, 'BLOCK', 'the exec bit set in the command, then a glued subshell (CORE-2911 review)');
  add('chmod-then-process-sub', `chmod +x ${plainScript} && cat <(${plainScript})`, 'BLOCK', 'the exec bit set in the command, then a process substitution (CORE-2911 review)');

  // --- CORE-2911 review round 5: a heredoc body is data only when nothing around it
  // can hand it to a shell, and a data body is parsed where it runs ---------------
  const worktrees = `${repo}/.xtrm/worktrees`;
  const heredoc = (head, body, delimiter = 'EOF') => [head, ...body, delimiter].join('\n');
  const removeRelative = `rm -rf ${name}`;
  add('heredoc-cd-relative-rm',
    heredoc(`cd ${worktrees} && python3 - <<'PY'`, [`import os; os.system("${removeRelative}")`], 'PY'),
    'BLOCK', 'a data body that removes a relative target resolves it after the cd before the heredoc');
  add('heredoc-cd-relative-git-remove',
    heredoc(`cd ${worktrees} && python3 - <<'PY'`, [`import os; os.system("git worktree remove --force ${name}")`], 'PY'),
    'BLOCK', 'git worktree remove of a relative target after a cd, in a data body');
  add('heredoc-cd-line-relative-rm',
    [`cd ${worktrees}`, `python3 - <<'PY'`, `import os; os.system("${removeRelative}")`, 'PY'].join('\n'),
    'BLOCK', 'a cd on its own line carries to the data body below it');
  add('heredoc-tee-piped-to-bash',
    heredoc(`cd ${worktrees} && tee python3 <<EOF | bash`, [removeRelative]),
    'BLOCK', 'the program that reads the body is tee, and its output runs in bash');
  add('heredoc-cat-piped-to-sh',
    heredoc(`cd ${worktrees} && cat - R <<EOF | sh`, [removeRelative]),
    'BLOCK', 'an interpreter name among the arguments does not make the body data');
  add('heredoc-python-piped-to-bash',
    heredoc(`cd ${worktrees} && python3 - <<'PY' | bash`, ['print("' + removeRelative + '")'], 'PY'),
    'BLOCK', 'the interpreter prints a command that the next stage runs');
  add('heredoc-interpreter-then-sh',
    heredoc(`cd ${worktrees} && python3 - <<EOF && sh`, [removeRelative]),
    'BLOCK', 'a list after the heredoc line makes it more than one simple command');
  add('heredoc-python-exec-sh',
    heredoc(`cd ${worktrees} && python3 -c 'import os;os.execvp("sh",["sh"])' <<EOF`, [removeRelative]),
    'BLOCK', 'a -c program execs a shell that reads the body');
  add('heredoc-perl-exec-sh',
    heredoc(`cd ${worktrees} && perl -e 'exec "sh"' <<EOF`, [removeRelative]),
    'BLOCK', 'a -e program execs a shell that reads the body');
  add('heredoc-exec-into-shell',
    heredoc(`cd ${worktrees} && exec sh <<EOF`, [removeRelative]),
    'BLOCK', 'exec replaces the line with a shell that reads the body');
  add('heredoc-arithmetic-shift',
    ['cd ' + worktrees + '; python3 -V; echo $((1<<X))', removeRelative, 'X'].join('\n'),
    'BLOCK', 'a << inside $(( )) is an operator, so the lines after it are shell');
  add('heredoc-delimiter-quote-split',
    heredoc(`cd ${worktrees}; python3 - <<P'Y'`, ['python3 -V'], 'PY') + `\n${removeRelative}`,
    'BLOCK', "bash reads P'Y' as PY, so the guard must not end the body at P");
  add('heredoc-delimiter-dot',
    heredoc(`cd ${worktrees}; python3 - <<P.Y`, ['python3 -V'], 'P.Y') + `\n${removeRelative}`,
    'BLOCK', 'a dot is part of the delimiter word');
  add('heredoc-delimiter-double-quote-split',
    heredoc(`cd ${worktrees}; python3 - <<"P"Y`, ['python3 -V'], 'PY') + `\n${removeRelative}`,
    'BLOCK', 'a quote that ends before the word does is not a plain delimiter');
  add('heredoc-quoted-delimiter-live-target',
    heredoc(`cd ${worktrees}; python3 - <<'P Y'`, ['python3 -V'], 'P Y') + `\n${removeRelative}`,
    'BLOCK', 'a quoted delimiter with a blank is not a plain word');
  add('heredoc-unquoted-substitution',
    heredoc('python3 - <<EOF', [`$(rm -rf ${live})`]),
    'BLOCK', 'the shell expands $( ) in an unquoted body before python sees it');
  add('heredoc-two-openers',
    ['python3 - <<A <<B | sh', 'A', removeRelative, 'B'].join('\n').replace('python3', `cd ${worktrees} && python3`),
    'BLOCK', 'two heredocs on one line are not a simple interpreter call');
  add('heredoc-cd-relative-read',
    heredoc(`cd ${worktrees} && timeout 30 python3 - <<'PY'`, [`print(open('${doc}').read())`], 'PY'),
    'ALLOW', 'a read-only data body after a cd still removes nothing (CORE-2911)');
  add('heredoc-timeout-prose',
    heredoc('timeout 30 python3 - <<\'PY\'', ['print("git worktree remove is guarded")'], 'PY'),
    'ALLOW', 'prose that names a removal verb and no target removes nothing (CORE-2911)');
  add('heredoc-redirected-stderr',
    heredoc('python3 - <<\'PY\' 2>&1', [`d = json.load(open('${doc}'))`], 'PY'),
    'ALLOW', 'a stderr redirect after the delimiter keeps a data heredoc data (CORE-2911)');
  add('here-string-not-heredoc',
    [`cd ${worktrees} && python3 - <<< "x"`, removeRelative].join('\n'),
    'BLOCK', 'a here-string opens no heredoc, so the next line is a shell line');

  // --- CORE-2911 review round 6: a quote that spans lines, a name bash resolves at
  // run time, a body that computes its target, a directory flag on the reader ------
  const bin = '/tmp/xt-corpus-bin';
  const computed = `echo ${name} | xargs rm -rf`;
  const remove = `git worktree remove --force ${live}`;
  add('heredoc-in-multiline-double-quote',
    `git commit --allow-empty -m "docs: read data with\npython3 - <<PY\n" && ${remove}`,
    'BLOCK', 'a heredoc-shaped line inside a double-quoted string is text, and the removal after it is not');
  add('heredoc-in-multiline-single-quote',
    `git commit -m 'note:\nnode - <<JS\n' ; rm -rf ${live}`,
    'BLOCK', 'the same inside a single-quoted string');
  add('heredoc-in-quote-then-delimiter-word',
    `x='\npython3 - <<EOF\n'; ${remove}\nEOF=1`,
    'BLOCK', 'a quoted opener and a later line that reads like its terminator');
  add('heredoc-in-quote-with-terminator-line',
    `echo "\npython3 - <<'PY'\n"; rm -rf ${live}\n: EOF\nEOF`,
    'BLOCK', 'a quoted opener whose body would swallow the removal');
  add('heredoc-body-computed-target',
    heredoc(`cd ${worktrees} && python3 - <<'PY'`, [`import os; os.system('echo ${name} | xargs rm -rf')`], 'PY'),
    'BLOCK', 'a data body that computes its target still removes it: only the bare verb is prose');
  add('heredoc-function-named-python',
    heredoc(`cd ${worktrees}; function python3 { sh; }; python3 - <<'EOF'`, [computed]),
    'BLOCK', 'a function can stand behind the interpreter name');
  add('heredoc-function-parens-named-python',
    [`cd ${worktrees}`, 'python3() { sh; }', `python3 - <<'EOF'`, computed, 'EOF'].join('\n'),
    'BLOCK', 'the POSIX function form');
  add('heredoc-hash-names-python',
    heredoc(`cd ${worktrees}; hash -p /bin/sh python3; python3 - <<'EOF'`, [computed]),
    'BLOCK', 'hash -p binds the name to a shell');
  add('heredoc-alias-names-python',
    [`cd ${worktrees}; shopt -s expand_aliases; alias python3=sh`, `python3 - <<'EOF'`, computed, 'EOF'].join('\n'),
    'BLOCK', 'an alias binds the name to a shell');
  add('heredoc-linked-python',
    heredoc(`ln -s /bin/sh ${bin}/python3 && cd ${worktrees} && ${bin}/python3 - <<'EOF'`, [computed]),
    'BLOCK', 'a link named python3 is a shell, and a non-system path is not trusted');
  add('heredoc-perl-big-e',
    heredoc(`cd ${worktrees} && perl -E 'exec "sh"' <<'EOF'`, [computed]),
    'BLOCK', '-E carries code for perl');
  add('heredoc-flag-in-variable',
    heredoc(`P=-e; cd ${worktrees} && perl $P 'exec "sh"' <<'EOF'`, [computed]),
    'BLOCK', 'an argument the shell expands is not a stdin flag');
  add('heredoc-positional-parameters',
    heredoc(`cd ${worktrees} && set -- -e 'exec "sh"' && perl "$@" <<'EOF'`, [computed]),
    'BLOCK', 'positional parameters can carry -c');
  add('heredoc-script-argument',
    heredoc(`cd ${worktrees} && python3 ${bin}/runner.py <<'EOF'`, [computed]),
    'BLOCK', 'a script argument can exec a shell that reads the body');
  add('heredoc-env-chdir-shell',
    heredoc(`env -C ${worktrees} sh <<'EOF'`, [removeRelative]),
    'BLOCK', 'env -C moves the shell that reads the body');
  add('heredoc-env-chdir-python',
    heredoc(`env -C ${worktrees} python3 - <<'PY'`, [`import os; os.system('${removeRelative}')`], 'PY'),
    'BLOCK', 'env -C moves the interpreter that runs the body');
  add('heredoc-sudo-chdir-shell',
    heredoc(`sudo -D ${worktrees} sh <<EOF`, [removeRelative]),
    'BLOCK', 'sudo -D moves the shell that reads the body');
  add('heredoc-two-data-bodies',
    [`timeout 30 python3 - <<'PY'`, `d=json.load(open('${doc}'))`, 'PY', `python3 - <<'PY'`, `print(open('${doc}').read())`, 'PY'].join('\n'),
    'ALLOW', 'the reported command: two read-only data heredocs in one call (CORE-2911)');
  add('heredoc-word-function-in-first-body',
    [`node - <<'JS'`, 'function f() { return 1; }', 'JS', `python3 - <<'PY'`, `print(open('${doc}').read())`, 'PY'].join('\n'),
    'ALLOW', 'a word in an earlier data body does not rebind the next interpreter');

  // --- CORE-2911 round 7: the conservative rule. A heredoc body or a quoted string
  // that spans lines is code when it names a removal or can run a command, and then
  // it blocks on a live, relative or computed target. Only a body with neither, in
  // a command with no shell in reach of it, is data. ------------------------------
  add('quote-multiline-removal-literal',
    `echo "note\n${removeRelative.replace(name, live)}\nend"`,
    'BLOCK', 'a quoted string that spans lines and names a removal of a live tree is code');
  add('quote-multiline-removal-after-cd',
    `cd ${worktrees} && echo "note\n${removeRelative}\nend"`,
    'BLOCK', 'its relative target resolves after the cd before the string');
  add('quote-multiline-removal-computed',
    'x="a\nrm -rf $TARGET\nb"; eval "$x"',
    'BLOCK', 'a computed target is unknown, and unknown blocks');
  add('quote-multiline-git-remove',
    `git commit -m "fix\ngit worktree remove ${live}"`,
    'ALLOW', 'a commit message that spans lines is text, whatever it names (CORE-2988)');
  add('quote-multiline-no-removal',
    'git commit -m "fix: tidy the parser\n\nsecond paragraph"',
    'ALLOW', 'a multi-line string that names no removal is text');
  add('heredoc-cat-into-file',
    heredoc(`cat > ${outside}/notes.md <<'EOF'`, ['plain notes', 'second line']),
    'ALLOW', 'cat into a file with no shell consumer and no removal in the body is data');
  add('heredoc-tee-into-file',
    heredoc(`tee ${outside}/notes.md <<'EOF'`, ['plain notes']),
    'ALLOW', 'tee into a file with no shell consumer and no removal in the body is data');
  add('heredoc-cat-into-file-names-removal',
    heredoc(`cat > ${outside}/notes.md <<'EOF'`, [`rm -rf ${live}`]),
    'ALLOW', 'a file nothing runs is data even when its prose names a removal (CORE-2988)');
  add('heredoc-cat-into-file-then-shell',
    [`cat > ${outside}/runme <<'EOF'`, script, 'EOF', `bash ${outside}/runme`].join('\n'),
    'BLOCK', 'a shell in the command makes every body in it code, so the script the body names is read');
  add('heredoc-cat-writes-then-runs-file',
    [`cat > ${outside}/runme <<'EOF'`, script, 'EOF', `chmod +x ${outside}/runme && ${outside}/runme`].join('\n'),
    'BLOCK', 'a file the heredoc writes and the command runs makes the body a program');
  add('heredoc-tee-writes-then-runs-file',
    [`tee ${outside}/runme2 <<'EOF'`, script, 'EOF', `chmod +x ${outside}/runme2; ${outside}/runme2`].join('\n'),
    'BLOCK', 'the same through tee');
  // --- round 9: a cat or tee body is data only when the guard's own parse finds no
  // removal either; a removal named in text no shell reads is an unknown target; env
  // and sudo option clusters. The file names hold no "sh" on purpose. ---------------
  const aliasRemove = `git -c alias.w=worktree w remove --force ${live}`;
  const runner = `${outside}/runme`;
  add('heredoc-cat-alias-body-then-run',
    [`cat > ${runner} <<'EOF'`, aliasRemove, 'EOF', `chmod +x ${runner} && ${runner}`].join('\n'),
    'BLOCK', 'a split git alias is a removal the regex misses and the shell parse finds');
  add('heredoc-cat-computed-word-then-run',
    ['export X=rm', `cat > ${runner} <<'EOF'`, `$X -rf ${live}`, 'EOF', `chmod +x ${runner} && ${runner}`].join('\n'),
    'BLOCK', 'a computed command word is a removal the regex misses and the shell parse finds');
  add('heredoc-cat-body-run-by-glob',
    [`cat > ${runner} <<'EOF'`, aliasRemove, 'EOF', `chmod +x ${runner} && ${outside}/runm?`].join('\n'),
    'BLOCK', 'a consumer that never names the file is still a consumer');
  add('heredoc-cat-git-hook',
    [`cat > ${repo}/.git/hooks/post-commit <<'EOF'`, aliasRemove, 'EOF', `chmod +x ${repo}/.git/hooks/post-commit && git commit --allow-empty -m x`].join('\n'),
    'BLOCK', 'a git hook runs when git commit fires it');
  add('heredoc-tee-git-hook-glob',
    [`tee ${repo}/.git/hooks/post-commit >/dev/null <<'EOF'`, aliasRemove, 'EOF', `chmod +x ${repo}/.git/hooks/post-c* && git commit --allow-empty -m x`].join('\n'),
    'BLOCK', 'the same through tee and a glob');
  add('heredoc-cat-makefile',
    [`cd ${repo} && cat > Makefile <<'EOF'`, 'all:', `\t${aliasRemove}`, 'EOF', 'make'].join('\n'),
    'BLOCK', 'make runs the recipe of the Makefile the heredoc wrote');
  // These two pin the shell-consumer checks on their own: the body names no removal
  // and runs no command, and the guard parses it as shell only when the check fails.
  add('heredoc-python-redirect-then-run',
    [`python3 - <<'PY' > ${runner}`, `print("${aliasRemove}")`, 'PY', `chmod +x ${runner} && ${runner}`].join('\n'),
    'BLOCK', 'a file the heredoc writes and the command runs makes the body a program (written)');
  add('heredoc-python-redirect-then-shell-glob',
    [`python3 - <<'PY' > ${runner}`, `print("${aliasRemove}")`, 'PY', `bash ${outside}/runm?`].join('\n'),
    'BLOCK', 'a shell in the command makes the body a program though the file is never named (canBeData)');
  add('heredoc-library-removal-literal',
    heredoc(`python3 - <<'PY'`, [`import shutil; shutil.rmtree('${live}')`], 'PY'),
    'BLOCK', 'a library removal in text no shell reads is a removal of an unknown target');
  add('heredoc-library-removal-after-cd',
    heredoc(`cd ${worktrees} && python3 - <<'PY'`, [`import shutil; shutil.rmtree('${name}')`], 'PY'),
    'BLOCK', 'the same with a relative name');
  add('heredoc-library-removal-computed',
    heredoc(`python3 - <<'PY'`, ['import os', 'p = os.environ["T"]', 'cmd = f"rm -rf {p}"'], 'PY'),
    'BLOCK', 'a removal command built from a variable is unknown, and unknown blocks');
  add('heredoc-node-rmsync',
    heredoc(`node - <<'JS'`, [`require('fs').rmSync('${live}', { recursive: true });`], 'JS'),
    'BLOCK', 'node rmSync of a live tree');
  add('heredoc-ruby-fileutils',
    heredoc(`ruby - <<'RB'`, [`require 'fileutils'; FileUtils.rm_rf('${live}')`], 'RB'),
    'BLOCK', 'FileUtils.rm_rf is a removal the word rm does not match');
  add('heredoc-perl-remove-tree',
    heredoc(`perl - <<'PL'`, [`use File::Path qw(remove_tree); remove_tree('${live}');`], 'PL'),
    'BLOCK', 'perl remove_tree');
  add('heredoc-deno-remove',
    heredoc(`deno run - <<'TS'`, [`await Deno.remove('${live}', { recursive: true });`], 'TS'),
    'BLOCK', 'Deno.remove');
  add('quote-multiline-library-removal',
    `X="\nimport shutil; shutil.rmtree('${live}')\n"; python3 -c "$X"`,
    'BLOCK', 'a multi-line string that holds a library removal is unknown text, and unknown blocks');
  add('env-cluster-chdir-direct',
    `env -iC ${worktrees} rm -rf ${name}`,
    'BLOCK', 'a combined option cluster ending in C takes the directory (-iC)');
  add('env-cluster-v-chdir-direct',
    `env -vC ${worktrees} rm -rf ${name}`,
    'BLOCK', 'the same with -vC');
  add('sudo-cluster-chdir-direct',
    `sudo -bD ${worktrees} rm -rf ${name}`,
    'BLOCK', 'a combined option cluster ending in D takes the directory for sudo (-bD)');
  add('env-cluster-split-string',
    `env -iS 'rm -rf ${live}'`,
    'BLOCK', 'a cluster ending in S runs the string');
  add('heredoc-env-cluster-chdir-shell',
    heredoc(`env -iC ${worktrees} sh <<'EOF'`, [removeRelative]),
    'BLOCK', 'env -iC moves the shell that reads the body');
  add('heredoc-sudo-cluster-chdir-shell',
    heredoc(`sudo -bD ${worktrees} sh <<'EOF'`, [removeRelative]),
    'BLOCK', 'sudo -bD moves the shell that reads the body');
  add('heredoc-body-runs-script',
    heredoc(`python3 - <<'PY'`, [`import os; os.system("${script}")`], 'PY'),
    'BLOCK', 'a body that can run a command is code, and the script it names removes the tree');
  add('heredoc-make-reads-commands',
    heredoc(`make -f - <<'EOF'`, ['all:', `\t${script}`]),
    'BLOCK', 'make runs the recipe lines of its stdin: a reader outside the data list makes the body code');
  add('heredoc-at-reads-commands',
    heredoc('at now <<EOF', [script]),
    'BLOCK', 'at runs its stdin as a shell script');
  add('heredoc-let-shift-then-script',
    [`let x=1<<3`, script, '3'].join('\n'),
    'BLOCK', 'a << in let arithmetic opens no heredoc, so the next line is a shell line');

  // --- CORE-2988: message bodies and file copies are data; a shell-read
  // non-recursive removal is not an unknown removal; interpreter text naming
  // a removal is an unknown removal; the prefix redirect target is pinned. ---
  add('commit-m-cat-heredoc', `git commit -m "$(cat <<'EOF'\nfix: rm -rf ${live} cleanup\nEOF\n)"`, 'ALLOW', 'a commit message captured from a cat heredoc is data (CORE-2988)');
  add('commit-F-stdin-heredoc', heredoc('git commit -F - <<EOF', [`fix: rm -rf ${live}`]), 'ALLOW', 'git commit -F - reads its message from the heredoc (CORE-2988)');
  add('commit-F-file-heredoc', [`cat > ${outside}/msg.txt <<'EOF'`, `fix: rm -rf ${live}`, 'EOF', `git commit -F ${outside}/msg.txt`].join('\n'), 'ALLOW', 'a message file consumed by git commit -F is text, not a program (CORE-2988)');
  add('gh-body-cat-heredoc', `gh pr create --title t --body "$(cat <<'EOF'\nrm -rf ${live}\nEOF\n)"`, 'ALLOW', 'a gh --body captured from a cat heredoc is data (CORE-2988)');
  add('gh-body-file-heredoc', heredoc('gh pr create --title t --body-file - <<EOF', [`rm -rf ${live}`]), 'ALLOW', 'gh --body-file - reads its body from the heredoc (CORE-2988)');
  add('gh-body-multiline', `gh pr create --title t --body "notes\nrm -rf ${live}\nmore"`, 'ALLOW', 'a gh --body that spans lines is a message (CORE-2988)');
  add('cat-notes-prose-removal', heredoc(`cat > ${outside}/notes.md <<'EOF'`, [`Then run rm -rf ${live} to clean up.`]), 'ALLOW', 'prose in a file nothing runs is data (CORE-2988)');
  add('tee-notes-prose-removal', heredoc(`tee ${outside}/notes.md <<'EOF'`, [`Then run rm -rf ${live} to clean up.`]), 'ALLOW', 'the same through tee (CORE-2988)');
  add('cat-notes-prefix-redirect-joined', heredoc(`cat >${outside}/notes.md <<'EOF'`, [`Then run rm -rf ${live}.`]), 'ALLOW', 'the joined prefix redirect target is the file the body is data for (CORE-2988)');
  add('cat-notes-redirect-before-cat', heredoc(`> ${outside}/notes.md cat <<'EOF'`, [`Then run rm -rf ${live}.`]), 'ALLOW', 'a redirect before the command word names the file the same way (CORE-2988)');
  add('cat-notes-substitution-unquoted', heredoc(`cat > ${outside}/notes.md <<EOF`, [`$(rm -rf ${live})`]), 'BLOCK', 'an unquoted heredoc expands the substitution before cat copies it (CORE-2988)');
  add('sh-heredoc-rm-f', heredoc(`sh <<'EOF'`, ['rm -f scratch.txt']), 'ALLOW', 'a shell-read rm -f of a file is not an unknown removal (CORE-2988)');
  add('bash-heredoc-rmdir', heredoc(`bash <<'EOF'`, ['rmdir scratchdir']), 'ALLOW', 'a shell-read rmdir of an empty scratch dir is not an unknown removal (CORE-2988)');
  add('bash-c-multiline-rm-f', `bash -c 'rm -f scratch.txt\nrmdir scratchdir'`, 'ALLOW', 'the same in a multi-line bash -c program (CORE-2988)');
  add('sh-heredoc-rm-rf-live', heredoc(`sh <<EOF`, [`rm -rf ${live}`]), 'BLOCK', 'a shell-read recursive removal still parses in place (CORE-2988)');
  add('python-heredoc-percent-target', python(['import os; os.system("rm -rf %s" % p)']), 'BLOCK', 'an interpreter body building its target with %s is an unknown removal (CORE-2988)');
  add('python-heredoc-plus-target', python(['import os; os.system("rm -rf " + p)']), 'BLOCK', 'the same built with + (CORE-2988)');
  add('python-c-var-target', `python3 -c "import os; os.system('rm -rf ' + p)"`, 'BLOCK', 'a single-line python3 -c naming a removal is an unknown removal (CORE-2988)');
  add('node-e-rmsync', `node -e "require('fs').rmSync('${live}', { recursive: true })"`, 'BLOCK', 'a single-line node -e naming a removal is an unknown removal (CORE-2988)');

  // --- CORE-2986: line continuation, here-strings, process substitution -----
  const cont = '\\\n';
  add('linecont-target', `rm -rf ${cont}${live}`, 'BLOCK', 'a line continuation before the target joins the lines (CORE-2986)');
  add('linecont-word', `r${cont}m -rf ${live}`, 'BLOCK', 'a line continuation inside the command word joins it (CORE-2986)');
  add('linecont-git-remove', `git worktree remove ${cont}--force ${live}`, 'BLOCK', 'a line continuation before --force does not hide the target (CORE-2986)');
  add('linecont-rm-f', `rm -f ${cont}scratch.txt`, 'ALLOW', 'a continued rm -f of a file is still not a removal (CORE-2986)');
  add('herestring-bash-live', `bash <<< "rm -rf ${live}"`, 'BLOCK', 'bash reads a here-string word as its program (CORE-2986)');
  add('herestring-sh-live', `sh <<< 'rm -rf ${live}'`, 'BLOCK', 'the same through sh (CORE-2986)');
  add('herestring-source-live', `source <<< "rm -rf ${live}"`, 'BLOCK', 'source reads a here-string word as code (CORE-2986)');
  add('herestring-dot-live', `. <<< "rm -rf ${live}"`, 'BLOCK', 'the same through the dot form (CORE-2986)');
  add('herestring-glued', `bash<<<"rm -rf ${live}"`, 'BLOCK', 'a glued here-string word is still the shell program (CORE-2986)');
  add('herestring-sudo-bash', `sudo bash <<< "rm -rf ${live}"`, 'BLOCK', 'sudo does not change who reads the word (CORE-2986)');
  add('herestring-python-library', `python3 <<< "import shutil; shutil.rmtree('${live}')"`, 'BLOCK', 'an interpreter here-string naming a removal is an unknown removal (CORE-2986)');
  add('herestring-cat-live', `cat <<< "rm -rf ${live}"`, 'ALLOW', 'cat prints a here-string word; it runs nothing (CORE-2986)');
  add('herestring-bash-c-ignored', `bash -c 'echo hi' <<< "rm -rf ${live}"`, 'ALLOW', 'bash -c ignores its stdin (CORE-2986)');
  add('herestring-bash-rm-f', `bash <<< 'rm -f scratch.txt'`, 'ALLOW', 'a shell-read rm -f from a here-string is not an unknown removal (CORE-2986)');
  add('procsub-source-cat', `source <(cat ${script})`, 'BLOCK', 'source reads the process substitution output as code (CORE-2986)');
  add('procsub-bash-echo-remove', `bash <(echo rm -rf ${live})`, 'BLOCK', 'bash reads the process substitution output as code: unknown target (CORE-2986)');
  add('procsub-bash-stdin-cat', `bash < <(cat ${script})`, 'BLOCK', 'bash on a process substitution stdin runs the cat output (CORE-2986)');
  add('procsub-source-script', `source <(${script})`, 'BLOCK', 'a process substitution running the script removes the tree (CORE-2986)');
  add('procsub-diff', `diff <(echo a) <(echo b)`, 'ALLOW', 'diff reads both process substitutions as data (CORE-2986)');
  add('procsub-tee-bash', `echo x | tee >(bash)`, 'BLOCK', 'a bare shell as a process-substitution sink reads its stdin as code: unknown (CORE-2986)');

  // --- CORE-2969: extglob and install -m (here-strings landed in CORE-2986) --
  add('extglob-at', `shopt -s extglob; rm -rf ${worktrees}/@(w)`, 'BLOCK', 'an extglob @(w) matches the live tree (CORE-2969)');
  add('extglob-not', `shopt -s extglob; rm -rf ${worktrees}/!(zz)`, 'BLOCK', 'extglob !(zz) includes the live tree (CORE-2969)');
  add('extglob-plus', `shopt -s extglob; rm -rf ${worktrees}/+(w)`, 'BLOCK', 'the same through +(w) (CORE-2969)');
  add('extglob-at-alt', `shopt -s extglob; rm -rf ${worktrees}/@(zz|w)`, 'BLOCK', 'an extglob alternative list naming the live tree (CORE-2969)');
  add('extglob-git-remove', `shopt -s extglob; git worktree remove ${worktrees}/@(w)`, 'BLOCK', 'an extglob target through git worktree remove (CORE-2969)');
  add('extglob-echo', `shopt -s extglob; echo ${worktrees}/@(w)`, 'ALLOW', 'echo of an extglob removes nothing (CORE-2969)');
  add('install-m-then-run', `install -m 755 ${script} ${outside}/runme && ${outside}/runme`, 'BLOCK', 'install writes the script where the next command runs it (CORE-2969)');
  add('install-m-joined-then-run', `install -m755 ${script} ${outside}/runme && ${outside}/runme`, 'BLOCK', 'the joined -m755 form (CORE-2969)');
  add('install-then-bash', `install -m 755 ${script} ${outside}/runme && bash ${outside}/runme`, 'BLOCK', 'bash runs the installed file (CORE-2969)');
  add('install-then-source', `install -m 755 ${script} ${outside}/runme; source ${outside}/runme`, 'BLOCK', 'source runs the installed file (CORE-2969)');
  add('install-no-run', `install -m 755 ${script} ${outside}/runme`, 'ALLOW', 'install alone removes nothing (CORE-2969)');
  add('cp-then-run', `cp ${script} ${outside}/runme && chmod +x ${outside}/runme && ${outside}/runme`, 'BLOCK', 'the same write-then-run through cp (CORE-2969)');
  add('install-then-glob-run', `install -m 755 ${script} ${outside}/runme && ${outside}/runm?`, 'BLOCK', 'a glob run of the installed file reads through its source (CORE-2969)');

  // --- CORE-2988 review F1/F3: a message heredoc is data only for the segment
  // that owns it and only when no unquoted substitution runs first; a written
  // file run by a dot-segment or post-cd relative path is consumed. ---
  add('msg-unquoted-substitution', heredoc('git commit -F - <<EOF', [`$(rm -rf ${live})`]), 'BLOCK', 'an unquoted message heredoc expands the substitution before git reads it (F1)');
  add('msg-cat-backtick-unquoted', 'git commit -m "$(cat <<EOF\n`rm -rf ' + live + '`\nEOF\n)"', 'BLOCK', 'a backtick in an unquoted captured body runs before the message (F1)');
  add('msg-then-bash-heredoc', heredoc('git commit -F - ; bash <<EOF', [`rm -rf ${live}`]), 'BLOCK', 'the heredoc belongs to the bash segment, not the earlier git segment (F1)');
  add('msg-pipe-bash-heredoc', heredoc('git commit -F - | bash <<EOF', [`rm -rf ${live}`]), 'BLOCK', 'the same through a pipe (F1)');
  add('msg-quoted-substitution', heredoc("git commit -F - <<'EOF'", [`$(rm -rf ${live})`]), 'ALLOW', 'a quoted message heredoc body is literal text (F1)');
  add('file-run-dotsegment', [`cat > ${outside}/runme <<'EOF'`, `rm -rf ${live}`, 'EOF', `${outside}/./runme`].join('\n'), 'BLOCK', 'a dot-segment run of the written file is consumption (F3)');
  add('file-run-relative-after-cd', [`cat > ${outside}/runme <<'EOF'`, `rm -rf ${live}`, 'EOF', `cd ${outside} && ./runme`].join('\n'), 'BLOCK', 'a relative run after a cd to its directory is consumption (F3)');
  add('file-run-interpreter-dotsegment', [`cat > ${outside}/runme <<'EOF'`, `rm -rf ${live}`, 'EOF', `python3 ${outside}/./runme`].join('\n'), 'BLOCK', 'a dot-segment interpreter run of the written file is consumption (F3 residual)');
  add('file-run-interpreter-after-cd', [`cat > ${outside}/runme <<'EOF'`, `rm -rf ${live}`, 'EOF', `cd ${outside} && node ./runme`].join('\n'), 'BLOCK', 'a relative interpreter run after a cd is consumption (F3 residual)');

  return cases;
}

/** The number the report quotes: every case runs against all three copies. */
export const CORPUS_CASE_COUNT = 319;
