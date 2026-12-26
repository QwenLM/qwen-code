import type { WebShellComposerTag } from '../customization';
import type { InlineTagPlacement } from '../utils/composerTag';

export interface InlineTagRestoreRange {
  from: number;
  to: number;
  tag: WebShellComposerTag;
}

function placementKey(from: number, to: number, tag: WebShellComposerTag) {
  return `${from}:${to}:${tag.id}`;
}

export function planInlineTagPlacementRestore(
  text: string,
  placements: readonly InlineTagPlacement[],
  targetPlacements: readonly InlineTagPlacement[],
  serialize: (tag: WebShellComposerTag) => string,
): InlineTagRestoreRange[] {
  const existing = new Set(
    placements.map(({ start, end, tag }) => placementKey(start, end, tag)),
  );
  const ranges: InlineTagRestoreRange[] = [];
  for (const placement of targetPlacements) {
    const { start, end, tag } = placement;
    if (
      start < 0 ||
      end <= start ||
      end > text.length ||
      existing.has(placementKey(start, end, tag))
    ) {
      continue;
    }
    const serialized = serialize(tag);
    if (!serialized || text.slice(start, end) !== serialized) continue;
    existing.add(placementKey(start, end, tag));
    ranges.push({ from: start, to: end, tag });
  }
  return ranges;
}

export function planInlineTagRestore(
  text: string,
  placements: readonly InlineTagPlacement[],
  tags: readonly WebShellComposerTag[],
  serialize: (tag: WebShellComposerTag) => string,
): InlineTagRestoreRange[] {
  const existing = new Set(
    placements.map(({ start, end, tag }) => placementKey(start, end, tag)),
  );
  const ranges: InlineTagRestoreRange[] = [];
  for (const tag of tags) {
    const serialized = serialize(tag);
    if (!serialized) continue;
    const from = text.indexOf(serialized);
    if (from < 0) continue;
    const second = text.indexOf(serialized, from + serialized.length);
    if (second >= 0) continue;
    const to = from + serialized.length;
    const boundary = /[\p{L}\p{N}\p{M}_.\-/@#%~+:\\]/u;
    const before =
      from > 0 ? Array.from(text.slice(0, from)).at(-1) : undefined;
    const after = to < text.length ? Array.from(text.slice(to))[0] : undefined;
    if (
      (before !== undefined && boundary.test(before)) ||
      (after !== undefined && boundary.test(after))
    )
      continue;
    const key = placementKey(from, to, tag);
    if (existing.has(key)) continue;
    existing.add(key);
    ranges.push({ from, to, tag });
  }
  return ranges;
}
