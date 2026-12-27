import type { PromptFile, PromptImage } from '../../adapters/promptTypes';
import type { WebShellComposerTag } from '../../customization';
import type { ManagedInputBlock } from './managed-agent-provider';
import type { EditorHandle } from '../../hooks/useComposerCore';
import {
  isSameReplyQuote,
  parseReplyQuotesFromMessage,
  type ReplyQuote,
} from '../../utils/reply-quote';
import type { InlineTagPlacement } from '../../utils/composerTag';
import type { PendingPrompt } from './managed-pending-prompt';
import { hasManagedAsset } from './managed-turn-retry';

const MAX_INPUT_BYTES = 8 * 1024 * 1024;
const TEXT_EXTENSIONS = new Set([
  'txt',
  'md',
  'markdown',
  'csv',
  'log',
  'json',
  'jsonl',
  'yaml',
  'yml',
  'xml',
  'html',
  'htm',
  'css',
  'scss',
  'js',
  'jsx',
  'ts',
  'tsx',
  'py',
  'java',
  'sql',
  'sh',
  'bash',
  'rs',
  'go',
  'c',
  'h',
  'cpp',
  'toml',
  'ini',
  'properties',
  'svg',
]);
const TEXT_MIMES = new Set([
  'application/json',
  'application/xml',
  'application/javascript',
  'application/x-yaml',
  'application/yaml',
  'image/svg+xml',
]);

function privateBlock(block: ManagedInputBlock) {
  if (block.type === 'input_file')
    return {
      type: 'resource',
      resource: {
        uri: `managed-input:///${encodeURIComponent(block.name).replace(/[!'()~]/gu, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)}`,
        mimeType: block.mime_type,
        text: block.text,
      },
    };
  if (block.type === 'input_image')
    return {
      type: 'image',
      data: block.data,
      mimeType:
        block.mime_type === 'image/jpg' ? 'image/jpeg' : block.mime_type,
    };
  return { type: 'text', text: block.text };
}

export function isManagedInput(value: unknown): value is ManagedInputBlock[] {
  if (!Array.isArray(value) || value.length > 100) return false;
  try {
    for (const item of value) {
      if (!item || typeof item !== 'object' || Array.isArray(item))
        return false;
      const block = item as Record<string, unknown>;
      if (block['type'] === 'input_text' || block['type'] === 'text') {
        if (
          Object.keys(block).length !== 2 ||
          typeof block['text'] !== 'string' ||
          !block['text']
        )
          return false;
      } else if (block['type'] === 'input_file') {
        const name = block['name'];
        const mime = block['mime_type'];
        if (
          Object.keys(block).length !== 4 ||
          typeof name !== 'string' ||
          !name.trim() ||
          name.length > 255 ||
          name === '.' ||
          name === '..' ||
          /[/\\\p{Cc}]/u.test(name) ||
          typeof mime !== 'string' ||
          !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/u.test(mime) ||
          !(
            mime.startsWith('text/') ||
            TEXT_MIMES.has(mime) ||
            (mime === 'application/octet-stream' &&
              TEXT_EXTENSIONS.has(name.split('.').at(-1)!.toLowerCase()))
          ) ||
          typeof block['text'] !== 'string' ||
          !block['text'] ||
          block['text'].includes('\0')
        )
          return false;
      } else if (block['type'] === 'input_image') {
        if (
          Object.keys(block).length !== 3 ||
          typeof block['data'] !== 'string' ||
          !block['data'] ||
          block['data'].length > MAX_INPUT_BYTES
        )
          return false;
        const bytes = atob(block['data']);
        if (btoa(bytes) !== block['data']) return false;
        const valid =
          block['mime_type'] === 'image/png'
            ? bytes.startsWith('\x89PNG\r\n\x1a\n')
            : block['mime_type'] === 'image/jpeg' ||
                block['mime_type'] === 'image/jpg'
              ? bytes.startsWith('\xff\xd8\xff')
              : block['mime_type'] === 'image/gif'
                ? bytes.startsWith('GIF87a') || bytes.startsWith('GIF89a')
                : block['mime_type'] === 'image/webp' &&
                  bytes.startsWith('RIFF') &&
                  bytes.slice(8, 12) === 'WEBP';
        if (!valid) return false;
      } else return false;
    }
    return (
      !value.some(
        (block) => block.type === 'input_file' || block.type === 'input_image',
      ) ||
      new TextEncoder().encode(JSON.stringify(value.map(privateBlock)))
        .length <= MAX_INPUT_BYTES
    );
  } catch {
    return false;
  }
}

export async function encodeManagedInput(
  text: string,
  images: readonly PromptImage[] = [],
  files: readonly PromptFile[] = [],
): Promise<ManagedInputBlock[]> {
  const blocks: ManagedInputBlock[] = text
    ? [{ type: 'input_text', text }]
    : [];
  for (const file of files) {
    if (file.data && file.data.size > MAX_INPUT_BYTES)
      throw new Error(
        'Attachments and text together must fit within 8 MiB of encoded input.',
      );
    let contents = file.text;
    if (contents === undefined && file.data) {
      try {
        contents = new TextDecoder('utf-8', { fatal: true }).decode(
          await file.data.arrayBuffer(),
        );
      } catch {
        throw new Error(
          'This file is not valid UTF-8 text. PDF, Office, audio and video files are not supported.',
        );
      }
    }
    blocks.push({
      type: 'input_file',
      name: file.name,
      mime_type:
        file.media_type.split(';')[0]?.trim().toLowerCase() ||
        'application/octet-stream',
      text: contents ?? '',
    });
  }
  for (const image of images) {
    const mime =
      image.media_type === 'image/jpg' ? 'image/jpeg' : image.media_type;
    if (
      mime !== 'image/png' &&
      mime !== 'image/jpeg' &&
      mime !== 'image/gif' &&
      mime !== 'image/webp'
    )
      throw new Error('Only PNG, JPEG, GIF and WebP images are supported.');
    blocks.push({
      type: 'input_image',
      data: image.data,
      mime_type: mime,
    });
  }
  if (!isManagedInput(blocks))
    throw new Error(
      'Use a nonempty UTF-8 text file or a valid PNG, JPEG, GIF or WebP image. Attachments and text together must fit within 8 MiB of encoded input.',
    );
  return blocks;
}

export function managedInputText(input: readonly ManagedInputBlock[]): string {
  return input
    .flatMap((block) =>
      block.type === 'input_text' || block.type === 'text' ? [block.text] : [],
    )
    .join('\n');
}

export function restoreManagedDraftText(
  editor: EditorHandle | null,
  rawText: string,
  draftText: string,
  force = false,
): boolean {
  if (!editor) return false;
  const supportsQuoteDraft =
    typeof editor.replaceReplyQuotes === 'function' ||
    typeof editor.restoreReplyQuotes === 'function';
  const parsed = parseReplyQuotesFromMessage(rawText);
  const needsLegacyQuoteText = !supportsQuoteDraft && parsed.quotes.length > 0;
  if (!force && editor.getText() === draftText) {
    if (needsLegacyQuoteText) {
      editor.setText(rawText);
      return true;
    }
    if (supportsQuoteDraft && parsed.quotes.length > 0) {
      const currentQuotes = editor.getReplyQuotes?.() ?? [];
      const missingQuotes = parsed.quotes.filter(
        (quote) =>
          !currentQuotes.some((existing) => isSameReplyQuote(existing, quote)),
      );
      if (missingQuotes.length > 0) {
        editor.restoreReplyQuotes?.(missingQuotes);
      }
    }
    return false;
  }
  if (needsLegacyQuoteText) editor.setText(rawText);
  else editor.setText(draftText, { allowQuotes: false });
  return true;
}

export function restoreManagedDraftQuotes(
  editor: EditorHandle | null,
  quotes: readonly ReplyQuote[],
): void {
  if (!editor) return;
  if (editor.replaceReplyQuotes) {
    editor.replaceReplyQuotes(quotes);
    return;
  }
  if (quotes.length > 0) editor.restoreReplyQuotes?.(quotes);
}

export function restoreManagedDraftTags(
  editor: EditorHandle | null,
  draftTags?: readonly WebShellComposerTag[],
  draftInlineTags?: readonly WebShellComposerTag[],
  draftInlineTagPlacements?: readonly InlineTagPlacement[],
): void {
  if (!editor) return;
  const existing = new Set((editor.getTags?.() ?? []).map((tag) => tag.id));
  const missingTopTags =
    draftTags?.filter((tag) => !existing.has(tag.id)) ?? [];
  if (missingTopTags.length > 0) editor.addTags(missingTopTags);
  if (draftInlineTagPlacements?.length && editor.restoreInlineTagPlacements) {
    editor.restoreInlineTagPlacements(draftInlineTagPlacements);
  } else if (draftInlineTags?.length) {
    editor.restoreInlineTags?.(draftInlineTags);
  }
}

function fileTagNames(tag: WebShellComposerTag): string[] {
  const names = new Set<string>();
  const metadata = tag.metadata;
  if (metadata && typeof metadata === 'object') {
    const managed = (metadata as Record<string, unknown>)['managedFile'];
    if (managed && typeof managed === 'object') {
      const name = (managed as Record<string, unknown>)['name'];
      if (typeof name === 'string' && name) names.add(name);
    }
  }
  for (const raw of [tag.value, tag.serialized]) {
    if (!raw) continue;
    const path = raw.startsWith('@') ? raw.slice(1) : raw;
    const base = path.split(/[\\/]/).pop();
    if (base) names.add(base);
  }
  return [...names];
}

function isTagSnapshotName(
  name: string,
  candidates: readonly string[],
): boolean {
  if (candidates.some((base) => name === base)) return true;
  const renamed = /^reference-\d+-(.+)$/u.exec(name);
  if (!renamed) return false;
  const rest = renamed[1]!;
  return candidates.some(
    (base) => rest === Array.from(base).slice(-100).join(''),
  );
}

export function restoreManagedAttachments(
  editor: EditorHandle | null,
  input?: readonly ManagedInputBlock[],
  directFileCount?: number,
): void {
  const images = input
    ? input.flatMap((block) =>
        block.type === 'input_image'
          ? [
              {
                data: block.data,
                media_type:
                  block.mime_type === 'image/jpg'
                    ? 'image/jpeg'
                    : block.mime_type,
              },
            ]
          : [],
      )
    : [];
  const fileBlocks = input
    ? input.filter(
        (block): block is Extract<ManagedInputBlock, { type: 'input_file' }> =>
          block.type === 'input_file',
      )
    : [];
  const fileTags = new Map<string, WebShellComposerTag>();
  if (directFileCount === undefined && editor) {
    for (const tag of [
      ...(editor.getTags?.() ?? []),
      ...(editor.getInlineTags?.() ?? []),
    ]) {
      if (tag.kind !== 'file') continue;
      const metadata = tag.metadata as Record<string, unknown> | undefined;
      if (metadata?.['managedUpload'] && !metadata['managedFile']) continue;
      fileTags.set(tag.id, tag);
    }
  }
  const tagFileIndices = new Set<number>();
  for (const tag of fileTags.values()) {
    const names = fileTagNames(tag);
    if (names.length === 0) continue;
    for (let index = fileBlocks.length - 1; index >= 0; index--) {
      if (tagFileIndices.has(index)) continue;
      if (isTagSnapshotName(fileBlocks[index]!.name, names)) {
        tagFileIndices.add(index);
        break;
      }
    }
  }
  const directFiles =
    directFileCount === undefined
      ? fileBlocks.filter((_, index) => !tagFileIndices.has(index))
      : fileBlocks.slice(0, Math.max(0, directFileCount));
  const files = directFiles.map((block) => ({
    name: block.name,
    media_type: block.mime_type,
    text: block.text,
  }));
  if (!editor || (images.length === 0 && files.length === 0)) return;
  const hasExistingImages = editor.getImages
    ? editor.getImages().length > 0
    : editor.hasAttachments();
  const hasExistingFiles = editor.getFiles
    ? editor.getFiles().length > 0
    : editor.hasAttachments();
  if (images.length > 0 && !hasExistingImages) editor.restoreImages(images);
  if (files.length > 0 && !hasExistingFiles) editor.restoreFiles(files);
}

export function restoreManagedPendingDraft(
  editor: EditorHandle | null,
  current: PendingPrompt,
): string {
  const parsed = parseReplyQuotesFromMessage(current.text);
  const draftText =
    current.draftText ??
    (hasManagedAsset(parsed.body, current.assetReference) ||
    current.snapshots?.length
      ? ''
      : parsed.body);
  const preserveComposerDraft = current.draftFromComposer === true;
  if (preserveComposerDraft && editor?.hasInput?.()) return draftText;
  if (editor) {
    if (!preserveComposerDraft) editor.clearAttachments?.();
    for (const tag of editor.getTags?.() ?? []) {
      if (
        tag.removable !== false &&
        !current.draftTags?.some((desired) => desired.id === tag.id)
      ) {
        editor.removeTag(tag.id);
      }
    }
  }
  restoreManagedDraftText(
    editor,
    current.assetReference || current.snapshots?.length
      ? draftText
      : current.text,
    draftText,
    true,
  );
  restoreManagedDraftQuotes(editor, current.draftQuotes ?? parsed.quotes);
  restoreManagedDraftTags(
    editor,
    current.draftTags,
    current.draftInlineTags,
    current.draftInlineTagPlacements,
  );
  if (!preserveComposerDraft) {
    restoreManagedAttachments(
      editor,
      current.input,
      current.draftDirectFileCount,
    );
  }
  return draftText;
}
