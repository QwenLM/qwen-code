export function isStatusCollapseType(type: string) {
  return type === 'turn_collapse' || type === 'background_round_collapse';
}

export const matchesCollapsedWatchFixMessage = () => false;
const passthrough = {
  reset: () => {},
  apply: <T>({ items }: { items: T[] }) => items,
  expandContainer: () => false,
  expandForAnchor: () => false,
  renderRow: () => null,
};
export const useWatchFixCheckCollapse = () => passthrough;
