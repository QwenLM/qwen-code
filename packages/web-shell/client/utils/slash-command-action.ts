import type { WebShellSlashCommandHandler } from '../App';

export const SLASH_COMMAND_PATTERN = /^\/([^\s/]+)(?=\s|$)/;

/**
 * Compute the next selected index for an open, composer-owned slash-command
 * menu. History-recalled slash commands suppress the menu before this runs, so
 * arrow keys can keep walking input history in that path.
 * Returns null when there is nothing to select.
 */
export function nextSlashSelectionIndex(
  selectedIndex: number,
  count: number,
  direction: 'up' | 'down',
): number | null {
  if (count <= 0) return null;
  const delta = direction === 'up' ? -1 : 1;
  return (((selectedIndex + delta) % count) + count) % count;
}

export function invokeSlashCommandHandler(
  input: string,
  handler: WebShellSlashCommandHandler | undefined,
  reportError: (error: unknown, fallback: string) => void,
): boolean {
  if (!handler) return false;
  const match = input.match(SLASH_COMMAND_PATTERN);
  if (!match) return false;
  try {
    return (
      handler({
        command: match[1].toLowerCase(),
        args: input.slice(match[0].length).trim(),
        input,
      }) === true
    );
  } catch (error: unknown) {
    reportError(error, 'onSlashCommand callback failed');
    return false;
  }
}
