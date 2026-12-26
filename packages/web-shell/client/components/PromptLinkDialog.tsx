/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useContext, useEffect, useRef, useState, type RefObject } from 'react';
import { PromptLinkContext } from '../config/standalone';
import type { EditorHandle } from '../hooks/useComposerCore';
import type { PromptLinkDraftAttribution } from '../hooks/use-prompt-link-attribution';
import { useI18n, type WebShellLanguage } from '../i18n';
import {
  sanitizePromptLinkText,
  type ParsedPromptLink,
} from '../utils/prompt-link';
import { createPromptLinkFillToken } from '../utils/prompt-link-fill';
import {
  formatPromptLinkActor,
  type DaemonPromptLinkActor,
  type PromptLinkTransport,
} from '../utils/prompt-link-transport';
import { Button } from './ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
} from './ui/dialog';

interface PromptLinkCopy {
  readonly title: string;
  readonly draftWarning: string;
  readonly replaceWarning: string;
  readonly hiddenWarning: string;
  readonly apply: string;
  readonly cancel: string;
  readonly close: string;
  readonly invalid: string;
  readonly loading: string;
  readonly sharedBy: string;
  readonly actorLocal: string;
  readonly actorBearer: string;
  readonly errorNotFound: string;
  readonly errorRevoked: string;
  readonly errorExpired: string;
  readonly errorExhausted: string;
  readonly errorUnavailable: string;
}

const COPY: Record<WebShellLanguage, PromptLinkCopy> = {
  en: {
    title: 'Review linked prompt',
    draftWarning:
      'Untrusted text from a link. Review it before adding to your draft; nothing is sent automatically.',
    replaceWarning:
      'Untrusted text from a link. Confirming replaces your current draft without sending it.',
    hiddenWarning: 'Potentially malicious. Hidden characters removed:',
    apply: 'Use as draft',
    cancel: 'Cancel',
    close: 'Close',
    invalid: 'Invalid prompt, command, or more than 8,000 characters.',
    loading: 'Loading shared prompt link…',
    sharedBy: 'Shared by',
    actorLocal: 'Local session',
    actorBearer: 'Token session',
    errorNotFound: 'This shared prompt link was not found.',
    errorRevoked: 'This shared prompt link has been revoked by its creator.',
    errorExpired: 'This shared prompt link has expired.',
    errorExhausted: 'This shared prompt link has already been used.',
    errorUnavailable: 'Unable to load this shared prompt link.',
  },
  'zh-CN': {
    title: '检查链接提示词',
    draftWarning: '外部链接文本不可信。请先阅读再填入草稿，不会自动发送。',
    replaceWarning: '外部链接文本不可信。确认将替换当前草稿，不会自动发送。',
    hiddenWarning: '可能含恶意指令。已移除隐藏字符数：',
    apply: '用作草稿',
    cancel: '取消',
    close: '关闭',
    invalid: '提示词无效、为命令或超过 8,000 个字符。',
    loading: '正在加载分享的提示词链接…',
    sharedBy: '分享者',
    actorLocal: '本机会话',
    actorBearer: '令牌会话',
    errorNotFound: '找不到该提示词链接，可能已被删除。',
    errorRevoked: '该提示词链接已被创建者撤回。',
    errorExpired: '该提示词链接已过期。',
    errorExhausted: '该提示词链接已达到使用次数上限。',
    errorUnavailable: '无法加载该提示词链接。',
  },
  'zh-TW': {
    title: '檢查連結提示詞',
    draftWarning: '外部連結文字不可信。請先閱讀再填入草稿，不會自動傳送。',
    replaceWarning: '外部連結文字不可信。確認將取代目前草稿，不會自動傳送。',
    hiddenWarning: '可能含惡意指令。已移除隱藏字元數：',
    apply: '用作草稿',
    cancel: '取消',
    close: '關閉',
    invalid: '提示詞無效、為命令或超過 8,000 個字元。',
    loading: '正在載入分享的提示詞連結…',
    sharedBy: '分享者',
    actorLocal: '本機工作階段',
    actorBearer: '權杖工作階段',
    errorNotFound: '找不到該提示詞連結，可能已被刪除。',
    errorRevoked: '該提示詞連結已被建立者撤回。',
    errorExpired: '該提示詞連結已過期。',
    errorExhausted: '該提示詞連結已達使用次數上限。',
    errorUnavailable: '無法載入該提示詞連結。',
  },
  ru: {
    title: 'Проверить запрос из ссылки',
    draftWarning:
      'Ненадёжный текст из ссылки. Проверьте его перед добавлением в черновик; отправка не выполняется.',
    replaceWarning:
      'Ненадёжный текст из ссылки. Подтверждение заменит текущий черновик без отправки.',
    hiddenWarning: 'Возможны вредоносные инструкции. Удалено скрытых символов:',
    apply: 'В черновик',
    cancel: 'Отмена',
    close: 'Закрыть',
    invalid: 'Недопустимый запрос, команда или более 8 000 символов.',
    loading: 'Загрузка общей ссылки…',
    sharedBy: 'Автор',
    actorLocal: 'Локальная сессия',
    actorBearer: 'Сессия по токену',
    errorNotFound: 'Эта ссылка не найдена.',
    errorRevoked: 'Эта ссылка была отозвана автором.',
    errorExpired: 'Срок действия этой ссылки истёк.',
    errorExhausted: 'Лимит использований этой ссылки исчерпан.',
    errorUnavailable: 'Не удалось загрузить эту ссылку.',
  },
  ar: {
    title: 'راجع الطلب المرتبط',
    draftWarning:
      'نص غير موثوق من رابط. راجعه قبل إضافته إلى المسودة؛ لن يُرسل تلقائياً.',
    replaceWarning:
      'نص غير موثوق من رابط. سيؤدي التأكيد إلى استبدال المسودة الحالية دون إرسالها.',
    hiddenWarning: 'قد يتضمن تعليمات ضارة. عدد الأحرف المخفية المحذوفة:',
    apply: 'استخدام كمسودة',
    cancel: 'إلغاء',
    close: 'إغلاق',
    invalid: 'طلب غير صالح أو أمر أو أكثر من ٨٠٠٠ حرف.',
    loading: 'جارٍ تحميل الرابط المشترك…',
    sharedBy: 'تمت المشاركة بواسطة',
    actorLocal: 'جلسة محلية',
    actorBearer: 'جلسة رمز',
    errorNotFound: 'تعذر العثور على رابط الطلب هذا.',
    errorRevoked: 'تم إلغاء رابط الطلب هذا من قِبل منشئه.',
    errorExpired: 'انتهت صلاحية رابط الطلب هذا.',
    errorExhausted: 'تم استخدام رابط الطلب هذا بالفعل.',
    errorUnavailable: 'تعذر تحميل رابط الطلب هذا.',
  },
  ja: {
    title: 'リンクされたプロンプトを確認',
    draftWarning:
      'リンクからの信頼できないテキストです。下書きに追加する前に内容を確認してください。自動的に送信されることはありません。',
    replaceWarning:
      'リンクからの信頼できないテキストです。確定すると現在の下書きが置き換えられますが、送信はされません。',
    hiddenWarning: '悪意のある可能性があります。隠し文字を削除しました:',
    apply: '下書きとして使用',
    cancel: 'キャンセル',
    close: '閉じる',
    invalid: 'プロンプトまたはコマンドが不正か、8,000 文字を超えています。',
    loading: '共有プロンプトリンクを読み込み中…',
    sharedBy: '共有者',
    actorLocal: 'ローカルセッション',
    actorBearer: 'トークンセッション',
    errorNotFound: 'この共有プロンプトリンクは見つかりませんでした。',
    errorRevoked: 'この共有プロンプトリンクは作成者により取り消されました。',
    errorExpired: 'この共有プロンプトリンクは期限切れです。',
    errorExhausted: 'この共有プロンプトリンクは既に使用されています。',
    errorUnavailable: 'この共有プロンプトリンクを読み込めませんでした。',
  },
};

type TrackedErrorReason =
  | 'not_found'
  | 'revoked'
  | 'expired'
  | 'exhausted'
  | 'unavailable';

type TrackedLoadState =
  | { readonly link: ParsedPromptLink; readonly status: 'loading' }
  | {
      readonly link: ParsedPromptLink;
      readonly status: 'loaded';
      readonly text: string;
      readonly removed: number;
      readonly createdBy: DaemonPromptLinkActor;
    }
  | {
      readonly link: ParsedPromptLink;
      readonly status: 'error';
      readonly reason: TrackedErrorReason;
    };

function classifyTrackedError(error: unknown): TrackedErrorReason {
  if (typeof error === 'object' && error !== null) {
    const rec = error as Record<string, unknown>;
    const body =
      typeof rec['body'] === 'object' && rec['body'] !== null
        ? (rec['body'] as Record<string, unknown>)
        : undefined;
    const code =
      (typeof body?.['code'] === 'string' && body['code']) ||
      (typeof rec['code'] === 'string' && rec['code']) ||
      '';
    if (code === 'prompt_link_revoked') return 'revoked';
    if (code === 'prompt_link_expired') return 'expired';
    if (code === 'prompt_link_exhausted') return 'exhausted';
    if (code === 'prompt_link_not_found' || rec['status'] === 404) {
      return 'not_found';
    }
  }
  return 'unavailable';
}

export function PromptLinkDialog({
  editor,
  sessionId,
  cwd,
  workspaceId,
  ready,
  version,
  getCurrentSourceVersion,
  transport,
  onAppliedTrackedLink,
  onClearTrackedAttribution,
}: {
  editor: RefObject<EditorHandle | null>;
  sessionId?: string;
  cwd?: string;
  workspaceId?: string;
  ready: boolean;
  version: number;
  getCurrentSourceVersion: () => number;
  transport?: PromptLinkTransport;
  onAppliedTrackedLink?: (attribution: PromptLinkDraftAttribution) => void;
  onClearTrackedAttribution?: () => void;
}) {
  const pending = useContext(PromptLinkContext);
  const { language } = useI18n();
  const [target, setTarget] = useState<{
    link: ParsedPromptLink;
    cwd: string;
    workspaceId?: string;
    version: number;
    hasExistingDraft: boolean;
  }>();
  const [tracked, setTracked] = useState<TrackedLoadState>();
  const reportedOpenRef = useRef<ParsedPromptLink | null>(null);
  const link = pending?.link;
  const workspaceMatches =
    !link?.workspaceId || workspaceId === link.workspaceId;

  useEffect(() => {
    if (!pending || !link) {
      if (target) setTarget(undefined);
      if (tracked) setTracked(undefined);
      return;
    }
    if (target && target.link === link) {
      if (
        !ready ||
        target.cwd !== cwd ||
        target.workspaceId !== workspaceId ||
        target.version !== version ||
        sessionId !== link.sessionId
      ) {
        pending.dismiss();
      }
      return;
    }
    if (ready && cwd && workspaceMatches && sessionId === link.sessionId) {
      setTarget({
        link,
        cwd,
        workspaceId,
        version,
        hasExistingDraft: Boolean(
          editor.current?.getText().trim() ||
            editor.current?.getReplyQuotes?.().length,
        ),
      });
      return;
    }
    if (target) setTarget(undefined);
    if (ready && sessionId && sessionId !== link.sessionId) {
      pending.dismiss();
    }
  }, [
    pending,
    link,
    ready,
    cwd,
    workspaceId,
    workspaceMatches,
    version,
    sessionId,
    target,
    tracked,
    editor,
  ]);

  useEffect(() => {
    if (!pending || !link?.linkId || !target || target.link !== link) {
      return;
    }
    const linkId = link.linkId;
    if (!transport) {
      setTracked({ link, status: 'error', reason: 'unavailable' });
      return;
    }
    const controller = new AbortController();
    setTracked({ link, status: 'loading' });
    void transport
      .get(linkId, controller.signal)
      .then(({ link: fetched }) => {
        if (controller.signal.aborted) return;
        if (
          (fetched.workspaceId && fetched.workspaceId !== target.workspaceId) ||
          (fetched.sessionId && fetched.sessionId !== sessionId)
        ) {
          pending.dismiss();
          return;
        }
        const sanitized = sanitizePromptLinkText(fetched.text);
        setTracked({
          link,
          status: 'loaded',
          text: sanitized.text,
          removed: sanitized.removed,
          createdBy: fetched.createdBy,
        });
        if (reportedOpenRef.current !== link) {
          reportedOpenRef.current = link;
          void transport
            .recordEvent(linkId, {
              kind: 'opened',
              ...(sessionId ? { sessionId } : {}),
              ...(target.workspaceId
                ? { workspaceId: target.workspaceId }
                : {}),
            })
            .catch(() => {});
        }
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setTracked({
          link,
          status: 'error',
          reason: classifyTrackedError(error),
        });
      });
    return () => controller.abort();
  }, [pending, link, target, transport, sessionId]);

  if (
    !pending ||
    !link ||
    !target ||
    target.link !== link ||
    !ready ||
    target.cwd !== cwd ||
    target.workspaceId !== workspaceId ||
    target.version !== version ||
    sessionId !== link.sessionId
  ) {
    return null;
  }

  const copy = COPY[language];
  const isTracked = Boolean(link.linkId);
  const trackedState = tracked?.link === link ? tracked : undefined;
  const isLoading =
    isTracked && (!trackedState || trackedState.status === 'loading');
  const trackedError =
    trackedState?.status === 'error' ? trackedState.reason : undefined;
  const resolvedText = isTracked
    ? trackedState?.status === 'loaded'
      ? trackedState.text
      : ''
    : link.text;
  const resolvedRemoved = isTracked
    ? trackedState?.status === 'loaded'
      ? trackedState.removed
      : 0
    : link.removed;
  const sharedBy =
    trackedState?.status === 'loaded'
      ? formatPromptLinkActor(trackedState.createdBy, {
          local: copy.actorLocal,
          bearer: copy.actorBearer,
        })
      : undefined;

  const errorMessages: Record<TrackedErrorReason, string> = {
    not_found: copy.errorNotFound,
    revoked: copy.errorRevoked,
    expired: copy.errorExpired,
    exhausted: copy.errorExhausted,
    unavailable: copy.errorUnavailable,
  };

  const description = isLoading
    ? copy.loading
    : trackedError
      ? errorMessages[trackedError]
      : !resolvedText
        ? copy.invalid
        : target.hasExistingDraft
          ? copy.replaceWarning
          : copy.draftWarning;

  const handleDismiss = () => {
    if (link.linkId && trackedState?.status === 'loaded') {
      void transport
        ?.recordEvent(link.linkId, {
          kind: 'dismissed',
          ...(sessionId ? { sessionId } : {}),
          ...(target.workspaceId ? { workspaceId: target.workspaceId } : {}),
        })
        .catch(() => {});
    }
    pending.dismiss();
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) handleDismiss();
      }}
    >
      <DialogContent className="max-w-[min(32rem,95vw)]">
        <DialogTitle>{copy.title}</DialogTitle>
        <DialogDescription>{description}</DialogDescription>
        {sharedBy && (
          <div className="text-xs text-muted-foreground">
            {copy.sharedBy}: {sharedBy}
          </div>
        )}
        {resolvedRemoved > 0 && (
          <div role="alert" className="text-destructive">
            {copy.hiddenWarning} {resolvedRemoved}
          </div>
        )}
        {resolvedText && (
          <>
            <bdi className="break-all text-sm">
              {cwd}
              {sessionId && ` · ${sessionId}`}
            </bdi>
            <pre
              dir="auto"
              className="max-h-[35dvh] overflow-auto whitespace-pre-wrap break-all"
            >
              {resolvedText}
            </pre>
          </>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={handleDismiss}>
            {resolvedText ? copy.cancel : copy.close}
          </Button>
          {resolvedText && (
            <Button
              onClick={() => {
                const handle = editor.current;
                pending.dismiss();
                if (!handle || handle.isShellMode() || handle.hasAttachments())
                  return;
                if (getCurrentSourceVersion() !== target.version) return;
                const previousDraft = handle.getText();
                const previousQuotes = handle.getReplyQuotes?.() ?? [];
                if (previousDraft.trim() || previousQuotes.length > 0) {
                  handle.saveCurrentDraftToHistory();
                }
                const fillToken = link.linkId
                  ? createPromptLinkFillToken()
                  : undefined;
                handle.replaceReplyQuotes?.([]);
                handle.setText(resolvedText, {
                  isolateHistory: true,
                  ...(fillToken ? { fillToken } : {}),
                });
                if (link.linkId && fillToken) {
                  void transport
                    ?.recordEvent(link.linkId, {
                      kind: 'applied',
                      ...(sessionId ? { sessionId } : {}),
                      ...(target.workspaceId
                        ? { workspaceId: target.workspaceId }
                        : {}),
                    })
                    .catch(() => {});
                  onAppliedTrackedLink?.({
                    linkId: link.linkId,
                    appliedText: resolvedText,
                    fillToken,
                    sourceVersion: target.version,
                    sessionId,
                    cwd: target.cwd,
                  });
                } else {
                  onClearTrackedAttribution?.();
                }
              }}
            >
              {copy.apply}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
