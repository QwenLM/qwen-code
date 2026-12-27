import type { WebShellComposerTag } from '../customization';
import {
  getComposerTagSerialized,
  type InlineTagPlacement,
} from '../utils/composerTag';

export function serializeComposerTag(tag: WebShellComposerTag): string {
  return getComposerTagSerialized(tag);
}

function serializeComposerTags(tags: readonly WebShellComposerTag[]): string {
  return tags.map(serializeComposerTag).join('\n');
}

export function buildComposerPrompt(
  text: string,
  tags: readonly WebShellComposerTag[],
): string {
  const tagText = serializeComposerTags(tags);
  if (!tagText) return text;
  if (!text) return tagText;
  return `${tagText}\n\n${text}`;
}

export function buildComposerPromptWithInlineTagPlacements(
  text: string,
  topTags: readonly WebShellComposerTag[],
  inlineTags: readonly InlineTagPlacement[],
): string {
  return buildComposerPrompt(
    replaceInlineTagPlacements(text, inlineTags),
    topTags,
  );
}

export function replaceInlineTagPlacements(
  text: string,
  inlineTags: readonly InlineTagPlacement[],
): string {
  const placements = inlineTags
    .filter(
      (placement) =>
        placement.start >= 0 &&
        placement.end > placement.start &&
        placement.end <= text.length,
    )
    .slice()
    .sort((left, right) => left.start - right.start);
  if (placements.length === 0) return text;

  let cursor = 0;
  const parts: string[] = [];
  for (const placement of placements) {
    if (placement.start < cursor) continue;
    parts.push(text.slice(cursor, placement.start));
    parts.push(serializeComposerTag(placement.tag));
    cursor = placement.end;
  }
  parts.push(text.slice(cursor));
  return parts.join('');
}
