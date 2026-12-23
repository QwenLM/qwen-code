/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useContext, useEffect, useState, type RefObject } from 'react';
import { PromptLinkContext } from '../config/standalone';
import type { EditorHandle } from '../hooks/useComposerCore';
import { useI18n, type WebShellLanguage } from '../i18n';
import type { ParsedPromptLink } from '../utils/prompt-link';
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
  },
};

export function PromptLinkDialog({
  editor,
  sessionId,
  cwd,
  workspaceId,
  ready,
  version,
  getCurrentSourceVersion,
}: {
  editor: RefObject<EditorHandle | null>;
  sessionId?: string;
  cwd?: string;
  workspaceId?: string;
  ready: boolean;
  version: number;
  getCurrentSourceVersion: () => number;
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
  const link = pending?.link;
  const workspaceMatches =
    !link?.workspaceId || workspaceId === link.workspaceId;

  useEffect(() => {
    if (!pending || !link) {
      if (target) setTarget(undefined);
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
        hasExistingDraft: Boolean(editor.current?.getText().trim()),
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
    editor,
  ]);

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
  const description = !link.text
    ? copy.invalid
    : target.hasExistingDraft
      ? copy.replaceWarning
      : copy.draftWarning;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) pending.dismiss();
      }}
    >
      <DialogContent className="max-w-[min(32rem,95vw)]">
        <DialogTitle>{copy.title}</DialogTitle>
        <DialogDescription>{description}</DialogDescription>
        {link.removed > 0 && (
          <div role="alert" className="text-destructive">
            {copy.hiddenWarning} {link.removed}
          </div>
        )}
        {link.text && (
          <>
            <bdi className="break-all text-sm">
              {cwd}
              {sessionId && ` · ${sessionId}`}
            </bdi>
            <pre
              dir="auto"
              className="max-h-[35dvh] overflow-auto whitespace-pre-wrap break-all"
            >
              {link.text}
            </pre>
          </>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={pending.dismiss}>
            {link.text ? copy.cancel : copy.close}
          </Button>
          {link.text && (
            <Button
              onClick={() => {
                const handle = editor.current;
                pending.dismiss();
                if (!handle || handle.isShellMode() || handle.hasAttachments())
                  return;
                if (getCurrentSourceVersion() !== target.version) return;
                if (handle.getText().trim()) {
                  handle.saveCurrentDraftToHistory();
                }
                handle.setText(link.text);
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
