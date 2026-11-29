import type { Command } from 'commander';

/** Add placement controls shared by fresh attach and primary launch commands. */
export function addPlacementOptions(command: Command): Command {
    return command
        .option('--window-name <name>', 'With --fresh: name the new window opened by --window; alone, place in window <name> of the resolved session, creating it if missing (overflow <name>-2)')
        .option('--pane <target>', 'With --fresh, split into an existing window')
        .option('--workers', 'With --fresh, place in a workers* window')
        .option('--session <name>', 'With --fresh, select the placement session')
        .option('--layout <name>', 'With --fresh, select the placement layout')
        .option('--no-follow', 'With --fresh: do not switch the client to the placed pane (default: an interactive targeted launch follows)');
}
