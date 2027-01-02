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

interface SlashSelectableItem {
  readonly id?: string;
  readonly disabled?: boolean;
}

/**
 * Step over rows that cannot be applied, such as the Managed status row, so
 * arrow keys never park the highlight on a dead entry.
 */
export function nextEnabledSlashSelectionIndex(
  items: readonly SlashSelectableItem[],
  selectedIndex: number,
  direction: 'up' | 'down',
): number | null {
  const count = items.length;
  if (count === 0) return null;
  const delta = direction === 'up' ? -1 : 1;
  for (let step = 1; step <= count; step++) {
    const index = (((selectedIndex + delta * step) % count) + count) % count;
    if (!items[index]?.disabled) return index;
  }
  return null;
}

/**
 * Keep a highlighted row across an asynchronous rebuild by id. Returns -1 when
 * the row disappeared so the caller can clamp to the first item.
 */
export function preferredSlashSelectionIndex(
  items: readonly SlashSelectableItem[],
  selectedId: string | undefined,
): number | undefined {
  return selectedId === undefined
    ? undefined
    : items.findIndex((item) => item.id === selectedId);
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
