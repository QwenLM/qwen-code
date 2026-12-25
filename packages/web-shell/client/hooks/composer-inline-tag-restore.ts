import type { WebShellComposerTag } from '../customization';
import type { InlineTagPlacement } from '../utils/composerTag';

export interface InlineTagRestoreRange {
  from: number;
  to: number;
  tag: WebShellComposerTag;
}

export function planInlineTagRestore(
  text: string,
  placements: readonly InlineTagPlacement[],
  tags: readonly WebShellComposerTag[],
  serialize: (tag: WebShellComposerTag) => string,
): InlineTagRestoreRange[] {
  const existing = new Set(
    placements.map(({ start, end, tag }) => `${start}:${end}:${tag.id}`),
  );
  const ranges: InlineTagRestoreRange[] = [];
  let searchFrom = 0;
  for (const tag of tags) {
    const serialized = serialize(tag);
    if (!serialized) continue;
    let from = text.indexOf(serialized, searchFrom);
    if (from < 0) from = text.indexOf(serialized);
    if (from < 0) continue;
    const to = from + serialized.length;
    searchFrom = to;
    const key = `${from}:${to}:${tag.id}`;
    if (existing.has(key)) continue;
    existing.add(key);
    ranges.push({ from, to, tag });
  }
  return ranges;
}
