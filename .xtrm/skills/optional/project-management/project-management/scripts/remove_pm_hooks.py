#!/usr/bin/env python3
"""Remove the project-management pack hooks that the xtrm mods replace.

breakpoint replaces checkpoint_warn.py; operator-desk replaces
operator-questions.py and promise-check.py. post_compact.py and
action_gate.py have no replacement yet and are kept.

Reads ~/.claude/settings.json (or $CLAUDE_CONFIG_DIR/settings.json) and any
settings files named on the command line. Dry run by default: it prints what
it would remove. With --apply it writes each changed file after saving a
timestamped .bak beside it.

    python3 remove_pm_hooks.py            # show what would go
    python3 remove_pm_hooks.py --apply    # remove, with a backup
"""
import json
import os
import shutil
import sys
import time

REPLACED = ('checkpoint_warn.py', 'operator-questions.py', 'promise-check.py')


def default_files():
    base = os.environ.get('CLAUDE_CONFIG_DIR') or os.path.expanduser('~/.claude')
    return [os.path.join(base, 'settings.json')]


def is_replaced(hook):
    """True when a word of the command is one of the replaced scripts.

    Matches the exact basename of each word, as pm_check does, so a
    lookalike such as my-promise-check.py or operator-questions.py.bak stays.
    """
    command = hook.get('command', '') if isinstance(hook, dict) else ''
    if not isinstance(command, str):
        return False
    words = (w.strip('\'"') for w in command.split())
    return any(os.path.basename(w) in REPLACED for w in words)


def strip(settings):
    """Return the removed commands; settings is edited in place."""
    removed = []
    if not isinstance(settings, dict):
        return removed
    hooks = settings.get('hooks')
    if not isinstance(hooks, dict):
        return removed
    for event in list(hooks):
        groups = hooks[event]
        if not isinstance(groups, list):
            continue
        kept_groups = []
        for group in groups:
            inner = group.get('hooks', []) if isinstance(group, dict) else []
            kept = [h for h in inner if not is_replaced(h)]
            for h in inner:
                if is_replaced(h):
                    removed.append(f"{event} [{group.get('matcher', '')}] {h.get('command', '')}")
            if kept:
                kept_groups.append({**group, 'hooks': kept})
            elif not inner:
                kept_groups.append(group)
        if kept_groups:
            hooks[event] = kept_groups
        else:
            del hooks[event]
    if not hooks:
        del settings['hooks']
    return removed


def main(argv):
    unknown = [a for a in argv if a.startswith('-') and a != '--apply']
    if unknown:
        print(f'unknown option(s): {" ".join(unknown)}; the only option is --apply', file=sys.stderr)
        return 2
    apply = '--apply' in argv
    files = [a for a in argv if not a.startswith('-')] or default_files()
    total = 0
    for path in files:
        if not os.path.exists(path):
            print(f'{path}: not found, skipped')
            continue
        with open(path) as f:
            try:
                settings = json.load(f)
            except json.JSONDecodeError as error:
                print(f'{path}: not valid JSON ({error}), skipped')
                continue
        if not isinstance(settings, dict):
            print(f'{path}: not a settings object, skipped')
            continue
        removed = strip(settings)
        total += len(removed)
        if not removed:
            print(f'{path}: none of the replaced hooks are wired')
            continue
        print(f'{path}: {len(removed)} hook(s) {"removed" if apply else "would be removed"}:')
        for line in removed:
            print(f'  - {line}')
        if apply:
            backup = f'{path}.{time.strftime("%Y%m%d-%H%M%S")}.bak'
            shutil.copy2(path, backup)
            # Write through a symlink to its target, and keep the file's mode.
            target = os.path.realpath(path)
            tmp = f'{target}.tmp'
            # Create the temp file with the target's mode, so a 0600 file is
            # never readable by others, not even for a moment.
            mode = os.stat(target).st_mode & 0o7777
            fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
            os.fchmod(fd, mode)
            with os.fdopen(fd, 'w') as f:
                json.dump(settings, f, indent=2)
                f.write('\n')
            os.replace(tmp, target)
            print(f'  backup: {backup}')
    if total and not apply:
        print('\nDry run. Run again with --apply to remove them.')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
