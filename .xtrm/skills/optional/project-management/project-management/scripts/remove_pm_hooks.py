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
    command = hook.get('command', '') if isinstance(hook, dict) else ''
    return any(name in command for name in REPLACED)


def strip(settings):
    """Return the removed commands; settings is edited in place."""
    removed = []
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
    apply = '--apply' in argv
    files = [a for a in argv if not a.startswith('--')] or default_files()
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
            tmp = f'{path}.tmp'
            with open(tmp, 'w') as f:
                json.dump(settings, f, indent=2)
                f.write('\n')
            os.replace(tmp, path)
            print(f'  backup: {backup}')
    if total and not apply:
        print('\nDry run. Run again with --apply to remove them.')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
