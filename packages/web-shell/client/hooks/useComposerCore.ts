import {
  createElement,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useCallback,
  useMemo,
  type ReactNode,
  type ClipboardEventHandler,
  type DragEventHandler,
} from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { FileTypeIcon } from '../components/FileTypeIcon';
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  keymap,
  placeholder,
  tooltips,
  type DecorationSet,
} from '@codemirror/view';
import {
  EditorState,
  Compartment,
  MapMode,
  Prec,
  Transaction,
  StateEffect,
  StateField,
} from '@codemirror/state';
import {
  defaultKeymap,
  history,
  historyKeymap,
  invertedEffects,
  isolateHistory,
} from '@codemirror/commands';
import {
  acceptCompletion,
  autocompletion,
  closeCompletion,
  completionStatus,
  moveCompletionSelection,
  startCompletion,
} from '@codemirror/autocomplete';
import { minimalSetup } from 'codemirror';
import {
  isCoarsePointerDevice,
  useIsTouchComposer,
} from './useIsTouchComposer';
import {
  clearCompletionHoverInfo,
  hasCommandHoverInfo,
  renderCompletionHoverInfo,
} from './completion-hover-info.js';
import type { CommandInfo } from '../adapters/types';
import type { PromptFile, PromptImage } from '../adapters/promptTypes';
import {
  discardPastedImage,
  markPastedImagesSubmitted,
  pastedImageUploadsBlockSubmit,
  startPastedImageUploads,
  usePastedImageUploadUpdates,
  type PreparePastedImage,
} from './pasted-image-uploads';
import type { UseDaemonFollowupSuggestionReturn } from '@qwen-code/web-shell/daemon-react-sdk';
import { useOptionalComposerWorkspace } from './useComposerWorkspace.js';
import * as codexDraft from './composer-codex-draft.js';
import {
  followupCursorAtEnd,
  getFollowupCompletion,
  visibleFollowupGhost,
} from './useFollowupListPresentation';
import {
  getImplicitTabCompletion,
  getMissingSlashPrefixCompletion,
  getSlashCommandCompletionResult,
  type SkillInfo,
  type SlashArgumentCompleter,
} from '../completions/slashCompletion';
import {
  DEFAULT_COMMAND_CATEGORY_ORDER,
  type CommandDisplayCategoryOrder,
} from '../utils/commandDisplay';
import {
  collectPromptLinkFillMarkers,
  promptLinkFillInvertedEffects,
  withPromptLinkFillEffect,
  type ComposerTextReplacementOptions,
  type PromptLinkFillMarker,
} from '../utils/prompt-link-fill';
import {
  getPromptHistoryStorageKey,
  getShellHistoryStorageKey,
  pushInputHistoryEntry,
  useInputHistory,
} from '../hooks/useInputHistory';
import { useRemoteInputHistory } from './useRemoteInputHistory';
import type { DaemonInputHistoryKind } from '../daemon/workspace/types';
import { resolveShellKind } from './shell-path-escape';
import { useShellHistoryQuickItems } from './useShellHistoryQuickItems';
import { MAX_INPUT_HISTORY_ENTRY_CHARS } from '@qwen-code/qwen-code-core/utils/input-history.js';
import type { RankedInputHistoryMatch } from '../utils/inputHistoryTypes';
import {
  isBuiltinProviderEnabled,
  useAtMentionMenu,
  type AtMentionEditor,
  type AtMentionMenuState,
  type AtMentionWorkspaceActions,
} from './useAtMentionMenu';
import { SESSION_PROVIDER_ID } from './useAtMentionSources';
import { createSessionReferenceSearch } from './session-reference-search';
import { useI18n } from '../i18n';
import { ArrowKeyHistoryContext } from '../WebShellContexts';
import {
  inputHighlight,
  inputHighlightTheme,
} from '../extensions/inputHighlight';
import { getShadowAwareActiveElement, isEditableTarget } from '../utils/dom';
import {
  caretGraphemeColumn,
  discardMirror,
  lineIndexAt,
  visualLineStartsAround,
  revealCaret,
  readTouchLayout,
} from '../utils/touchCaret';
import { computeCaretTarget } from './composer-caret-target';
export { computeCaretTarget } from './composer-caret-target';
import { cssUrlValue } from '../utils/cssUrlVar';
import type { ReplyQuote } from '../utils/reply-quote';
import {
  QUOTE_FENCE_OPEN,
  breakQuoteFenceFollowup,
  buildQuoteReferenceTag,
  findQuoteFenceRanges,
} from '../utils/quoteReference';
import {
  nextSlashSelectionIndex,
  SLASH_COMMAND_PATTERN,
} from '../utils/slash-command-action';
import {
  buildComposerPrompt,
  replaceInlineTagPlacements,
  serializeComposerTag,
} from './composer-prompt-format';
import {
  planInlineTagPlacementRestore,
  planInlineTagRestore,
} from './composer-inline-tag-restore';
import {
  clearParkedHistoryQuotes,
  parkHistoryQuotes,
  restoreParkedHistoryQuotes,
} from './composer-history-parking';
export {
  buildComposerPrompt,
  buildComposerPromptWithInlineTagPlacements,
  replaceInlineTagPlacements,
  serializeComposerTag,
} from './composer-prompt-format';
import * as composerReplyQuotes from '../components/composer/composer-reply-quotes';
import {
  type InlineTagPlacement,
  type ComposerReferenceDraft,
  hoistInlineDraftReferences,
  getComposerTagDisplay,
  getComposerTagIconUrl,
  getComposerTagLabel,
  getComposerTagSerialized,
  getComposerTagValue,
  isBuiltinComposerTagIconUrl,
  isPreviewableFileComposerTag,
  parseUserMessageContentSafely,
} from '../utils/composerTag';
// Re-exported for existing importers; the definitions moved to
// utils/composerTag.ts so read-only consumers can reach them without pulling
// CodeMirror in (#11031).
export {
  type InlineTagPlacement,
  getComposerTagDisplay,
  getComposerTagLabel,
  getComposerTagValue,
} from '../utils/composerTag';
import {
  useComposerContinuation,
  type ContinuationDraft,
} from './useComposerContinuation';
export type { ContinuationDraft } from './useComposerContinuation';
import { selectionMessages } from '../components/table-selection/messages';
import { useAssetReference, type AssetSource } from './use-asset-reference';
import type { DaemonInputAnnotation } from '@qwen-code/sdk/daemon';
import {
  hasTableSnapshot,
  mapRestoredInputAnnotationsAfterTextChange,
  resolveSlashCommandForSubmission,
  sameComposerTags,
  sameInputAnnotations,
  shiftAnnotations,
  withoutRestoredSnapshots,
  type ComposerSubmitCommit,
  type ComposerSubmitMetadata,
} from './composer-submission';
import {
  collectPreviewTexts,
  previewValueIndices,
  rememberPreviewTexts,
} from './composer-preview-texts';
export {
  mapRestoredInputAnnotationsAfterTextChange,
  resolveComposerSubmission,
  type ComposerSubmitCommit,
  type ComposerSubmitMetadata,
} from './composer-submission';
import { isSafeImageSrc } from '../components/messages/Markdown';
import type {
  ComposerTagClickHandler,
  ComposerTagRenderer,
  UserMessageContentParser,
  WebShellComposerApi,
  WebShellComposerInput,
  WebShellComposerTag,
  WebShellComposerTagIconMap,
  WebShellComposerTagOptions,
  WebShellComposerTextOptions,
  WebShellBuiltinAtProvidersConfig,
  WebShellAtProvider,
} from '../customization';
import { useWebShellPortalRoot } from '../portalRoot';
import {
  createImageIngestionLane,
  dedupeAttachmentName,
  extractFiles,
  extractFileTransfer,
  extractPastedImageDataUrl,
  hasFileTransferPayload,
  MAX_IMAGE_ATTACHMENT_DATA_BYTES,
  MAX_FILE_ATTACHMENT_DATA_BYTES,
  readImageTransfer,
  readPastedImageDataUrl,
  readFileTransfer,
  sanitizeAttachmentName,
  type ExtractedFileTransfer,
} from '../utils/imageIngestion';
import {
  createComposerDraftAttachmentStore,
  subtractDraftAttachments,
  type ComposerDraftAttachments,
} from './composer-draft-attachments';
import {
  getComposerDraftStorageKey,
  loadComposerDraft,
  loadComposerDraftData,
  mapPendingDraftRange,
  saveComposerDraft,
  type StoredComposerReferenceDraft,
} from './composer-draft-storage';
export {
  getComposerDraftStorageKey,
  type PendingComposerDraftReferences,
} from './composer-draft-storage';
import {
  findComposerDraftSession,
  getComposerDraftSession,
  type ComposerDraftChange,
  type ComposerDraftContent,
  type ComposerDraftSession,
} from './composer-draft-session';
import {
  createPastedTextFile,
  detectTablePaste,
  isPastedTable,
  shouldFoldPastedText,
  type TablePaste,
} from '../utils/largePaste';
import { ensureTooltipStyles } from './composer-tooltip-styles';
import { useComposerShellModeInput } from './useComposerShellModeInput';
import * as shellModeInput from '../components/composer/shell-mode-input';
import type { CollapsedComposerVoiceBridge } from '../components/composer/CollapsedComposerBar';

const EMPTY_ATTACHMENTS: ComposerDraftAttachments = { images: [], files: [] };
// Acceptance callbacks can outlive the composer instance that submitted them.
const composerDraftEdits = new Map<string, number>();

interface ComposerDraftAssignment {
  storageKey: string | undefined;
  assignedSessionId?: string;
  editsAtSubmit: number | undefined;
  canMigrate(): boolean;
}

function markComposerDraftEdited(key: string | undefined): void {
  if (key) composerDraftEdits.set(key, (composerDraftEdits.get(key) ?? 0) + 1);
}

function nameNewFiles(
  existing: readonly PromptFile[],
  incoming: readonly PromptFile[],
) {
  const taken = new Set(existing.map((file) => file.name));
  return incoming.map((file) => {
    const name = dedupeAttachmentName(sanitizeAttachmentName(file.name), taken);
    taken.add(name);
    return { ...file, name };
  });
}

// ---- Inline tag CodeMirror extension (shared) ----

interface InlineTagRange {
  from: number;
  to: number;
  tag: InlineComposerTag;
  sessionPrefix?: '' | ' ';
}

interface InlineTagDecorationSpec {
  tag: InlineComposerTag;
}

type InlineComposerTag = WebShellComposerTag & {
  iconUrl?: string;
  renderContent?: ComposerTagRenderer;
  tooltip?: ReactNode;
  tooltipText?: string;
  onClick?: ComposerTagClickHandler;
  removeAriaLabel?: string;
};

function toPublicComposerTag(tag: InlineComposerTag): WebShellComposerTag {
  const publicTag = { ...tag };
  delete publicTag.iconUrl;
  delete publicTag.renderContent;
  delete publicTag.tooltip;
  delete publicTag.tooltipText;
  delete publicTag.onClick;
  delete publicTag.removeAriaLabel;
  return publicTag;
}

export const addInlineTagEffect = StateEffect.define<InlineTagRange>({
  map: (value) => value,
});
export const removeInlineTagEffect = StateEffect.define<{
  predicate?: (tag: WebShellComposerTag) => boolean;
}>();
export const clearInlineTagsEffect = StateEffect.define<void>();
const restoreSuggestionProtection = StateEffect.define<void>();
const setInlineTagRemoveLabelEffect =
  StateEffect.define<(name: string) => string>();

const inlineTagRemoveLabelField = StateField.define<(name: string) => string>({
  create() {
    return (name: string) => `Remove ${name}`;
  },
  update(value, tr) {
    let next = value;
    for (const effect of tr.effects) {
      if (effect.is(setInlineTagRemoveLabelEffect)) {
        next = effect.value;
      }
    }
    return next;
  },
});

// A separator can outlive the first of several consecutive session chips.
const sessionSpaces = StateField.define<Map<number, 'before' | 'after'>>({
  create: () => new Map(),
  update(spaces, tr) {
    if (!tr.docChanged || (!spaces.size && !tr.effects.length)) return spaces;
    const next = new Map<number, 'before' | 'after'>();
    for (const [pos, side] of spaces) {
      const mapped = tr.changes.mapPos(pos, 1, MapMode.TrackAfter);
      if (mapped !== null) next.set(mapped, side);
    }
    for (const effect of tr.effects) {
      if (!effect.is(addInlineTagEffect)) continue;
      const { from, to, sessionPrefix } = effect.value;
      if (sessionPrefix === undefined) continue;
      if (sessionPrefix) next.set(from - 1, 'before');
      next.set(to, 'after');
    }
    return next;
  },
});

function removeInlineTagsFromView(
  view: EditorView,
  predicate?: (tag: WebShellComposerTag) => boolean,
) {
  const { doc } = view.state;
  const spaces = view.state.field(sessionSpaces);
  const ranges: InlineTagRange[] = [];
  view.state
    .field(inlineComposerTagField)
    .between(0, doc.length, (from, to, value) => {
      const tag = (value.spec as Partial<InlineTagDecorationSpec>).tag;
      if (tag && (!predicate || predicate(tag))) {
        ranges.push({ from, to, tag });
      }
    });
  if (ranges.length === 0) return;
  let remaining = doc.toString();
  const changes = ranges.reverse().map((range) => {
    let { from, to } = range;
    if (range.tag.kind === 'session') {
      if (spaces.get(to) === 'after') to++;
      if (to === remaining.length && spaces.get(from - 1) === 'before') from--;
    }
    remaining = remaining.slice(0, from) + remaining.slice(to);
    return { from, to, insert: '' };
  });
  const preserveSpaces =
    spaces.size > 0 && ranges.every((range) => range.tag.kind === 'session');
  view.dispatch({
    changes:
      !preserveSpaces && !remaining.trim()
        ? { from: 0, to: doc.length, insert: '' }
        : changes.reverse(),
    effects: removeInlineTagEffect.of({ predicate }),
    scrollIntoView: true,
  });
}

let nextComposerTagTooltipId = 0;

// Root.unmount() flushes pending sync work across ALL roots (#12826). Callers
// pass the roots they captured before nulling the widget fields, so a fresh
// root created by a later re-render is never unmounted here.
function deferComposerTagRootUnmount(
  contentRoot: Root | null,
  tooltipRoot: Root | null,
): void {
  queueMicrotask(() => {
    contentRoot?.unmount();
    tooltipRoot?.unmount();
  });
}

class ComposerTagWidget extends WidgetType {
  private contentRoot: Root | null = null;
  private tooltipRoot: Root | null = null;

  constructor(private readonly tag: InlineComposerTag) {
    super();
  }

  eq(other: ComposerTagWidget): boolean {
    return (
      this.tag.id === other.tag.id &&
      this.tag.label === other.tag.label &&
      this.tag.value === other.tag.value &&
      this.tag.kind === other.tag.kind &&
      this.tag.icon === other.tag.icon &&
      this.tag.serialized === other.tag.serialized &&
      this.tag.removable === other.tag.removable &&
      this.tag.iconUrl === other.tag.iconUrl &&
      this.tag.renderContent === other.tag.renderContent &&
      this.tag.tooltip === other.tag.tooltip &&
      this.tag.tooltipText === other.tag.tooltipText &&
      this.tag.onClick === other.tag.onClick &&
      this.tag.removeAriaLabel === other.tag.removeAriaLabel
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const chip = document.createElement('span');
    const publicTag = toPublicComposerTag(this.tag);
    chip.style.cssText =
      'position:relative;display:inline-flex;align-items:center;max-width:min(44ch,100%);min-height:20px;margin:0 0.25ch;border:1px solid var(--border);border-radius:4px;background:var(--secondary);color:var(--foreground);font-family:var(--font-mono,monospace);font-size:12px;line-height:1.2;vertical-align:baseline;';
    if (this.tag.onClick) {
      chip.setAttribute('role', 'button');
      chip.tabIndex = 0;
      chip.style.cursor = 'pointer';
      chip.addEventListener('pointerdown', (event) => {
        event.preventDefault();
        event.stopPropagation();
      });
      chip.addEventListener('mousedown', (event) => {
        event.preventDefault();
        event.stopPropagation();
      });
      chip.addEventListener('click', (event) => {
        event.stopPropagation();
        this.tag.onClick?.({
          tag: publicTag,
          placement: 'composer',
          readonly: false,
          anchorRect: chip.getBoundingClientRect(),
        });
      });
      chip.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        this.tag.onClick?.({
          tag: publicTag,
          placement: 'composer',
          readonly: false,
          anchorRect: chip.getBoundingClientRect(),
        });
      });
    }
    const hasCustomTooltip =
      this.tag.tooltip !== undefined && this.tag.tooltip !== null;
    if (isPreviewableFileComposerTag(this.tag)) {
      chip.style.verticalAlign = 'middle';
      chip.style.background = 'var(--chat-editor-bg-primary)';
      chip.style.borderRadius = '8px';
      chip.style.minHeight = '28px';
      chip.style.fontFamily = 'var(--font-sans,system-ui,sans-serif)';
      if (!hasCustomTooltip) {
        chip.title = getComposerTagValue(this.tag);
      }
    }
    const rawTagLabel = getComposerTagLabel(this.tag);
    const tagValue = getComposerTagValue(this.tag);
    const tagLabel = this.tag.kind ? '' : rawTagLabel;
    const iconUrl = this.tag.iconUrl ?? getComposerTagIconUrl(this.tag.kind);
    const safeIconUrl =
      iconUrl &&
      (isBuiltinComposerTagIconUrl(iconUrl) || isSafeImageSrc(iconUrl))
        ? iconUrl
        : undefined;
    let customContent: ReactNode | null | undefined;
    try {
      customContent = this.tag.renderContent?.({
        tag: publicTag,
        placement: 'composer',
        readonly: false,
      });
    } catch (error) {
      console.warn('[WebShell] inline tag renderContent failed', error);
    }

    let renderedCustomContent = false;
    if (customContent !== undefined && customContent !== null) {
      const content = document.createElement('span');
      content.style.cssText =
        'display:inline-flex;align-items:center;min-width:0;max-width:100%;';
      try {
        this.contentRoot = createRoot(content);
        this.contentRoot.render(customContent);
        chip.appendChild(content);
        renderedCustomContent = true;
      } catch (error) {
        const contentRoot = this.contentRoot;
        this.contentRoot = null;
        deferComposerTagRootUnmount(contentRoot, null);
        console.warn('[WebShell] inline tag renderContent failed', error);
      }
    }

    if (
      !renderedCustomContent &&
      isPreviewableFileComposerTag(this.tag) &&
      !this.tag.icon &&
      safeIconUrl === getComposerTagIconUrl('file')
    ) {
      const icon = document.createElement('span');
      icon.style.cssText =
        'display:inline-flex;width:16px;height:16px;flex:0 0 auto;margin-left:8px;color:var(--muted-foreground);';
      icon.setAttribute('aria-hidden', 'true');
      this.contentRoot = createRoot(icon);
      this.contentRoot.render(
        createElement(FileTypeIcon, { name: tagValue, size: 16 }),
      );
      chip.appendChild(icon);
    } else if (!renderedCustomContent && safeIconUrl) {
      const icon = document.createElement('span');
      icon.style.cssText =
        'display:block;width:12px;height:12px;flex:0 0 auto;margin-left:7px;background:currentColor;mask:var(--composer-tag-icon-url) center / contain no-repeat;-webkit-mask:var(--composer-tag-icon-url) center / contain no-repeat;';
      icon.style.setProperty(
        '--composer-tag-icon-url',
        cssUrlValue(safeIconUrl),
      );
      chip.appendChild(icon);
    }

    if (!renderedCustomContent) {
      this.appendDefaultContent(chip, tagLabel, tagValue);
    }

    if (this.tag.tooltip !== undefined && this.tag.tooltip !== null) {
      this.appendTooltip(chip, this.tag.tooltip);
    }

    if (this.tag.removable !== false) {
      this.appendRemoveButton(chip, view);
    }

    return chip;
  }

  private appendDefaultContent(
    chip: HTMLElement,
    tagLabel: string,
    tagValue: string,
  ) {
    // The trailing box owns the chip's right edge: the remove button when the
    // tag has one, otherwise the last piece of text, which would sit flush
    // against the border without an inset of its own (issue #11997).
    const rightInset = this.tag.removable === false ? '7px' : '0';

    if (tagLabel) {
      const label = document.createElement('span');
      label.style.cssText = `min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:3px ${tagValue ? '0' : rightInset} 3px 7px;color:var(--agent-blue-500);`;
      label.textContent = tagLabel;
      chip.appendChild(label);
    }

    if (tagValue) {
      const value = document.createElement('span');
      value.style.cssText = `max-width:32ch;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:3px ${rightInset} 3px 0.5ch;color:var(--foreground, #e4e4e4);`;
      value.textContent = tagValue;
      chip.appendChild(value);
    } else if (!tagLabel) {
      const fallback = document.createElement('span');
      fallback.style.cssText = `min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:3px ${rightInset} 3px 7px;color:var(--agent-blue-500);`;
      fallback.textContent = this.tag.id;
      chip.appendChild(fallback);
    }
  }

  private appendTooltip(chip: HTMLElement, tooltip: ReactNode) {
    const tooltipElement = document.createElement('span');
    tooltipElement.setAttribute('role', 'tooltip');
    tooltipElement.style.cssText =
      'position:absolute;z-index:calc(var(--web-shell-tooltip-z-index,1000) + 1);top:calc(100% + 6px);left:0;display:none;min-width:160px;max-width:min(320px,80vw);padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:var(--background);box-shadow:0 8px 24px rgba(0,0,0,0.18);color:var(--foreground);font-family:var(--font-sans,system-ui,sans-serif);font-size:12px;line-height:1.5;white-space:normal;';
    try {
      this.tooltipRoot = createRoot(tooltipElement);
      this.tooltipRoot.render(tooltip);
      chip.appendChild(tooltipElement);
      tooltipElement.id = `composer-tag-tooltip-${++nextComposerTagTooltipId}`;
      chip.setAttribute('aria-describedby', tooltipElement.id);
    } catch (error) {
      const tooltipRoot = this.tooltipRoot;
      this.tooltipRoot = null;
      deferComposerTagRootUnmount(null, tooltipRoot);
      if (this.tag.tooltipText) {
        chip.title = this.tag.tooltipText;
      }
      console.warn('[WebShell] inline tag tooltip render failed', error);
      return;
    }
    const show = () => {
      tooltipElement.style.display = 'block';
    };
    const hide = () => {
      tooltipElement.style.display = 'none';
    };
    chip.addEventListener('mouseenter', show);
    chip.addEventListener('mouseleave', hide);
    chip.addEventListener('focusin', show);
    chip.addEventListener('focusout', hide);
  }

  private appendRemoveButton(chip: HTMLElement, view: EditorView) {
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.setAttribute(
      'aria-label',
      this.tag.removeAriaLabel ?? `Remove ${getComposerTagDisplay(this.tag)}`,
    );
    remove.style.cssText =
      'flex:0 0 auto;width:22px;height:22px;padding:0;border:0;background:transparent;color:var(--muted-foreground);font:inherit;line-height:22px;cursor:pointer;';
    remove.textContent = '×';
    remove.addEventListener('mousedown', (event) => event.preventDefault());
    remove.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.stopPropagation();
        return;
      }
      if (event.key !== 'Backspace' && event.key !== 'Delete') return;
      event.preventDefault();
      event.stopPropagation();
      remove.click();
    });
    remove.addEventListener('click', (event) => {
      event.stopPropagation();
      removeInlineTagsFromView(
        view,
        (tag) => tag.id === this.tag.id && tag.removable !== false,
      );
      view.focus();
    });
    remove.addEventListener('mouseenter', () => {
      remove.style.color = 'var(--error-color)';
    });
    remove.addEventListener('mouseleave', () => {
      remove.style.color = 'var(--muted-foreground)';
    });
    chip.appendChild(remove);
  }

  destroy() {
    const contentRoot = this.contentRoot;
    const tooltipRoot = this.tooltipRoot;
    this.contentRoot = null;
    this.tooltipRoot = null;
    if (!contentRoot && !tooltipRoot) return;
    // WidgetType.destroy() runs inside CodeMirror's update cycle, so the
    // unmount has to leave that cycle before React flushes sync work.
    deferComposerTagRootUnmount(contentRoot, tooltipRoot);
  }

  ignoreEvent(): boolean {
    return false;
  }
}

function createInlineTagDecoration(range: InlineTagRange) {
  const spec = {
    widget: new ComposerTagWidget(range.tag),
    inclusive: false,
    tag: range.tag,
  };
  return Decoration.replace(spec).range(range.from, range.to);
}

const inlineComposerTagField = StateField.define<DecorationSet>({
  create() {
    return Decoration.none;
  },
  update(tags, tr) {
    let next = tags.map(tr.changes);
    const formatRemove = tr.state.field(inlineTagRemoveLabelField, false);
    for (const effect of tr.effects) {
      if (effect.is(addInlineTagEffect)) {
        const tag = effect.value.tag;
        const localizedTag: InlineComposerTag =
          tag.removeAriaLabel !== undefined || !formatRemove
            ? tag
            : {
                ...tag,
                removeAriaLabel: formatRemove(getComposerTagDisplay(tag)),
              };
        next = next.update({
          add: [
            createInlineTagDecoration({ ...effect.value, tag: localizedTag }),
          ],
        });
      } else if (effect.is(setInlineTagRemoveLabelEffect)) {
        const rebuilt: Array<ReturnType<typeof createInlineTagDecoration>> = [];
        next.between(0, tr.state.doc.length, (from, to, value) => {
          const tag = (value.spec as Partial<InlineTagDecorationSpec>).tag;
          if (!tag) return;
          rebuilt.push(
            createInlineTagDecoration({
              from,
              to,
              tag: {
                ...tag,
                removeAriaLabel: effect.value(getComposerTagDisplay(tag)),
              },
            }),
          );
        });
        next = Decoration.set(rebuilt, true);
      } else if (effect.is(removeInlineTagEffect)) {
        next = next.update({
          filter: (_from, _to, value) => {
            const tag = (value.spec as Partial<InlineTagDecorationSpec>).tag;
            if (!tag) return true;
            return effect.value.predicate ? !effect.value.predicate(tag) : true;
          },
        });
      } else if (effect.is(clearInlineTagsEffect)) {
        next = Decoration.none;
      }
    }
    return next;
  },
  provide: (field) => [
    EditorView.decorations.from(field),
    EditorView.atomicRanges.of((view) => view.state.field(field)),
  ],
});

export function getInlineComposerTags(view: EditorView): WebShellComposerTag[] {
  const tags: WebShellComposerTag[] = [];
  const inlineTags = view.state.field(inlineComposerTagField, false);
  inlineTags?.between(0, view.state.doc.length, (_from, _to, value) => {
    const tag = (value.spec as Partial<InlineTagDecorationSpec>).tag;
    if (tag) tags.push(toPublicComposerTag(tag));
  });
  return tags;
}

function isQuoteComposerTag(tag: WebShellComposerTag): boolean {
  return tag.kind === 'quote';
}

function hasInlineComposerTags(view: EditorView): boolean {
  const tags = view.state.field(inlineComposerTagField, false);
  if (!tags) return false;
  let hasTags = false;
  tags.between(0, view.state.doc.length, () => {
    hasTags = true;
    return false;
  });
  return hasTags;
}

function getInlineComposerTagPlacements(
  view: EditorView,
): InlineTagPlacement[] {
  const placements: InlineTagPlacement[] = [];
  view.state
    .field(inlineComposerTagField)
    .between(0, view.state.doc.length, (from, to, value) => {
      const tag = (value.spec as Partial<InlineTagDecorationSpec>).tag;
      if (tag) {
        placements.push({
          start: from,
          end: to,
          tag: toPublicComposerTag(tag),
        });
      }
    });
  return placements;
}

// ---- EditorHandle type (shared) ----

export interface EditorHandle extends WebShellComposerApi {
  getContinuationInput?():
    | Pick<ContinuationDraft, 'text' | 'files'>
    | undefined;
  retainDraftDuringSessionCreation<T>(
    operation: (onSessionAllocated: (sessionId: string) => void) => Promise<T>,
  ): Promise<T>;
  /**
   * Arms carrying an unsent session-less draft across the next workspace scope
   * change when the target workspace has no stored draft of its own. Resolves
   * once the target's persisted attachments have been read, so callers must
   * await it before switching scope.
   */
  carryDraftToWorkspace?(nextScopeKey: string | undefined): Promise<void>;
  clearText(): void;
  clearAttachments?(): void;
  focus(): void;
  getText(): string;
  getTextBeforeCaret?(): string;
  replaceTextRange?(from: number, to: number, text: string): void;
  hasAttachments(): boolean;
  hasInput(): boolean;
  isShellMode(): boolean;
  editShellCommand(command: string): void;
  retryLast(): void;
  /**
   * Submit a follow-up chip's text with no attachments. `commitAccepted` runs
   * once the host admits the prompt, unless the draft changed since the click.
   */
  selectFollowupChip(text: string, commitAccepted: () => void): boolean;
  restoreImages(images: readonly PromptImage[]): void;
  restoreFiles(files: readonly PromptFile[]): void;
  restoreInputAnnotations?(
    inputAnnotations: readonly DaemonInputAnnotation[],
  ): void;
  addReplyQuote?(quote: ReplyQuote): void;
  restoreReplyQuotes?(quotes: readonly ReplyQuote[]): void;
  replaceReplyQuotes?(quotes: readonly ReplyQuote[]): void;
  getReplyQuotes?(): readonly ReplyQuote[];
  getImages?(): readonly PromptImage[];
  getFiles?(): readonly PromptFile[];
  getTags?(): readonly WebShellComposerTag[];
  getInlineTags?(): readonly WebShellComposerTag[];
  getInlineTagPlacements?(): readonly InlineTagPlacement[];
  restoreInlineTags?(tags: readonly WebShellComposerTag[]): void;
  restoreInlineTagPlacements?(placements: readonly InlineTagPlacement[]): void;
  /**
   * Quote to composer: a synchronous user gesture, so unlike end-placed
   * `addTags` it puts the chip on its own line at the document end, with
   * the user's next command on its own line after it, moves the caret
   * after it and scrolls it into view. Declines with `false` while the
   * composer is disabled, and in shell mode, where the draft runs as a
   * shell command and the fence's `<`/`>` would become redirects. The
   * asynchronous ask-in-side-task delivery passes `{ focus: false }` so a
   * quote arriving seconds after the click never steals focus or the
   * viewport from the control the user moved to — the rule the end-placed
   * `addTags` completions already follow.
   */
  insertQuote?(
    tag: WebShellComposerTag,
    options?: { focus?: boolean },
  ): boolean;
}

// ---- Compartments (shared) ----

export const editableCompartment = new Compartment();
export const placeholderCompartment = new Compartment();
export const followupGhostCompartment = new Compartment();

export { getFollowupCompletion };

function getFollowupRemainder(
  text: string,
  suggestion: string | null | undefined,
): string | null {
  const completion = getFollowupCompletion(text, suggestion);
  if (!completion || text.length === 0) return null;
  const remainder = completion.slice(text.length);
  return remainder.length > 0 ? remainder : null;
}

class FollowupGhostWidget extends WidgetType {
  constructor(private readonly text: string) {
    super();
  }

  eq(other: FollowupGhostWidget): boolean {
    return this.text === other.text;
  }

  toDOM(): HTMLElement {
    const ghost = document.createElement('span');
    ghost.className = 'cm-followup-ghost';
    ghost.textContent = this.text;
    return ghost;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

function createFollowupGhostExtension(suggestion: string | null) {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;

      constructor(view: EditorView) {
        this.decorations = this.buildDecorations(view);
      }

      update(update: {
        view: EditorView;
        docChanged: boolean;
        selectionSet: boolean;
      }) {
        if (update.docChanged || update.selectionSet) {
          this.decorations = this.buildDecorations(update.view);
        }
      }

      private buildDecorations(view: EditorView): DecorationSet {
        if (!suggestion || !followupCursorAtEnd(view.state))
          return Decoration.none;
        const text = view.state.doc.toString();
        const remainder = getFollowupRemainder(text, suggestion);
        if (!remainder) return Decoration.none;
        return Decoration.set([
          Decoration.widget({
            widget: new FollowupGhostWidget(remainder),
            side: 1,
          }).range(text.length),
        ]);
      }
    },
    {
      decorations: (plugin) => plugin.decorations,
    },
  );
}

// ---- Hook options ----

export interface UseComposerCoreOptions {
  onSubmit: (
    text: string,
    images?: PromptImage[],
    files?: PromptFile[],
    commitAccepted?: ComposerSubmitCommit,
    metadata?: ComposerSubmitMetadata,
  ) => boolean | void;
  /**
   * Awaited before a user-initiated submit (Send button or Enter) reads the
   * draft, so the host can finalize pending input first — e.g. stop voice
   * dictation and insert its final transcript. Submits stay synchronous when
   * it is absent. While it runs, further user submits are ignored and
   * `submitPreparing` is true; a session switch, unmount, or a rejecting
   * finalizer cancels the submit.
   */
  prepareSubmit?: () => Promise<void>;
  preparedInsertRef?: React.MutableRefObject<((text: string) => void) | null>;
  onInputTextChange?: (
    text: string,
    suppressSessionSuggestion?: boolean,
  ) => void;
  onPromptLinkFillMarkers?: (markers: readonly PromptLinkFillMarker[]) => void;
  onDraftReplaced?: () => void;
  onCycleMode?: () => void;
  cycleModeOnTab?: boolean;
  onToggleShortcuts?: () => void;
  disabled?: boolean;
  /** Keep the editor editable while rejecting every submit path. */
  submitDisabled?: boolean;
  /**
   * Whether the composer may react to FILE drags at all (drag highlight and
   * drop ingestion on the inline image/text lane). `false` leaves paste
   * working but makes attachment drag-and-drop inert. Defaults to `true`.
   */
  fileDragEnabled?: boolean;
  placeholderText?: string;
  commands: CommandInfo[];
  reservedSlashCommandNames?: readonly string[];
  resolveSlashCommand?: (input: string) => boolean;
  skills?: SkillInfo[];
  allowEmptySlashMenu?: boolean;
  /** Completes arguments the static subcommand trees cannot (`/send`). */
  slashArgumentCompleter?: SlashArgumentCompleter;
  slashCommandCategoryOrder?: CommandDisplayCategoryOrder;
  autoSubmitSlashCommands?: boolean;
  queuedMessages?: string[];
  onPopQueuedMessages?: () => boolean;
  onClearQueuedMessages?: () => boolean;
  currentMode?: string;
  planMode?: boolean;
  workflowSignature?: string;
  collapsedVoice?: CollapsedComposerVoiceBridge;
  onFocusFooter?: () => boolean;
  dialogOpen?: boolean;
  followupState?: UseDaemonFollowupSuggestionReturn['followupState'];
  onAcceptFollowup?: UseDaemonFollowupSuggestionReturn['onAcceptFollowup'];
  onDismissFollowup?: UseDaemonFollowupSuggestionReturn['onDismissFollowup'];
  /** A model suggestion list is currently visible and can be ignored by Esc. */
  hasFollowupGroup?: boolean;
  onFollowupCursorChange?: (atEnd: boolean) => void;
  sessionId?: string;
  continuationDraft?: ContinuationDraft;
  sessionName?: string;
  composerInput?: WebShellComposerInput;
  composerInputVersion?: number;
  builtinAtProviders?: WebShellBuiltinAtProvidersConfig;
  atProviders?: readonly WebShellAtProvider[];
  assetSource?: AssetSource;
  atWorkspaceCwd?: string;
  composerScopeKey?: string;
  disableLegacyHistoryFallback?: boolean;
  shellModeEnabled?: boolean;
  oneShotShellMode?: boolean;
  attachmentsEnabled?: boolean;
  textAttachmentsEnabled?: boolean;
  maxFileAttachmentBytes?: number;
  onTablePaste?: (paste: TablePaste) => void;
  workspaceFeaturesEnabled?: boolean;
  fileReferenceActions?: AtMentionWorkspaceActions;
  persistFileReferences?: boolean;
  composerTagIcons?: WebShellComposerTagIconMap;
  parseUserMessageContent?: UserMessageContentParser;
  renderComposerTag?: ComposerTagRenderer;
  renderComposerTagTooltip?: ComposerTagRenderer;
  onComposerTagClick?: ComposerTagClickHandler;
  onFileTagClick?: ComposerTagClickHandler;
  onImageIngestionNotice?: (tone: 'warning' | 'error', message: string) => void;
  preparePastedImage?: PreparePastedImage;
  /**
   * Invoked when the user selects the @ panel's "Upload file" item, with the
   * directory currently being browsed and a callback that re-inserts the
   * removed mention query when the picker closes without an upload. The
   * composer opens a file picker and uploads into that directory. When
   * absent, the upload item is hidden.
   */
  onFileUploadRequest?: (targetDir: string, restoreQuery?: () => void) => void;
  /**
   * True while a workspace file upload is pending or in flight. Gates
   * submit exactly like the image lane's pending batches, so a prompt cannot
   * go out before the upload's `@file` reference has been inserted.
   */
  workspaceUploadBusy?: boolean;
  /** CodeMirror theme extension for the editor view. Each variant provides its own. */
  editorTheme: Parameters<typeof EditorView.theme>[0];
}

const COMPOSER_DRAFT_SAVE_DELAY_MS = 2000;
const DEFER_CUSTOM_DRAFT_REFERENCES_LENGTH = 64 * 1024;

function canRestoreCustomDraftReferences(
  draft: StoredComposerReferenceDraft,
): boolean {
  const ranges = draft.customInlineRanges;
  // CodeMirror normalizes CR line endings before applying decorations.
  return (
    draft.text.length > 0 &&
    (ranges === undefined || (Array.isArray(ranges) && ranges.length > 0)) &&
    !draft.text.includes('\r')
  );
}

function getCustomDraftReferences(
  draft: StoredComposerReferenceDraft,
  parser: UserMessageContentParser,
): InlineTagPlacement[] {
  const parts = parseUserMessageContentSafely(
    draft.text,
    parser,
    '[WebShell] failed to parse composer draft content',
    { requireSourcePreservation: true },
  );
  if (!parts) return [];

  const fileReferences = codexDraft.draftFileReferences(draft);
  const ranges = draft.customInlineRanges?.flatMap((range) =>
    Number.isInteger(range?.start) && Number.isInteger(range?.end)
      ? [`${range.start}:${range.end}`]
      : [],
  );
  const knownRanges = ranges && new Set(ranges);
  const inlineTags: InlineTagPlacement[] = [];
  let end = 0;
  for (const part of parts) {
    const start = end;
    end +=
      part.type === 'text'
        ? part.text.length
        : getComposerTagSerialized(part.tag).length;
    if (part.type !== 'tag' || part.tag.kind === 'file' || end === start)
      continue;
    if (knownRanges && !knownRanges.has(`${start}:${end}`)) continue;
    if (fileReferences.some((file) => file.start < end && file.end > start))
      continue;
    inlineTags.push({ start, end, tag: part.tag });
  }
  return inlineTags;
}

export function captureComposerDraftGuard(storageKey: string | undefined) {
  const edits = storageKey ? composerDraftEdits.get(storageKey) : undefined;
  return () =>
    (!storageKey || composerDraftEdits.get(storageKey) === edits) &&
    !findComposerDraftSession(storageKey)?.pendingBatches;
}

export function clearComposerDraftIfMatches(
  storageKey: string | undefined,
  text: string,
  options?: { clearQuotes?: boolean },
): void {
  if (!storageKey) return;
  if ((loadComposerDraft(storageKey) ?? '') === text) {
    const clearQuotes = options?.clearQuotes !== false;
    saveComposerDraft(storageKey, '');
    if (clearQuotes) composerReplyQuotes.saveReplyQuoteDraft(storageKey, []);
    markComposerDraftEdited(storageKey);
    const shared = findComposerDraftSession(storageKey);
    const preservedQuotes = clearQuotes
      ? undefined
      : shared?.content.replyQuotes;
    if (shared) shared.setAttachments(EMPTY_ATTACHMENTS, true);
    else void createComposerDraftAttachmentStore()?.delete(storageKey);
    shared?.setContent({
      text: '',
      inlineTags: [],
      tags: [],
      inputAnnotations: [],
      ...(preservedQuotes?.length ? { replyQuotes: preservedQuotes } : {}),
    });
  }
}

export interface SearchState {
  searchMode: boolean;
  searchQuery: string;
  searchMatches: string[];
  searchItems?: RankedInputHistoryMatch[];
  canManageHistory?: boolean;
  searchActiveIndex: number;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
  searchUiRef: React.RefObject<HTMLDivElement | null>;
  openHistorySearch: () => void;
  closeSearch: (restoreDraft: boolean, keepFocus?: boolean) => void;
  submitSearchMatch: (match: string) => void;
  restoreSearchMatch?: (match: string) => void;
  toggleHistoryPin?: (entry: string, pinned: boolean) => void;
  deleteHistoryEntry?: (entry: string) => void;
  handleSearchKeyDown: (e: React.KeyboardEvent<HTMLInputElement>) => void;
  handleSearchInput: (e: React.ChangeEvent<HTMLInputElement>) => void;
  handleSearchCompositionEnd: (
    e: React.CompositionEvent<HTMLInputElement>,
  ) => void;
}

import {
  handleMultilineHistoryBoundary,
  shallowEqualSlashMenu,
  type SlashMenuState,
} from './composer-editor-helpers';
export type { SlashMenuState } from './composer-editor-helpers';

/**
 * Editor backend for touch devices: instead of a CodeMirror EditorView, the
 * composer renders a plain controlled `<textarea>` wired to these fields.
 * Mobile virtual keyboards and IMEs interact poorly with CodeMirror's
 * contenteditable (see #5958), while a native textarea gets the platform's
 * full input stack for free. Null on desktop.
 */
export interface MobileComposerBackend {
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  expandedTextareaRef: React.RefObject<HTMLTextAreaElement | null>;
  value: string;
  onChange: (event: React.ChangeEvent<HTMLTextAreaElement>) => void;
  onSelect?: (event: React.SyntheticEvent<HTMLTextAreaElement>) => void;
  onKeyDown?: (event: React.KeyboardEvent<HTMLTextAreaElement>) => void;
  onBlur: (
    event?: React.FocusEvent<HTMLTextAreaElement>,
    options?: { keepSlashMenu?: boolean },
  ) => void;
  onFocus?: () => void;
  placeholder: string;
}

export interface ComposerImageTransferHandlers {
  onPasteCapture: ClipboardEventHandler<HTMLDivElement | HTMLTextAreaElement>;
  onDragEnterCapture: DragEventHandler<HTMLDivElement>;
  onDragOverCapture: DragEventHandler<HTMLDivElement>;
  onDragLeaveCapture: DragEventHandler<HTMLDivElement>;
  onDropCapture: DragEventHandler<HTMLDivElement>;
}

function createComposerMirrorRef(
  textareaRef: React.MutableRefObject<HTMLTextAreaElement | null>,
  hosts: React.MutableRefObject<Set<HTMLTextAreaElement>>,
): React.RefCallback<HTMLTextAreaElement> &
  React.RefObject<HTMLTextAreaElement | null> {
  const callback = (el: HTMLTextAreaElement | null) => {
    const previous = textareaRef.current;
    if (previous === el) return;
    if (previous) {
      discardMirror(previous);
      hosts.current.delete(previous);
    }
    textareaRef.current = el;
  };
  // Expose the live node for imperative focus/blur/selection consumers.
  return Object.defineProperty(callback, 'current', {
    get: () => textareaRef.current,
  }) as typeof callback & React.RefObject<HTMLTextAreaElement | null>;
}

export interface UseComposerCoreReturn {
  containerRef: React.RefObject<HTMLDivElement | null>;
  viewRef: React.RefObject<EditorView | null>;
  workspaceActionsRef: React.RefObject<AtMentionWorkspaceActions | undefined>;
  mobileComposer: MobileComposerBackend | null;
  focus: () => void;
  submitText: () => void;
  clearText: () => void;
  getText: () => string;
  hasInput: () => boolean;
  hasAttachments: boolean;
  hasContent: boolean;
  canSubmit: boolean;
  /**
   * The content-independent submit guards (disabled, submitDisabled, draft
   * restore, pending attachment batches, workspace upload). `canSubmit` is
   * `!submitBlocked && hasContent`; render sites that relax the content term
   * must keep these guards.
   */
  submitBlocked: boolean;
  /** True while `prepareSubmit` is running ahead of a user-initiated submit. */
  submitPreparing: boolean;
  pendingImageBatchCount: number;
  imageDragActive: boolean;
  clearImageDragState: () => void;
  ingestFiles: (files: readonly File[]) => boolean;
  imageTransferHandlers: ComposerImageTransferHandlers;
  handle: EditorHandle;
  pastedImages: PromptImage[];
  removeImage: (index: number) => void;
  pastedFiles: PromptFile[];
  removeFile: (index: number) => void;
  expandPastedText: (index: number) => void;
  composerTags: WebShellComposerTag[];
  removeTopTag: (id: string) => void;
  addTags: (
    tags: readonly WebShellComposerTag[],
    options?: WebShellComposerTagOptions,
  ) => void;
  replyQuotes: ReplyQuote[];
  addReplyQuote: (quote: ReplyQuote) => void;
  removeReplyQuote: (index: number) => void;
  removeInlineTags: (predicate?: (tag: WebShellComposerTag) => boolean) => void;
  insertText: (text: string, options?: WebShellComposerTextOptions) => void;
  pressEditingKey: (key: 'up' | 'down' | 'right' | 'slash' | 'at') => void;
  resetVerticalColumn: () => void;
  setComposing: (active: boolean) => void;
  setText: (text: string, options?: ComposerTextReplacementOptions) => void;
  submit: (input?: WebShellComposerInput) => void;
  /**
   * Submit a follow-up chip's text through the host, with no attachments.
   * `commitAccepted` runs once the host admits the prompt, and only when the
   * user has not edited the draft since the click; the draft itself survives.
   */
  selectFollowupChip: (text: string, commitAccepted: () => void) => boolean;
  clear: (options?: { text?: boolean; tags?: boolean }) => void;
  retryLast: () => void;
  replaceEditorText: (text: string) => void;
  shellMode: boolean;
  setShellMode: React.Dispatch<React.SetStateAction<boolean>>;
  toggleShellMode: () => void;
  currentMode: string;
  sessionName: string | undefined;
  searchState: SearchState;
  showShortcutHints: boolean;
  followupState: UseDaemonFollowupSuggestionReturn['followupState'];
  disabled: boolean;
  onAcceptFollowup: UseDaemonFollowupSuggestionReturn['onAcceptFollowup'];
  onDismissFollowup?: UseDaemonFollowupSuggestionReturn['onDismissFollowup'];
  slashMenu: SlashMenuState | null;
  openSlashMenu: () => boolean;
  closeSlashMenu: () => void;
  selectSlashCompletion: (index: number) => boolean;
  acceptSlashCompletion: (index?: number, submit?: boolean) => boolean;
  shellHistoryQuickItems: readonly string[];
  fillShellHistoryCommand: (text: string) => void;
  atMenu: AtMentionMenuState | null;
  closeAtMenu: () => void;
  selectAtCompletion: (index: number) => boolean;
  acceptAtCompletion: (index?: number) => boolean;
  enterAtCategory: (index?: number) => boolean;
  backAtCategories: () => false | 'items' | 'categories';
  updateAtSearch: (query: string) => boolean;
  selectAtTab: (tabId: string) => boolean;
}

export function useComposerCore(
  options: UseComposerCoreOptions,
): UseComposerCoreReturn {
  const {
    onSubmit,
    prepareSubmit,
    onInputTextChange,
    onPromptLinkFillMarkers,
    onDraftReplaced,
    onCycleMode,
    cycleModeOnTab = false,
    onToggleShortcuts,
    disabled = false,
    submitDisabled = false,
    fileDragEnabled = true,
    placeholderText = 'Type a message...',
    commands,
    reservedSlashCommandNames,
    resolveSlashCommand,
    skills = [],
    allowEmptySlashMenu = false,
    slashArgumentCompleter,
    slashCommandCategoryOrder,
    autoSubmitSlashCommands = false,
    queuedMessages = [],
    onPopQueuedMessages,
    currentMode = 'default',
    onFocusFooter,
    dialogOpen = false,
    onAcceptFollowup,
    onDismissFollowup,
    hasFollowupGroup = false,
    sessionId,
    continuationDraft,
    sessionName,
    composerInput,
    composerInputVersion,
    builtinAtProviders,
    atProviders,
    atWorkspaceCwd,
    composerScopeKey,
    disableLegacyHistoryFallback = false,
    shellModeEnabled = true,
    oneShotShellMode = false,
    attachmentsEnabled = true,
    textAttachmentsEnabled = attachmentsEnabled,
    maxFileAttachmentBytes = MAX_FILE_ATTACHMENT_DATA_BYTES,
    onTablePaste,
    workspaceFeaturesEnabled = true,
    fileReferenceActions,
    persistFileReferences = false,
    composerTagIcons,
    parseUserMessageContent,
    renderComposerTag,
    renderComposerTagTooltip,
    onComposerTagClick,
    onFileTagClick,
    onImageIngestionNotice,
    preparePastedImage,
    onFileUploadRequest,
    workspaceUploadBusy = false,
    editorTheme,
  } = options;

  const persistFileReferencesRef = useRef(persistFileReferences);
  persistFileReferencesRef.current = persistFileReferences;
  const workspace = useOptionalComposerWorkspace();
  const { language, t } = useI18n();
  const arrowKeyHistoryEnabled =
    useContext(ArrowKeyHistoryContext)?.enabled ?? true;
  const arrowKeyHistoryEnabledRef = useRef(arrowKeyHistoryEnabled);
  arrowKeyHistoryEnabledRef.current = arrowKeyHistoryEnabled;
  const portalRoot = useWebShellPortalRoot();
  const storageScopeKey = composerScopeKey ?? atWorkspaceCwd;
  const storageScopeRef = useRef(storageScopeKey);
  storageScopeRef.current = storageScopeKey;
  const defaultPrimaryScopeRef = useRef(
    atWorkspaceCwd === undefined && composerScopeKey === undefined,
  );
  defaultPrimaryScopeRef.current =
    atWorkspaceCwd === undefined && composerScopeKey === undefined;
  const promptHistoryStorageKey = getPromptHistoryStorageKey(storageScopeKey);
  const legacyPromptHistoryStorageKey = getPromptHistoryStorageKey();
  const promptHistoryFallbackStorageKey =
    disableLegacyHistoryFallback ||
    promptHistoryStorageKey === legacyPromptHistoryStorageKey
      ? undefined
      : legacyPromptHistoryStorageKey;
  const shellHistoryStorageKey = getShellHistoryStorageKey(storageScopeKey);
  const legacyShellHistoryStorageKey = getShellHistoryStorageKey();
  const shellHistoryFallbackStorageKey =
    disableLegacyHistoryFallback ||
    shellHistoryStorageKey === legacyShellHistoryStorageKey
      ? undefined
      : legacyShellHistoryStorageKey;
  // A continuation must not consume or overwrite the workspace's ordinary draft.
  const composerDraftStorageKey = continuationDraft
    ? undefined
    : getComposerDraftStorageKey(sessionId, storageScopeKey);
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  // Mobile textarea backend (#5958). When active, no EditorView is ever
  // created: ChatEditor renders a plain controlled <textarea> instead, and
  // the imperative methods below branch on `isTouchComposer`. The draft is
  // mirrored into a ref so submit/getText read synchronously.
  const isTouchComposer = useIsTouchComposer();
  const mobileTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const expandedTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const suppressSuggestionRef = useRef(false);
  const previewTextsRef = useRef<Set<string>>(new Set());
  const [mobileText, setMobileTextState] = useState(() => {
    if (!isTouchComposer) return '';
    const draft = loadComposerDraftData(
      composerDraftStorageKey,
      true,
      persistFileReferences,
    );
    suppressSuggestionRef.current = !!draft?.suppressSessionSuggestion;
    rememberPreviewTexts(previewTextsRef.current, undefined, draft);
    return draft?.text ?? '';
  });
  const mobileTextRef = useRef(mobileText);
  const mobileTextVersionRef = useRef(0);
  const mobileSelectionRef = useRef<[number, number]>([
    mobileText.length,
    mobileText.length,
  ]);
  const pendingMobileCaretRef = useRef<number | null>(null);
  const composingRef = useRef(false);
  const restoredInputAnnotationsRef = useRef<DaemonInputAnnotation[]>([]);
  const skipNextRestoredAnnotationMappingRef = useRef(false);
  const draftIdentityRef = useRef({
    sessionId,
    workspaceCwd: storageScopeKey,
    storageKey: composerDraftStorageKey,
  });
  const draftSessionAssignmentRef = useRef<ComposerDraftAssignment | undefined>(
    undefined,
  );
  const pendingDraftTransferTargetRef = useRef<string | undefined>(undefined);
  const unscopedDraftEditedRef = useRef(false);
  const saveCurrentDraftRef = useRef<() => void>(() => undefined);
  const scheduleDraftSaveRef = useRef<() => void>(() => undefined);
  const applyingSharedDraftRef = useRef(false);
  const publishDraftContentRef = useRef<() => void>(() => undefined);
  const publishDraftIngestionRef = useRef<() => void>(() => undefined);
  const inputHistoryTarget = useMemo(() => {
    if (!workspace || !workspaceFeaturesEnabled) return undefined;
    const features = workspace.capabilities?.features ?? [];
    if (!features.includes('workspace_input_history')) return undefined;
    if (typeof workspace.actions?.loadInputHistory !== 'function')
      return undefined;
    const listed = workspace.capabilities?.workspaces ?? [];
    if (atWorkspaceCwd) {
      if (listed.length === 0) {
        if (workspace.workspaceCwd && atWorkspaceCwd !== workspace.workspaceCwd)
          return undefined;
        return {
          workspaceId: undefined as string | undefined,
          targetKey: '<primary>',
          workspaceCwd: workspace.workspaceCwd ?? atWorkspaceCwd,
        };
      }
      const matches = listed.filter((entry) => entry.cwd === atWorkspaceCwd);
      if (matches.length !== 1) return undefined;
      if (matches[0].primary) {
        return {
          workspaceId: undefined as string | undefined,
          targetKey: '<primary>',
          workspaceCwd: matches[0].cwd,
        };
      }
      if (
        matches[0].trusted === false ||
        !features.includes('workspace_qualified_rest_core')
      ) {
        return undefined;
      }
      return {
        workspaceId: matches[0].id as string | undefined,
        targetKey: `workspace:${matches[0].id}`,
        workspaceCwd: matches[0].cwd,
      };
    }
    if (listed.length === 0) {
      return {
        workspaceId: undefined as string | undefined,
        targetKey: '<primary>',
        workspaceCwd: workspace.workspaceCwd,
      };
    }
    const primaryMatches = listed.filter((entry) => entry.primary);
    if (primaryMatches.length !== 1) return undefined;
    return {
      workspaceId: undefined as string | undefined,
      targetKey: '<primary>',
      workspaceCwd: primaryMatches[0].cwd,
    };
  }, [workspace, workspaceFeaturesEnabled, atWorkspaceCwd]);

  const composerIdentityRef = useRef({
    sessionId,
    promptHistoryStorageKey,
    promptHistoryFallbackStorageKey,
    draftStorageKey: composerDraftStorageKey,
    inputHistoryTargetKey: inputHistoryTarget?.targetKey,
  });
  composerIdentityRef.current = {
    sessionId,
    promptHistoryStorageKey,
    promptHistoryFallbackStorageKey,
    draftStorageKey: composerDraftStorageKey,
    inputHistoryTargetKey: inputHistoryTarget?.targetKey,
  };
  const tooltipPortalRef = useRef<HTMLDivElement | null>(null);
  const onSubmitRef = useRef(onSubmit);
  onSubmitRef.current = onSubmit;
  const onInputTextChangeRef = useRef(onInputTextChange);
  onInputTextChangeRef.current = onInputTextChange;
  const notifyInputChange = useCallback((text: string) => {
    if (!text) suppressSuggestionRef.current = false;
    if (suppressSuggestionRef.current)
      onInputTextChangeRef.current?.(text, true);
    else onInputTextChangeRef.current?.(text);
  }, []);
  const onPromptLinkFillMarkersRef = useRef(onPromptLinkFillMarkers);
  onPromptLinkFillMarkersRef.current = onPromptLinkFillMarkers;
  const onDraftReplacedRef = useRef(onDraftReplaced);
  onDraftReplacedRef.current = () => {
    clearAsset();
    onDraftReplaced?.();
  };
  // Mirrors the CodeMirror updateListener contract: every draft change —
  // typing or programmatic (setText, clear, history restore, post-submit
  // clear) — notifies onInputTextChange, so parent trackers never go stale.
  // Native textareas hold the desired column for a whole vertical run; keep it
  // across consecutive up/down presses until a horizontal move, edit or
  // selection jump resets it.
  const verticalColumnRef = useRef<number | null>(null);
  // The displayed line the last vertical move actually landed on. At a
  // wrap boundary the next press must use this line, not the line of the
  // character after the caret — otherwise Up re-selects the same offset.
  const verticalLineStartRef = useRef<number | null>(null);
  // Cache the layout that packed the anchor: reflow can change visual lines
  // without a selection event, so an offset alone is not a stable identity.
  const verticalLayoutKeyRef = useRef<string | null>(null);
  const mirrorHostsRef = useRef<Set<HTMLTextAreaElement>>(new Set());
  const mobileTextareaCallbackRef = useMemo(
    () => createComposerMirrorRef(mobileTextareaRef, mirrorHostsRef),
    [],
  );
  const expandedTextareaCallbackRef = useMemo(
    () => createComposerMirrorRef(expandedTextareaRef, mirrorHostsRef),
    [],
  );
  // selectionchange (React onSelect) also fires for our own setSelectionRange
  // calls; without this exemption the reset would erase the column we just
  // remembered and the vertical run would crawl like the pre-fix behavior.
  const programmaticSelectionRef = useRef<[number, number] | null>(null);
  const setMobileText = useCallback(
    (text: string) => {
      if (!applyingSharedDraftRef.current && mobileTextRef.current !== text) {
        markComposerDraftEdited(draftIdentityRef.current.storageKey);
      }
      restoredInputAnnotationsRef.current =
        mapRestoredInputAnnotationsAfterTextChange(
          restoredInputAnnotationsRef.current,
          mobileTextRef.current,
          text,
        );
      mobileTextVersionRef.current += 1;
      mobileTextRef.current = text;
      verticalColumnRef.current = null;
      verticalLineStartRef.current = null;
      verticalLayoutKeyRef.current = null;
      programmaticSelectionRef.current = null;
      if (text === '') {
        for (const host of mirrorHostsRef.current) discardMirror(host);
      }
      setMobileTextState(text);
      if (draftIdentityRef.current.storageKey === undefined) {
        unscopedDraftEditedRef.current = true;
      }
      if (
        !applyingSharedDraftRef.current &&
        !historyBrowseActiveRef.current &&
        !searchModeRef.current
      ) {
        scheduleDraftSaveRef.current();
      }
      notifyInputChange(text);
      publishDraftContentRef.current();
    },
    [notifyInputChange],
  );
  useEffect(() => {
    if (isTouchComposer && mobileTextRef.current) {
      notifyInputChange(mobileTextRef.current);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    const hosts = mirrorHostsRef.current;
    return () => {
      for (const host of hosts) discardMirror(host);
      hosts.clear();
    };
  }, []);
  const onCycleModeRef = useRef(onCycleMode);
  onCycleModeRef.current = onCycleMode;
  const cycleModeOnTabRef = useRef(cycleModeOnTab);
  cycleModeOnTabRef.current = cycleModeOnTab;
  const onToggleShortcutsRef = useRef(onToggleShortcuts);
  onToggleShortcutsRef.current = onToggleShortcuts;
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;
  const submitDisabledRef = useRef(submitDisabled);
  submitDisabledRef.current = submitDisabled;
  const fileDragEnabledRef = useRef(fileDragEnabled);
  fileDragEnabledRef.current = fileDragEnabled;
  const attachmentsEnabledRef = useRef(attachmentsEnabled);
  attachmentsEnabledRef.current = attachmentsEnabled;
  const textAttachmentsEnabledRef = useRef(textAttachmentsEnabled);
  textAttachmentsEnabledRef.current = textAttachmentsEnabled;
  const workspaceUploadBusyRef = useRef(workspaceUploadBusy);
  workspaceUploadBusyRef.current = workspaceUploadBusy;
  const commandsRef = useRef(commands);
  commandsRef.current = commands;
  const reservedSlashCommandNamesRef = useRef(reservedSlashCommandNames);
  reservedSlashCommandNamesRef.current = reservedSlashCommandNames;
  const resolveSlashCommandRef = useRef(resolveSlashCommand);
  resolveSlashCommandRef.current = resolveSlashCommand;
  const allowEmptySlashMenuRef = useRef(allowEmptySlashMenu);
  allowEmptySlashMenuRef.current = allowEmptySlashMenu;
  const slashArgumentCompleterRef = useRef(slashArgumentCompleter);
  slashArgumentCompleterRef.current = slashArgumentCompleter;
  const skillsRef = useRef(skills);
  skillsRef.current = skills;
  const slashCommandCategoryOrderRef = useRef(slashCommandCategoryOrder);
  slashCommandCategoryOrderRef.current = slashCommandCategoryOrder;
  const tRef = useRef(t);
  tRef.current = t;
  const queuedMessagesRef = useRef(queuedMessages);
  queuedMessagesRef.current = queuedMessages;
  const onPopQueuedMessagesRef = useRef(onPopQueuedMessages);
  onPopQueuedMessagesRef.current = onPopQueuedMessages;
  const [shellMode, setShellModeState] = useState(false);
  const followupState = shellMode ? undefined : options.followupState;
  const cursorChange = useRef(options.onFollowupCursorChange);
  cursorChange.current = options.onFollowupCursorChange;
  const followupStateRef = useRef(followupState);
  followupStateRef.current = followupState;
  const onAcceptFollowupRef = useRef(onAcceptFollowup);
  onAcceptFollowupRef.current = onAcceptFollowup;
  const onImageIngestionNoticeRef = useRef(onImageIngestionNotice);
  onImageIngestionNoticeRef.current = onImageIngestionNotice;
  const onFocusFooterRef = useRef(onFocusFooter);
  onFocusFooterRef.current = onFocusFooter;
  const languageRef = useRef(language);
  languageRef.current = language;
  const workspaceActionsRef = useRef<AtMentionWorkspaceActions | undefined>(
    undefined,
  );
  const sessionSearch = useMemo(
    () =>
      workspace?.client && atWorkspaceCwd
        ? createSessionReferenceSearch(
            workspace.client,
            workspace.capabilities,
            atWorkspaceCwd,
          )
        : undefined,
    [workspace?.client, workspace?.capabilities, atWorkspaceCwd],
  );
  if (fileReferenceActions) {
    workspaceActionsRef.current = fileReferenceActions;
  } else if (!workspaceFeaturesEnabled) {
    workspaceActionsRef.current = undefined;
  } else if (workspace && atWorkspaceCwd) {
    const client = workspace.client.workspaceByCwd(atWorkspaceCwd);
    const referenceWorkspace = workspace.capabilities?.workspaces?.find(
      ({ cwd }) => cwd === atWorkspaceCwd,
    );
    workspaceActionsRef.current = {
      ...workspace.actions,
      ...(workspace.capabilities?.features?.includes('session_references') &&
      isBuiltinProviderEnabled(SESSION_PROVIDER_ID, builtinAtProviders) &&
      referenceWorkspace?.trusted &&
      !referenceWorkspace.ssh &&
      referenceWorkspace.kind !== 'live'
        ? {
            currentSessionId: sessionId,
            ...sessionSearch,
            listSessionReferences: () =>
              client.listWorkspaceSessions({
                archiveState: 'active',
                pageSize: 20,
              }),
          }
        : {}),
      async globWorkspace(pattern, options) {
        options?.signal?.throwIfAborted();
        const result = (await client.glob(pattern, {
          maxResults: options?.maxResults,
          signal: options?.signal,
        })) as { matches?: unknown[] };
        options?.signal?.throwIfAborted();
        const matches = Array.isArray(result.matches)
          ? result.matches.filter(
              (match): match is string => typeof match === 'string',
            )
          : [];
        return { matches };
      },
      async listDirectory(dirPath, options) {
        if (options?.signal?.aborted) {
          return { kind: 'list', path: dirPath, entries: [], truncated: false };
        }
        const result = (await client.dirList(dirPath)) as {
          kind: 'list';
          path: string;
          entries: Array<{
            name: string;
            kind: 'file' | 'directory' | 'symlink' | 'other';
            ignored: boolean;
          }>;
          truncated: boolean;
        };
        if (options?.signal?.aborted) {
          return { kind: 'list', path: dirPath, entries: [], truncated: false };
        }
        return result;
      },
    };
  } else {
    workspaceActionsRef.current = workspace?.actions;
  }
  const composerTagIconsRef = useRef(composerTagIcons);
  composerTagIconsRef.current = composerTagIcons;
  const parseUserMessageContentRef = useRef(parseUserMessageContent);
  parseUserMessageContentRef.current = parseUserMessageContent;
  const renderComposerTagRef = useRef(renderComposerTag);
  renderComposerTagRef.current = renderComposerTag;
  const renderComposerTagTooltipRef = useRef(renderComposerTagTooltip);
  renderComposerTagTooltipRef.current = renderComposerTagTooltip;
  const onComposerTagClickRef = useRef(onComposerTagClick);
  onComposerTagClickRef.current = onComposerTagClick;
  const onFileTagClickRef = useRef(onFileTagClick);
  onFileTagClickRef.current = onFileTagClick;
  const resolveComposerTagIcon = useCallback(
    (tag: WebShellComposerTag): InlineComposerTag => {
      const iconUrl =
        tag.icon ??
        getComposerTagIconUrl(tag.kind, composerTagIconsRef.current);
      const info = {
        tag,
        placement: 'composer' as const,
        readonly: false,
      };
      let tooltip: ReactNode | null | undefined;
      try {
        tooltip = renderComposerTagTooltipRef.current?.(info);
      } catch (error) {
        console.warn('[WebShell] inline tag tooltip render failed', error);
      }
      const tooltipText =
        typeof tooltip === 'string' || typeof tooltip === 'number'
          ? String(tooltip)
          : undefined;
      const onClick =
        tag.kind === 'file'
          ? isPreviewableFileComposerTag(tag)
            ? (onFileTagClickRef.current ?? onComposerTagClickRef.current)
            : onComposerTagClickRef.current
          : onComposerTagClickRef.current;
      return {
        ...tag,
        ...(iconUrl ? { iconUrl } : {}),
        ...(renderComposerTagRef.current
          ? { renderContent: renderComposerTagRef.current }
          : {}),
        ...(tooltip !== undefined && tooltip !== null ? { tooltip } : {}),
        ...(tooltipText ? { tooltipText } : {}),
        ...(onClick ? { onClick } : {}),
      };
    },
    [],
  );
  const shellModeEnabledRef = useRef(shellModeEnabled);
  shellModeEnabledRef.current = shellModeEnabled;
  const oneShotShellModeRef = useRef(oneShotShellMode);
  oneShotShellModeRef.current = oneShotShellMode;
  const setShellMode = useCallback<
    React.Dispatch<React.SetStateAction<boolean>>
  >((value) => {
    setShellModeState((previous) =>
      shellModeEnabledRef.current
        ? typeof value === 'function'
          ? value(previous)
          : value
        : false,
    );
  }, []);
  useEffect(() => {
    if (!shellModeEnabled) setShellModeState(false);
  }, [shellModeEnabled]);
  const shellModeRef = useRef(shellMode);
  shellModeRef.current = shellMode;
  const [composerTags, setComposerTagsState] = useState<WebShellComposerTag[]>(
    () =>
      codexDraft.restorableComposerDraftTags(
        composerDraftStorageKey,
        isTouchComposer,
        persistFileReferences,
      ),
  );
  const hadPersistedCodexTagRef = useRef(false);
  const composerTagsRef = useRef<WebShellComposerTag[]>([]);
  composerTagsRef.current = composerTags;
  const setComposerTags = useCallback<typeof setComposerTagsState>((update) => {
    markComposerDraftEdited(draftIdentityRef.current.storageKey);
    const next =
      typeof update === 'function' ? update(composerTagsRef.current) : update;
    composerTagsRef.current = next;
    setComposerTagsState(next);
    publishDraftContentRef.current();
  }, []);
  const getKnownPreviewTexts = useCallback(
    () =>
      collectPreviewTexts(
        previewTextsRef.current,
        composerTagsRef.current,
        viewRef.current ? getInlineComposerTagPlacements(viewRef.current) : [],
      ),
    [],
  );
  const addTopTags = useCallback(
    (tags: readonly WebShellComposerTag[]) => {
      setComposerTags((current) => {
        const next = [...current];
        for (const tag of tags) {
          const existingIndex = next.findIndex((item) => item.id === tag.id);
          if (existingIndex >= 0) {
            next[existingIndex] = tag;
          } else {
            next.push(tag);
          }
        }
        return next;
      });
    },
    [setComposerTags],
  );
  const getTouchAtEditor = useCallback((): AtMentionEditor | null => {
    const textarea = mobileTextareaRef.current;
    if (!isTouchComposer || !textarea) return null;
    const { sessionId, draftStorageKey } = composerIdentityRef.current;
    const scope = storageScopeRef.current;
    const isCurrent = () =>
      mobileTextareaRef.current === textarea &&
      expandedTextareaRef.current === null &&
      composerIdentityRef.current.sessionId === sessionId &&
      composerIdentityRef.current.draftStorageKey === draftStorageKey &&
      storageScopeRef.current === scope &&
      !disabledRef.current;
    if (!isCurrent()) return null;
    return {
      getText: () => mobileTextRef.current,
      getRevision: () => mobileTextVersionRef.current,
      isCurrent,
      replace: ({ from, to = from, insert, tag, focus }) => {
        const text = mobileTextRef.current;
        const replacement = tag ? '' : insert;
        const next = text.slice(0, from) + replacement + text.slice(to);
        const caret = from + replacement.length;
        historyBrowseActiveRef.current = false;
        setMobileText(next);
        mobileSelectionRef.current = [caret, caret];
        pendingMobileCaretRef.current = textarea.value === next ? null : caret;
        if (pendingMobileCaretRef.current === null) {
          textarea.setSelectionRange(caret, caret);
        }
        if (tag) addTopTags([tag]);
        if (focus) textarea.focus();
      },
    };
  }, [addTopTags, isTouchComposer, setMobileText]);
  // Opening a chart temporarily disables the editor without replacing its draft.
  const assets = useAssetReference(
    (disabled && !dialogOpen) ||
      submitDisabled ||
      shellMode ||
      continuationDraft
      ? undefined
      : options.assetSource,
    atProviders,
  );
  const { clear: clearAsset, current: assetRef } = assets;
  const atMenu = useAtMentionMenu({
    viewRef,
    getTouchEditor: getTouchAtEditor,
    disabledRef,
    shellModeRef,
    shellKind: resolveShellKind(workspace?.capabilities?.shell),
    workspaceActionsRef,
    workspaceKey: workspaceActionsRef.current?.scopeKey ?? atWorkspaceCwd,
    workspaceClient: workspace?.client,
    builtinProviders: builtinAtProviders,
    providers: assets.providers,
    assetSource: assets.adapter,
    onUploadRequest: onFileUploadRequest,
    createInlineTagEffect: (range) =>
      addInlineTagEffect.of({
        ...range,
        tag: resolveComposerTagIcon(range.tag),
      }),
  });
  const closeAtMenuState = atMenu.close;
  const refreshAtMenuForView = atMenu.refreshForView;
  const refreshAtMenuForTextarea = atMenu.refreshForTextarea;
  const moveAtSelection = atMenu.moveSelection;
  const acceptAtSelection = atMenu.accept;
  const dismissFollowup = useRef<() => boolean>(() => false);
  dismissFollowup.current = () => {
    if (!onDismissFollowup || shellMode || atMenu.state || disabled)
      return false;
    if (!hasFollowupGroup) {
      if (!followupState?.isVisible || !followupState.suggestion) return false;
      const view = viewRef.current;
      const input = mobileTextareaRef.current;
      if (view && !visibleFollowupGhost(view)) return false;
      if (!view && input?.value !== '') return false;
      if (input?.checkVisibility?.({ checkVisibilityCSS: true }) === false)
        return false;
    }
    onDismissFollowup();
    return true;
  };

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const effects: StateEffect<unknown>[] = [clearInlineTagsEffect.of()];
    view.state
      .field(inlineComposerTagField)
      .between(0, view.state.doc.length, (from, to, value) => {
        const tag = (value.spec as Partial<InlineTagDecorationSpec>).tag;
        if (!tag) return;
        effects.push(
          addInlineTagEffect.of({
            from,
            to,
            tag: resolveComposerTagIcon(toPublicComposerTag(tag)),
          }),
        );
      });
    if (effects.length === 1) return;
    view.dispatch({ effects });
  }, [
    composerTagIcons,
    onComposerTagClick,
    renderComposerTag,
    renderComposerTagTooltip,
    resolveComposerTagIcon,
  ]);

  const emitImageIngestionNotice = useCallback(
    (tone: 'warning' | 'error', message: string) => {
      const handler = onImageIngestionNoticeRef.current;
      if (handler) {
        try {
          handler(tone, message);
        } catch (error) {
          console.error('[WebShell] image ingestion notice failed', error);
        }
      } else if (tone === 'error') {
        console.error(message);
      } else {
        console.warn(message);
      }
    },
    [],
  );
  // A quote chip shows its fragment but carries the `<quoted-message>` fence,
  // which a shell reads as redirections and comments. A draft holding one
  // must not become a shell command line, so shell mode waits for its removal.
  const draftHasQuote = useCallback(() => {
    if (composerTagsRef.current.some(isQuoteComposerTag)) return true;
    const view = viewRef.current;
    return !!view && getInlineComposerTags(view).some(isQuoteComposerTag);
  }, []);
  const toggleShellMode = useCallback(() => {
    if (!shellModeEnabledRef.current) return;
    if (!shellModeRef.current && draftHasQuote()) {
      emitImageIngestionNotice('warning', t('composer.quote.blocksShellMode'));
      return;
    }
    setShellMode((value) => !value);
    viewRef.current?.focus();
  }, [draftHasQuote, emitImageIngestionNotice, setShellMode, t]);
  const enterShellModeFromBang = useCallback(() => {
    if (!oneShotShellModeRef.current) {
      toggleShellMode();
      return;
    }
    setShellMode(true);
    viewRef.current?.focus();
  }, [setShellMode, toggleShellMode]);
  const shellInput = useComposerShellModeInput({
    viewRef,
    mobileTextRef,
    mobileTextareaRef,
    expandedTextareaRef,
    composingRef,
    disabledRef,
    shellModeRef,
    shellModeEnabledRef,
    mobileSelectionRef,
    pendingMobileCaretRef,
    setShellMode,
    setMobileText,
    enterShellModeFromBang,
    removeLastMobileDraftItem: () =>
      shellModeInput.removeLastMobileShellDraftItem({
        pendingBatches: imageIngestionLaneRef.current.pendingBatches,
        tags: composerTagsRef.current,
        removeTag: removeTopTag,
        files: pastedFilesRef.current,
        removeFile,
        images: pastedImagesRef.current,
        removeImage,
      }),
  });
  const [searchMode, setSearchMode] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchItems, setSearchItems] = useState<RankedInputHistoryMatch[]>([]);
  const searchMatches = useMemo(
    () => searchItems.map((entry) => entry.item.text),
    [searchItems],
  );
  const [searchActiveIndex, setSearchActiveIndex] = useState(0);
  const searchModeRef = useRef(searchMode);
  searchModeRef.current = searchMode;
  const searchQueryRef = useRef(searchQuery);
  searchQueryRef.current = searchQuery;
  const searchInputRef = useRef<HTMLInputElement>(null);
  const searchUiRef = useRef<HTMLDivElement>(null);
  const searchDraftRef = useRef('');
  const [pastedImages, setPastedImages] = useState<PromptImage[]>([]);
  const pastedImagesRef = useRef<PromptImage[]>([]);
  const preparePastedImageRef = useRef(preparePastedImage);
  preparePastedImageRef.current = preparePastedImage;
  usePastedImageUploadUpdates();
  const [pastedFiles, setPastedFiles] = useState<PromptFile[]>([]);
  const pastedFilesRef = useRef<PromptFile[]>([]);
  // The text draft lives in localStorage; attachments need the roomier origin
  // quota, so they get their own store keyed by the same draft key.
  const [draftAttachmentStore] = useState(() =>
    createComposerDraftAttachmentStore(),
  );
  const sharedDraftRef = useRef<{
    session: ComposerDraftSession;
    unsubscribe: () => void;
    showingMigratedHistory: boolean;
    listener: (change: ComposerDraftChange) => void;
  } | null>(null);
  const readDraftContentRef = useRef<() => ComposerDraftContent>(() => ({
    text: '',
    inlineTags: [],
    tags: [],
    inputAnnotations: [],
  }));
  const applySharedDraftRef = useRef<
    (
      session: ComposerDraftSession,
      change: ComposerDraftChange,
      moveCursorToEnd?: boolean,
    ) => void
  >(() => undefined);
  const activeDraftAttachmentRestoreRef = useRef<ComposerDraftSession | null>(
    null,
  );
  const draftReferenceFrameRef = useRef<number | undefined>(undefined);
  const cancelDeferredDraftReferences = useCallback(() => {
    if (draftReferenceFrameRef.current === undefined) return;
    window.cancelAnimationFrame(draftReferenceFrameRef.current);
    draftReferenceFrameRef.current = undefined;
  }, []);
  const restoreDeferredDraftReferences = useCallback(() => {
    const session = sharedDraftRef.current?.session;
    const pending = session?.content.pendingCustomReferences;
    const parser = parseUserMessageContentRef.current;
    if (!session || !pending || !parser || !viewRef.current) return;
    const references = getCustomDraftReferences(pending.draft, parser).flatMap(
      (range) => mapPendingDraftRange(range, pending, session.content.text),
    );
    session.resolveCustomReferences(
      references.filter(
        (range) =>
          !session.content.inlineTags.some(
            (tag) => tag.start < range.end && tag.end > range.start,
          ),
      ),
    );
  }, []);
  const [draftAttachmentsRestoring, setDraftAttachmentsRestoring] =
    useState(false);
  const composerMountedRef = useRef(true);
  const [pendingImageBatchCount, setPendingImageBatchCount] = useState(0);
  const [imageDragActive, setImageDragActive] = useState(false);
  const imageDragDepthRef = useRef(0);
  const imageIngestionLaneRef = useRef(createImageIngestionLane());
  const clearImageDragState = useCallback(() => {
    imageDragDepthRef.current = 0;
    setImageDragActive(false);
  }, []);
  const resetImageIngestion = useCallback(
    (updateState = true, keepUploads = false) => {
      const previousLane = imageIngestionLaneRef.current;
      imageIngestionLaneRef.current = createImageIngestionLane();
      if (!keepUploads) pastedImagesRef.current.forEach(discardPastedImage);
      pastedImagesRef.current = [];
      pastedFilesRef.current = [];
      previousLane.abortReaders();
      imageDragDepthRef.current = 0;
      if (updateState) {
        setPastedImages([]);
        setPastedFiles([]);
        setPendingImageBatchCount(0);
        setImageDragActive(false);
      }
      publishDraftIngestionRef.current();
    },
    [],
  );
  const restoreDraftAttachments = useCallback(
    (
      key: string | undefined,
      switchedDraft?: StoredComposerReferenceDraft,
      showingMigratedHistory = false,
    ): void => {
      activeDraftAttachmentRestoreRef.current = null;
      setDraftAttachmentsRestoring(false);
      if (sharedDraftRef.current?.session.key !== key) {
        cancelDeferredDraftReferences();
        sharedDraftRef.current?.unsubscribe();
        sharedDraftRef.current = null;
      }
      if (!key) return;
      const existing = findComposerDraftSession(key);
      const content = existing?.content ?? readDraftContentRef.current();
      const parser = parseUserMessageContentRef.current;
      const persistFiles = persistFileReferencesRef.current;
      const stored =
        !existing &&
        (switchedDraft ??
          (!viewRef.current && !isTouchComposer
            ? codexDraft.loadDraftForEdit(key, persistFiles)
            : null));
      const restoreCustom =
        stored && parser && canRestoreCustomDraftReferences(stored);
      const deferCustom =
        restoreCustom &&
        stored.text.length >= DEFER_CUSTOM_DRAFT_REFERENCES_LENGTH;
      const session = getComposerDraftSession(
        key,
        stored
          ? {
              ...content,
              suppressSessionSuggestion: stored.suppressSessionSuggestion,
              previewValueIndices: stored.previewValueIndices,
              text: stored.text,
              tags: codexDraft.restorableDraftTags(stored, persistFiles),
              replyQuotes: composerReplyQuotes.loadReplyQuoteDraft(key),
              inlineTags: [
                ...codexDraft.draftInlineReferences(stored, persistFiles),
                ...(restoreCustom && !deferCustom
                  ? getCustomDraftReferences(stored, parser)
                  : []),
              ],
              pendingCustomReferences: deferCustom
                ? { draft: stored }
                : undefined,
            }
          : content,
        draftAttachmentStore,
      );
      if (!sharedDraftRef.current) {
        const listener = (change: ComposerDraftChange) =>
          applySharedDraftRef.current(session, change);
        sharedDraftRef.current = {
          session,
          listener,
          showingMigratedHistory,
          unsubscribe: session.subscribe(listener),
        };
        session.setIngestionCount(
          listener,
          imageIngestionLaneRef.current.pendingBatches,
        );
        if (!showingMigratedHistory) {
          applySharedDraftRef.current(
            session,
            'content',
            Boolean(switchedDraft),
          );
        }
        if (!isTouchComposer && session.content.pendingCustomReferences) {
          // Let the browser paint the draft text before running the host parser.
          draftReferenceFrameRef.current = window.requestAnimationFrame(() => {
            draftReferenceFrameRef.current = window.requestAnimationFrame(
              () => {
                draftReferenceFrameRef.current = undefined;
                restoreDeferredDraftReferences();
              },
            );
          });
        }
      }
      // A newly allocated session receives the staged attachments directly.
      if (attachmentsEnabledRef.current && !showingMigratedHistory) {
        session.restoreAttachments();
      }
      applySharedDraftRef.current(session, 'attachments');
    },
    [
      cancelDeferredDraftReferences,
      draftAttachmentStore,
      isTouchComposer,
      restoreDeferredDraftReferences,
    ],
  );
  const commitDraftAttachments = useCallback(
    (key: string, value: ComposerDraftAttachments | null): void => {
      if (!draftAttachmentStore) return;
      if (
        value === null ||
        (value.images.length === 0 && value.files.length === 0)
      ) {
        void draftAttachmentStore.delete(key);
        return;
      }
      void draftAttachmentStore.save(key, value);
    },
    [draftAttachmentStore],
  );
  const enqueueDraftAttachments = useCallback(
    (key: string, value: ComposerDraftAttachments | null): void => {
      const shared = findComposerDraftSession(key);
      if (shared) {
        shared.setAttachments(value ?? EMPTY_ATTACHMENTS);
      } else {
        commitDraftAttachments(key, value);
      }
    },
    [commitDraftAttachments],
  );
  const syncDraftAttachments = useCallback(
    (key: string | undefined, attachments?: ComposerDraftAttachments): void => {
      if (!key) return;
      const value = attachments ?? {
        images: [...pastedImagesRef.current],
        files: [...pastedFilesRef.current],
      };
      const previous = findComposerDraftSession(key)?.attachments;
      const added = previous
        ? subtractDraftAttachments(value, previous)
        : value;
      if (added.images.length || added.files.length)
        markComposerDraftEdited(key);
      enqueueDraftAttachments(
        key,
        value.images.length === 0 && value.files.length === 0 ? null : value,
      );
    },
    [enqueueDraftAttachments],
  );
  const forgetDraftAttachments = useCallback(
    (key: string | undefined): void => {
      if (!key) return;
      markComposerDraftEdited(key);
      const shared = findComposerDraftSession(key);
      if (shared) shared.setAttachments(EMPTY_ATTACHMENTS, true);
      else commitDraftAttachments(key, null);
      if (activeDraftAttachmentRestoreRef.current?.key === key) {
        activeDraftAttachmentRestoreRef.current = null;
        setDraftAttachmentsRestoring(false);
      }
    },
    [commitDraftAttachments],
  );
  // True while the user is paging through input history and has not typed
  // since. Unlike history.isNavigating() (which stays set until submit), this
  // resets the moment the user edits the text, so a recalled slash command
  // like "/theme" keeps the slash menu closed while a freshly typed "/" lets
  // arrows drive the menu. See the ArrowUp/ArrowDown keymap handlers.
  const historyBrowseActiveRef = useRef(false);
  const quoteState = composerReplyQuotes.useComposerReplyQuotes({
    initialStorageKey: composerDraftStorageKey,
    draftIdentityRef,
    disabledRef,
    shellModeRef,
    setShellMode,
    focus: () => focus(),
    emitNotice: emitImageIngestionNotice,
    publishDraftContentRef,
    markDraftEdited: markComposerDraftEdited,
    historyBrowseActiveRef,
    searchModeRef,
    scheduleDraftSaveRef,
    t,
  });
  const qRef = useRef(quoteState);
  qRef.current = quoteState;
  const previousAttachmentsEnabledRef = useRef({
    enabled: attachmentsEnabled,
    key: composerDraftStorageKey,
    scope: composerScopeKey,
  });
  useEffect(() => {
    const previous = previousAttachmentsEnabledRef.current;
    previousAttachmentsEnabledRef.current = {
      enabled: attachmentsEnabled,
      key: composerDraftStorageKey,
      scope: composerScopeKey,
    };
    const wasEnabled = previous.enabled;
    if (attachmentsEnabled) {
      // Re-enabled after a disabled stretch: the guard below left the archive
      // intact, so resume reading it now.
      if (!wasEnabled && previous.key === composerDraftStorageKey) {
        restoreDraftAttachments(draftIdentityRef.current.storageKey);
      }
      return;
    }
    // The first frame can arrive before the daemon advertises
    // `session_attachments`; deleting here would erase an archive this
    // composer has not read yet, and nothing would ever restore it. Only an
    // actual enabled→disabled flip drops the stored draft.
    // A destination's capability must not clear the departing draft.
    if (
      !wasEnabled ||
      previous.key !== composerDraftStorageKey ||
      previous.scope !== composerScopeKey
    )
      return;
    const hadAttachments =
      pastedImagesRef.current.length > 0 || pastedFilesRef.current.length > 0;
    resetImageIngestion();
    forgetDraftAttachments(draftIdentityRef.current.storageKey);
    if (hadAttachments) {
      emitImageIngestionNotice('warning', t('composerAdd.file.attachDisabled'));
    }
  }, [
    attachmentsEnabled,
    composerDraftStorageKey,
    composerScopeKey,
    emitImageIngestionNotice,
    forgetDraftAttachments,
    resetImageIngestion,
    restoreDraftAttachments,
    t,
  ]);
  const enqueueExtractedTransfer = useCallback(
    (transfer: ExtractedFileTransfer, pasted = false) => {
      if (!transfer.claimed) return false;
      if (!attachmentsEnabledRef.current) {
        emitImageIngestionNotice(
          'warning',
          tRef.current('composerAdd.file.attachDisabled'),
        );
        return true;
      }
      if (disabledRef.current) return true;

      const lane = imageIngestionLaneRef.current;
      markComposerDraftEdited(draftIdentityRef.current.storageKey);
      lane.pendingBatches += 1;
      setPendingImageBatchCount(lane.pendingBatches);
      publishDraftIngestionRef.current();
      lane.tail = lane.tail
        .then(async () => {
          if (imageIngestionLaneRef.current !== lane) return;
          const imageResult = transfer.imageDataUrl
            ? await readPastedImageDataUrl(transfer.imageDataUrl)
            : await readImageTransfer(transfer.imageCandidates, {
                onReaderCreated: lane.onReaderCreated,
                onReaderSettled: lane.onReaderSettled,
                isCancelled: () => imageIngestionLaneRef.current !== lane,
                maxBytes: MAX_IMAGE_ATTACHMENT_DATA_BYTES,
              });
          if (imageIngestionLaneRef.current !== lane) return;
          const fileResult = await readFileTransfer(transfer.fileCandidates, {
            maxBytes: maxFileAttachmentBytes,
          });
          if (imageIngestionLaneRef.current !== lane) return;
          if (imageResult.accepted.length > 0) {
            const next = [...pastedImagesRef.current, ...imageResult.accepted];
            pastedImagesRef.current = next;
            if (pasted)
              startPastedImageUploads(
                imageResult.accepted,
                preparePastedImageRef.current,
              );
            setPastedImages(next);
          }
          const files = textAttachmentsEnabledRef.current
            ? fileResult.accepted
            : [];
          if (files.length !== fileResult.accepted.length) {
            emitImageIngestionNotice(
              'warning',
              tRef.current('managed.acp.attachments.fileUnsupported'),
            );
          }
          if (files.length > 0) {
            const named = nameNewFiles(pastedFilesRef.current, files);
            const next = [...pastedFilesRef.current, ...named];
            pastedFilesRef.current = next;
            setPastedFiles(next);
          }
          if (imageResult.accepted.length > 0 || files.length > 0) {
            syncDraftAttachments(draftIdentityRef.current.storageKey);
          }
          const rejected = [
            ...transfer.rejected,
            ...imageResult.rejected,
            ...fileResult.rejected,
          ];
          const skipped = rejected.filter(
            ({ reason }) => reason !== 'read-failed' && reason !== 'too-large',
          ).length;
          const tooLarge = rejected.filter(
            ({ reason }) => reason === 'too-large',
          ).length;
          const failed = rejected.filter(
            ({ reason }) => reason === 'read-failed',
          ).length;
          if (skipped > 0) {
            emitImageIngestionNotice(
              'warning',
              tRef.current('editor.imagesSkipped', { count: skipped }),
            );
          }
          if (failed > 0) {
            emitImageIngestionNotice(
              'error',
              tRef.current('editor.imagesReadFailed', { count: failed }),
            );
          }
          if (tooLarge > 0) {
            emitImageIngestionNotice(
              'warning',
              tRef.current('editor.imagesTooLarge', { count: tooLarge }),
            );
          }
        })
        .catch(() => {
          if (imageIngestionLaneRef.current === lane) {
            emitImageIngestionNotice(
              'error',
              tRef.current('editor.imagesReadFailed', { count: 1 }),
            );
          }
        })
        .then(() => {
          if (imageIngestionLaneRef.current !== lane) return;
          lane.pendingBatches = Math.max(0, lane.pendingBatches - 1);
          setPendingImageBatchCount(lane.pendingBatches);
          publishDraftIngestionRef.current();
        });
      return true;
    },
    [emitImageIngestionNotice, maxFileAttachmentBytes, syncDraftAttachments],
  );
  const enqueueImageTransfer = useCallback(
    (dataTransfer: DataTransfer, source: 'paste' | 'drop') =>
      enqueueExtractedTransfer(
        extractFileTransfer(dataTransfer, source),
        source === 'paste',
      ),
    [enqueueExtractedTransfer],
  );
  const ingestFiles = useCallback(
    (files: readonly File[]) => enqueueExtractedTransfer(extractFiles(files)),
    [enqueueExtractedTransfer],
  );
  /**
   * Whether a paste landed in the composer's own editor rather than in one of
   * the other text controls that share the composer surface.
   */
  const pastedInEditor = useCallback((target: EventTarget | null): boolean => {
    if (!(target instanceof Node)) return false;
    if (mobileTextareaRef.current === target) return true;
    return viewRef.current?.dom.contains(target) ?? false;
  }, []);
  const handleTextPaste = useCallback(
    (
      text: string,
      clipboard: DataTransfer,
      textarea = mobileTextareaRef.current,
    ): boolean => {
      // The exemptions are checked before the measurement: sizing a paste costs a
      // full UTF-8 encode, which a multi-megabyte paste in shell mode should not
      // pay for something that is about to be discarded.
      if (
        disabledRef.current ||
        shellModeRef.current ||
        !attachmentsEnabledRef.current
      ) {
        return false;
      }
      const view = viewRef.current;
      if (
        view?.state.selection.ranges.some((range) => !range.empty) ||
        (textarea && textarea.selectionStart !== textarea.selectionEnd)
      ) {
        return false;
      }
      const draft = view?.state.doc.toString() ?? mobileTextRef.current;
      const caret =
        view?.state.selection.main.from ?? textarea?.selectionStart ?? 0;
      if (
        /^[!/]/.test(draft.trimStart()) ||
        /^[!/]/.test(
          (draft.slice(0, caret) + text + draft.slice(caret)).trimStart(),
        )
      ) {
        return false;
      }
      const imageTransfer = extractPastedImageDataUrl(text, clipboard);
      if (imageTransfer) return enqueueExtractedTransfer(imageTransfer, true);
      if (!textAttachmentsEnabled) return false;
      if (
        onTablePaste &&
        !autoTriggerRef.current &&
        !dialogOpen &&
        (view?.state.selection.ranges.length ?? 1) === 1 &&
        text.includes('\t') &&
        !hasFileTransferPayload(clipboard)
      ) {
        const table = detectTablePaste(text, draft, caret);
        if (table) {
          onTablePaste(table);
          return true;
        }
      }
      if (!shouldFoldPastedText(text)) return false;
      const taken = new Set(pastedFilesRef.current.map((file) => file.name));
      const next = [
        ...pastedFilesRef.current,
        createPastedTextFile(text, taken),
      ];
      pastedFilesRef.current = next;
      setPastedFiles(next);
      syncDraftAttachments(draftIdentityRef.current.storageKey);
      return true;
    },
    [
      dialogOpen,
      enqueueExtractedTransfer,
      onTablePaste,
      syncDraftAttachments,
      textAttachmentsEnabled,
    ],
  );
  const imageTransferHandlers = useMemo<ComposerImageTransferHandlers>(
    () => ({
      onPasteCapture: (event) => {
        const pastedText = event.clipboardData.getData('text/plain');
        if (shellInput.handlePasteCapture(event, pastedText)) return;
        if (pastedText) {
          const isEditorPaste =
            pastedInEditor(event.target) ||
            (event.target === event.currentTarget &&
              event.currentTarget instanceof HTMLTextAreaElement);
          if (
            isEditorPaste &&
            !disabledRef.current &&
            !shellModeRef.current &&
            attachmentsEnabledRef.current &&
            /^https?:\/\/\S+$/iu.test(pastedText.trim())
          ) {
            const draft =
              viewRef.current?.state.doc.toString() ?? mobileTextRef.current;
            if (/^[!/]/.test(draft.trimStart())) return;
            const transfer = extractFileTransfer(event.clipboardData, 'paste');
            // A copied image can carry its source URL alongside the bitmap.
            if (
              transfer.imageCandidates.length === 1 &&
              transfer.fileCandidates.length === 0 &&
              transfer.rejected.length === 0 &&
              enqueueExtractedTransfer(transfer, true)
            ) {
              event.preventDefault();
              event.stopPropagation();
              return;
            }
          }
          // These handlers live on the composer surface, which also contains
          // controls that take text of their own (the history search box), so
          // only a paste aimed at the editor may be folded.
          if (
            isEditorPaste &&
            handleTextPaste(
              pastedText,
              event.clipboardData,
              event.target instanceof HTMLTextAreaElement
                ? event.target
                : undefined,
            )
          ) {
            event.preventDefault();
            event.stopPropagation();
          }
          return;
        }
        if (enqueueImageTransfer(event.clipboardData, 'paste')) {
          event.preventDefault();
          event.stopPropagation();
        }
      },
      onDragEnterCapture: (event) => {
        if (
          !fileDragEnabledRef.current ||
          !hasFileTransferPayload(event.dataTransfer)
        )
          return;
        event.preventDefault();
        imageDragDepthRef.current += 1;
        if (!disabledRef.current) setImageDragActive(true);
      },
      onDragOverCapture: (event) => {
        if (
          !fileDragEnabledRef.current ||
          !hasFileTransferPayload(event.dataTransfer)
        )
          return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
      },
      onDragLeaveCapture: (event) => {
        if (
          !fileDragEnabledRef.current ||
          !hasFileTransferPayload(event.dataTransfer)
        )
          return;
        imageDragDepthRef.current = Math.max(0, imageDragDepthRef.current - 1);
        const nextTarget = event.relatedTarget;
        if (
          !(nextTarget instanceof Node) ||
          !event.currentTarget.contains(nextTarget)
        ) {
          clearImageDragState();
        }
      },
      onDropCapture: (event) => {
        if (!hasFileTransferPayload(event.dataTransfer)) return;
        if (!fileDragEnabledRef.current) {
          // File drags are inert, but still cancel the drop so the browser
          // cannot navigate to the file. Capture-phase preventDefault does
          // not stop propagation, so a host handler can still react.
          event.preventDefault();
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        clearImageDragState();
        if (disabledRef.current) return;
        enqueueImageTransfer(event.dataTransfer, 'drop');
        if (isTouchComposer) {
          mobileTextareaRef.current?.focus();
        } else {
          viewRef.current?.focus();
        }
      },
    }),
    [
      clearImageDragState,
      enqueueExtractedTransfer,
      enqueueImageTransfer,
      handleTextPaste,
      isTouchComposer,
      pastedInEditor,
      shellInput,
    ],
  );
  useEffect(() => {
    if (!imageDragActive) return;
    window.addEventListener('dragend', clearImageDragState);
    window.addEventListener('blur', clearImageDragState);
    return () => {
      window.removeEventListener('dragend', clearImageDragState);
      window.removeEventListener('blur', clearImageDragState);
    };
  }, [clearImageDragState, imageDragActive]);
  useEffect(() => {
    if (disabled) clearImageDragState();
  }, [clearImageDragState, disabled]);
  useEffect(() => {
    // Disabling attachment drags mid-drag gates the
    // leave handler, so a depth already counted would never drain; clear
    // the highlight explicitly instead of waiting for dragend/blur.
    if (fileDragEnabled === false) clearImageDragState();
  }, [clearImageDragState, fileDragEnabled]);
  useEffect(() => {
    composerMountedRef.current = true;
    return () => {
      composerMountedRef.current = false;
      saveCurrentDraftRef.current();
      const keepUploads = sharedDraftRef.current?.session.isShared;
      sharedDraftRef.current?.unsubscribe();
      sharedDraftRef.current = null;
      activeDraftAttachmentRestoreRef.current = null;
      resetImageIngestion(false, keepUploads);
    };
  }, [resetImageIngestion]);
  function referenceDraft(
    view: EditorView | null,
  ): Omit<StoredComposerReferenceDraft, 'text'> | undefined {
    const persistFiles = persistFileReferencesRef.current;
    const persistCustom = view && parseUserMessageContentRef.current;
    const suppressSessionSuggestion = suppressSuggestionRef.current;
    const valueIndices = previewValueIndices(
      view?.state.doc.toString() ?? mobileTextRef.current,
      previewTextsRef.current,
    );
    const inlineTags = view ? getInlineComposerTagPlacements(view) : [];
    const quotePlacements = inlineTags.filter(
      ({ tag }) => tag.kind === 'quote',
    );
    const topQuoteTags = composerTagsRef.current.filter(isQuoteComposerTag);
    const tags = composerTagsRef.current;
    if (
      !persistFiles &&
      !persistCustom &&
      !suppressSessionSuggestion &&
      quotePlacements.length === 0 &&
      topQuoteTags.length === 0 &&
      !valueIndices &&
      !codexDraft.hasCodexReference({ tags, inlineTags })
    )
      return undefined;
    const pending =
      sharedDraftRef.current?.session.content.pendingCustomReferences;
    const pendingText = pending?.changes
      ? (view?.state.doc.toString() ?? '')
      : '';
    return {
      suppressSessionSuggestion: suppressSessionSuggestion || undefined,
      previewValueIndices: valueIndices,
      ...codexDraft.normalizeDraftTags(
        {
          inlineTags: persistFiles
            ? inlineTags.filter(
                ({ tag }) => tag.kind === 'file' || tag.kind === 'quote',
              )
            : quotePlacements,
          tags: persistFiles
            ? composerTagsRef.current.filter(
                (tag) => tag.kind === 'file' || tag.kind === 'quote',
              )
            : composerTagsRef.current.filter(isQuoteComposerTag),
        },
        persistFiles,
      ),
      customInlineRanges:
        persistCustom && (!pending || pending.draft.customInlineRanges)
          ? [
              ...inlineTags
                .filter(
                  ({ tag }) =>
                    tag.kind !== 'quote' &&
                    codexDraft.isCustomDraftInlineTag(tag),
                )
                .map(({ start, end }) => ({ start, end })),
              ...(pending?.draft.customInlineRanges?.flatMap((range) =>
                mapPendingDraftRange(range, pending, pendingText),
              ) ?? []),
            ]
          : undefined,
    };
  }
  const referenceEffects = useCallback(
    (draft: ComposerReferenceDraft | null) => {
      return (
        draft
          ? codexDraft.draftInlineReferences(
              draft,
              persistFileReferencesRef.current,
              Boolean(parseUserMessageContentRef.current),
            )
          : []
      ).map(({ start, end, tag }) =>
        addInlineTagEffect.of({
          from: start,
          to: end,
          tag: resolveComposerTagIcon(tag),
        }),
      );
    },
    [resolveComposerTagIcon],
  );
  const [hasInlineTags, setHasInlineTags] = useState(false);
  const hasInlineTagsRef = useRef(false);
  const historyParkedQuotesRef = useRef<ReplyQuote[] | null>(null);
  const historyDraftComposerTagsRef = useRef<
    Record<DaemonInputHistoryKind, WebShellComposerTag[] | null>
  >({ prompt: null, shell: null });
  const rememberHistoryDraftTags = useCallback(() => {
    const kind = shellModeRef.current ? 'shell' : 'prompt';
    if (historyDraftComposerTagsRef.current[kind] !== null) return;
    historyDraftComposerTagsRef.current[kind] = [...composerTagsRef.current];
  }, []);
  const restoreHistoryDraftTags = useCallback(() => {
    const kind = shellModeRef.current ? 'shell' : 'prompt';
    const tags = historyDraftComposerTagsRef.current[kind];
    if (tags === null) return;
    historyDraftComposerTagsRef.current[kind] = null;
    const restoredTags = [...tags];
    composerTagsRef.current = restoredTags;
    setComposerTags(restoredTags);
  }, [setComposerTags]);
  const clearRestoredComposerTags = useCallback(() => {
    composerTagsRef.current = [];
    setComposerTags([]);
  }, [setComposerTags]);
  const restoreRawHistoryEntry = useCallback(
    (view: EditorView, text: string) => {
      clearRestoredComposerTags();
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: text },
        effects: clearInlineTagsEffect.of(),
        selection: { anchor: text.length },
      });
    },
    [clearRestoredComposerTags],
  );
  const restorePromptHistoryEntry = useCallback(
    (view: EditorView, text: string) => {
      const parts = parseUserMessageContentSafely(
        text,
        parseUserMessageContentRef.current,
        '[WebShell] failed to parse composer history content',
        { requireSourcePreservation: true },
      );
      const hasTags = parts?.some((part) => part.type === 'tag') ?? false;
      if (!parts || !hasTags) {
        restoreRawHistoryEntry(view, text);
        return;
      }

      const effects: StateEffect<unknown>[] = [clearInlineTagsEffect.of()];
      let restoredText = '';
      for (const part of parts) {
        if (part.type === 'text') {
          restoredText += part.text;
          continue;
        }
        const serialized = getComposerTagSerialized(part.tag);
        const from = restoredText.length;
        restoredText += serialized;
        effects.push(
          addInlineTagEffect.of({
            from,
            to: restoredText.length,
            tag: resolveComposerTagIcon(part.tag),
          }),
        );
      }
      clearRestoredComposerTags();
      view.dispatch({
        changes: {
          from: 0,
          to: view.state.doc.length,
          insert: restoredText,
        },
        effects,
        selection: { anchor: restoredText.length },
      });
    },
    [clearRestoredComposerTags, resolveComposerTagIcon, restoreRawHistoryEntry],
  );
  const restoreHistoryEntry = useCallback(
    (view: EditorView, text: string) => {
      if (shellModeRef.current) {
        restoreRawHistoryEntry(view, text);
        return;
      }
      restorePromptHistoryEntry(view, qRef.current.decodeHistory(text));
    },
    [restorePromptHistoryEntry, restoreRawHistoryEntry],
  );
  const restoreSelectedHistoryMatch = useCallback(
    (text: string) => {
      const view = viewRef.current;
      restoreDeferredDraftReferences();
      // A panel recall counts as history browsing on both backends, so the
      // debounced draft save and the session/workspace-switch draft
      // migration keep skipping the restored text; the next edit clears the
      // flag and re-arms persistence (handleMobileChange or a programmatic
      // write on touch, the CodeMirror update listener on desktop).
      historyBrowseActiveRef.current = true;
      const kind = shellModeRef.current ? 'shell' : 'prompt';
      const history =
        kind === 'shell'
          ? shellHistoryActionsRef.current
          : historyActionsRef.current;
      history.reset();
      clearParkedHistoryQuotes(historyParkedQuotesRef);
      historyDraftComposerTagsRef.current[kind] = null;
      onDraftReplacedRef.current?.();
      if (!view) {
        if (isTouchComposer) {
          // Plain-text restore: inline tag chips are not recreated on the
          // textarea backend.
          clearRestoredComposerTags();
          setMobileText(qRef.current.decodeHistory(text));
        }
        return;
      }
      restoreHistoryEntry(view, text);
    },
    [
      clearRestoredComposerTags,
      isTouchComposer,
      restoreHistoryEntry,
      restoreDeferredDraftReferences,
      setMobileText,
    ],
  );
  const composerInputRef = useRef(composerInput);
  composerInputRef.current = composerInput;
  const submitTextRef = useRef<
    (
      view: EditorView | null,
      textOverride?: string,
      tagsOverride?: readonly WebShellComposerTag[],
      options?: { forceSlash?: boolean; preserveDraft?: boolean },
    ) => boolean
  >(() => true);
  const prepareSubmitRef = useRef<(() => Promise<void>) | undefined>(undefined);
  const submitPreparingRef = useRef(false);
  const [submitPreparing, setSubmitPreparing] = useState(false);
  const { preparedInsertRef, planMode, workflowSignature, collapsedVoice } =
    options;
  const collapsed =
    isTouchComposer && Boolean(collapsedVoice?.voicePortalContainer);
  const modeVersionRef = useRef(0);
  useLayoutEffect(() => {
    modeVersionRef.current++;
  }, [currentMode, planMode, shellMode, workflowSignature, collapsed]);
  const submitOwnerRef = useRef(0);
  useLayoutEffect(
    () => () => {
      submitOwnerRef.current++;
    },
    [sessionId, atWorkspaceCwd, storageScopeKey, composerDraftStorageKey],
  );
  const prepareForSubmit = async () => {
    if (!prepareSubmit || submitPreparingRef.current) return;
    const owner = submitOwnerRef.current;
    const selectedAsset = assetRef.current;
    const view = viewRef.current;
    const sameComposer = () =>
      composerMountedRef.current &&
      submitOwnerRef.current === owner &&
      assetRef.current === selectedAsset &&
      viewRef.current === view;
    const revision = () => {
      const selection = view?.state.selection.main;
      const el = expandedTextareaRef.current ?? mobileTextareaRef.current;
      return [
        view?.state.doc ?? mobileTextVersionRef.current,
        selection?.from ?? el?.selectionStart,
        selection?.to ?? el?.selectionEnd,
        view?.state.field(inlineComposerTagField),
        composerTagsRef.current,
        restoredInputAnnotationsRef.current,
        pastedImagesRef.current,
        pastedFilesRef.current,
        qRef.current.replyQuotesRevisionRef.current,
        modeVersionRef.current,
      ];
    };
    let needsReview = false;
    if (preparedInsertRef) {
      const before = revision();
      preparedInsertRef.current = (text) => {
        if (!sameComposer()) return;
        needsReview = revision().some(
          (value, index) => value !== before[index],
        );
        if (collapsed) {
          const draft = getText();
          needsReview ||=
            !!draft ||
            hasInput() ||
            submitGuardsBlock() ||
            shellModeInput.isCommandPrefix(text);
          setText(draft + text);
          if (needsReview) collapsedVoice?.onTranscriptInserted?.();
        } else {
          insertText(text, needsReview ? { position: 'end' } : undefined);
        }
      };
    }
    submitPreparingRef.current = true;
    setSubmitPreparing(true);
    try {
      await prepareSubmit();
    } catch {
      // A failed finalization cancels the submit, like a session switch or
      // unmount would; the fire-and-forget callers must not see a rejection.
      return;
    } finally {
      if (preparedInsertRef) preparedInsertRef.current = null;
      submitPreparingRef.current = false;
      setSubmitPreparing(false);
    }
    if (sameComposer() && !needsReview) submitTextRef.current(view);
  };
  prepareSubmitRef.current = prepareSubmit ? prepareForSubmit : undefined;
  const attachmentWorkPending = useCallback(
    () =>
      activeDraftAttachmentRestoreRef.current !== null ||
      (sharedDraftRef.current?.session.pendingBatches ??
        imageIngestionLaneRef.current.pendingBatches) > 0 ||
      pastedImageUploadsBlockSubmit(pastedImagesRef.current) ||
      workspaceUploadBusyRef.current,
    [],
  );
  // The same predicate submitComposerText enforces, exposed so the submit
  // entrances can refuse BEFORE arming the finalizer — a refused submit must
  // not tear down a live capture — and so render sites can relax only the
  // content term of canSubmit without discarding these guards.
  const submitGuardsBlock = useCallback(
    () =>
      disabledRef.current ||
      submitDisabledRef.current ||
      attachmentWorkPending(),
    [attachmentWorkPending],
  );
  const autoTriggerRef = useRef<{ text: string; from: number } | null>(null);
  const [slashMenu, setSlashMenuState] = useState<SlashMenuState | null>(null);
  const slashMenuRef = useRef<SlashMenuState | null>(null);
  const dismissedSlashMenuRef = useRef<EditorState['doc'] | null>(null);
  const dismissedMobileSlashVersionRef = useRef<number | null>(null);

  useEffect(() => {
    let draftSaveTimer: number | undefined;
    let draftSaveDeadline = 0;
    let draftDirty = false;
    const clearDraftSaveTimer = () => {
      if (draftSaveTimer !== undefined) {
        window.clearTimeout(draftSaveTimer);
        draftSaveTimer = undefined;
      }
    };
    const saveCurrentDraft = (): boolean => {
      if (historyBrowseActiveRef.current || searchModeRef.current) {
        return false;
      }
      const currentView = viewRef.current;
      const text = currentView
        ? currentView.state.doc.toString()
        : mobileTextRef.current;
      saveComposerDraft(
        draftIdentityRef.current.storageKey,
        text,
        referenceDraft(currentView),
      );
      qRef.current.persistReplyQuotes();
      return true;
    };
    const flushCurrentDraft = () => {
      clearDraftSaveTimer();
      draftSaveDeadline = 0;
      if (draftDirty && saveCurrentDraft()) {
        draftDirty = false;
      }
    };
    const flushDraftAfterIdle = () => {
      const remaining = draftSaveDeadline - Date.now();
      if (remaining > 0) {
        draftSaveTimer = window.setTimeout(flushDraftAfterIdle, remaining);
        return;
      }
      draftSaveTimer = undefined;
      flushCurrentDraft();
    };
    const scheduleDraftSave = () => {
      draftDirty = true;
      draftSaveDeadline = Date.now() + COMPOSER_DRAFT_SAVE_DELAY_MS;
      if (draftSaveTimer === undefined) {
        draftSaveTimer = window.setTimeout(
          flushDraftAfterIdle,
          COMPOSER_DRAFT_SAVE_DELAY_MS,
        );
      }
    };
    saveCurrentDraftRef.current = flushCurrentDraft;
    scheduleDraftSaveRef.current = scheduleDraftSave;
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') flushCurrentDraft();
    };
    const handlePageHide = () => flushCurrentDraft();
    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pagehide', handlePageHide);

    return () => {
      window.removeEventListener('pagehide', handlePageHide);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      flushCurrentDraft();
      saveCurrentDraftRef.current = () => undefined;
      scheduleDraftSaveRef.current = () => undefined;
    };
  }, []);

  useEffect(() => {
    const hasCodex = composerTags.some(codexDraft.isCodexTag);
    if (persistFileReferences || hasCodex || hadPersistedCodexTagRef.current)
      scheduleDraftSaveRef.current();
    hadPersistedCodexTagRef.current = hasCodex;
  }, [composerTags, persistFileReferences]);

  const setSlashMenu = useCallback((next: SlashMenuState | null) => {
    if (shallowEqualSlashMenu(slashMenuRef.current, next)) return;
    slashMenuRef.current = next;
    setSlashMenuState(next);
  }, []);

  const clearAutoAtTriggerIfIntact = useCallback(() => {
    const trigger = autoTriggerRef.current;
    const view = viewRef.current;
    if (!trigger || !view) return;
    const doc = view.state.doc;
    const to = trigger.from + trigger.text.length;
    if (
      doc.length === to &&
      doc.sliceString(trigger.from, to) === trigger.text
    ) {
      view.dispatch({
        changes: {
          from: trigger.from,
          to,
          insert: '',
        },
      });
    }
    autoTriggerRef.current = null;
  }, []);

  const closeAtMenu = useCallback(() => {
    clearAutoAtTriggerIfIntact();
    closeAtMenuState();
  }, [clearAutoAtTriggerIfIntact, closeAtMenuState]);

  const getMobileSelection = useCallback(
    (el: HTMLTextAreaElement | null, text: string): [number, number] => {
      if (el && el.value === text) {
        const start = el.selectionStart ?? text.length;
        const end = el.selectionEnd ?? start;
        return [start, end];
      }
      const [start, end] = mobileSelectionRef.current;
      return [
        Math.max(0, Math.min(start, text.length)),
        Math.max(0, Math.min(end, text.length)),
      ];
    },
    [],
  );

  const refreshSlashMenuForLine = useCallback(
    (
      lineText: string,
      lineFrom: number,
      cursorInLine: number,
      preferredIndex?: number,
    ) => {
      if (disabledRef.current || shellModeRef.current) {
        setSlashMenu(null);
        return;
      }
      // While browsing history, a recalled slash command (e.g. "/theme")
      // should not pop its argument menu — the user is browsing, not composing.
      // Editing the line re-arms it (historyBrowseActiveRef clears on edit).
      if (historyBrowseActiveRef.current) {
        setSlashMenu(null);
        return;
      }
      if (!lineText.startsWith('/')) {
        setSlashMenu(null);
        return;
      }
      const relativeResult = getSlashCommandCompletionResult(
        lineText,
        cursorInLine,
        commandsRef.current,
        skillsRef.current,
        languageRef.current,
        (key) => tRef.current(key),
        slashCommandCategoryOrderRef.current ?? DEFAULT_COMMAND_CATEGORY_ORDER,
        allowEmptySlashMenuRef.current,
        slashArgumentCompleterRef.current,
      );
      if (!relativeResult) {
        setSlashMenu(null);
        return;
      }
      const result = {
        ...relativeResult,
        from: lineFrom + relativeResult.from,
        to: lineFrom + relativeResult.to,
      };
      closeAtMenu();
      const currentIndex =
        preferredIndex ?? slashMenuRef.current?.selectedIndex ?? 0;
      const selectedIndex = Math.max(
        0,
        Math.min(currentIndex, result.items.length - 1),
      );
      setSlashMenu({ ...result, selectedIndex });
    },
    [closeAtMenu, setSlashMenu],
  );

  const refreshSlashMenuForMobile = useCallback(
    (
      text: string,
      selectionStart: number,
      selectionEnd: number,
      preferredIndex?: number,
    ) => {
      if (
        disabledRef.current ||
        shellModeRef.current ||
        historyBrowseActiveRef.current ||
        expandedTextareaRef.current !== null ||
        selectionStart !== selectionEnd
      ) {
        setSlashMenu(null);
        return;
      }
      const safeCursor = Math.max(0, Math.min(selectionStart, text.length));
      const lineStart =
        safeCursor === 0 ? 0 : text.lastIndexOf('\n', safeCursor - 1) + 1;
      const nextNewline = text.indexOf('\n', safeCursor);
      const lineEnd = nextNewline === -1 ? text.length : nextNewline;
      refreshSlashMenuForLine(
        text.slice(lineStart, lineEnd),
        lineStart,
        safeCursor - lineStart,
        preferredIndex,
      );
    },
    [refreshSlashMenuForLine, setSlashMenu],
  );

  const openSlashMenu = useCallback(() => {
    const view = viewRef.current;
    if (
      (!view && !isTouchComposer) ||
      disabledRef.current ||
      shellModeRef.current ||
      historyBrowseActiveRef.current
    ) {
      return false;
    }
    if (!view) {
      if (expandedTextareaRef.current !== null) return false;
      closeAtMenu();
      const currentText = mobileTextRef.current;
      const [, end] = getMobileSelection(
        mobileTextareaRef.current,
        currentText,
      );
      let cursor = end;
      const lineStart =
        cursor === 0 ? 0 : currentText.lastIndexOf('\n', cursor - 1) + 1;
      const nextNewline = currentText.indexOf('\n', cursor);
      const lineEnd = nextNewline === -1 ? currentText.length : nextNewline;
      let lineText = currentText.slice(lineStart, lineEnd);
      let activeLineStart = lineStart;
      if (!lineText.startsWith('/')) {
        if (currentText.length > 0) return false;
        cursor = 1;
        lineText = '/';
        activeLineStart = 0;
        mobileSelectionRef.current = [1, 1];
        pendingMobileCaretRef.current = 1;
        setMobileText('/');
      }
      const relativeResult = getSlashCommandCompletionResult(
        lineText,
        cursor - activeLineStart,
        commandsRef.current,
        skillsRef.current,
        languageRef.current,
        tRef.current,
        slashCommandCategoryOrderRef.current ?? DEFAULT_COMMAND_CATEGORY_ORDER,
        allowEmptySlashMenuRef.current,
        slashArgumentCompleterRef.current,
      );
      if (!relativeResult) return false;
      dismissedSlashMenuRef.current = null;
      dismissedMobileSlashVersionRef.current = null;
      setSlashMenu({
        ...relativeResult,
        from: activeLineStart + relativeResult.from,
        to: activeLineStart + relativeResult.to,
        selectedIndex: 0,
      });
      mobileTextareaRef.current?.focus();
      return true;
    }
    closeAtMenu();
    let cursor = view.state.selection.main.head;
    const line = view.state.doc.lineAt(cursor);
    if (!line.text.startsWith('/')) {
      if (view.state.doc.length > 0) return false;
      view.dispatch({
        changes: { from: cursor, to: cursor, insert: '/' },
        selection: { anchor: cursor + 1 },
        scrollIntoView: true,
      });
      cursor += 1;
    }
    const result = getSlashCommandCompletionResult(
      view.state.doc.toString(),
      cursor,
      commandsRef.current,
      skillsRef.current,
      languageRef.current,
      tRef.current,
      slashCommandCategoryOrderRef.current ?? DEFAULT_COMMAND_CATEGORY_ORDER,
      allowEmptySlashMenuRef.current,
      slashArgumentCompleterRef.current,
    );
    if (!result) return false;
    dismissedSlashMenuRef.current = null;
    dismissedMobileSlashVersionRef.current = null;
    setSlashMenu({
      ...result,
      selectedIndex: 0,
    });
    view.focus();
    return true;
  }, [
    closeAtMenu,
    getMobileSelection,
    isTouchComposer,
    setMobileText,
    setSlashMenu,
  ]);

  const closeAtMenuIfOpenFn = atMenu.closeIfOpen;
  const closeAtMenuIfOpen = useCallback(() => {
    const result = closeAtMenuIfOpenFn();
    if (!result) return false;
    if (result === 'closed') {
      clearAutoAtTriggerIfIntact();
    }
    return true;
  }, [clearAutoAtTriggerIfIntact, closeAtMenuIfOpenFn]);

  const refreshSlashMenuForView = useCallback(
    (view: EditorView | null, preferredIndex?: number) => {
      if (!view) {
        setSlashMenu(null);
        return;
      }
      const selection = view.state.selection.main;
      if (!selection.empty) {
        setSlashMenu(null);
        return;
      }
      const line = view.state.doc.lineAt(selection.head);
      refreshSlashMenuForLine(
        line.text,
        line.from,
        selection.head - line.from,
        preferredIndex,
      );
    },
    [refreshSlashMenuForLine, setSlashMenu],
  );

  // New argument data (a workspace's sessions arrived): recompute the menu
  // for a command being typed.
  useEffect(() => {
    if (!slashArgumentCompleter) return;
    const view = viewRef.current;
    if (!view) {
      if (
        !isTouchComposer ||
        expandedTextareaRef.current !== null ||
        dismissedMobileSlashVersionRef.current === mobileTextVersionRef.current
      ) {
        return;
      }
      const el = mobileTextareaRef.current;
      if (!el || el.ownerDocument.activeElement !== el) return;
      const text = mobileTextRef.current;
      const [start, end] = getMobileSelection(el, text);
      if (start !== end) return;
      const safeCursor = Math.max(0, Math.min(start, text.length));
      const lineStart =
        safeCursor === 0 ? 0 : text.lastIndexOf('\n', safeCursor - 1) + 1;
      if (slashArgumentCompleter(text.slice(lineStart, safeCursor))) {
        refreshSlashMenuForMobile(text, start, end);
      }
      return;
    }
    if (!view.hasFocus || dismissedSlashMenuRef.current === view.state.doc)
      return;
    const { head } = view.state.selection.main;
    const line = view.state.doc.lineAt(head);
    if (slashArgumentCompleter(line.text.slice(0, head - line.from))) {
      refreshSlashMenuForView(view);
    }
  }, [
    getMobileSelection,
    isTouchComposer,
    refreshSlashMenuForMobile,
    refreshSlashMenuForView,
    slashArgumentCompleter,
  ]);

  const closeSlashMenu = useCallback(() => {
    dismissedSlashMenuRef.current = viewRef.current?.state.doc ?? null;
    dismissedMobileSlashVersionRef.current = isTouchComposer
      ? mobileTextVersionRef.current
      : null;
    setSlashMenu(null);
  }, [isTouchComposer, setSlashMenu]);

  const selectSlashCompletion = useCallback(
    (index: number) => {
      const current = slashMenuRef.current;
      if (!current || index < 0 || index >= current.items.length) {
        return false;
      }
      if (current.selectedIndex === index) return true;
      setSlashMenu({ ...current, selectedIndex: index });
      return true;
    },
    [setSlashMenu],
  );

  const moveSlashCompletionSelection = useCallback(
    (direction: 'up' | 'down') => {
      const current = slashMenuRef.current;
      if (!current) return false;
      const nextIndex = nextSlashSelectionIndex(
        current.selectedIndex,
        current.items.length,
        direction,
      );
      if (nextIndex === null) return false;
      setSlashMenu({ ...current, selectedIndex: nextIndex });
      return true;
    },
    [setSlashMenu],
  );

  const acceptSlashCompletion = useCallback(
    (index?: number, submit = false) => {
      const view = viewRef.current;
      const current = slashMenuRef.current;
      if ((!view && !isTouchComposer) || !current) return false;
      const item = current.items[index ?? current.selectedIndex];
      if (!item) return false;
      if (!view) {
        const currentText = mobileTextRef.current;
        const from = Math.max(0, Math.min(current.from, currentText.length));
        const to = Math.max(from, Math.min(current.to, currentText.length));
        const commandReplacesEntireDraft =
          from === 0 && to === currentText.length;
        const nextText =
          currentText.slice(0, from) + item.apply + currentText.slice(to);
        const nextCaret = from + item.apply.length;
        historyBrowseActiveRef.current = false;
        dismissedMobileSlashVersionRef.current = null;
        mobileSelectionRef.current = [nextCaret, nextCaret];
        if (nextText !== currentText) {
          pendingMobileCaretRef.current = nextCaret;
          setMobileText(nextText);
        } else {
          pendingMobileCaretRef.current = null;
          mobileTextareaRef.current?.setSelectionRange(nextCaret, nextCaret);
        }
        refreshSlashMenuForMobile(nextText, nextCaret, nextCaret, 0);
        mobileTextareaRef.current?.focus();
        if (
          submit &&
          autoSubmitSlashCommands &&
          item.autoSubmit &&
          commandReplacesEntireDraft
        ) {
          submitTextRef.current(null);
        }
        return true;
      }
      const commandReplacesEntireDraft =
        current.from === 0 && current.to === view.state.doc.length;
      view.dispatch({
        changes: { from: current.from, to: current.to, insert: item.apply },
        selection: { anchor: current.from + item.apply.length },
        scrollIntoView: true,
      });
      view.focus();
      if (
        submit &&
        autoSubmitSlashCommands &&
        item.autoSubmit &&
        commandReplacesEntireDraft
      ) {
        submitTextRef.current(view);
      }
      return true;
    },
    [
      autoSubmitSlashCommands,
      isTouchComposer,
      refreshSlashMenuForMobile,
      setMobileText,
    ],
  );

  // Track whether editor has content for send button state
  const [hasEditorContent, setHasContent] = useState(false);
  const hasContent = hasEditorContent || !!assets.tag;
  const hasContentRef = useRef(false);
  const updateHasContent = useCallback((next: boolean) => {
    if (hasContentRef.current === next) return;
    hasContentRef.current = next;
    setHasContent(next);
  }, []);

  readDraftContentRef.current = () => {
    const text = viewRef.current?.state.doc.toString() ?? mobileTextRef.current;
    return {
      suppressSessionSuggestion: suppressSuggestionRef.current,
      previewValueIndices: previewValueIndices(text, previewTextsRef.current),
      text,
      inlineTags: viewRef.current
        ? getInlineComposerTagPlacements(viewRef.current)
        : [],
      tags: composerTagsRef.current,
      replyQuotes: quoteState.replyQuotesRef.current,
      inputAnnotations: restoredInputAnnotationsRef.current,
    };
  };
  publishDraftContentRef.current = () => {
    const shared = sharedDraftRef.current;
    if (
      applyingSharedDraftRef.current ||
      historyBrowseActiveRef.current ||
      !shared ||
      shared.session.key !== draftIdentityRef.current.storageKey
    )
      return;
    shared.showingMigratedHistory = false;
    shared.session.setContent(
      {
        ...readDraftContentRef.current(),
        pendingCustomReferences: shared.session.content.pendingCustomReferences,
      },
      shared.listener,
    );
  };
  publishDraftIngestionRef.current = () => {
    const shared = sharedDraftRef.current;
    if (shared?.session.key === draftIdentityRef.current.storageKey)
      shared?.session.setIngestionCount(
        shared.listener,
        imageIngestionLaneRef.current.pendingBatches,
      );
  };
  applySharedDraftRef.current = (session, change, moveCursorToEnd) => {
    if (session.key !== draftIdentityRef.current.storageKey) return;
    if (typeof change === 'object') {
      const view = viewRef.current;
      if (!view || historyBrowseActiveRef.current) return;
      applyingSharedDraftRef.current = true;
      try {
        view.dispatch({
          effects: change.addedReferences.map(({ start, end, tag }) =>
            addInlineTagEffect.of({
              from: start,
              to: end,
              tag: resolveComposerTagIcon(tag),
            }),
          ),
          annotations: Transaction.addToHistory.of(false),
        });
      } finally {
        applyingSharedDraftRef.current = false;
      }
      return;
    }
    if (change === 'content') {
      const shared = sharedDraftRef.current;
      if (shared) shared.showingMigratedHistory = false;
      const draft = isTouchComposer
        ? codexDraft.hoistDraftForTouch(
            session.content,
            persistFileReferencesRef.current,
          )
        : session.content;
      applyingSharedDraftRef.current = true;
      try {
        historyBrowseActiveRef.current = false;
        searchModeRef.current = false;
        setSearchMode(false);
        suppressSuggestionRef.current = !!draft.suppressSessionSuggestion;
        searchDraftRef.current = draft.text;
        composerTagsRef.current = draft.tags;
        setComposerTagsState(draft.tags);
        quoteState.replaceReplyQuotes(draft.replyQuotes ?? []);
        restoredInputAnnotationsRef.current = draft.inputAnnotations;
        rememberPreviewTexts(
          previewTextsRef.current,
          draft.inputAnnotations,
          draft,
        );
        const view = viewRef.current;
        if (view) {
          const textChanged =
            moveCursorToEnd || view.state.doc.toString() !== draft.text;
          skipNextRestoredAnnotationMappingRef.current = textChanged;
          view.dispatch({
            ...(textChanged
              ? {
                  changes: {
                    from: 0,
                    to: view.state.doc.length,
                    insert: draft.text,
                  },
                  selection: {
                    anchor: moveCursorToEnd
                      ? draft.text.length
                      : Math.min(
                          view.state.selection.main.anchor,
                          draft.text.length,
                        ),
                    head: moveCursorToEnd
                      ? draft.text.length
                      : Math.min(
                          view.state.selection.main.head,
                          draft.text.length,
                        ),
                  },
                }
              : {}),
            effects: [
              clearInlineTagsEffect.of(),
              ...draft.inlineTags.map(({ start, end, tag }) =>
                addInlineTagEffect.of({
                  from: start,
                  to: end,
                  tag: resolveComposerTagIcon(tag),
                }),
              ),
            ],
            annotations: moveCursorToEnd
              ? undefined
              : Transaction.addToHistory.of(false),
          });
        } else if (isTouchComposer && mobileTextRef.current !== draft.text) {
          setMobileText(draft.text);
          mobileSelectionRef.current = [draft.text.length, draft.text.length];
          pendingMobileCaretRef.current = null;
          setSlashMenu(null);
          restoredInputAnnotationsRef.current = draft.inputAnnotations;
          rememberPreviewTexts(previewTextsRef.current, draft.inputAnnotations);
        }
      } finally {
        applyingSharedDraftRef.current = false;
      }
    } else if (attachmentsEnabledRef.current) {
      // The old draft can clear after its images moved to a new session.
      if (change === 'clear') resetImageIngestion(true, true);
      const attachments = session.attachments;
      pastedImagesRef.current = attachments.images;
      pastedFilesRef.current = attachments.files;
      setPastedImages(attachments.images);
      setPastedFiles(attachments.files);
      setPendingImageBatchCount(session.pendingBatches);
      activeDraftAttachmentRestoreRef.current = session.restoring
        ? session
        : null;
      setDraftAttachmentsRestoring(session.restoring);
    }
  };

  const hasComposerAttachments =
    composerTags.length > 0 ||
    pastedImages.length > 0 ||
    pastedFiles.length > 0;
  const hasAnyComposerAttachments =
    hasComposerAttachments || quoteState.replyQuotes.length > 0;
  useEffect(() => {
    const view = viewRef.current;
    const text = view ? view.state.doc.toString() : mobileText;
    updateHasContent(text.trim().length > 0 || hasAnyComposerAttachments);
  }, [hasAnyComposerAttachments, mobileText, updateHasContent]);

  const remoteHistoryEnabled =
    inputHistoryTarget !== undefined &&
    ((defaultPrimaryScopeRef.current &&
      inputHistoryTarget.workspaceId === undefined) ||
      promptHistoryStorageKey ===
        getPromptHistoryStorageKey(inputHistoryTarget.workspaceCwd));
  const remoteHistoryEnabledRef = useRef(remoteHistoryEnabled);
  remoteHistoryEnabledRef.current = remoteHistoryEnabled;
  const shellRemoteHistoryEnabled =
    shellModeEnabled &&
    inputHistoryTarget !== undefined &&
    ((defaultPrimaryScopeRef.current &&
      inputHistoryTarget.workspaceId === undefined) ||
      shellHistoryStorageKey ===
        getShellHistoryStorageKey(inputHistoryTarget.workspaceCwd));
  const shellRemoteHistoryEnabledRef = useRef(shellRemoteHistoryEnabled);
  shellRemoteHistoryEnabledRef.current = shellRemoteHistoryEnabled;
  const promptHistory = useInputHistory(
    promptHistoryStorageKey,
    promptHistoryFallbackStorageKey,
    remoteHistoryEnabled,
  );
  const shellHistory = useInputHistory(
    shellModeEnabled ? shellHistoryStorageKey : promptHistoryStorageKey,
    shellModeEnabled
      ? shellHistoryFallbackStorageKey
      : promptHistoryFallbackStorageKey,
    shellRemoteHistoryEnabled,
  );

  const { endNavigation } = promptHistory;
  const historyActionsRef = useRef(promptHistory);
  historyActionsRef.current = promptHistory;
  const shellHistoryActionsRef = useRef(shellHistory);
  shellHistoryActionsRef.current = shellHistory;
  const getSearchMatches = useCallback(
    (query: string): RankedInputHistoryMatch[] => {
      const isShellMode = shellModeRef.current;
      const history = isShellMode
        ? shellHistoryActionsRef.current
        : historyActionsRef.current;
      // Hide only unpinned bare slash commands on desktop (its slash menu
      // re-offers them); parameterized commands like `/review --effort high`
      // and pinned commands remain searchable.
      return history.getRankedMatches(query, {
        hideBareSlash: !isShellMode && !isTouchComposer,
      });
    },
    [isTouchComposer],
  );
  const getSearchMatchesRef = useRef(getSearchMatches);
  getSearchMatchesRef.current = getSearchMatches;
  const supportsRemoteHistoryMetadata = Boolean(
    inputHistoryTarget &&
      workspace?.capabilities?.features?.includes(
        'workspace_input_history_metadata',
      ),
  );

  const workspaceRef = useRef(workspace);
  workspaceRef.current = workspace;
  const inputHistoryTargetRef = useRef(inputHistoryTarget);
  inputHistoryTargetRef.current = inputHistoryTarget;

  const refreshSearchMatchesIfOpen = useCallback(
    (kind: DaemonInputHistoryKind) => {
      if (!searchModeRef.current || (kind === 'shell') !== shellModeRef.current)
        return;
      const nextMatches = getSearchMatchesRef.current(searchQueryRef.current);
      setSearchItems(nextMatches);
      setSearchActiveIndex((index) =>
        nextMatches.length === 0 ? 0 : Math.min(index, nextMatches.length - 1),
      );
    },
    [],
  );

  const {
    quickItems: shellHistoryQuickItems,
    handleHistoryChanged: handleInputHistoryChanged,
  } = useShellHistoryQuickItems({
    history: shellHistory,
    historyKey: shellModeEnabled ? shellHistoryStorageKey : undefined,
    shellModeEnabled,
    shellMode,
    hasContent,
    onHistoryChanged: refreshSearchMatchesIfOpen,
  });

  const { syncRemoteHistoryRef, toggleHistoryPin, deleteHistoryEntry } =
    useRemoteInputHistory({
      target: inputHistoryTarget,
      supportsMetadata: supportsRemoteHistoryMetadata,
      actions: workspace?.actions,
      defaultPrimaryScopeRef,
      storageScopeRef,
      shellMode,
      shellModeRef,
      sessionId,
      promptHistoryRef: historyActionsRef,
      shellHistoryRef: shellHistoryActionsRef,
      onHistoryChanged: handleInputHistoryChanged,
    });

  const keyboardLayoutRef = useRef<ReadonlyMap<string, string> | null>(null);
  useEffect(() => {
    let generation = 0;
    const keyboard =
      typeof navigator === 'undefined'
        ? undefined
        : (
            navigator as Navigator & {
              keyboard?: {
                getLayoutMap?: () => Promise<ReadonlyMap<string, string>>;
                addEventListener?: (
                  type: 'layoutchange',
                  listener: () => void,
                ) => void;
                removeEventListener?: (
                  type: 'layoutchange',
                  listener: () => void,
                ) => void;
              };
            }
          ).keyboard;
    if (!keyboard?.getLayoutMap) return;
    const refresh = () => {
      const request = ++generation;
      keyboardLayoutRef.current = null;
      void keyboard.getLayoutMap?.().then(
        (map) => {
          if (generation === request) keyboardLayoutRef.current = map;
        },
        () => {},
      );
    };
    keyboard.addEventListener?.('layoutchange', refresh);
    refresh();
    return () => {
      generation++;
      keyboard.removeEventListener?.('layoutchange', refresh);
    };
  }, []);

  const openHistorySearch = useCallback(() => {
    if (disabledRef.current) return;
    const view = viewRef.current;
    if (!view && !isTouchComposer) return;
    saveCurrentDraftRef.current();
    closeSlashMenu();
    closeAtMenu();
    const query = view ? view.state.doc.toString() : mobileTextRef.current;
    searchDraftRef.current = query;
    searchModeRef.current = true;
    searchQueryRef.current = '';
    setSearchMode(true);
    setSearchQuery('');
    setSearchItems(getSearchMatches(''));
    setSearchActiveIndex(0);
    void syncRemoteHistoryRef.current(
      shellModeRef.current ? 'shell' : 'prompt',
    );
  }, [
    closeAtMenu,
    closeSlashMenu,
    getSearchMatches,
    isTouchComposer,
    syncRemoteHistoryRef,
  ]);
  const openHistorySearchRef = useRef(openHistorySearch);
  openHistorySearchRef.current = openHistorySearch;

  useEffect(() => {
    if (searchMode) searchInputRef.current?.focus();
  }, [searchMode]);

  const handleMobileChange = useCallback(
    (event: React.ChangeEvent<HTMLTextAreaElement>) => {
      // Mirror the CodeMirror updateListener: a genuine edit ends history
      // browsing so the draft starts persisting again. Programmatic restores
      // go through setMobileText, never this handler.
      historyBrowseActiveRef.current = false;
      dismissedMobileSlashVersionRef.current = null;
      pendingMobileCaretRef.current = null;
      const target = event.target;
      const nextValue = target.value;
      const inputType = (event.nativeEvent as InputEvent)?.inputType;
      if (shellInput.handleMobileChange(target, nextValue, inputType)) return;
      setMobileText(nextValue);
      if (target === expandedTextareaRef.current) {
        setSlashMenu(null);
        return;
      }
      const start = target.selectionStart ?? nextValue.length;
      const end = target.selectionEnd ?? start;
      mobileSelectionRef.current = [start, end];
      if (refreshAtMenuForTextarea(nextValue, start, end)) {
        setSlashMenu(null);
      } else {
        refreshSlashMenuForMobile(nextValue, start, end);
      }
    },
    [
      refreshAtMenuForTextarea,
      refreshSlashMenuForMobile,
      setMobileText,
      setSlashMenu,
      shellInput,
    ],
  );

  const handleMobileSelect = useCallback(
    (event: React.SyntheticEvent<HTMLTextAreaElement>) => {
      const target = event.currentTarget;
      if (target === expandedTextareaRef.current) return;
      const start = target.selectionStart ?? target.value.length;
      const end = target.selectionEnd ?? start;
      const [prevStart, prevEnd] = mobileSelectionRef.current;
      mobileSelectionRef.current = [start, end];
      if (start === prevStart && end === prevEnd) return;
      if (refreshAtMenuForTextarea(target.value, start, end)) {
        setSlashMenu(null);
      } else {
        refreshSlashMenuForMobile(target.value, start, end);
      }
    },
    [refreshAtMenuForTextarea, refreshSlashMenuForMobile, setSlashMenu],
  );

  const handleMobileKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (shellInput.handleMobileKeyDown(event)) return;
      if (event.currentTarget === expandedTextareaRef.current) return;
      if (event.defaultPrevented) return;
      if (
        composingRef.current ||
        event.nativeEvent.isComposing ||
        event.keyCode === 229
      ) {
        return;
      }
      if (
        (event.key === 'Escape' && closeAtMenuIfOpen()) ||
        (event.key === 'ArrowUp' && moveAtSelection('up')) ||
        (event.key === 'ArrowDown' && moveAtSelection('down')) ||
        ((event.key === 'Tab' || event.key === 'Enter') &&
          !event.shiftKey &&
          !event.metaKey &&
          !event.ctrlKey &&
          !event.altKey &&
          acceptAtSelection())
      ) {
        event.preventDefault();
        return;
      }
      const current = slashMenuRef.current;
      if (event.key === 'Escape') {
        if (current) closeSlashMenu();
        else if (!dismissFollowup.current()) return;
        event.preventDefault();
        return;
      }
      if (!current) return;
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        moveSlashCompletionSelection('up');
        return;
      }
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        moveSlashCompletionSelection('down');
        return;
      }
      if (event.key === 'Tab') {
        if (acceptSlashCompletion()) {
          event.preventDefault();
        }
        return;
      }
      if (
        event.key === 'Enter' &&
        !event.shiftKey &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey
      ) {
        if (acceptSlashCompletion(undefined, true)) {
          event.preventDefault();
        } else if (current.items.length === 0) {
          event.preventDefault();
        }
      }
    },
    [
      acceptAtSelection,
      acceptSlashCompletion,
      closeAtMenuIfOpen,
      closeSlashMenu,
      moveAtSelection,
      moveSlashCompletionSelection,
      shellInput,
    ],
  );

  // Counts focus arrivals on the rendered editor. A submit compares it with
  // its commit-time value so a composer the user re-focused after sending
  // keeps its keyboard. Disabling the input during session creation drops
  // focus natively without a focus event, so it does not disturb the count.
  const editorFocusCountRef = useRef(0);
  const handleMobileFocus = useCallback(() => {
    editorFocusCountRef.current += 1;
  }, []);

  const handleMobileBlur = useCallback(
    (
      _event?: React.FocusEvent<HTMLTextAreaElement>,
      options?: { keepSlashMenu?: boolean },
    ) => {
      saveCurrentDraftRef.current();
      if (!options?.keepSlashMenu) {
        closeSlashMenu();
      }
    },
    [closeSlashMenu],
  );

  useLayoutEffect(() => {
    if (!isTouchComposer) return;
    const caret = pendingMobileCaretRef.current;
    if (caret === null) return;
    pendingMobileCaretRef.current = null;
    const el = mobileTextareaRef.current;
    if (!el || el.value !== mobileText) return;
    el.setSelectionRange(caret, caret);
  }, [isTouchComposer, mobileText]);

  const mobileTextareaResizeObserverRef = useRef<{
    el: HTMLTextAreaElement;
    observer: ResizeObserver;
  } | null>(null);
  useEffect(() => {
    return () => {
      mobileTextareaResizeObserverRef.current?.observer.disconnect();
      mobileTextareaResizeObserverRef.current = null;
    };
  }, []);

  // Grow to the content's height and let CSS max-height apply the cap,
  // including percentage bounds and host overrides. Parsing a CSS percentage
  // as pixels would incorrectly constrain the textarea.
  useEffect(() => {
    if (!isTouchComposer) return;
    const el = mobileTextareaRef.current;
    if (!el) return;
    if (
      typeof CSS !== 'undefined' &&
      CSS.supports?.('field-sizing', 'content')
    ) {
      el.style.height = '';
      return;
    }
    const syncHeight = () => {
      if (el.clientWidth === 0 && el.scrollHeight === 0) return;
      el.style.height = 'auto';
      if (el.scrollHeight > 0) {
        el.style.height = `${el.scrollHeight}px`;
      }
    };
    syncHeight();
    if (
      typeof ResizeObserver === 'undefined' ||
      mobileTextareaResizeObserverRef.current?.el === el
    ) {
      return;
    }
    mobileTextareaResizeObserverRef.current?.observer.disconnect();
    let lastWidth = el.clientWidth;
    const observer = new ResizeObserver(() => {
      const width = el.clientWidth;
      if (width <= 0) {
        lastWidth = 0;
        return;
      }
      if (width === lastWidth) return;
      lastWidth = width;
      syncHeight();
    });
    observer.observe(el);
    mobileTextareaResizeObserverRef.current = { el, observer };
  }, [isTouchComposer, mobileText]);

  const pendingTouchBlurRef = useRef(false);
  const [touchBlurSeq, setTouchBlurSeq] = useState(0);

  // Defer touch blur until after React commits the cleared value to the DOM so
  // WebKit/iOS IMEs cannot resurrect the just-submitted text on blur.
  const scheduleTouchKeyboardDismiss = useCallback(() => {
    if (!isCoarsePointerDevice()) return;
    pendingTouchBlurRef.current = true;
    setTouchBlurSeq((seq) => seq + 1);
  }, []);

  useLayoutEffect(() => {
    if (!pendingTouchBlurRef.current) return;
    pendingTouchBlurRef.current = false;
    const view = viewRef.current;
    const editors = view
      ? [view.contentDOM]
      : [expandedTextareaRef.current, mobileTextareaRef.current];
    for (const editor of editors) {
      if (!editor) continue;
      const active = getShadowAwareActiveElement(editor);
      if (active instanceof HTMLElement && editor.contains(active)) {
        active.blur();
        return;
      }
    }
  }, [touchBlurSeq]);

  // Lives in the render scope (not the editor-creation effect) so the mobile
  // textarea backend, which never instantiates an EditorView, can reuse the
  // exact same submit pipeline with `view === null`.
  const submitComposerText = (
    view: EditorView | null,
    textOverride?: string,
    tagsOverride?: readonly WebShellComposerTag[],
    options?: { forceSlash?: boolean; preserveDraft?: boolean },
  ) => {
    const { forceSlash = false, preserveDraft = false } = options ?? {};
    // A programmatic submit landing inside the finalization window is
    // dropped like any other reentrant submit; otherwise the flush
    // continuation would submit a second time after it.
    if (submitPreparingRef.current) {
      return true;
    }
    if (submitGuardsBlock()) {
      return true;
    }
    if (textOverride === undefined && !historyBrowseActiveRef.current) {
      restoreDeferredDraftReferences();
    }
    const inlineTags =
      tagsOverride === undefined && view
        ? getInlineComposerTagPlacements(view)
        : [];
    const editorText = view ? view.state.doc.toString() : mobileTextRef.current;
    const sourceText = textOverride ?? editorText;
    const leadingTrimLength = sourceText.length - sourceText.trimStart().length;
    const rawText = sourceText.trim();
    const normalizedInlineTags =
      textOverride === undefined
        ? inlineTags
            .map((placement) => ({
              ...placement,
              start: placement.start - leadingTrimLength,
              end: placement.end - leadingTrimLength,
            }))
            .filter((placement) => placement.end > 0)
            .map((placement) => ({
              ...placement,
              start: Math.max(0, placement.start),
            }))
        : [];
    const tags = forceSlash ? [] : (tagsOverride ?? composerTagsRef.current);
    const restored =
      textOverride === undefined ? restoredInputAnnotationsRef.current : [];
    const isShellMode = !forceSlash && shellModeRef.current;
    const command =
      shellModeRef.current || shellModeInput.isCommandPrefix(rawText);
    const hasSnapshot = hasTableSnapshot(tags, restored, rawText);
    if (command && hasSnapshot) {
      emitImageIngestionNotice('warning', selectionMessages[language].blocked);
      return true;
    }
    const assetAtSubmit = assetRef.current;
    const asset =
      textOverride === undefined &&
      tagsOverride === undefined &&
      !forceSlash &&
      !command &&
      !historyBrowseActiveRef.current
        ? assetAtSubmit
        : undefined;
    const images = forceSlash ? [] : pastedImagesRef.current;
    const files = forceSlash ? [] : pastedFilesRef.current;
    if (
      !attachmentsEnabledRef.current &&
      (images.length > 0 || files.length > 0)
    ) {
      emitImageIngestionNotice('warning', t('composerAdd.file.attachDisabled'));
      resetImageIngestion();
      forgetDraftAttachments(draftIdentityRef.current.storageKey);
      return true;
    }
    if (
      !rawText &&
      !asset &&
      tags.length === 0 &&
      inlineTags.length === 0 &&
      !quoteState.hasActiveQuotes(
        isShellMode || forceSlash,
        textOverride === undefined,
      ) &&
      images.length === 0 &&
      files.length === 0
    ) {
      return true;
    }
    const text = breakQuoteFenceFollowup(
      tagsOverride === undefined
        ? replaceInlineTagPlacements(rawText, normalizedInlineTags)
        : rawText,
    );
    const handledSlashCommandNames = new Set([
      ...commandsRef.current.map((command) => command.name.toLowerCase()),
      ...(reservedSlashCommandNamesRef.current ?? []).map((name) =>
        name.toLowerCase(),
      ),
    ]);
    const { resolved: slashCommandResolved, handled: slashCommandHandled } =
      resolveSlashCommandForSubmission({
        basePromptText: buildComposerPrompt(text, tags),
        isShellMode,
        forceSlash,
        hasActiveQuotes: quoteState.hasActiveQuotes(
          isShellMode,
          textOverride === undefined,
        ),
        knownNames: handledSlashCommandNames,
        resolve: resolveSlashCommandRef.current,
      });
    const restoredAnnotations = shiftAnnotations(restored, leadingTrimLength);
    const submitted = quoteState.buildSubmission(
      text,
      asset ? [asset, ...tags] : tags,
      normalizedInlineTags,
      isShellMode,
      forceSlash,
      handledSlashCommandNames,
      slashCommandHandled,
      shellModeEnabledRef.current,
      textOverride === undefined,
      restoredAnnotations,
      buildComposerPrompt,
    );
    if (submitted.exceeded) return true;
    const {
      promptText,
      inputAnnotations,
      draftInputAnnotations,
      draftReplyQuotes,
      quotesExpanded,
    } = submitted;

    // A `!` prompt runs as a shell command. Whatever put a quote into it (a
    // host's addTags, a typed leading `!`, a recalled prompt that holds the
    // fence as plain text), the fence must not reach the shell; the draft
    // stays as is for the user to edit.
    if (
      promptText.startsWith('!') &&
      (promptText.includes(QUOTE_FENCE_OPEN) ||
        tags.some(isQuoteComposerTag) ||
        normalizedInlineTags.some(({ tag }) => isQuoteComposerTag(tag)))
    ) {
      emitImageIngestionNotice('warning', t('composer.quote.blocksShellMode'));
      return true;
    }
    const localHistoryOnly = Boolean(asset) || hasSnapshot;
    const historyText = localHistoryOnly
      ? quoteState.encodeHistory(
          withoutRestoredSnapshots(
            text,
            restoredAnnotations,
            getKnownPreviewTexts(),
          ),
          quotesExpanded,
        )
      : promptText;
    const continuationReferenceId = continuationDraft?.reference.id;
    const continuationCommand =
      continuationReferenceId &&
      (isShellMode ||
        text.startsWith('/') ||
        shellModeInput.startsWithShellBang(text)) &&
      tags.some(({ id }) => id === continuationReferenceId)
        ? {
            text: isShellMode ? `!${text}` : text,
            referenceId: continuationReferenceId,
          }
        : undefined;
    const submissionIdentity = {
      ...composerIdentityRef.current,
      inputHistoryTargetKey: inputHistoryTargetRef.current?.targetKey,
      inputHistoryWorkspaceCwd: inputHistoryTargetRef.current?.workspaceCwd,
    };
    const draftTextAtSubmit = editorText;
    const editorFocusCountAtSubmit = editorFocusCountRef.current;
    const submittedMigratedHistory =
      historyBrowseActiveRef.current &&
      sharedDraftRef.current?.showingMigratedHistory;
    const editorDocAtSubmit = view?.state.doc;
    const mobileTextVersionAtSubmit = mobileTextVersionRef.current;
    const composerTagsAtSubmit = composerTagsRef.current;
    const replyQuotesRevisionAtSubmit =
      quoteState.replyQuotesRevisionRef.current;
    const pastedImagesAtSubmit = pastedImagesRef.current;
    const pastedFilesAtSubmit = pastedFilesRef.current;
    const restoredInputAnnotationsAtSubmit =
      restoredInputAnnotationsRef.current;
    const shellModeAtSubmit = shellModeRef.current;
    const isComposerUnchanged = () =>
      viewRef.current === view &&
      (view
        ? view.state.doc === editorDocAtSubmit
        : mobileTextVersionRef.current === mobileTextVersionAtSubmit) &&
      sameComposerTags(composerTagsRef.current, composerTagsAtSubmit) &&
      quoteState.replyQuotesRevisionRef.current ===
        replyQuotesRevisionAtSubmit &&
      // Removing submitted attachments must not leave their siblings staged.
      // Any newly added object still identifies a different draft.
      pastedImagesRef.current.every((image) =>
        pastedImagesAtSubmit.includes(image),
      ) &&
      pastedFilesRef.current.every((file) =>
        pastedFilesAtSubmit.includes(file),
      ) &&
      sameInputAnnotations(
        restoredInputAnnotationsRef.current,
        restoredInputAnnotationsAtSubmit,
      ) &&
      shellModeRef.current === shellModeAtSubmit &&
      (sharedDraftRef.current?.session.pendingBatches ??
        imageIngestionLaneRef.current.pendingBatches) === 0;
    let committed = false;
    const isCommittedDraftCleared = () =>
      committed &&
      viewRef.current === view &&
      (view ? view.state.doc.length === 0 : mobileTextRef.current === '') &&
      composerTagsRef.current.length === 0 &&
      (shellModeAtSubmit ||
        !quotesExpanded ||
        quoteState.replyQuotesRef.current.length === 0) &&
      pastedImagesRef.current.length === 0 &&
      pastedFilesRef.current.length === 0 &&
      restoredInputAnnotationsRef.current.length === 0 &&
      shellModeRef.current === shellModeAtSubmit &&
      (sharedDraftRef.current?.session.pendingBatches ??
        imageIngestionLaneRef.current.pendingBatches) === 0;
    const isCurrentDraft = (options?: { allowSessionAssignment?: boolean }) => {
      const draftMatches =
        (isComposerUnchanged() &&
          pastedImagesRef.current === pastedImagesAtSubmit &&
          pastedFilesRef.current === pastedFilesAtSubmit) ||
        isCommittedDraftCleared();
      const sessionMatches =
        composerIdentityRef.current.sessionId ===
          submissionIdentity.sessionId ||
        (options?.allowSessionAssignment === true &&
          submissionIdentity.sessionId === undefined &&
          draftAssignment.assignedSessionId !== undefined &&
          composerIdentityRef.current.sessionId ===
            draftAssignment.assignedSessionId);
      const promptHistoryMatches =
        composerIdentityRef.current.promptHistoryStorageKey ===
          submissionIdentity.promptHistoryStorageKey ||
        (options?.allowSessionAssignment === true &&
          committed &&
          submissionIdentity.sessionId === undefined &&
          draftAssignment.assignedSessionId !== undefined &&
          composerIdentityRef.current.sessionId ===
            draftAssignment.assignedSessionId);
      return draftMatches && sessionMatches && promptHistoryMatches;
    };
    const draftAssignment: ComposerDraftAssignment = {
      storageKey: submissionIdentity.draftStorageKey,
      editsAtSubmit: submissionIdentity.draftStorageKey
        ? composerDraftEdits.get(submissionIdentity.draftStorageKey)
        : undefined,
      canMigrate: isComposerUnchanged,
    };
    const retainDraftDuringSessionCreation = async (
      operation: (
        onSessionAllocated: (sessionId: string) => void,
      ) => Promise<unknown>,
    ) => {
      const onSessionAllocated = (sessionId: string) => {
        if (draftSessionAssignmentRef.current === draftAssignment)
          draftAssignment.assignedSessionId = sessionId;
      };
      if (submissionIdentity.sessionId !== undefined)
        return operation(onSessionAllocated);
      draftSessionAssignmentRef.current = draftAssignment;
      try {
        await operation(onSessionAllocated);
      } finally {
        if (draftSessionAssignmentRef.current === draftAssignment)
          draftSessionAssignmentRef.current = undefined;
      }
    };
    const commitAccepted = () => {
      if (committed) return;
      committed = true;
      const recordSlashHistory = () => {
        if (isShellMode || !SLASH_COMMAND_PATTERN.test(text.trimStart()))
          return;
        const target = inputHistoryTargetRef.current;
        if (
          !target ||
          target.targetKey !== submissionIdentity.inputHistoryTargetKey ||
          target.workspaceCwd !== submissionIdentity.inputHistoryWorkspaceCwd
        )
          return;
        const recordInputHistory =
          workspaceRef.current?.actions?.recordInputHistory;
        if (typeof recordInputHistory !== 'function') return;
        void recordInputHistory({
          kind: 'prompt',
          entry: text,
          workspaceId: target.workspaceId,
        }).catch(() => {});
      };
      const currentIdentity = composerIdentityRef.current;
      const sourceChanged =
        !composerMountedRef.current ||
        viewRef.current !== view ||
        currentIdentity.draftStorageKey !== draftAssignment.storageKey ||
        currentIdentity.promptHistoryStorageKey !==
          submissionIdentity.promptHistoryStorageKey;
      if (isShellMode) {
        if (text) shellHistoryActionsRef.current.push(text);
      } else if (historyText) {
        if (
          currentIdentity.promptHistoryStorageKey ===
          submissionIdentity.promptHistoryStorageKey
        ) {
          historyActionsRef.current.push(historyText, {
            keepLocalOnRemoteMiss: localHistoryOnly,
          });
        } else {
          pushInputHistoryEntry(
            submissionIdentity.promptHistoryStorageKey,
            historyText,
            submissionIdentity.promptHistoryFallbackStorageKey,
          );
        }
      }
      if (sourceChanged) {
        const key = draftAssignment.storageKey;
        if (
          !preserveDraft &&
          !submittedMigratedHistory &&
          key &&
          (loadComposerDraft(key) ?? '') === draftTextAtSubmit &&
          composerDraftEdits.get(key) === draftAssignment.editsAtSubmit
        ) {
          for (const image of pastedImagesAtSubmit) discardPastedImage(image);
          clearComposerDraftIfMatches(key, draftTextAtSubmit, {
            clearQuotes: !isShellMode && quotesExpanded,
          });
          forgetDraftAttachments(key);
        }
        const composerText =
          viewRef.current?.state.doc.toString() ?? mobileTextRef.current;
        if (
          !preserveDraft &&
          composerMountedRef.current &&
          submissionIdentity.sessionId === undefined &&
          editorFocusCountRef.current === editorFocusCountAtSubmit &&
          (composerText === '' || composerText === draftTextAtSubmit)
        ) {
          // An accepted first prompt leaves the welcome composer focused on
          // the session it created, so it dismisses like an in-session send.
          // A composer the user re-focused since submitting — including one
          // they switched to another session to type in — or that already
          // holds a newer draft keeps its keyboard.
          scheduleTouchKeyboardDismiss();
        }
        recordSlashHistory();
        return;
      }
      if (isShellMode) {
        shellHistoryActionsRef.current.reset();
      } else {
        historyActionsRef.current.reset();
        recordSlashHistory();
      }
      if (preserveDraft) return;
      if (assetRef.current && assetRef.current !== assetAtSubmit) return;
      clearParkedHistoryQuotes(historyParkedQuotesRef);
      historyDraftComposerTagsRef.current[isShellMode ? 'shell' : 'prompt'] =
        null;
      if (!isComposerUnchanged()) return;
      clearAsset();
      const shared = sharedDraftRef.current;
      if (historyBrowseActiveRef.current && shared?.showingMigratedHistory) {
        // Sending the recalled entry finishes browsing. Resume the parked
        // draft so later editor saves and session switches also preserve it.
        setSlashMenu(null);
        applySharedDraftRef.current(shared.session, 'content', true);
        scheduleTouchKeyboardDismiss();
        return;
      }
      historyBrowseActiveRef.current = false;
      if (isShellMode && oneShotShellModeRef.current) setShellMode(false);

      saveComposerDraft(submissionIdentity.draftStorageKey, '');
      if (draftAssignment.assignedSessionId)
        saveComposerDraft(currentIdentity.draftStorageKey, '');
      for (const image of pastedImagesAtSubmit) discardPastedImage(image);
      forgetDraftAttachments(submissionIdentity.draftStorageKey);
      if (draftAssignment.assignedSessionId)
        forgetDraftAttachments(currentIdentity.draftStorageKey);
      setSlashMenu(null);
      composerTagsRef.current = [];
      setComposerTags([]);
      qRef.current.clearReplyQuotes(
        submissionIdentity.draftStorageKey,
        draftAssignment.assignedSessionId
          ? currentIdentity.draftStorageKey
          : undefined,
        isShellMode || !quotesExpanded,
      );
      pastedImagesRef.current = [];
      pastedFilesRef.current = [];
      restoredInputAnnotationsRef.current = [];
      setPastedImages([]);
      setPastedFiles([]);
      if (view) {
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: '' },
          effects: clearInlineTagsEffect.of(),
        });
      } else {
        setMobileText('');
        mobileSelectionRef.current = [0, 0];
        pendingMobileCaretRef.current = null;
        closeAtMenu();
      }
      // A composer the user re-focused while admission was pending is being
      // typed into again; dismissing it would close the keyboard under them.
      if (editorFocusCountRef.current === editorFocusCountAtSubmit) {
        scheduleTouchKeyboardDismiss();
      }
    };
    const codexTags = codexDraft.composerSubmissionCodexTags(
      tags,
      normalizedInlineTags,
    );
    const accepted = onSubmitRef.current(
      promptText,
      images.length > 0 ? [...images] : undefined,
      files.length > 0 ? [...files] : undefined,
      commitAccepted,
      {
        ...(inputAnnotations.length > 0 ? { inputAnnotations } : {}),
        ...(asset ? { assetReference: true } : {}),
        ...(isShellMode ? { shellMode: true } : {}),
        ...(continuationCommand ? { continuationCommand } : {}),
        ...(tags.length > 0 ? { draftTags: tags } : {}),
        ...(codexTags ? { codexTags } : {}),
        ...(draftReplyQuotes.length > 0 ? { draftReplyQuotes } : {}),
        ...(draftInputAnnotations?.length ? { draftInputAnnotations } : {}),
        ...(slashCommandResolved
          ? { slashCommandResolved, slashCommandHandled }
          : {}),
        draftText: text,
        isCurrentDraft,
        retainDraftDuringSessionCreation,
      },
    );
    if (accepted === false) return true;
    commitAccepted();
    return true;
  };
  submitTextRef.current = submitComposerText;

  const followupBlockedRef = useRef(false);
  followupBlockedRef.current = !!(
    disabled ||
    dialogOpen ||
    searchMode ||
    atMenu.state
  );
  const acceptFollowupIntoEditor = useCallback(
    (view: EditorView, method: 'tab' | 'right') => {
      const followup = followupStateRef.current;
      const { doc } = view.state;
      if (
        !followup?.isVisible ||
        followupBlockedRef.current ||
        slashMenuRef.current ||
        view.compositionStarted ||
        completionStatus(view.state) !== null ||
        !followupCursorAtEnd(view.state)
      )
        return false;
      const completion = getFollowupCompletion(
        doc.toString(),
        followup.suggestion,
      );
      const ghost = visibleFollowupGhost(view);
      if (!completion || ghost !== completion.slice(doc.length)) return false;
      view.dispatch({
        changes: { from: doc.length, insert: completion.slice(doc.length) },
        selection: { anchor: completion.length },
        scrollIntoView: true,
      });
      view.focus();
      onAcceptFollowupRef.current?.(method, { skipOnAccept: true });
      return true;
    },
    [],
  );

  // ---- Create CodeMirror EditorView ----
  useEffect(() => {
    if (!containerRef.current) return;

    const tooltipParent = portalRoot ?? document.body;
    ensureTooltipStyles(tooltipParent);
    const tooltipPortal = document.createElement('div');
    tooltipPortalRef.current = tooltipPortal;
    tooltipPortal.setAttribute('data-web-shell-tooltip-portal', '');
    tooltipPortal.style.position = 'fixed';
    tooltipPortal.style.inset = '0';
    tooltipPortal.style.zIndex = 'var(--web-shell-tooltip-z-index)';
    tooltipPortal.style.pointerEvents = 'none';
    const THEME_RE = /\b\S*theme(?:Dark|Light)\S*/gi;
    const syncTheme = () => {
      let el: Element | null = containerRef.current;
      let themeClass: string | null = null;
      if (containerRef.current) {
        const computedStyle = getComputedStyle(containerRef.current);
        for (let i = 0; i < computedStyle.length; i += 1) {
          const name = computedStyle[i];
          if (name.startsWith('--')) {
            tooltipPortal.style.setProperty(
              name,
              computedStyle.getPropertyValue(name),
            );
          }
        }
        if (
          !computedStyle.getPropertyValue('--web-shell-tooltip-z-index').trim()
        ) {
          tooltipPortal.style.setProperty(
            '--web-shell-tooltip-z-index',
            '1000',
          );
        }
      }
      while (el) {
        const match = el.className?.match?.(THEME_RE);
        if (match) {
          themeClass = match[0];
          break;
        }
        el = el.parentElement;
      }
      if (themeClass) {
        tooltipPortal.className = themeClass;
      }
    };
    syncTheme();
    tooltipParent.appendChild(tooltipPortal);

    const observer = new MutationObserver(syncTheme);
    let el: Element | null = containerRef.current;
    while (el) {
      observer.observe(el, {
        attributes: true,
        attributeFilter: ['class', 'style'],
      });
      if (el.className?.match?.(THEME_RE)) break;
      el = el.parentElement;
    }

    const insertNewline = (view: EditorView) => {
      view.dispatch(view.state.replaceSelection('\n'));
      return true;
    };

    let imeKey = false;
    let attachmentKeyRepeat = false;
    const removeLastAttachment = (view: EditorView): boolean => {
      if (view.state.doc.length > 0) return false;
      if (imageIngestionLaneRef.current.pendingBatches > 0) return true;
      if (pastedFilesRef.current.length > 0) {
        const next = pastedFilesRef.current.slice(0, -1);
        pastedFilesRef.current = next;
        setPastedFiles(next);
        syncDraftAttachments(draftIdentityRef.current.storageKey);
        return true;
      }
      if (pastedImagesRef.current.length > 0) {
        discardPastedImage(pastedImagesRef.current.at(-1)!);
        const next = pastedImagesRef.current.slice(0, -1);
        pastedImagesRef.current = next;
        setPastedImages(next);
        syncDraftAttachments(draftIdentityRef.current.storageKey);
        return true;
      }
      return false;
    };

    const submitKeymap = keymap.of([
      {
        key: 'Backspace',
        run: (view) => {
          if (attachmentKeyRepeat) return false;
          const selection = view.state.selection.main;
          if (!selection.empty || selection.from !== 0) return false;
          let hasInlineTagAtStart = false;
          view.state.field(inlineComposerTagField).between(0, 1, (from) => {
            if (from === 0) hasInlineTagAtStart = true;
          });
          if (hasInlineTagAtStart) return false;
          let removableIndex = -1;
          for (let i = composerTagsRef.current.length - 1; i >= 0; i -= 1) {
            if (composerTagsRef.current[i]?.removable !== false) {
              removableIndex = i;
              break;
            }
          }
          if (removableIndex < 0)
            return (
              removeLastAttachment(view) ||
              shellInput.handleEditorBackspace(view)
            );
          setComposerTags((current) =>
            current.filter((_, index) => index !== removableIndex),
          );
          return true;
        },
      },
      {
        key: 'Delete',
        run: (view) => {
          if (attachmentKeyRepeat) return false;
          const selection = view.state.selection.main;
          if (!selection.empty || selection.from !== 0) return false;
          let hasInlineTagAtStart = false;
          view.state.field(inlineComposerTagField).between(0, 1, (from) => {
            if (from === 0) hasInlineTagAtStart = true;
          });
          if (hasInlineTagAtStart) return false;
          const removableIndex = composerTagsRef.current.findIndex(
            (tag) => tag.removable !== false,
          );
          if (removableIndex < 0) return removeLastAttachment(view);
          setComposerTags((current) =>
            current.filter((_, index) => index !== removableIndex),
          );
          return true;
        },
      },
      {
        key: 'Enter',
        run: (view) => {
          if (atMenu.accept()) {
            return true;
          }
          if (slashMenuRef.current && acceptSlashCompletion(undefined, true)) {
            return true;
          }
          if (completionStatus(view.state) === 'active') return false;
          const text = view.state.doc.toString();
          const subcommandResult = getSlashCommandCompletionResult(
            `${text} `,
            text.length + 1,
            commandsRef.current,
            skillsRef.current,
            languageRef.current,
            (key) => tRef.current(key),
            slashCommandCategoryOrderRef.current ??
              DEFAULT_COMMAND_CATEGORY_ORDER,
          );
          if (
            /^\/[^\s/]+$/.test(text) &&
            subcommandResult?.kind === 'subcommand'
          ) {
            view.dispatch({
              changes: { from: text.length, insert: ' ' },
              selection: { anchor: text.length + 1 },
            });
            return true;
          }
          if (!prepareSubmitRef.current) return submitTextRef.current(view);
          // Refuse before arming the finalizer: a submit the guards would
          // reject must leave a live capture recording, as it did before
          // finalization existed.
          if (submitGuardsBlock()) return true;
          // CodeMirror commands are synchronous; the finalization runs in the
          // background and the key is consumed so no newline is inserted.
          void prepareSubmitRef.current();
          return true;
        },
      },
      {
        key: 'Shift-Enter',
        run: insertNewline,
      },
      {
        key: 'Ctrl-j',
        run: insertNewline,
      },
      {
        key: 'Mod-Enter',
        run: insertNewline,
      },
      {
        key: 'Alt-Enter',
        run: insertNewline,
      },
      {
        key: 'Escape',
        run: () => {
          if (closeAtMenuIfOpen()) {
            return true;
          }
          if (slashMenuRef.current) {
            const hadItems = slashMenuRef.current.items.length > 0;
            closeSlashMenu();
            return hadItems;
          }
          if (shellModeRef.current) {
            setShellMode(false);
            return true;
          }
          if (dismissFollowup.current()) return true;
          // Don't clear the queue on Escape — let it fall through to the
          // window handler, where Escape cancels the in-flight turn (queued
          // prompts are preserved and drain once it settles).
          return false;
        },
      },
      {
        key: 'Ctrl-o',
        run: () => true,
      },
      {
        key: 'Ctrl-l',
        run: () => true,
      },
      {
        key: 'Ctrl-y',
        run: () => true,
      },
      {
        key: 'ArrowUp',
        run: (view) => {
          const canRecallHistory =
            shellModeRef.current || arrowKeyHistoryEnabledRef.current;
          const history = shellModeRef.current
            ? shellHistoryActionsRef.current
            : historyActionsRef.current;
          const isBrowsingHistory =
            canRecallHistory && historyBrowseActiveRef.current;
          // Not browsing history → arrows drive the slash menu / native
          // completion. While browsing → arrows keep walking history and any
          // auto-opened menu is closed. (Gate uses historyBrowseActiveRef, not
          // the sticky history.isNavigating — see its declaration.)
          if (!isBrowsingHistory) {
            if (atMenu.moveSelection('up')) return true;
            // An open slash menu owns the arrows even with zero items, so
            // they never reach history recall behind the visible popover.
            if (slashMenuRef.current) {
              moveSlashCompletionSelection('up');
              return true;
            }
            if (completionStatus(view.state) === 'active') {
              return moveCompletionSelection(false)(view);
            }
          } else {
            closeCompletion(view);
            closeSlashMenu();
            closeAtMenu();
          }
          const multilineBoundary = handleMultilineHistoryBoundary(
            view,
            'up',
            isBrowsingHistory && history.isNavigating(),
          );
          if (multilineBoundary === 'handled') return true;
          if (multilineBoundary === 'editor') return false;
          if (shellModeRef.current) {
            const current = view.state.doc.toString();
            const isPagingHistory = history.isNavigating();
            if (!isPagingHistory) saveCurrentDraftRef.current();
            const prev = history.navigateUp(current);
            if (prev === null) return true;
            if (!isPagingHistory) {
              parkHistoryQuotes(
                historyParkedQuotesRef,
                true,
                qRef.current.getReplyQuotes,
              );
              restoreDeferredDraftReferences();
            }
            rememberHistoryDraftTags();
            historyBrowseActiveRef.current = true;
            onDraftReplacedRef.current?.();
            restoreHistoryEntry(view, prev);
            return true;
          }
          if (queuedMessagesRef.current.length > 0) {
            if (onPopQueuedMessagesRef.current?.()) {
              return true;
            }
          }
          if (!canRecallHistory) return false;
          const current = view.state.doc.toString();
          const isPagingHistory = history.isNavigating();
          if (!isPagingHistory) {
            saveCurrentDraftRef.current();
            void syncRemoteHistoryRef.current(
              shellModeRef.current ? 'shell' : 'prompt',
            );
          }
          const prev = history.navigateUp(current);
          if (prev === null) return false;
          if (!isPagingHistory) {
            parkHistoryQuotes(
              historyParkedQuotesRef,
              false,
              qRef.current.getReplyQuotes,
            );
            restoreDeferredDraftReferences();
          }
          rememberHistoryDraftTags();
          historyBrowseActiveRef.current = true;
          onDraftReplacedRef.current?.();
          restoreHistoryEntry(view, prev);
          return true;
        },
      },
      {
        key: 'ArrowDown',
        run: (view) => {
          const canRecallHistory =
            shellModeRef.current || arrowKeyHistoryEnabledRef.current;
          const history = shellModeRef.current
            ? shellHistoryActionsRef.current
            : historyActionsRef.current;
          const isBrowsingHistory =
            canRecallHistory && historyBrowseActiveRef.current;
          // Symmetric with ArrowUp: history navigation wins while browsing;
          // the slash menu and native completion only capture arrows once the
          // user is no longer paging through history.
          if (!isBrowsingHistory) {
            if (atMenu.moveSelection('down')) return true;
            // Symmetric with ArrowUp: an open slash menu owns the key even
            // when it has no items to move through.
            if (slashMenuRef.current) {
              moveSlashCompletionSelection('down');
              return true;
            }
            if (completionStatus(view.state) === 'active') {
              return moveCompletionSelection(true)(view);
            }
          } else {
            closeCompletion(view);
            closeSlashMenu();
            closeAtMenu();
          }
          const multilineBoundary = handleMultilineHistoryBoundary(
            view,
            'down',
            isBrowsingHistory && history.isNavigating(),
          );
          if (multilineBoundary === 'handled') return true;
          if (multilineBoundary === 'editor') return false;
          if (shellModeRef.current) {
            const next = history.navigateDown();
            if (next === null) return true;
            const returningToShellDraft = !history.isNavigating();
            historyBrowseActiveRef.current = !returningToShellDraft;
            onDraftReplacedRef.current?.();
            restoreHistoryEntry(view, next);
            if (returningToShellDraft) {
              restoreHistoryDraftTags();
            }
            return true;
          }
          const next = canRecallHistory ? history.navigateDown() : null;
          if (next === null) {
            if (isBrowsingHistory) return true;
            return onFocusFooterRef.current?.() ?? false;
          }
          const returningToPromptDraft = !history.isNavigating();
          historyBrowseActiveRef.current = !returningToPromptDraft;
          onDraftReplacedRef.current?.();
          if (returningToPromptDraft) {
            restoreParkedHistoryQuotes(
              historyParkedQuotesRef,
              false,
              qRef.current.replaceReplyQuotes,
            );
            restorePromptHistoryEntry(view, next);
            restoreHistoryDraftTags();
          } else {
            restoreHistoryEntry(view, next);
          }
          return true;
        },
      },
      {
        key: 'Ctrl-r',
        run: () => {
          openHistorySearchRef.current();
          return true;
        },
      },
      {
        key: 'Tab',
        run: (view) => {
          if (imeKey || view.compositionStarted) return false;
          if (atMenu.accept()) {
            return true;
          }
          if (acceptFollowupIntoEditor(view, 'tab')) {
            return true;
          }
          const slashMenu = slashMenuRef.current;
          if (slashMenu) {
            if (acceptSlashCompletion()) return true;
            // An open-but-empty menu still owns Tab so the key cannot fall
            // through to the cycle-mode fallback beneath the popover.
            if (slashMenu.items.length === 0) return true;
            if (!cycleModeOnTabRef.current) return false;
          }
          if (completionStatus(view.state) === 'active') {
            if (acceptCompletion(view)) return true;
            if (!cycleModeOnTabRef.current) return false;
          }
          const text = view.state.doc.toString();
          const implicitResult = getImplicitTabCompletion(
            text,
            commandsRef.current,
            languageRef.current,
          );
          if (implicitResult) {
            view.dispatch({
              changes: {
                from: 0,
                to: view.state.doc.length,
                insert: implicitResult,
              },
              selection: { anchor: implicitResult.length },
            });
            return true;
          }
          const missingSlash = getMissingSlashPrefixCompletion(
            text,
            commandsRef.current,
          );
          if (missingSlash) {
            view.dispatch({
              changes: {
                from: 0,
                to: view.state.doc.length,
                insert: missingSlash,
              },
              selection: { anchor: missingSlash.length },
            });
            return true;
          }
          if (cycleModeOnTabRef.current) {
            onCycleModeRef.current?.();
            return true;
          }
          return false;
        },
      },
      {
        key: 'ArrowRight',
        run: (view) => !imeKey && acceptFollowupIntoEditor(view, 'right'),
      },
      {
        key: 'Shift-Tab',
        run: () => {
          onCycleModeRef.current?.();
          return true;
        },
      },
    ]);

    let cachedDoc: EditorState['doc'] | null = null;
    let cachedDocText = '';
    const getDocText = (state: EditorState) => {
      if (cachedDoc !== state.doc) {
        cachedDoc = state.doc;
        cachedDocText = state.doc.toString();
      }
      return cachedDocText;
    };

    const composerUpdateListener = EditorView.updateListener.of((update) => {
      // A genuine edit (typing/deleting/pasting) ends history-browse mode, so
      // arrows go back to driving any open menu. Programmatic history recall
      // dispatches carry no user event, so they do not clear the flag.
      const userEdited = update.transactions.some(
        (tr) => tr.isUserEvent('input') || tr.isUserEvent('delete'),
      );
      if (userEdited) {
        historyBrowseActiveRef.current = false;
      }
      if (update.docChanged || update.selectionSet) {
        const atEnd = followupCursorAtEnd(update.state);
        if (atEnd !== followupCursorAtEnd(update.startState))
          cursorChange.current?.(atEnd);
        refreshSlashMenuForView(update.view);
        // Match slash command behavior: history-recalled text like "@foo"
        // should stay as plain recalled input until the user edits it.
        if (historyBrowseActiveRef.current) {
          closeAtMenu();
        } else {
          if (refreshAtMenuForView(update.view)) {
            closeSlashMenu();
          }
        }
      }
    });

    let prevCompletionActive = false;
    const triggerCleanupListener = EditorView.updateListener.of((update) => {
      const trigger = autoTriggerRef.current;
      const nowActive = completionStatus(update.state) === 'active';
      if (trigger) {
        const doc = update.state.doc;
        const intact =
          doc.length === trigger.from + trigger.text.length &&
          doc.sliceString(trigger.from) === trigger.text;
        if (!intact) {
          autoTriggerRef.current = null;
        } else if (prevCompletionActive && !nowActive) {
          autoTriggerRef.current = null;
          const { view } = update;
          const { from } = trigger;
          window.setTimeout(() => {
            if (viewRef.current !== view) return;
            const d = view.state.doc;
            if (
              d.length === from + trigger.text.length &&
              d.sliceString(from) === trigger.text
            ) {
              view.dispatch({
                changes: {
                  from,
                  to: from + trigger.text.length,
                  insert: '',
                },
              });
            }
          }, 0);
        }
      }
      prevCompletionActive = nowActive;
      if (!nowActive) {
        clearCompletionHoverInfo(tooltipPortal);
      }
    });

    const initialReferenceDraft = loadComposerDraftData(
      draftIdentityRef.current.storageKey,
      false,
      persistFileReferencesRef.current,
    );
    suppressSuggestionRef.current =
      !!initialReferenceDraft?.suppressSessionSuggestion;
    rememberPreviewTexts(
      previewTextsRef.current,
      undefined,
      initialReferenceDraft,
    );
    const initialDraft = initialReferenceDraft?.text ?? '';
    const state = EditorState.create({
      doc: initialDraft,
      selection: { anchor: initialDraft.length },
      extensions: [
        Prec.highest(
          EditorView.domEventHandlers({
            keydown(event) {
              imeKey = event.isComposing || event.keyCode === 229;
              attachmentKeyRepeat = event.repeat;
              return false;
            },
          }),
        ),
        Prec.highest(submitKeymap),
        minimalSetup,
        history(),
        invertedEffects.of((tr) =>
          tr.docChanged && !tr.newDoc.length && suppressSuggestionRef.current
            ? [restoreSuggestionProtection.of()]
            : [],
        ),
        promptLinkFillInvertedEffects,
        keymap.of([...defaultKeymap, ...historyKeymap]),
        autocompletion({
          override: [],
          activateOnTyping: true,
          icons: false,
          optionClass: (completion) => {
            const classes: string[] = [];
            if (completion.type === 'file') classes.push('cm-file-completion');
            if (hasCommandHoverInfo(completion)) {
              classes.push('cm-command-info-completion');
            }
            return classes.join(' ');
          },
          addToOptions: [
            {
              render: renderCompletionHoverInfo,
              position: 90,
            },
          ],
          maxRenderedOptions: 300,
          aboveCursor: true,
          positionInfo: (_view, list, option, info, space) => {
            const infoHeight = info.bottom - info.top;
            const spaceBelow = space.bottom - list.bottom;
            const placeBelow =
              spaceBelow >= infoHeight || spaceBelow > list.top;
            const side = placeBelow ? 'top' : 'bottom';
            const offset = placeBelow
              ? option.bottom - list.top
              : list.bottom - option.top;
            return {
              style: `${side}: ${offset}px`,
              class: 'cm-completionInfo-right-narrow',
            };
          },
          activateOnCompletion: (completion) =>
            typeof completion.apply === 'string' &&
            completion.apply.endsWith(' '),
        }),
        tooltips({ parent: tooltipPortal }),
        placeholderCompartment.of(placeholder('')),
        followupGhostCompartment.of(createFollowupGhostExtension(null)),
        EditorView.lineWrapping,
        editableCompartment.of(EditorView.editable.of(true)),
        inputHighlight(
          () => commandsRef.current,
          () => languageRef.current,
          () => skillsRef.current ?? [],
        ),
        inputHighlightTheme,
        inlineTagRemoveLabelField.init(
          () => (name: string) => tRef.current('composer.removeTag', { name }),
        ),
        inlineComposerTagField,
        sessionSpaces,
        composerUpdateListener,
        triggerCleanupListener,
        // Update hasContent state when document changes
        EditorView.updateListener.of((update) => {
          const fillMarkers = collectPromptLinkFillMarkers(update.transactions);
          if (fillMarkers.length > 0) {
            onPromptLinkFillMarkersRef.current?.(fillMarkers);
          }
          const inlineTagsChanged =
            update.docChanged ||
            update.transactions.some((transaction) =>
              transaction.effects.some(
                (effect) =>
                  effect.is(addInlineTagEffect) ||
                  effect.is(removeInlineTagEffect) ||
                  effect.is(clearInlineTagsEffect),
              ),
            );
          if (inlineTagsChanged) {
            const nextHasInlineTags = hasInlineComposerTags(update.view);
            if (hasInlineTagsRef.current !== nextHasInlineTags) {
              hasInlineTagsRef.current = nextHasInlineTags;
              setHasInlineTags(nextHasInlineTags);
            }
          }
          if (update.docChanged) {
            if (
              update.transactions.some((tr) =>
                tr.effects.some((effect) =>
                  effect.is(restoreSuggestionProtection),
                ),
              )
            ) {
              suppressSuggestionRef.current = true;
            }
            if (!applyingSharedDraftRef.current) {
              markComposerDraftEdited(draftIdentityRef.current.storageKey);
              const draft = sharedDraftRef.current?.session.content;
              const pending = draft?.pendingCustomReferences;
              if (pending && !historyBrowseActiveRef.current) {
                if (update.state.doc.length === 0) {
                  draft.pendingCustomReferences = undefined;
                } else {
                  const change = update.changes.desc;
                  pending.changes =
                    pending.changes?.composeDesc(change) ?? change;
                }
              }
            }
            const text = getDocText(update.state);
            if (skipNextRestoredAnnotationMappingRef.current) {
              skipNextRestoredAnnotationMappingRef.current = false;
            } else if (restoredInputAnnotationsRef.current.length > 0) {
              restoredInputAnnotationsRef.current =
                restoredInputAnnotationsRef.current.flatMap((annotation) => {
                  const start = update.changes.mapPos(annotation.start, 1);
                  const end = update.changes.mapPos(annotation.end, -1);
                  if (text.slice(start, end) !== annotation.text) return [];
                  return [{ ...annotation, start, end }];
                });
            }
            if (draftIdentityRef.current.storageKey === undefined) {
              unscopedDraftEditedRef.current = true;
            }
            if (
              !applyingSharedDraftRef.current &&
              !historyBrowseActiveRef.current &&
              !searchModeRef.current
            ) {
              scheduleDraftSaveRef.current();
            }
            notifyInputChange(text);
            updateHasContent(
              text.trim().length > 0 ||
                composerTagsRef.current.length > 0 ||
                quoteState.replyQuotesRef.current.length > 0 ||
                pastedImagesRef.current.length > 0 ||
                pastedFilesRef.current.length > 0,
            );
          }
          if (inlineTagsChanged) publishDraftContentRef.current();
        }),
        EditorView.inputHandler.of((view, from, to, insert) => {
          if (shellInput.handleEditorInsert(view, from, to, insert))
            return true;
          if (
            insert === '?' &&
            onToggleShortcutsRef.current &&
            view.state.doc.toString() === '' &&
            completionStatus(view.state) !== 'active'
          ) {
            onToggleShortcutsRef.current?.();
            return true;
          }
          return false;
        }),
        EditorView.domEventHandlers({
          paste(event, view) {
            // A cut quote chip comes back as its serialized fence text;
            // rehydrate it into a chip instead of leaving the raw tags as
            // text. Extension handlers run before the built-in paste, so
            // returning true keeps CodeMirror's plain insert off the fence.
            const data = event.clipboardData;
            if (
              !data ||
              view.state.readOnly ||
              disabledRef.current ||
              shellModeRef.current
            )
              return false;
            const text = data.getData('text/plain');
            if (!text) return false;
            const fences = findQuoteFenceRanges(text);
            if (fences.length === 0) return false;
            const tags = fences.map((fence) =>
              buildQuoteReferenceTag(fence.fragment),
            );
            if (tags.some((tag) => tag === null)) return false;
            const { from, to } = view.state.selection.main;
            view.dispatch({
              changes: { from, to, insert: text },
              effects: fences.map((fence, i) =>
                addInlineTagEffect.of({
                  from: from + fence.from,
                  to: from + fence.to,
                  tag: resolveComposerTagIcon(tags[i]!),
                }),
              ),
              selection: { anchor: from + text.length },
              userEvent: 'input.paste',
              scrollIntoView: true,
            });
            return true;
          },
          ...shellInput.domEventHandlers,
          blur(event) {
            closeSlashMenu();
            if (
              event.relatedTarget instanceof Element &&
              event.relatedTarget.closest('[data-at-mention-panel="true"]')
            ) {
              return false;
            }
            window.setTimeout(() => {
              const currentView = viewRef.current;
              if (currentView?.hasFocus) return;
              if (
                document.activeElement instanceof Element &&
                document.activeElement.closest('[data-at-mention-panel="true"]')
              ) {
                return;
              }
              closeAtMenu();
            }, 0);
            return false;
          },
        }),
        EditorView.theme(editorTheme),
      ],
    });

    const view = new EditorView({
      state,
      parent: containerRef.current,
    });

    viewRef.current = view;
    const restoredReferences = referenceEffects(initialReferenceDraft);
    if (restoredReferences.length)
      view.dispatch({ effects: restoredReferences });
    const handleDraftBlur = () => saveCurrentDraftRef.current();
    const handleDraftFocus = () => {
      editorFocusCountRef.current += 1;
    };
    const handleFollowupClick = (event: MouseEvent) => {
      if (
        !disabledRef.current &&
        !view.composing &&
        event.target instanceof HTMLElement &&
        event.target.matches('.cm-followup-ghost') &&
        view.state.doc.toString() + event.target.textContent ===
          followupStateRef.current?.suggestion
      ) {
        acceptFollowupIntoEditor(view, 'tab');
      }
    };
    view.dom.addEventListener('click', handleFollowupClick);
    view.dom.addEventListener('blur', handleDraftBlur, true);
    view.dom.addEventListener('focus', handleDraftFocus, true);
    // Programmatic (non-gesture) focus is suppressed on touch devices even
    // when CodeMirror is forced via ?composer=codemirror: on iOS it claims
    // document.activeElement without opening the keyboard, and later taps may
    // then never fire the focus event that would (#5958).
    if (!isCoarsePointerDevice()) {
      view.focus();
    }

    // Initial check
    cursorChange.current?.(followupCursorAtEnd(view.state));
    const initialTextValue = view.state.doc.toString();
    const initialText = initialTextValue.trim();
    if (initialTextValue) {
      notifyInputChange(initialTextValue);
    }
    updateHasContent(
      initialText.length > 0 ||
        composerTagsRef.current.length > 0 ||
        quoteState.replyQuotesRef.current.length > 0 ||
        pastedImagesRef.current.length > 0 ||
        pastedFilesRef.current.length > 0,
    );

    return () => {
      view.dom.removeEventListener('click', handleFollowupClick);
      view.dom.removeEventListener('blur', handleDraftBlur, true);
      view.dom.removeEventListener('focus', handleDraftFocus, true);
      saveCurrentDraftRef.current();
      view.dispatch({ effects: clearInlineTagsEffect.of() });
      view.destroy();
      viewRef.current = null;
      observer.disconnect();
      tooltipPortal.remove();
      tooltipPortalRef.current = null;
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const prevInlineTagRemoveFormatterRef = useRef<{
    language: typeof language;
    t: typeof t;
  }>({ language, t });
  useEffect(() => {
    const prev = prevInlineTagRemoveFormatterRef.current;
    if (prev.language === language && prev.t === t) return;
    prevInlineTagRemoveFormatterRef.current = { language, t };
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: setInlineTagRemoveLabelEffect.of((name: string) =>
        t('composer.removeTag', { name }),
      ),
    });
  }, [language, t]);

  useEffect(() => {
    const previousDraftIdentity = draftIdentityRef.current;
    const view = viewRef.current;
    const sessionChanged = previousDraftIdentity.sessionId !== sessionId;
    const workspaceChanged =
      previousDraftIdentity.workspaceCwd !== storageScopeKey;
    const draftStorageChanged =
      previousDraftIdentity.storageKey !== composerDraftStorageKey;
    const wasBrowsingHistory = historyBrowseActiveRef.current;
    const wasSearchingHistory = searchModeRef.current;

    if (!sessionChanged && !workspaceChanged && !draftStorageChanged) return;
    if (
      shellModeRef.current &&
      shellModeInput.resetShellModeForIdentity(previousDraftIdentity, {
        sessionId,
        workspaceCwd: storageScopeKey,
        assignment: draftSessionAssignmentRef.current,
      })
    )
      setShellMode(false);
    const previousReferences = referenceDraft(view);
    const keepUploads = sharedDraftRef.current?.session.isShared;
    if (draftStorageChanged) {
      cancelDeferredDraftReferences();
      sharedDraftRef.current?.unsubscribe();
      sharedDraftRef.current = null;
      activeDraftAttachmentRestoreRef.current = null;
      setDraftAttachmentsRestoring(false);
    }
    const previousAttachments: ComposerDraftAttachments = {
      images: pastedImagesRef.current,
      files: pastedFilesRef.current,
    };

    const endBrowseAndSearch = () => {
      restoredInputAnnotationsRef.current = [];
      historyActionsRef.current.reset();
      shellHistoryActionsRef.current.reset();
      historyBrowseActiveRef.current = false;
      clearParkedHistoryQuotes(historyParkedQuotesRef);
      historyDraftComposerTagsRef.current = { prompt: null, shell: null };
      searchDraftRef.current = '';
      setSearchMode(false);
      setSearchQuery('');
      setSearchItems([]);
      setSearchActiveIndex(0);
    };

    const assignment = draftSessionAssignmentRef.current;
    if (
      assignment &&
      previousDraftIdentity.sessionId === undefined &&
      sessionId !== undefined &&
      sessionId === assignment.assignedSessionId &&
      // A fresh composer has no workspace scope until its first session
      // exists; that allocation establishes one without changing workspaces.
      (!workspaceChanged || previousDraftIdentity.workspaceCwd === undefined) &&
      previousDraftIdentity.storageKey === assignment.storageKey
    ) {
      draftIdentityRef.current = {
        sessionId,
        workspaceCwd: storageScopeKey,
        storageKey: composerDraftStorageKey,
      };
      // During history browse/search the document is a recalled entry, not the
      // user's draft. Keep the flags set — they suppress both draft-save paths
      // — while moving the stored draft to the new session. The recalled entry
      // is never persisted.
      if (wasBrowsingHistory || wasSearchingHistory) {
        const pendingDraft: StoredComposerReferenceDraft =
          codexDraft.loadDraftForEdit(
            assignment.storageKey,
            persistFileReferencesRef.current,
          ) ?? {
            text: '',
            inlineTags: [],
            tags: [],
          };
        composerReplyQuotes.migrateReplyQuoteDraft(
          assignment.storageKey,
          composerDraftStorageKey,
        );
        restoreDraftAttachments(composerDraftStorageKey, pendingDraft, true);
        if (composerDraftStorageKey)
          enqueueDraftAttachments(composerDraftStorageKey, previousAttachments);
        if (assignment.storageKey !== composerDraftStorageKey) {
          if (composerDraftStorageKey)
            saveComposerDraft(composerDraftStorageKey, pendingDraft.text, {
              inlineTags: pendingDraft.inlineTags,
              tags: pendingDraft.tags,
              customInlineRanges: pendingDraft.customInlineRanges,
              previewValueIndices: pendingDraft.previewValueIndices,
              suppressSessionSuggestion: pendingDraft.suppressSessionSuggestion,
            });
          saveComposerDraft(assignment.storageKey, '');
          forgetDraftAttachments(assignment.storageKey);
        }
        if (assignment.canMigrate()) {
          assignment.storageKey = composerDraftStorageKey;
          assignment.editsAtSubmit = composerDraftStorageKey
            ? composerDraftEdits.get(composerDraftStorageKey)
            : undefined;
        }
        return;
      }
      saveComposerDraft(
        composerDraftStorageKey,
        view ? view.state.doc.toString() : mobileTextRef.current,
        previousReferences,
      );
      composerReplyQuotes.migrateReplyQuoteDraft(
        assignment.storageKey,
        composerDraftStorageKey,
        qRef.current.getReplyQuotes(),
      );
      // The draft just materialized into a session: move its attachments with
      // the text and drop the draft-scoped record.
      restoreDraftAttachments(composerDraftStorageKey);
      if (composerDraftStorageKey)
        enqueueDraftAttachments(composerDraftStorageKey, previousAttachments);
      if (assignment.storageKey !== composerDraftStorageKey) {
        saveComposerDraft(assignment.storageKey, '');
        forgetDraftAttachments(assignment.storageKey);
      }
      if (assignment.canMigrate()) {
        assignment.storageKey = composerDraftStorageKey;
        assignment.editsAtSubmit = composerDraftStorageKey
          ? composerDraftEdits.get(composerDraftStorageKey)
          : undefined;
      }
      return;
    }

    const pendingTransferTarget = draftStorageChanged
      ? pendingDraftTransferTargetRef.current
      : undefined;
    if (draftStorageChanged) {
      pendingDraftTransferTargetRef.current = undefined;
    }
    const currentText = view
      ? view.state.doc.toString()
      : mobileTextRef.current;
    const storedReferenceDraft =
      draftStorageChanged && (view || isTouchComposer)
        ? loadComposerDraftData(
            composerDraftStorageKey,
            isTouchComposer,
            persistFileReferencesRef.current,
          )
        : null;
    const storedDraft = storedReferenceDraft?.text ?? null;
    const targetSharedAttachments =
      draftStorageChanged && composerDraftStorageKey !== undefined
        ? findComposerDraftSession(composerDraftStorageKey)?.attachments
        : undefined;
    const targetHasStoredReplyQuotes =
      draftStorageChanged &&
      composerDraftStorageKey !== undefined &&
      ((findComposerDraftSession(composerDraftStorageKey)?.content.replyQuotes
        ?.length ?? 0) > 0 ||
        composerReplyQuotes.loadReplyQuoteDraft(composerDraftStorageKey)
          .length > 0);
    const targetHasStoredDraft = Boolean(
      (storedReferenceDraft &&
        (storedReferenceDraft.text.length > 0 ||
          storedReferenceDraft.inlineTags.length > 0 ||
          storedReferenceDraft.tags.length > 0)) ||
        (targetSharedAttachments &&
          (targetSharedAttachments.images.length > 0 ||
            targetSharedAttachments.files.length > 0)) ||
        targetHasStoredReplyQuotes,
    );
    const currentHasDraft =
      currentText.length > 0 ||
      quoteState.replyQuotesRef.current.length > 0 ||
      previousAttachments.images.length > 0 ||
      previousAttachments.files.length > 0;
    const transferDraftToTarget =
      draftStorageChanged &&
      pendingTransferTarget !== undefined &&
      pendingTransferTarget === composerDraftStorageKey &&
      !wasBrowsingHistory &&
      !wasSearchingHistory &&
      previousDraftIdentity.sessionId === undefined &&
      sessionId === undefined &&
      currentHasDraft &&
      !targetHasStoredDraft;

    if (draftStorageChanged) resetImageIngestion(true, keepUploads);
    if (sessionChanged) previewTextsRef.current.clear();
    endBrowseAndSearch();

    if (draftStorageChanged && !wasBrowsingHistory && !wasSearchingHistory) {
      if (transferDraftToTarget) {
        saveComposerDraft(previousDraftIdentity.storageKey, '');
        forgetDraftAttachments(previousDraftIdentity.storageKey);
      } else {
        saveComposerDraft(
          previousDraftIdentity.storageKey,
          currentText,
          previousReferences,
        );
      }
    }
    if (draftStorageChanged) {
      draftIdentityRef.current = {
        sessionId,
        workspaceCwd: storageScopeKey,
        storageKey: composerDraftStorageKey,
      };
    } else {
      previousDraftIdentity.workspaceCwd = storageScopeKey;
    }

    if (!draftStorageChanged || (!view && !isTouchComposer)) return;

    const resolvingUnscopedDraft =
      !wasBrowsingHistory &&
      !wasSearchingHistory &&
      previousDraftIdentity.sessionId === undefined &&
      sessionId === undefined &&
      previousDraftIdentity.workspaceCwd === undefined &&
      previousDraftIdentity.storageKey === undefined &&
      storageScopeKey !== undefined;
    const adoptUnscopedInMemoryDraft =
      resolvingUnscopedDraft &&
      (unscopedDraftEditedRef.current ||
        (storedDraft === null && !targetHasStoredDraft));
    unscopedDraftEditedRef.current = false;
    const carryCurrentDraft =
      adoptUnscopedInMemoryDraft || transferDraftToTarget;
    if (!carryCurrentDraft) {
      suppressSuggestionRef.current =
        !!storedReferenceDraft?.suppressSessionSuggestion;
      rememberPreviewTexts(
        previewTextsRef.current,
        undefined,
        storedReferenceDraft,
      );
    }
    const nextText = carryCurrentDraft ? currentText : (storedDraft ?? '');
    if (carryCurrentDraft) {
      saveComposerDraft(
        composerDraftStorageKey,
        currentText,
        adoptUnscopedInMemoryDraft ||
          suppressSuggestionRef.current ||
          previousReferences?.previewValueIndices
          ? referenceDraft(view)
          : undefined,
      );
    }
    qRef.current.switchReplyQuotes(
      previousDraftIdentity.storageKey,
      composerDraftStorageKey,
      !wasBrowsingHistory && !wasSearchingHistory,
      transferDraftToTarget,
      carryCurrentDraft,
    );

    if (view && !carryCurrentDraft && composerDraftStorageKey) {
      restoreDraftAttachments(
        composerDraftStorageKey,
        storedReferenceDraft ?? { text: '', inlineTags: [], tags: [] },
      );
    } else {
      const nextTags = codexDraft.nextDraftTags(
        carryCurrentDraft,
        composerTagsRef.current,
        storedReferenceDraft,
        persistFileReferencesRef.current,
      );
      setComposerTags(nextTags);
      if (view && !adoptUnscopedInMemoryDraft) {
        view.dispatch({
          changes: transferDraftToTarget
            ? undefined
            : { from: 0, to: view.state.doc.length, insert: nextText },
          effects: clearInlineTagsEffect.of(),
          selection: transferDraftToTarget
            ? undefined
            : { anchor: nextText.length },
        });
      } else if (!view) {
        setMobileText(nextText);
        if (!carryCurrentDraft) {
          mobileSelectionRef.current = [nextText.length, nextText.length];
          pendingMobileCaretRef.current = null;
          setSlashMenu(null);
        }
      }
      restoreDraftAttachments(composerDraftStorageKey);
    }
    if (resolvingUnscopedDraft || transferDraftToTarget) {
      // Read first so in-memory additions merge with an attachment-only archive.
      if (
        previousAttachments.images.length > 0 ||
        previousAttachments.files.length > 0
      ) {
        pastedImagesRef.current = previousAttachments.images;
        pastedFilesRef.current = previousAttachments.files;
        setPastedImages(previousAttachments.images);
        setPastedFiles(previousAttachments.files);
        syncDraftAttachments(composerDraftStorageKey, previousAttachments);
      }
    }
    if (composerDraftStorageKey === undefined) {
      unscopedDraftEditedRef.current = false;
    }
  }, [
    storageScopeKey,
    cancelDeferredDraftReferences,
    enqueueDraftAttachments,
    composerDraftStorageKey,
    isTouchComposer,
    resetImageIngestion,
    sessionId,
    quoteState.replyQuotesRef,
    setComposerTags,
    setShellMode,
    setMobileText,
    setSlashMenu,
    syncDraftAttachments,
    forgetDraftAttachments,
    restoreDraftAttachments,
  ]);

  // Connect before the host can restore attachments through its ready callback.
  useLayoutEffect(() => {
    restoreDraftAttachments(composerDraftStorageKey);
    return cancelDeferredDraftReferences;
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const tooltipPortal = tooltipPortalRef.current;
    if (!tooltipPortal) return;
    const tooltipParent = portalRoot ?? document.body;
    ensureTooltipStyles(tooltipParent);
    tooltipParent.appendChild(tooltipPortal);
  }, [portalRoot]);

  // ---- Reactions to prop changes ----

  useEffect(() => {
    const view = viewRef.current;
    if (
      arrowKeyHistoryEnabled ||
      shellMode ||
      searchMode ||
      !historyBrowseActiveRef.current ||
      (!view && !isTouchComposer)
    ) {
      return;
    }
    const draft = endNavigation();
    if (draft === null) return;
    historyBrowseActiveRef.current = false;
    restoreParkedHistoryQuotes(
      historyParkedQuotesRef,
      false,
      qRef.current.replaceReplyQuotes,
    );
    if (view) {
      restorePromptHistoryEntry(view, draft);
    } else {
      setMobileText(draft);
    }
    restoreHistoryDraftTags();
  }, [
    arrowKeyHistoryEnabled,
    endNavigation,
    isTouchComposer,
    restoreHistoryDraftTags,
    restorePromptHistoryEntry,
    searchMode,
    setMobileText,
    shellMode,
  ]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: editableCompartment.reconfigure(
        EditorView.editable.of(!disabled),
      ),
    });
    if (!disabled && !isCoarsePointerDevice()) {
      view.focus();
    }
  }, [disabled]);

  // Computed in the render scope so the mobile textarea backend can share the
  // placeholder the CodeMirror path shows. Touch diverges on purpose: the
  // suggestion bar is the single surface for the suggestion there, so the
  // textarea keeps its ordinary placeholder instead of repeating the text.
  const followupSuggestion =
    !disabled && followupState?.isVisible && followupState.suggestion
      ? followupState.suggestion
      : null;
  const composerPlaceholder =
    (isTouchComposer ? null : followupSuggestion) ??
    (shellMode ? t('editor.shellPlaceholder') : placeholderText);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: [
        placeholderCompartment.reconfigure(
          placeholder(
            followupSuggestion
              ? () => {
                  const hint = new FollowupGhostWidget(
                    followupSuggestion,
                  ).toDOM();
                  hint.style.pointerEvents = 'auto';
                  return hint;
                }
              : composerPlaceholder,
          ),
        ),
        followupGhostCompartment.reconfigure(
          createFollowupGhostExtension(followupSuggestion),
        ),
      ],
    });
  }, [composerPlaceholder, followupSuggestion]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view || completionStatus(view.state) !== 'active') return;
    closeCompletion(view);
    window.setTimeout(() => {
      if (viewRef.current === view) {
        startCompletion(view);
      }
    }, 0);
  }, [language]);

  const slashMenuDataKey = [
    commands
      .map((command) =>
        [
          command.name,
          command.description ?? '',
          command.completionLabel ?? '',
          command.completionSection ?? '',
          command.source ?? '',
          command.displayCategory ?? '',
          command.argumentHint ?? '',
          command.subcommands?.join(',') ?? '',
          command.autoSubmit ? '1' : '0',
        ].join('\u0000'),
      )
      .join('\u0001'),
    skills
      .map((skill) =>
        [skill.name, skill.description, skill.argumentHint ?? ''].join(
          '\u0000',
        ),
      )
      .join('\u0001'),
    slashCommandCategoryOrder?.join('|') ?? '',
  ].join('\u0002');

  useEffect(() => {
    if (slashMenuRef.current) {
      if (isTouchComposer) {
        const text = mobileTextRef.current;
        const [start, end] = getMobileSelection(
          mobileTextareaRef.current,
          text,
        );
        refreshSlashMenuForMobile(text, start, end);
      } else {
        refreshSlashMenuForView(viewRef.current);
      }
    }
  }, [
    isTouchComposer,
    getMobileSelection,
    slashMenuDataKey,
    language,
    refreshSlashMenuForMobile,
    refreshSlashMenuForView,
    allowEmptySlashMenu,
  ]);

  useEffect(() => {
    if (disabled || shellMode) {
      closeSlashMenu();
      if (isTouchComposer) closeAtMenu();
    }
  }, [closeAtMenu, closeSlashMenu, disabled, isTouchComposer, shellMode]);

  useEffect(() => {
    if (dialogOpen) {
      closeSlashMenu();
      closeAtMenu();
      viewRef.current?.contentDOM.blur();
      return;
    }
    const view = viewRef.current;
    if (view && !isCoarsePointerDevice()) {
      view.focus();
    }
  }, [closeAtMenu, dialogOpen, closeSlashMenu]);

  // Global keydown handler for focus-stealing
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (disabledRef.current || searchMode || dialogOpen) return;
      if (event.defaultPrevented) return;
      // A marked focus region (the managed page's non-interactive tabindex=-1
      // wrapper) parks focus without intent to interact, so it counts as
      // body focus too — otherwise clicking the pane silences "type anywhere".
      const target = event.target as Node;
      const editor = containerRef.current ?? mobileTextareaRef.current;
      const isWithinContainer = editor?.contains(target);
      // The focused element must be read from the container's own root: in a
      // shadow-root mount `document.activeElement` and `event.target` both
      // retarget to the host, which would make a parked focus region look
      // unfocused and silence "type anywhere". The region must also wrap this
      // composer: two managed shells can share one shadow root, and their
      // parked wrappers are then siblings, so the attribute alone would let
      // one shell capture the keystrokes aimed at the other.
      const activeRegion = getShadowAwareActiveElement(editor);
      const root = editor?.getRootNode();
      const focusScope =
        activeRegion ??
        (root instanceof Document || root instanceof ShadowRoot ? root : null);
      const isBodyFocused =
        document.activeElement === document.body ||
        (activeRegion?.hasAttribute('data-web-shell-focus-region') === true &&
          activeRegion.contains(editor));
      // The transcript keeps focus for native arrow scrolling. Only route
      // typed characters to the composer in the same chat surface.
      const isTranscriptTyping =
        event.key.length === 1 &&
        activeRegion?.hasAttribute('data-web-shell-message-list') &&
        activeRegion.closest('[data-web-shell-chat-surface]')?.contains(editor);
      if (!isWithinContainer && !isBodyFocused && !isTranscriptTyping) return;
      const view = viewRef.current;
      if (
        event.key === 'Escape' ||
        event.key === 'Tab' ||
        event.key === 'ArrowRight'
      ) {
        if (
          view?.hasFocus ||
          event.isComposing ||
          event.keyCode === 229 ||
          isEditableTarget(event.target) ||
          slashMenuRef.current ||
          (!isWithinContainer &&
            (!focusScope ||
              !focusScope.contains(editor) ||
              focusScope.querySelectorAll('[data-web-shell-composer-editor]')
                .length !== 1))
        )
          return;
        const handled =
          event.key === 'Escape'
            ? dismissFollowup.current()
            : view &&
              isBodyFocused &&
              !event.shiftKey &&
              !event.metaKey &&
              !event.ctrlKey &&
              !event.altKey &&
              acceptFollowupIntoEditor(
                view,
                event.key === 'Tab' ? 'tab' : 'right',
              );
        if (handled) event.preventDefault();
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key.length !== 1) return;
      if (isEditableTarget(event.target)) return;

      if (!view || view.hasFocus) return;

      event.preventDefault();
      if (shellInput.handleWindowKey(view, event.key)) return;
      const selection = view.state.selection.main;
      view.dispatch({
        changes: { from: selection.from, to: selection.to, insert: event.key },
        selection: { anchor: selection.from + event.key.length },
        scrollIntoView: true,
      });
      view.focus();
      if (event.key === '/') {
        window.setTimeout(() => {
          refreshSlashMenuForView(viewRef.current);
        }, 0);
      } else if (event.key === '@') {
        window.setTimeout(() => {
          const nextView = viewRef.current;
          if (nextView && nextView.hasFocus) {
            closeSlashMenu();
            refreshAtMenuForView(nextView);
          }
        }, 0);
      }
    };

    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [
    acceptFollowupIntoEditor,
    refreshAtMenuForView,
    closeSlashMenu,
    searchMode,
    dialogOpen,
    refreshSlashMenuForView,
    shellInput,
  ]);

  // ---- Imperative methods ----

  const focus = useCallback(() => {
    pendingTouchBlurRef.current = false;
    if (isTouchComposer) {
      (expandedTextareaRef.current ?? mobileTextareaRef.current)?.focus();
      return;
    }
    viewRef.current?.focus();
  }, [isTouchComposer]);

  const applyTextEdit = useCallback(
    (
      text: string,
      options?: WebShellComposerTextOptions,
      range?: { from: number; to: number },
    ) => {
      if (isTouchComposer) {
        const el = expandedTextareaRef.current ?? mobileTextareaRef.current;
        if (text || range) {
          historyBrowseActiveRef.current = false;
          dismissedMobileSlashVersionRef.current = null;
          let nextText: string;
          let caret: number;
          if (!range && options?.mode === 'replace') {
            nextText = text;
            caret = text.length;
            setMobileText(nextText);
          } else {
            const current = mobileTextRef.current;
            const pos = options?.position ?? 'cursor';
            const rawStart = range
              ? range.from
              : pos === 'start'
                ? 0
                : pos === 'end'
                  ? current.length
                  : (el?.selectionStart ?? current.length);
            const rawEnd = range
              ? range.to
              : pos === 'cursor'
                ? (el?.selectionEnd ?? current.length)
                : rawStart;
            const start = Math.max(0, Math.min(rawStart, current.length));
            const end = Math.max(start, Math.min(rawEnd, current.length));
            caret = start + text.length;
            nextText = current.slice(0, start) + text + current.slice(end);
            setMobileText(nextText);
            // A controlled textarea resets the caret to the end when its
            // value changes; put it back after React re-renders, matching
            // the CodeMirror path's explicit selection anchor.
            const restoreCaret = () => {
              el?.setSelectionRange(caret, caret);
            };
            if (typeof requestAnimationFrame === 'function') {
              requestAnimationFrame(restoreCaret);
            } else {
              window.setTimeout(restoreCaret, 0);
            }
          }
          if (
            expandedTextareaRef.current !== null &&
            el === expandedTextareaRef.current
          ) {
            setSlashMenu(null);
          } else {
            mobileSelectionRef.current = [caret, caret];
            refreshSlashMenuForMobile(nextText, caret, caret);
          }
        }
        el?.focus();
        return;
      }
      const view = viewRef.current;
      if (!view || (!text && !range)) {
        view?.focus();
        return;
      }
      if (range || options?.mode === 'replace') {
        const docLen = view.state.doc.length;
        const from = range ? Math.max(0, Math.min(range.from, docLen)) : 0;
        const to = range ? Math.max(from, Math.min(range.to, docLen)) : docLen;
        view.dispatch({
          changes: { from, to, insert: text },
          ...(range ? {} : { effects: clearInlineTagsEffect.of() }),
          selection: { anchor: from + text.length },
          scrollIntoView: true,
        });
        view.focus();
        return;
      }
      const position = options?.position ?? 'cursor';
      const selection = view.state.selection.main;
      const insertFrom =
        position === 'start'
          ? 0
          : position === 'end'
            ? view.state.doc.length
            : selection.from;
      const insertTo =
        position === 'start'
          ? 0
          : position === 'end'
            ? view.state.doc.length
            : selection.to;
      let insert = text;
      let skipInsert = false;
      let caretOverride: number | null = null;
      const openAtMenu = text === '@';
      let openSlashMenu = text === '/';
      // The slash-menu gestures only describe typing '/' at the caret; an
      // explicit start/end insertion is a literal edit and must always land.
      if (text === '/' && position === 'cursor') {
        const line = view.state.doc.lineAt(insertFrom);
        if (line.text.startsWith('/')) {
          skipInsert = true;
        } else if (view.state.doc.length > 0) {
          skipInsert = true;
          openSlashMenu = false;
        }
      } else if (text === '@') {
        const before =
          insertFrom > 0
            ? view.state.doc.sliceString(insertFrom - 1, insertFrom)
            : '';
        const after = view.state.doc.sliceString(insertFrom, insertFrom + 1);
        if (after === '@') {
          skipInsert = true;
          caretOverride = insertFrom + 1;
        } else if (before === '@') {
          skipInsert = true;
        } else if (before && !/\s/.test(before)) {
          insert = ' @';
        }
      }
      if (!skipInsert) {
        view.dispatch({
          changes: { from: insertFrom, to: insertTo, insert },
          selection: { anchor: insertFrom + insert.length },
          scrollIntoView: true,
        });
        if (openAtMenu) {
          autoTriggerRef.current = { text: insert, from: insertFrom };
        }
      } else if (caretOverride !== null) {
        view.dispatch({
          selection: { anchor: caretOverride },
          scrollIntoView: true,
        });
      }
      view.focus();
      if (openSlashMenu) {
        window.setTimeout(() => {
          refreshSlashMenuForView(viewRef.current);
        }, 0);
      } else if (openAtMenu) {
        window.setTimeout(() => {
          const nextView = viewRef.current;
          if (nextView && nextView.hasFocus) {
            closeSlashMenu();
            refreshAtMenuForView(nextView);
          }
        }, 0);
      }
    },
    [
      closeSlashMenu,
      isTouchComposer,
      refreshAtMenuForView,
      refreshSlashMenuForMobile,
      refreshSlashMenuForView,
      setMobileText,
      setSlashMenu,
    ],
  );
  const insertText = useCallback(
    (text: string, options?: WebShellComposerTextOptions) => {
      if (text && options?.suppressSessionSuggestion)
        suppressSuggestionRef.current = true;
      applyTextEdit(text, options);
    },
    [applyTextEdit],
  );
  const replaceTextRange = useCallback(
    (from: number, to: number, text: string) =>
      applyTextEdit(text, undefined, { from, to }),
    [applyTextEdit],
  );

  // Touch editing-row keys. The direction keys stay live without a
  // suggestion (caret navigation the soft keyboard lacks); Up/Down mirror
  // desktop ArrowUp/ArrowDown for prompt/shell history recall at single-line
  // or document-edge boundaries, and Right doubles as the desktop ArrowRight
  // follow-up accept.
  const pressEditingKey = useCallback(
    (key: 'up' | 'down' | 'right' | 'slash' | 'at') => {
      if (!isTouchComposer || composingRef.current) return;
      const el = expandedTextareaRef.current ?? mobileTextareaRef.current;
      if (!el) return;
      const text = mobileTextRef.current;
      mirrorHostsRef.current.add(el);
      if (key === 'right') {
        verticalColumnRef.current = null;
        verticalLineStartRef.current = null;
        const followup = followupStateRef.current;
        const completion = followup?.isVisible && followup.suggestion;
        if (
          completion &&
          !text &&
          !el.value &&
          !followupBlockedRef.current &&
          !slashMenuRef.current
        ) {
          historyBrowseActiveRef.current = false;
          setMobileText(completion);
          const restoreCaret = () => {
            programmaticSelectionRef.current = [
              completion.length,
              completion.length,
            ];
            el.setSelectionRange(completion.length, completion.length);
            revealCaret(el, completion, completion.length);
          };
          if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(restoreCaret);
          } else {
            window.setTimeout(restoreCaret, 0);
          }
          el.focus();
          onAcceptFollowupRef.current?.('right', { skipOnAccept: true });
          return;
        }
      }
      if (key === 'at') {
        const { selectionStart, selectionEnd } = el;
        if (
          selectionStart === selectionEnd &&
          text.charAt(selectionStart - 1) === '@' &&
          refreshAtMenuForTextarea(text, selectionStart, selectionEnd)
        ) {
          return;
        }
        insertText('@');
        const [caret] = mobileSelectionRef.current;
        if (
          refreshAtMenuForTextarea(mobileTextRef.current, caret, caret, true)
        ) {
          closeSlashMenu();
        }
        return;
      }
      if (key === 'slash') {
        verticalColumnRef.current = null;
        closeAtMenu();
        insertText('/');
        return;
      }
      const start = el.selectionStart ?? text.length;
      const end = el.selectionEnd ?? start;
      if (key === 'right') {
        // A grapheme step skips visual-line enumeration. Only the bounded
        // viewport reveal below may measure (and cache) the current layout.
        const target = computeCaretTarget(text, start, end, 'right');
        programmaticSelectionRef.current = [target, target];
        el.focus();
        el.setSelectionRange(target, target);
        revealCaret(el, text, target);
        return;
      }
      const canRecallHistory =
        shellModeRef.current || arrowKeyHistoryEnabledRef.current;
      const history = shellModeRef.current
        ? shellHistoryActionsRef.current
        : historyActionsRef.current;
      const isBrowsingHistory =
        canRecallHistory && historyBrowseActiveRef.current;
      if (!isBrowsingHistory && moveAtSelection(key)) return;
      if (!isBrowsingHistory && slashMenuRef.current) {
        moveSlashCompletionSelection(key);
        return;
      }
      if (isBrowsingHistory) {
        closeSlashMenu();
      }
      // Up/down measures nearby visual lines and updates the preferred
      // column. Horizontal moves and insertions clear it above.
      // At a wrap boundary the anchor is the line the last vertical move
      // landed on, not the line of the character after the caret.
      const caret = el.selectionDirection === 'backward' ? start : end;
      const preFocusLayout = readTouchLayout(el);
      const anchor =
        verticalLayoutKeyRef.current === preFocusLayout.fingerprint
          ? (verticalLineStartRef.current ?? caret)
          : caret;
      const lineStarts = visualLineStartsAround(
        el,
        text,
        anchor,
        preFocusLayout,
      );
      const currentIndex = lineIndexAt(lineStarts, anchor);
      const hasPrevRow = currentIndex > 0;
      const hasNextRow =
        currentIndex + 1 < lineStarts.length &&
        !(
          currentIndex + 1 === lineStarts.length - 1 &&
          lineStarts[currentIndex + 1] === text.length &&
          text[text.length - 1] !== '\n'
        );
      const isSingleVisualLine = !hasPrevRow && !hasNextRow;
      const isPagingHistory = isBrowsingHistory && history.isNavigating();
      const atHistoryBoundary =
        start === end &&
        ((isPagingHistory && !text.includes('\n')) ||
          isSingleVisualLine ||
          (key === 'up'
            ? !hasPrevRow && caret === 0
            : !hasNextRow && caret === text.length));

      if (atHistoryBoundary) {
        const applyMobileHistoryEntry = (nextText: string) => {
          verticalColumnRef.current = null;
          verticalLineStartRef.current = null;
          verticalLayoutKeyRef.current = null;
          closeSlashMenu();
          clearRestoredComposerTags();
          onDraftReplacedRef.current?.();
          setMobileText(nextText);
          const restoreCaret = () => {
            if (!el.isConnected) return;
            programmaticSelectionRef.current = [
              nextText.length,
              nextText.length,
            ];
            el.setSelectionRange(nextText.length, nextText.length);
            revealCaret(el, nextText, nextText.length);
          };
          if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(restoreCaret);
          } else {
            window.setTimeout(restoreCaret, 0);
          }
          el.focus();
        };

        if (key === 'up') {
          if (
            !shellModeRef.current &&
            queuedMessagesRef.current.length > 0 &&
            onPopQueuedMessagesRef.current?.()
          ) {
            return;
          }
          if (canRecallHistory) {
            const isPagingHistory = history.isNavigating();
            if (!isPagingHistory) {
              saveCurrentDraftRef.current();
              void syncRemoteHistoryRef.current(
                shellModeRef.current ? 'shell' : 'prompt',
              );
            }
            const prev = history.navigateUp(text);
            if (prev !== null) {
              if (!isPagingHistory) {
                parkHistoryQuotes(
                  historyParkedQuotesRef,
                  shellModeRef.current,
                  qRef.current.getReplyQuotes,
                );
              }
              rememberHistoryDraftTags();
              historyBrowseActiveRef.current = true;
              applyMobileHistoryEntry(qRef.current.decodeHistory(prev));
              return;
            }
          }
        } else if (canRecallHistory) {
          const next = history.navigateDown();
          if (next !== null) {
            const returningToDraft = !history.isNavigating();
            historyBrowseActiveRef.current = !returningToDraft;
            if (returningToDraft) {
              restoreParkedHistoryQuotes(
                historyParkedQuotesRef,
                shellModeRef.current,
                qRef.current.replaceReplyQuotes,
              );
              applyMobileHistoryEntry(next);
            } else {
              applyMobileHistoryEntry(qRef.current.decodeHistory(next));
            }
            if (returningToDraft) {
              restoreHistoryDraftTags();
            }
            return;
          }
        }
      }

      const column =
        verticalColumnRef.current ??
        caretGraphemeColumn(text, anchor, lineStarts);
      const targetIndex = Math.max(
        0,
        Math.min(lineStarts.length - 1, currentIndex + (key === 'up' ? -1 : 1)),
      );
      const target = computeCaretTarget(
        text,
        anchor,
        anchor,
        key,
        lineStarts,
        column,
        el.selectionDirection,
      );
      verticalColumnRef.current = column;
      // A soft-wrap clamp can equal the next line's start; lineIndexAt(target)
      // would then remember that next line instead of the actual destination.
      verticalLineStartRef.current = lineStarts[targetIndex];
      verticalLayoutKeyRef.current = preFocusLayout.fingerprint;
      programmaticSelectionRef.current = [target, target];
      const wasFocused = getShadowAwareActiveElement(el) === el;
      el.focus();
      el.setSelectionRange(target, target);
      // Reveal after focus: focus-linked styles can change the layout when
      // focusing an unfocused textarea.
      revealCaret(el, text, target, wasFocused ? preFocusLayout : undefined);
    },
    [
      clearRestoredComposerTags,
      closeAtMenu,
      closeSlashMenu,
      insertText,
      isTouchComposer,
      moveAtSelection,
      moveSlashCompletionSelection,
      refreshAtMenuForTextarea,
      rememberHistoryDraftTags,
      restoreHistoryDraftTags,
      setMobileText,
      syncRemoteHistoryRef,
    ],
  );

  const resetVerticalColumn = useCallback(() => {
    const el = expandedTextareaRef.current ?? mobileTextareaRef.current;
    const programmatic = programmaticSelectionRef.current;
    if (
      el &&
      programmatic &&
      el.selectionStart === programmatic[0] &&
      el.selectionEnd === programmatic[1]
    ) {
      return;
    }
    verticalColumnRef.current = null;
    verticalLineStartRef.current = null;
    verticalLayoutKeyRef.current = null;
  }, []);

  const getText = useCallback(() => {
    if (isTouchComposer) return mobileTextRef.current;
    return viewRef.current?.state.doc.toString() ?? '';
  }, [isTouchComposer]);

  const getTextBeforeCaret = useCallback(() => {
    if (isTouchComposer) {
      const current = mobileTextRef.current;
      const el = expandedTextareaRef.current ?? mobileTextareaRef.current;
      const start = el ? el.selectionStart : current.length;
      return current.slice(0, start);
    }
    const view = viewRef.current;
    if (!view) return '';
    return view.state.doc.sliceString(0, view.state.selection.main.from);
  }, [isTouchComposer]);
  const saveDraftToHistory = useCallback(
    (kind: 'prompt' | 'shell', includeQuotes = kind === 'prompt') => {
      if (!composerMountedRef.current) return;
      const text = withoutRestoredSnapshots(
        getText(),
        restoredInputAnnotationsRef.current,
        getKnownPreviewTexts(),
      );
      const entry = qRef.current.encodeHistory(text, includeQuotes);
      if (!entry.trim()) return;
      const history =
        kind === 'shell'
          ? shellHistoryActionsRef.current
          : historyActionsRef.current;
      history.push(entry, {
        keepLocalOnRemoteMiss: true,
        recordUsage: false,
      });
      const remoteEnabled =
        kind === 'shell'
          ? shellRemoteHistoryEnabledRef.current
          : remoteHistoryEnabledRef.current;
      if (!remoteEnabled || entry.length > MAX_INPUT_HISTORY_ENTRY_CHARS)
        return;
      const target = inputHistoryTargetRef.current;
      const recordInputHistory =
        workspaceRef.current?.actions?.recordInputHistory;
      if (!target || typeof recordInputHistory !== 'function') return;
      void recordInputHistory({
        kind,
        entry,
        workspaceId: target.workspaceId,
        recordUsage: false,
      }).catch(() => {});
    },
    [getKnownPreviewTexts, getText],
  );

  const saveCurrentDraftToHistory = useCallback(() => {
    saveDraftToHistory(shellModeRef.current ? 'shell' : 'prompt');
  }, [saveDraftToHistory]);

  const setText = useCallback(
    (rawText: string, options?: ComposerTextReplacementOptions) => {
      if (!options?.prepend) clearAsset();
      if (options?.exitShellMode && shellModeRef.current) {
        shellModeRef.current = false;
        setShellMode(false);
      }
      historyBrowseActiveRef.current = false;
      const text = qRef.current.prepareRestore(
        rawText,
        (options?.allowQuotes ?? true) && !shellModeRef.current,
      );
      if (isTouchComposer) {
        // Unlike the CodeMirror path, no focus: on touch devices a
        // programmatic focus would pop the virtual keyboard unexpectedly.
        dismissedMobileSlashVersionRef.current = null;
        const nextText = options?.prepend
          ? `${text}${mobileTextRef.current}`
          : text;
        mobileSelectionRef.current = [text.length, text.length];
        pendingMobileCaretRef.current = options?.prepend ? text.length : null;
        setMobileText(nextText);
        closeAtMenu();
        refreshSlashMenuForMobile(nextText, text.length, text.length);
        return;
      }
      const view = viewRef.current;
      if (!view) return;
      const prepending = options?.prepend === true && view.state.doc.length > 0;
      if (restoredInputAnnotationsRef.current.length > 0) {
        const currentText = view.state.doc.toString();
        const nextText = prepending ? `${text}${currentText}` : text;
        if (currentText !== nextText) {
          restoredInputAnnotationsRef.current =
            mapRestoredInputAnnotationsAfterTextChange(
              restoredInputAnnotationsRef.current,
              currentText,
              nextText,
            );
          skipNextRestoredAnnotationMappingRef.current = true;
        }
      }
      view.dispatch({
        changes: prepending
          ? { from: 0, insert: text }
          : { from: 0, to: view.state.doc.length, insert: text },
        effects: withPromptLinkFillEffect(
          prepending ? null : clearInlineTagsEffect.of(),
          options,
        ),
        selection: { anchor: text.length },
        scrollIntoView: true,
        annotations: options?.isolateHistory ? [isolateHistory.of('full')] : [],
      });
      view.focus();
    },
    [
      clearAsset,
      closeAtMenu,
      isTouchComposer,
      refreshSlashMenuForMobile,
      setMobileText,
      setShellMode,
    ],
  );

  const fillShellHistoryCommand = useCallback(
    (text: string) => {
      setText(text);
      focus();
    },
    [focus, setText],
  );

  const removeInlineTags = useCallback(
    (predicate?: (tag: WebShellComposerTag) => boolean) => {
      const view = viewRef.current;
      if (!view) return;
      if (!historyBrowseActiveRef.current) restoreDeferredDraftReferences();
      removeInlineTagsFromView(view, predicate);
    },
    [restoreDeferredDraftReferences],
  );

  const clear = useCallback(
    (options?: { text?: boolean; tags?: boolean }) => {
      const clearTextOpt = options?.text ?? true;
      const clearTags = options?.tags ?? true;
      if (clearTags) clearAsset();
      if (clearTextOpt) historyBrowseActiveRef.current = false;
      const view = viewRef.current;
      if (clearTextOpt && view && view.state.doc.length > 0) {
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: '' },
          effects: clearInlineTagsEffect.of(),
        });
      }
      if (clearTextOpt && isTouchComposer) {
        setMobileText('');
        mobileSelectionRef.current = [0, 0];
        pendingMobileCaretRef.current = null;
        setSlashMenu(null);
        closeAtMenu();
      }
      if (clearTextOpt) {
        restoredInputAnnotationsRef.current = [];
        resetImageIngestion();
        forgetDraftAttachments(draftIdentityRef.current.storageKey);
      }
      if (clearTags) {
        composerTagsRef.current = [];
        setComposerTags([]);
        qRef.current.clearReplyQuotes();
        if (persistFileReferencesRef.current) scheduleDraftSaveRef.current();
        if (!clearTextOpt) {
          removeInlineTags();
        }
      }
    },
    [
      clearAsset,
      closeAtMenu,
      forgetDraftAttachments,
      isTouchComposer,
      removeInlineTags,
      resetImageIngestion,
      setComposerTags,
      setMobileText,
      setSlashMenu,
    ],
  );
  const clearText = useCallback(() => {
    clear({ text: true, tags: false });
  }, [clear]);
  const clearAttachments = useCallback(() => {
    for (const image of pastedImagesRef.current) discardPastedImage(image);
    pastedImagesRef.current = [];
    pastedFilesRef.current = [];
    restoredInputAnnotationsRef.current = [];
    setPastedImages([]);
    setPastedFiles([]);
    resetImageIngestion();
    forgetDraftAttachments(draftIdentityRef.current.storageKey);
  }, [forgetDraftAttachments, resetImageIngestion]);
  const addTags = useCallback(
    (
      tags: readonly WebShellComposerTag[],
      tagOptions?: WebShellComposerTagOptions,
    ) => {
      if (tags.length === 0) return;
      // The textarea backend has no inline tag chips; inline requests fall
      // through to the top placement below.
      if (tagOptions?.placement === 'inline' && !isTouchComposer) {
        const view = viewRef.current;
        if (!view) return;
        const appendToEnd = tagOptions.position === 'end';
        const selection = view.state.selection.main;
        const insertAt = appendToEnd ? view.state.doc.length : selection.from;
        const replaceTo = appendToEnd ? view.state.doc.length : selection.to;
        // The mention parser needs a boundary before `@`, so separate an
        // appended reference from preceding non-whitespace text.
        const separator =
          appendToEnd &&
          view.state.doc.length > 0 &&
          !/\s/.test(view.state.doc.sliceString(view.state.doc.length - 1))
            ? ' '
            : '';
        let at = insertAt + separator.length;
        const ranges: InlineTagRange[] = [];
        const insert = tags
          .map((tag) => {
            const tagText = serializeComposerTag(tag);
            const range: InlineTagRange = {
              from: at,
              to: at + tagText.length,
              tag,
            };
            if (appendToEnd && tag.kind === 'session') {
              range.sessionPrefix = ranges.length ? '' : separator;
            }
            ranges.push(range);
            at += tagText.length + 1;
            return tagText;
          })
          .join(' ');
        const text = insert ? `${separator}${insert} ` : '';
        view.dispatch({
          changes: { from: insertAt, to: replaceTo, insert: text },
          effects:
            ranges.length > 0
              ? ranges.map((range) =>
                  addInlineTagEffect.of({
                    ...range,
                    tag: resolveComposerTagIcon(range.tag),
                  }),
                )
              : undefined,
          // End placement serves async completions (uploads): never move the
          // caret or scroll the viewport while the user types elsewhere.
          selection: appendToEnd
            ? undefined
            : { anchor: insertAt + text.length },
          scrollIntoView: !appendToEnd,
        });
        // An asynchronous completion (upload) must not steal focus from
        // whatever control the user moved to while it was in flight.
        if (!appendToEnd || view.hasFocus) view.focus();
        return;
      }
      addTopTags(tags);
    },
    [addTopTags, isTouchComposer, resolveComposerTagIcon],
  );
  const restoreInlineTags = useCallback(
    (tags: readonly WebShellComposerTag[]) => {
      const view = viewRef.current;
      if (!view || tags.length === 0) return;
      const ranges = planInlineTagRestore(
        view.state.doc.toString(),
        getInlineComposerTagPlacements(view),
        tags,
        getComposerTagSerialized,
      );
      if (ranges.length > 0) {
        view.dispatch({
          effects: ranges.map(({ from, to, tag }) =>
            addInlineTagEffect.of({
              from,
              to,
              tag: resolveComposerTagIcon(tag),
            }),
          ),
        });
      }
    },
    [resolveComposerTagIcon],
  );
  const restoreInlineTagPlacements = useCallback(
    (placements: readonly InlineTagPlacement[]) => {
      const view = viewRef.current;
      if (!view || placements.length === 0) return;
      const ranges = planInlineTagPlacementRestore(
        view.state.doc.toString(),
        getInlineComposerTagPlacements(view),
        placements,
        getComposerTagSerialized,
      );
      if (ranges.length > 0) {
        view.dispatch({
          effects: ranges.map(({ from, to, tag }) =>
            addInlineTagEffect.of({
              from,
              to,
              tag: resolveComposerTagIcon(tag),
            }),
          ),
        });
      }
    },
    [resolveComposerTagIcon],
  );

  const insertQuote = useCallback(
    (tag: WebShellComposerTag, options?: { focus?: boolean }): boolean => {
      if (disabledRef.current) return false;
      if (shellModeRef.current) {
        emitImageIngestionNotice('warning', t('composer.quote.shellMode'));
        return false;
      }
      // The textarea backend has no inline chips: the quote rides as a top
      // tag, like every other inline request there.
      if (isTouchComposer) {
        addTags([tag]);
        return true;
      }
      const view = viewRef.current;
      if (!view) return false;
      // The synchronous gesture callers focus the composer; the
      // asynchronous ask-in-side-task delivery opts out, so a quote that
      // arrives seconds after the click never steals focus — or the
      // viewport — from the control the user moved to (the rule the
      // end-placed upload completions above already follow).
      const focus = options?.focus !== false;
      const { doc } = view.state;
      const tagText = serializeComposerTag(tag);
      // Line breaks stay document text outside the chip range: the chip's
      // slice must equal its serialized form for the submit annotations,
      // and the trailing break keeps the user's next command on its own
      // line.
      const lineBreak =
        doc.length === 0 || doc.sliceString(doc.length - 1) === '\n'
          ? ''
          : '\n';
      const from = doc.length + lineBreak.length;
      const insert = `${lineBreak}${tagText}\n`;
      view.dispatch({
        changes: { from: doc.length, insert },
        effects: addInlineTagEffect.of({
          from,
          to: from + tagText.length,
          tag: resolveComposerTagIcon(tag),
        }),
        selection: { anchor: doc.length + insert.length },
        scrollIntoView: focus,
      });
      if (focus) view.focus();
      return true;
    },
    [
      addTags,
      emitImageIngestionNotice,
      isTouchComposer,
      resolveComposerTagIcon,
      t,
    ],
  );

  const removeTopTag = useCallback(
    (id: string) => {
      if (assetRef.current?.id === id) return clearAsset();
      setComposerTags((current) => {
        const next = current.filter(
          (tag) => tag.id !== id || tag.removable === false,
        );
        return next.length === current.length ? current : next;
      });
      removeInlineTags((tag) => tag.id === id && tag.removable !== false);
    },
    [assetRef, clearAsset, removeInlineTags, setComposerTags],
  );
  const hasInput = useCallback(() => {
    const text = isTouchComposer
      ? mobileTextRef.current
      : (viewRef.current?.state.doc.toString() ?? '');
    return (
      text.trim().length > 0 ||
      !!assetRef.current ||
      composerTagsRef.current.length > 0 ||
      quoteState.replyQuotesRef.current.length > 0 ||
      pastedImagesRef.current.length > 0 ||
      pastedFilesRef.current.length > 0
    );
  }, [assetRef, isTouchComposer, quoteState.replyQuotesRef]);
  const hasAttachments = useCallback(() => {
    if (!historyBrowseActiveRef.current) restoreDeferredDraftReferences();
    const inlineTags = viewRef.current
      ? getInlineComposerTags(viewRef.current)
      : [];
    return (
      inlineTags.length > 0 ||
      !!assetRef.current ||
      composerTagsRef.current.length > 0 ||
      pastedImagesRef.current.length > 0 ||
      pastedFilesRef.current.length > 0
    );
  }, [assetRef, restoreDeferredDraftReferences]);
  const submit = useCallback(
    (input?: WebShellComposerInput) => {
      const view = viewRef.current;
      if (!view && !isTouchComposer) return;
      if (
        !input?.forceSlash &&
        input?.tags === undefined &&
        (input?.text !== undefined || input?.tagPlacement === 'inline') &&
        !historyBrowseActiveRef.current
      ) {
        restoreDeferredDraftReferences();
      }
      const inlineTags = view ? getInlineComposerTags(view) : [];
      if (input?.tagPlacement === 'inline') {
        const text = input.text ?? '';
        submitTextRef.current(view, text, input.tags ?? inlineTags, input);
        return;
      }
      if (
        input?.text !== undefined &&
        input.tags === undefined &&
        inlineTags.length > 0
      ) {
        submitTextRef.current(view, input.text, inlineTags, input);
        return;
      }
      submitTextRef.current(view, input?.text, input?.tags, input);
    },
    [isTouchComposer, restoreDeferredDraftReferences],
  );

  const selectFollowupChip = useCallback(
    (text: string, commitAccepted: () => void): boolean => {
      if (submitGuardsBlock() || submitPreparingRef.current) return false;
      // Only the touch/textarea backend needs the mobile mirror: it never has
      // an EditorView, so reading `viewRef` alone would let a chip clicked
      // after the user typed commit the stale suggestion. The CodeMirror path
      // keeps its original view-only guard.
      const readDraft = () =>
        isTouchComposer
          ? mobileTextRef.current
          : viewRef.current?.state.doc.toString();
      const draftAtSubmit = readDraft();
      const submissionIdentity = composerIdentityRef.current;
      let committed = false;
      const commit = () => {
        if (committed) return;
        committed = true;
        if (
          composerMountedRef.current &&
          composerIdentityRef.current.promptHistoryStorageKey ===
            submissionIdentity.promptHistoryStorageKey
        ) {
          historyActionsRef.current.push(text);
        } else {
          pushInputHistoryEntry(
            submissionIdentity.promptHistoryStorageKey,
            text,
            submissionIdentity.promptHistoryFallbackStorageKey,
          );
          return;
        }
        const currentDraft = readDraft();
        if (currentDraft !== undefined && currentDraft !== draftAtSubmit)
          return;
        commitAccepted();
      };
      onDraftReplacedRef.current?.();
      const accepted = onSubmitRef.current(text, undefined, undefined, commit);
      if (accepted !== false) commit();
      return committed;
    },
    [isTouchComposer, submitGuardsBlock],
  );

  const retryLast = useCallback(() => {
    if (submitGuardsBlock()) return;
    const last = historyActionsRef.current.getLastEntry(
      (e) => !e.startsWith('/') && !e.startsWith('!'),
    );
    if (!last) return;
    onDraftReplacedRef.current?.();
    const accepted = onSubmitRef.current(last);
    if (accepted === false) return;
    for (const image of pastedImagesRef.current) discardPastedImage(image);
    pastedImagesRef.current = [];
    pastedFilesRef.current = [];
    restoredInputAnnotationsRef.current = [];
    setPastedImages([]);
    setPastedFiles([]);
    forgetDraftAttachments(draftIdentityRef.current.storageKey);
  }, [forgetDraftAttachments, submitGuardsBlock]);

  const replaceEditorText = useCallback(
    (text: string) => {
      if (isTouchComposer) {
        setMobileText(text);
        mobileSelectionRef.current = [text.length, text.length];
        pendingMobileCaretRef.current = null;
        setSlashMenu(null);
        return;
      }
      const view = viewRef.current;
      if (!view) return;
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: text },
        selection: { anchor: text.length },
        scrollIntoView: true,
      });
    },
    [isTouchComposer, setMobileText, setSlashMenu],
  );

  // ---- composerInput sync ----
  useEffect(() => {
    const input = composerInputRef.current;
    if (!input) return;
    clearAsset();
    const view = viewRef.current;
    if (!view && !isTouchComposer) return;
    if (
      input.text &&
      !qRef.current.canAcceptInputQuotes(
        input.text,
        Boolean(input.clearAttachments),
      )
    ) {
      return;
    }
    historyBrowseActiveRef.current = false;
    const draft = draftIdentityRef.current;
    let cancelled = false;
    const submitWhenReady = async (
      scheduledDoc: EditorView['state']['doc'] | undefined,
      scheduledTextVersion: number,
    ) => {
      await activeDraftAttachmentRestoreRef.current?.loaded;
      if (
        !cancelled &&
        draftIdentityRef.current === draft &&
        (view
          ? view.state.doc === scheduledDoc
          : mobileTextVersionRef.current === scheduledTextVersion) &&
        qRef.current.replyQuotesRevisionRef.current === quotesRevisionAtSchedule
      ) {
        if (input.forceSlash || input.preserveDraft) {
          submit({
            ...(input.forceSlash ? { forceSlash: true } : {}),
            ...(input.preserveDraft ? { preserveDraft: true } : {}),
          });
        } else {
          submitTextRef.current(view);
        }
      }
    };

    if (input.clearAttachments) {
      qRef.current.clearReplyQuotes();
      setComposerTags([]);
      for (const image of pastedImagesRef.current) discardPastedImage(image);
      pastedImagesRef.current = [];
      pastedFilesRef.current = [];
      restoredInputAnnotationsRef.current = [];
      setPastedImages([]);
      setPastedFiles([]);
      forgetDraftAttachments(draftIdentityRef.current.storageKey);
    }

    const tagPlacement = input.tagPlacement ?? 'top';
    if (input.tags !== undefined) {
      if (tagPlacement === 'top') setComposerTags([...input.tags]);
      else setComposerTags([]);
    }
    const decodedText = input.text && qRef.current.decodeInput(input.text);
    const quotesRevisionAtSchedule =
      qRef.current.replyQuotesRevisionRef.current;
    if (!view) {
      // Mobile textarea backend: inline tag chips are not supported, so
      // inline tags fall back to the top placement and only the plain text
      // is seeded. No programmatic focus — that would pop the virtual
      // keyboard outside a user gesture.
      if (input.tags !== undefined && tagPlacement === 'inline') {
        setComposerTags([...input.tags]);
      }
      if (decodedText !== undefined) {
        setMobileText(decodedText);
        mobileSelectionRef.current = [decodedText.length, decodedText.length];
        pendingMobileCaretRef.current = null;
        setSlashMenu(null);
      }
      const scheduledTextVersion = mobileTextVersionRef.current;
      let submitTimer: number | null = null;
      if (input.submit) {
        submitTimer = window.setTimeout(() => {
          void submitWhenReady(undefined, scheduledTextVersion);
        }, 0);
      }
      return () => {
        cancelled = true;
        if (submitTimer !== null) {
          window.clearTimeout(submitTimer);
        }
      };
    }
    if (decodedText !== undefined || tagPlacement === 'inline') {
      const inlineTags =
        tagPlacement === 'inline' ? [...(input.tags ?? [])] : [];
      const inlineText = inlineTags.map(serializeComposerTag).join(' ');
      const baseText = decodedText ?? view.state.doc.toString();
      const nextText =
        tagPlacement === 'inline'
          ? inlineText && baseText
            ? `${inlineText} ${baseText}`
            : inlineText || baseText
          : (decodedText ?? '');
      const replaceDoc = decodedText !== undefined || inlineText !== '';
      const effects: StateEffect<unknown>[] = [clearInlineTagsEffect.of()];
      if (inlineTags.length > 0) {
        let from = 0;
        for (const tag of inlineTags) {
          const tagText = serializeComposerTag(tag);
          effects.push(
            addInlineTagEffect.of({
              from,
              to: from + tagText.length,
              tag: resolveComposerTagIcon(tag),
            }),
          );
          from += tagText.length + 1;
        }
      }
      view.dispatch({
        ...(replaceDoc
          ? {
              changes: { from: 0, to: view.state.doc.length, insert: nextText },
              selection: { anchor: nextText.length },
            }
          : {}),
        effects,
        scrollIntoView: true,
      });
    } else {
      view.dispatch({ effects: clearInlineTagsEffect.of() });
    }
    if (
      (decodedText !== undefined || input.submit) &&
      !isCoarsePointerDevice()
    ) {
      view.focus();
    }
    const scheduledDoc = view.state.doc;
    const scheduledTextVersion = mobileTextVersionRef.current;
    let submitTimer: number | null = null;
    if (input.submit) {
      submitTimer = window.setTimeout(() => {
        void submitWhenReady(scheduledDoc, scheduledTextVersion);
      }, 0);
    }
    return () => {
      cancelled = true;
      if (submitTimer !== null) {
        window.clearTimeout(submitTimer);
      }
    };
  }, [
    composerInputVersion,
    clearAsset,
    forgetDraftAttachments,
    isTouchComposer,
    resolveComposerTagIcon,
    setComposerTags,
    setMobileText,
    setSlashMenu,
    submit,
  ]);

  useComposerContinuation(
    continuationDraft,
    composerTags,
    setComposerTags,
    getText,
    setText,
  );

  // ---- Search state ----

  const closeSearch = useCallback(
    (restoreDraft: boolean, keepFocus = true) => {
      if (restoreDraft) {
        replaceEditorText(searchDraftRef.current);
      }
      searchModeRef.current = false;
      searchQueryRef.current = '';
      setSearchMode(false);
      setSearchQuery('');
      setSearchItems([]);
      setSearchActiveIndex(0);
      if (keepFocus) focus();
    },
    [focus, replaceEditorText],
  );

  useEffect(() => {
    if (!searchMode) return;
    const onPointerOutside = (event: Event) => {
      if (event instanceof MouseEvent && event.button !== 0) return;
      if (event.defaultPrevented) return;
      const panel = searchUiRef.current;
      const target = event.target;
      if (panel && target instanceof Node && !panel.contains(target)) {
        closeSearch(true, false);
      }
    };
    window.addEventListener('mousedown', onPointerOutside);
    window.addEventListener('touchstart', onPointerOutside);
    return () => {
      window.removeEventListener('mousedown', onPointerOutside);
      window.removeEventListener('touchstart', onPointerOutside);
    };
  }, [searchMode, closeSearch]);

  const submitSearchMatch = useCallback(
    (match: string) => {
      if (submitGuardsBlock() || pastedFilesRef.current.some(isPastedTable))
        return;
      const view = viewRef.current;
      if (!view && !isTouchComposer) return;
      closeSearch(false);
      if (!shellModeRef.current) {
        restoreSelectedHistoryMatch(match);
        submitTextRef.current(view);
        return;
      }
      const text = match.trim();
      if (!text) return;
      const images = pastedImagesRef.current;
      const files = pastedFilesRef.current;
      // Managed shell admission is asynchronous, so the selected match stays
      // in the editor as the live draft until the host accepts; a refused
      // admission never calls this and leaves the draft intact. Capture the
      // submitted draft identity and revision so a late acceptance never
      // clears newer edits the user typed while admission was pending.
      const draftStorageKey = draftIdentityRef.current.storageKey;
      let editsAtSubmit: number | undefined;
      let armed = false;
      let committed = false;
      const commitAccepted = () => {
        if (committed) return;
        committed = true;
        shellHistoryActionsRef.current.push(text);
        shellHistoryActionsRef.current.reset();
        historyDraftComposerTagsRef.current.shell = null;
        const currentView = viewRef.current;
        const editorText = currentView
          ? currentView.state.doc.toString()
          : mobileTextRef.current;
        if (
          armed &&
          (draftIdentityRef.current.storageKey !== draftStorageKey ||
            editorText !== match ||
            (draftStorageKey !== undefined &&
              composerDraftEdits.get(draftStorageKey) !== editsAtSubmit))
        ) {
          return;
        }
        if (oneShotShellModeRef.current) setShellMode(false);
        for (const image of images) discardPastedImage(image);
        pastedImagesRef.current = [];
        pastedFilesRef.current = [];
        restoredInputAnnotationsRef.current = [];
        setPastedImages([]);
        setPastedFiles([]);
        forgetDraftAttachments(draftStorageKey);
        replaceEditorText('');
        scheduleTouchKeyboardDismiss();
      };
      const accepted = onSubmitRef.current(
        `!${text}`,
        images.length > 0 ? [...images] : undefined,
        files.length > 0 ? [...files] : undefined,
        commitAccepted,
        { shellMode: true },
      );
      if (accepted === false) {
        restoreSelectedHistoryMatch(match);
        // The restore armed the browse flag (and so skipped scheduling a
        // save), but a rejected submit leaves the entry as the live draft:
        // re-arm persistence and schedule the save explicitly.
        historyBrowseActiveRef.current = false;
        scheduleDraftSaveRef.current();
        armed = true;
        editsAtSubmit = draftStorageKey
          ? composerDraftEdits.get(draftStorageKey)
          : undefined;
        return;
      }
      commitAccepted();
    },
    [
      closeSearch,
      forgetDraftAttachments,
      isTouchComposer,
      replaceEditorText,
      restoreSelectedHistoryMatch,
      scheduleTouchKeyboardDismiss,
      setShellMode,
      submitGuardsBlock,
    ],
  );

  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    // While an IME is composing, keys belong to the IME. For example, Enter
    // commits the candidate instead of submitting the history search.
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      closeSearch(true);
    } else if (e.key === 'Tab') {
      e.preventDefault();
      const match = searchMatches[searchActiveIndex];
      if (match) {
        restoreSelectedHistoryMatch(match);
      }
      closeSearch(false);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const match = searchMatches[searchActiveIndex];
      if (match) {
        if (isTouchComposer) {
          // The touch keyboard's search key must never send an old prompt
          // without the explicit per-row send action.
          restoreSelectedHistoryMatch(match);
          closeSearch(false);
        } else {
          submitSearchMatch(match);
        }
      } else {
        closeSearch(false);
      }
    } else if (e.key === 'ArrowDown' || (e.key === 'r' && e.ctrlKey)) {
      e.preventDefault();
      if (searchMatches.length > 0) {
        setSearchActiveIndex((index) => (index + 1) % searchMatches.length);
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (searchMatches.length > 0) {
        setSearchActiveIndex(
          (index) => (index - 1 + searchMatches.length) % searchMatches.length,
        );
      }
    } else if (
      e.altKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.shiftKey &&
      !shellModeRef.current &&
      // Resolve one character from the active OS layout, not from code OR key:
      // the physical QWERTY-P position emits 'l' under Dvorak. When the API is
      // unavailable or the current physical key has no mapping, only a plain P
      // or the US Option+P spelling ('π', KeyP) is admitted; other characters
      // at that physical position are not shortcuts.
      (keyboardLayoutRef.current?.has(e.code)
        ? keyboardLayoutRef.current.get(e.code) === 'p'
        : e.key.toLowerCase() === 'p' || (e.code === 'KeyP' && e.key === 'π'))
    ) {
      const active = searchItems[searchActiveIndex];
      if (active) {
        e.preventDefault();
        toggleHistoryPin(active.item.text, !active.item.pinned);
      }
    } else if (
      e.altKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !shellModeRef.current &&
      // Apple keyboards report their "delete" key as Backspace, so honour it
      // too — but only with an empty query. While the user is typing,
      // Alt+Backspace stays the delete-word-backward editing gesture.
      (e.key === 'Delete' ||
        (e.key === 'Backspace' && searchQueryRef.current === ''))
    ) {
      const active = searchItems[searchActiveIndex];
      if (active) {
        e.preventDefault();
        deleteHistoryEntry(active.item.text);
      }
    }
  };
  const runHistorySearch = (q: string) => {
    setSearchItems(getSearchMatches(q));
    setSearchActiveIndex(0);
  };

  const handleSearchInput = (e: React.ChangeEvent<HTMLInputElement>) => {
    const q = e.target.value;
    setSearchQuery(q);
    if ((e.nativeEvent as InputEvent).isComposing) return;
    runHistorySearch(q);
  };

  const handleSearchCompositionEnd = (
    e: React.CompositionEvent<HTMLInputElement>,
  ) => {
    const q = e.currentTarget.value;
    setSearchQuery(q);
    runHistorySearch(q);
  };

  const removeImage = useCallback(
    (index: number) => {
      const image = pastedImagesRef.current[index];
      if (image) discardPastedImage(image);
      const next = pastedImagesRef.current.filter((_, idx) => idx !== index);
      pastedImagesRef.current = next;
      setPastedImages(next);
      syncDraftAttachments(draftIdentityRef.current.storageKey);
    },
    [syncDraftAttachments],
  );

  const removeFile = useCallback(
    (index: number) => {
      const next = pastedFilesRef.current.filter((_, idx) => idx !== index);
      pastedFilesRef.current = next;
      setPastedFiles(next);
      syncDraftAttachments(draftIdentityRef.current.storageKey);
    },
    [syncDraftAttachments],
  );

  /**
   * Moves a folded paste into the editor: the card disappears and the text
   * lands at the caret as one undoable edit. There is no way back, so this is
   * the user's explicit choice rather than a toggle.
   */
  const expandPastedText = useCallback(
    (index: number) => {
      const file = pastedFilesRef.current[index];
      if (!file || file.text === undefined) return;
      const view = viewRef.current;
      if (view) {
        view.dispatch({
          ...view.state.replaceSelection(file.text),
          annotations: isolateHistory.of('full'),
          scrollIntoView: true,
        });
        view.focus();
      } else {
        if (!mobileTextareaRef.current) return;
        insertText(file.text);
      }
      removeFile(index);
    },
    [insertText, removeFile],
  );

  // ---- Computed ----

  // The content-independent submit guards, mirroring submitGuardsBlock (the
  // ref-based predicate the submit path enforces). Render sites use this to
  // relax only the content term of canSubmit — e.g. an active dictation —
  // without discarding the guards themselves.
  const submitBlocked =
    disabled ||
    submitDisabled ||
    draftAttachmentsRestoring ||
    pendingImageBatchCount > 0 ||
    pastedImageUploadsBlockSubmit(pastedImages) ||
    workspaceUploadBusy;
  const canSubmit = !submitBlocked && hasContent;
  const showShortcutHints =
    !shellMode &&
    !searchMode &&
    !followupState?.isVisible &&
    !disabled &&
    !dialogOpen;
  // ---- Imperative handle ----

  const restoreImages = useCallback(
    (images: readonly PromptImage[]) => {
      markPastedImagesSubmitted(images, false);
      const next = [...pastedImagesRef.current, ...images];
      pastedImagesRef.current = next;
      setPastedImages(next);
      syncDraftAttachments(draftIdentityRef.current.storageKey);
    },
    [syncDraftAttachments],
  );
  const restoreFiles = useCallback(
    (files: readonly PromptFile[]) => {
      const named = nameNewFiles(pastedFilesRef.current, files);
      if (historyBrowseActiveRef.current && named.some(isPastedTable)) {
        historyBrowseActiveRef.current = false;
        publishDraftContentRef.current();
        scheduleDraftSaveRef.current();
      }
      const next = [...pastedFilesRef.current, ...named];
      pastedFilesRef.current = next;
      setPastedFiles(next);
      syncDraftAttachments(draftIdentityRef.current.storageKey);
    },
    [syncDraftAttachments],
  );
  const restoreInputAnnotations = useCallback(
    (inputAnnotations: readonly DaemonInputAnnotation[]) => {
      const incoming =
        qRef.current.consumeRestoredAnnotations(inputAnnotations);
      const restored = new Map(
        restoredInputAnnotationsRef.current.map((annotation) => [
          `${annotation.start}:${annotation.end}:${annotation.text}:${annotation.reference.id}`,
          annotation,
        ]),
      );
      for (const annotation of incoming) {
        restored.set(
          `${annotation.start}:${annotation.end}:${annotation.text}:${annotation.reference.id}`,
          annotation,
        );
      }
      restoredInputAnnotationsRef.current = [...restored.values()].sort(
        (left, right) => left.start - right.start,
      );
      rememberPreviewTexts(previewTextsRef.current, incoming);
      rememberPreviewTexts(previewTextsRef.current, inputAnnotations);
      publishDraftContentRef.current();
    },
    [],
  );
  const retainDraftDuringSessionCreation = useCallback(
    async <T>(
      operation: (
        onSessionAllocated: (sessionId: string) => void,
      ) => Promise<T>,
    ): Promise<T> => {
      const identity = { ...composerIdentityRef.current };
      const existing = draftSessionAssignmentRef.current;
      const assignment = existing ?? {
        storageKey: identity.draftStorageKey,
        editsAtSubmit: identity.draftStorageKey
          ? composerDraftEdits.get(identity.draftStorageKey)
          : undefined,
        canMigrate: () => true,
      };
      if (!identity.sessionId && !existing)
        draftSessionAssignmentRef.current = assignment;
      try {
        return await operation((sessionId) => {
          const current = draftSessionAssignmentRef.current;
          // A concurrent Send may own the same draft's assignment by now.
          if (
            current &&
            composerMountedRef.current &&
            composerIdentityRef.current.sessionId === undefined &&
            composerIdentityRef.current.promptHistoryStorageKey ===
              identity.promptHistoryStorageKey &&
            current.storageKey === identity.draftStorageKey
          )
            current.assignedSessionId = sessionId;
        });
      } finally {
        if (!existing && draftSessionAssignmentRef.current === assignment)
          draftSessionAssignmentRef.current = undefined;
      }
    },
    [],
  );
  const carryDraftToWorkspace = useCallback(
    async (nextScopeKey: string | undefined) => {
      if (composerIdentityRef.current.sessionId !== undefined) return;
      const nextKey = getComposerDraftStorageKey(undefined, nextScopeKey);
      if (!nextKey || nextKey === composerIdentityRef.current.draftStorageKey)
        return;
      // Persisted attachments only reach the in-memory draft session when that
      // workspace's composer mounts, which is after the transfer decision. Read
      // them here so an attachment-only target is never treated as empty.
      if (draftAttachmentStore) {
        const stored = await draftAttachmentStore.load(nextKey);
        if (stored && (stored.images.length > 0 || stored.files.length > 0))
          return;
        if (composerIdentityRef.current.sessionId !== undefined) return;
        if (nextKey === composerIdentityRef.current.draftStorageKey) return;
      }
      pendingDraftTransferTargetRef.current = nextKey;
    },
    [draftAttachmentStore],
  );
  const quoteStateRef = quoteState.replyQuotesRef;
  const editShellCommand = useCallback(
    (command: string) => {
      onDraftReplacedRef.current?.();
      const savePromptHistory =
        !shellModeRef.current || quoteStateRef.current.length > 0;
      saveDraftToHistory(savePromptHistory ? 'prompt' : 'shell');
      clear();
      const shellMode = shellModeEnabledRef.current;
      if (shellMode) setShellMode(true);
      setText(shellMode ? command : `!${command}`);
    },
    [clear, quoteStateRef, saveDraftToHistory, setShellMode, setText],
  );
  const handle = useMemo<EditorHandle>(() => {
    return {
      clearText,
      clear,
      focus,
      getText,
      getTextBeforeCaret,
      replaceTextRange,
      hasAttachments,
      hasInput,
      getContinuationInput: () => {
        if (
          shellModeRef.current ||
          historyBrowseActiveRef.current ||
          searchModeRef.current ||
          attachmentWorkPending() ||
          quoteState.replyQuotesRef.current.length > 0 ||
          pastedImagesRef.current.length ||
          pastedFilesRef.current.length
        )
          return undefined;
        const draft = readDraftContentRef.current();
        if (
          draft.tags.some((tag) => tag.kind !== 'file') ||
          draft.inlineTags.some(({ tag }) => tag.kind !== 'file')
        )
          return undefined;
        const { text, tags } = hoistInlineDraftReferences(draft);
        return { text, files: tags };
      },
      isShellMode: () => shellModeRef.current,
      editShellCommand,
      setText,
      saveCurrentDraftToHistory,
      addTags,
      addReplyQuote: quoteState.addReplyQuote,
      restoreReplyQuotes: quoteState.restoreReplyQuotes,
      replaceReplyQuotes: quoteState.replaceReplyQuotes,
      getReplyQuotes: quoteState.getReplyQuotes,
      getTags: () => composerTagsRef.current,
      getInlineTags: () =>
        viewRef.current
          ? getInlineComposerTagPlacements(viewRef.current).map(
              ({ tag }) => tag,
            )
          : [],
      getInlineTagPlacements: () =>
        viewRef.current ? getInlineComposerTagPlacements(viewRef.current) : [],
      restoreInlineTags,
      restoreInlineTagPlacements,
      removeTag: removeTopTag,
      insertText,
      retryLast,
      restoreImages,
      restoreFiles,
      clearAttachments,
      getImages: () => pastedImagesRef.current,
      getFiles: () => pastedFilesRef.current,
      restoreInputAnnotations,
      retainDraftDuringSessionCreation,
      insertQuote,
      carryDraftToWorkspace,
      submit,
      selectFollowupChip,
    };
  }, [
    addTags,
    attachmentWorkPending,
    carryDraftToWorkspace,
    clear,
    clearAttachments,
    clearText,
    editShellCommand,
    focus,
    getText,
    getTextBeforeCaret,
    replaceTextRange,
    hasAttachments,
    hasInput,
    insertQuote,
    insertText,
    quoteState.addReplyQuote,
    quoteState.restoreReplyQuotes,
    quoteState.replaceReplyQuotes,
    quoteState.getReplyQuotes,
    quoteState.replyQuotesRef,
    removeTopTag,
    restoreImages,
    restoreFiles,
    restoreInlineTags,
    restoreInlineTagPlacements,
    restoreInputAnnotations,
    retainDraftDuringSessionCreation,
    retryLast,
    saveCurrentDraftToHistory,
    selectFollowupChip,
    setText,
    submit,
  ]);

  return {
    containerRef,
    viewRef,
    workspaceActionsRef,
    mobileComposer: isTouchComposer
      ? {
          textareaRef: mobileTextareaCallbackRef,
          expandedTextareaRef: expandedTextareaCallbackRef,
          value: mobileText,
          onChange: handleMobileChange,
          onSelect: handleMobileSelect,
          onKeyDown: handleMobileKeyDown,
          onBlur: handleMobileBlur,
          onFocus: handleMobileFocus,
          placeholder: composerPlaceholder,
        }
      : null,
    focus,
    submitText: useCallback(() => {
      const view = viewRef.current;
      if (!view && !isTouchComposer) return;
      if (!prepareSubmitRef.current || submitGuardsBlock()) {
        submitTextRef.current(view);
        return;
      }
      void prepareSubmitRef.current();
    }, [isTouchComposer, submitGuardsBlock]),
    clearText,
    getText,
    hasInput,
    hasAttachments: !!assets.tag || hasInlineTags || hasComposerAttachments,
    hasContent,
    canSubmit,
    submitBlocked,
    submitPreparing,
    pendingImageBatchCount,
    imageDragActive,
    clearImageDragState,
    ingestFiles,
    imageTransferHandlers,
    handle,
    pastedImages,
    removeImage,
    pastedFiles,
    removeFile,
    expandPastedText,
    composerTags: assets.tag ? [assets.tag, ...composerTags] : composerTags,
    removeTopTag,
    addTags,
    ...quoteState.publicApi,
    removeInlineTags,
    insertText,
    pressEditingKey,
    resetVerticalColumn,
    setComposing: shellInput.setComposing,
    setText,
    submit,
    selectFollowupChip,
    clear,
    retryLast,
    replaceEditorText,
    shellMode,
    setShellMode,
    toggleShellMode,
    currentMode,
    sessionName,
    searchState: {
      searchMode,
      searchQuery,
      searchMatches,
      searchItems,
      canManageHistory: !shellMode,
      searchActiveIndex,
      searchInputRef,
      searchUiRef,
      openHistorySearch,
      closeSearch,
      submitSearchMatch,
      restoreSearchMatch: restoreSelectedHistoryMatch,
      toggleHistoryPin,
      deleteHistoryEntry,
      handleSearchKeyDown,
      handleSearchInput,
      handleSearchCompositionEnd,
    },
    showShortcutHints,
    followupState:
      followupState as UseDaemonFollowupSuggestionReturn['followupState'],
    disabled,
    onAcceptFollowup:
      onAcceptFollowup as UseDaemonFollowupSuggestionReturn['onAcceptFollowup'],
    onDismissFollowup,
    slashMenu,
    openSlashMenu,
    closeSlashMenu,
    selectSlashCompletion,
    acceptSlashCompletion,
    shellHistoryQuickItems,
    fillShellHistoryCommand,
    atMenu: atMenu.state,
    closeAtMenu,
    selectAtCompletion: atMenu.select,
    acceptAtCompletion: atMenu.accept,
    enterAtCategory: atMenu.enterCategory,
    backAtCategories: atMenu.backToCategories,
    updateAtSearch: atMenu.updateSearch,
    selectAtTab: atMenu.selectTab,
  };
}
