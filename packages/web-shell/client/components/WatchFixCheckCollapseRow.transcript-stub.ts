export function isStatusCollapseType(type: string) {
  return (
    type === 'turn_collapse' ||
    type === 'background_round_collapse' ||
    type === 'watch_fix_check_collapse' ||
    type === 'watch_fix_round'
  );
}

export const isWatchFixDisplayItem = (_item: {
  type: string;
}): _item is never => false;
export const hasWatchFixTrigger = () => false;
export const preserveTurnCollapseMarkers = <T>(items: readonly T[]): T[] =>
  items as T[];
export const getWatchFixTurnId = () => '';
export const activeWatchFixExecutionKey = () => null;
export const matchesCollapsedWatchFixMessage = () => false;
const passthrough = {
  reset: () => {},
  apply: <T>({ items }: { items: T[] }) => items,
  expandContainer: () => false,
  expandForAnchor: () => false,
  renderRow: () => null,
};
export const useWatchFixCheckCollapse = () => passthrough;
