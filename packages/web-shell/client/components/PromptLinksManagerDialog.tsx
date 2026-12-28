/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  CheckIcon,
  CopyIcon,
  ExternalLinkIcon,
  RefreshCwIcon,
  Trash2Icon,
} from 'lucide-react';
import { useI18n, type WebShellLanguage } from '../i18n';
import {
  buildTrackedPromptLinkUrl,
  MAX_PROMPT_LINK_LENGTH,
  promptLinkTextStartsWithCommand,
} from '../utils/prompt-link';
import {
  formatPromptLinkActor,
  type DaemonPromptLinkActor,
  type DaemonPromptLinkRecord,
  type PromptLinkTransport,
} from '../utils/prompt-link-transport';
import { Button } from './ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from './ui/dialog';

interface ManagerCopy {
  readonly title: string;
  readonly description: string;
  readonly tabCreate: string;
  readonly tabShared: string;
  readonly promptLabel: string;
  readonly promptPlaceholder: string;
  readonly scopeLabel: string;
  readonly scopeWorkspace: string;
  readonly scopeSession: string;
  readonly scopeAny: string;
  readonly expiryLabel: string;
  readonly expiry24h: string;
  readonly expiry7d: string;
  readonly expiry30d: string;
  readonly expiryNever: string;
  readonly maxUsesLabel: string;
  readonly maxUsesOne: string;
  readonly maxUsesUnlimited: string;
  readonly createAndCopy: string;
  readonly creating: string;
  readonly createdReady: string;
  readonly copied: string;
  readonly copyLink: string;
  readonly refresh: string;
  readonly emptyShared: string;
  readonly loadError: string;
  readonly validationEmpty: string;
  readonly validationCommand: string;
  readonly validationTooLong: string;
  readonly validationUnsupportedTarget: string;
  readonly actorLocal: string;
  readonly actorBearer: string;
  readonly oauthScopeHint: string;
  readonly singleTokenHint: string;
  readonly statusRevoked: string;
  readonly statusExpired: string;
  readonly statusExhausted: string;
  readonly stageUnused: string;
  readonly stageOpened: string;
  readonly stageApplied: string;
  readonly stageDismissed: string;
  readonly stageSent: string;
  readonly editedBadge: string;
  readonly eventOpened: string;
  readonly eventApplied: string;
  readonly eventDismissed: string;
  readonly eventSent: string;
  readonly countOpened: string;
  readonly countApplied: string;
  readonly countSent: string;
  readonly openSession: string;
  readonly revoke: string;
  readonly remove: string;
}

const COPY: Record<WebShellLanguage, ManagerCopy> = {
  en: {
    title: 'Prompt links',
    description:
      'Create tracked links for this daemon and see when recipients open, draft, or send them.',
    tabCreate: 'Create link',
    tabShared: 'Shared',
    promptLabel: 'Prompt text',
    promptPlaceholder: 'Write the prompt to share as a draft…',
    scopeLabel: 'Target',
    scopeWorkspace: 'Current workspace',
    scopeSession: 'Current session',
    scopeAny: 'Any workspace on this daemon',
    expiryLabel: 'Expires',
    expiry24h: '24 hours',
    expiry7d: '7 days',
    expiry30d: '30 days',
    expiryNever: 'Never',
    maxUsesLabel: 'Usage limit',
    maxUsesOne: 'One-time (1 send)',
    maxUsesUnlimited: 'Unlimited',
    createAndCopy: 'Create & copy link',
    creating: 'Creating…',
    createdReady: 'Link ready:',
    copied: 'Copied',
    copyLink: 'Copy link',
    refresh: 'Refresh',
    emptyShared: 'No shared prompt links yet.',
    loadError: 'Failed to load shared prompt links.',
    validationEmpty: 'Prompt text cannot be empty.',
    validationCommand: 'Prompt links cannot start with `/` or `!`.',
    validationTooLong: 'Prompt text exceeds 8,000 characters.',
    validationUnsupportedTarget:
      'The selected target session or workspace cannot receive prompt links.',
    actorLocal: 'Local session',
    actorBearer: 'Token session',
    oauthScopeHint: 'Showing links created by',
    singleTokenHint:
      'Single-token mode: individual recipients are identified only when Remote OAuth is enabled.',
    statusRevoked: 'Revoked',
    statusExpired: 'Expired',
    statusExhausted: 'Used up',
    stageUnused: 'Unused',
    stageOpened: 'Opened',
    stageApplied: 'In draft',
    stageDismissed: 'Dismissed',
    stageSent: 'Sent',
    editedBadge: 'Edited',
    eventOpened: 'Opened',
    eventApplied: 'Drafted',
    eventDismissed: 'Dismissed',
    eventSent: 'Sent',
    countOpened: 'opened',
    countApplied: 'drafted',
    countSent: 'sent',
    openSession: 'Open session',
    revoke: 'Revoke',
    remove: 'Delete',
  },
  'zh-CN': {
    title: '提示词链接',
    description:
      '生成当前 daemon 可追踪的提示词短链，查看对方是否已打开、填入草稿或真实发送。',
    tabCreate: '生成链接',
    tabShared: '已分享',
    promptLabel: '提示词内容',
    promptPlaceholder: '输入要分享给对方作为草稿的提示词…',
    scopeLabel: '目标范围',
    scopeWorkspace: '当前工作区',
    scopeSession: '当前会话',
    scopeAny: '当前 daemon 任意工作区',
    expiryLabel: '有效期',
    expiry24h: '24 小时',
    expiry7d: '7 天',
    expiry30d: '30 天',
    expiryNever: '永不过期',
    maxUsesLabel: '使用次数',
    maxUsesOne: '一次性（发送 1 次后失效）',
    maxUsesUnlimited: '不限次数',
    createAndCopy: '生成并复制链接',
    creating: '正在生成…',
    createdReady: '链接已生成：',
    copied: '已复制',
    copyLink: '复制链接',
    refresh: '刷新',
    emptyShared: '还没有分享过提示词链接。',
    loadError: '加载已分享链接失败。',
    validationEmpty: '提示词内容不能为空。',
    validationCommand: '提示词链接不能以 `/` 或 `!` 开头。',
    validationTooLong: '提示词内容不能超过 8,000 个字符。',
    validationUnsupportedTarget: '当前目标会话或工作区不支持接收提示词链接。',
    actorLocal: '本机会话',
    actorBearer: '令牌会话',
    oauthScopeHint: '仅显示当前账号创建的链接：',
    singleTokenHint:
      '当前为单令牌模式，仅记录本机/令牌访问；开启 Remote OAuth 后可识别具体使用者。',
    statusRevoked: '已撤回',
    statusExpired: '已过期',
    statusExhausted: '已用完',
    stageUnused: '待打开',
    stageOpened: '已打开',
    stageApplied: '已填入草稿',
    stageDismissed: '已取消',
    stageSent: '已发送',
    editedBadge: '已编辑',
    eventOpened: '打开',
    eventApplied: '填入草稿',
    eventDismissed: '取消',
    eventSent: '已发送',
    countOpened: '打开',
    countApplied: '填入',
    countSent: '发送',
    openSession: '打开会话',
    revoke: '撤回',
    remove: '删除',
  },
  'zh-TW': {
    title: '提示詞連結',
    description:
      '產生目前 daemon 可追蹤的提示詞短鏈，查看對方是否已開啟、填入草稿或實際傳送。',
    tabCreate: '產生連結',
    tabShared: '已分享',
    promptLabel: '提示詞內容',
    promptPlaceholder: '輸入要分享給對方作為草稿的提示詞…',
    scopeLabel: '目標範圍',
    scopeWorkspace: '目前工作區',
    scopeSession: '目前工作階段',
    scopeAny: '目前 daemon 任意工作區',
    expiryLabel: '有效期',
    expiry24h: '24 小時',
    expiry7d: '7 天',
    expiry30d: '30 天',
    expiryNever: '永不過期',
    maxUsesLabel: '使用次數',
    maxUsesOne: '一次性（傳送 1 次後失效）',
    maxUsesUnlimited: '不限次數',
    createAndCopy: '產生並複製連結',
    creating: '正在產生…',
    createdReady: '連結已產生：',
    copied: '已複製',
    copyLink: '複製連結',
    refresh: '重新整理',
    emptyShared: '尚未分享過提示詞連結。',
    loadError: '載入已分享連結失敗。',
    validationEmpty: '提示詞內容不可為空。',
    validationCommand: '提示詞連結不可用 `/` 或 `!` 開頭。',
    validationTooLong: '提示詞內容不可超過 8,000 個字元。',
    validationUnsupportedTarget:
      '目前目標工作階段或工作區不支援接收提示詞連結。',
    actorLocal: '本機工作階段',
    actorBearer: '權杖工作階段',
    oauthScopeHint: '僅顯示目前帳號建立的連結：',
    singleTokenHint:
      '目前為單一權杖模式；啟用 Remote OAuth 後可識別個別使用者。',
    statusRevoked: '已撤回',
    statusExpired: '已過期',
    statusExhausted: '已用完',
    stageUnused: '待開啟',
    stageOpened: '已開啟',
    stageApplied: '已填入草稿',
    stageDismissed: '已取消',
    stageSent: '已傳送',
    editedBadge: '已編輯',
    eventOpened: '開啟',
    eventApplied: '填入草稿',
    eventDismissed: '取消',
    eventSent: '已傳送',
    countOpened: '開啟',
    countApplied: '填入',
    countSent: '傳送',
    openSession: '開啟工作階段',
    revoke: '撤回',
    remove: '刪除',
  },
  ru: {
    title: 'Ссылки на запросы',
    description:
      'Создавайте отслеживаемые ссылки для этого daemon и следите за открытием, черновиком и отправкой.',
    tabCreate: 'Создать',
    tabShared: 'Отправленные',
    promptLabel: 'Текст запроса',
    promptPlaceholder: 'Введите текст запроса для передачи в черновик…',
    scopeLabel: 'Цель',
    scopeWorkspace: 'Текущее рабочее пространство',
    scopeSession: 'Текущая сессия',
    scopeAny: 'Любое рабочее пространство',
    expiryLabel: 'Срок действия',
    expiry24h: '24 часа',
    expiry7d: '7 дней',
    expiry30d: '30 дней',
    expiryNever: 'Бессрочно',
    maxUsesLabel: 'Лимит использований',
    maxUsesOne: 'Одноразовая (1 отправка)',
    maxUsesUnlimited: 'Без лимита',
    createAndCopy: 'Создать и скопировать',
    creating: 'Создание…',
    createdReady: 'Ссылка готова:',
    copied: 'Скопировано',
    copyLink: 'Копировать',
    refresh: 'Обновить',
    emptyShared: 'Общих ссылок пока нет.',
    loadError: 'Не удалось загрузить список ссылок.',
    validationEmpty: 'Текст запроса не может быть пустым.',
    validationCommand: 'Ссылка не может начинаться с `/` или `!`.',
    validationTooLong: 'Текст превышает 8 000 символов.',
    validationUnsupportedTarget:
      'Выбранная сессия или рабочее пространство не поддерживает ссылки на запросы.',
    actorLocal: 'Локальная сессия',
    actorBearer: 'Сессия по токену',
    oauthScopeHint: 'Показаны ссылки автора:',
    singleTokenHint:
      'Режим одного токена: конкретные получатели определяются только при включённом Remote OAuth.',
    statusRevoked: 'Отозвана',
    statusExpired: 'Истекла',
    statusExhausted: 'Исчерпана',
    stageUnused: 'Не открыта',
    stageOpened: 'Открыта',
    stageApplied: 'В черновике',
    stageDismissed: 'Отклонена',
    stageSent: 'Отправлена',
    editedBadge: 'Изменена',
    eventOpened: 'Открыта',
    eventApplied: 'В черновике',
    eventDismissed: 'Отклонена',
    eventSent: 'Отправлена',
    countOpened: 'откр.',
    countApplied: 'черн.',
    countSent: 'отпр.',
    openSession: 'Открыть сессию',
    revoke: 'Отозвать',
    remove: 'Удалить',
  },
  ar: {
    title: 'روابط الطلبات',
    description:
      'أنشئ روابط قابلة للتتبع لهذا الخادم وتابع فتحها وإضافتها للمسودة وإرسالها الفعلي.',
    tabCreate: 'إنشاء رابط',
    tabShared: 'المشتركة',
    promptLabel: 'نص الطلب',
    promptPlaceholder: 'اكتب الطلب لمشاركته كمسودة…',
    scopeLabel: 'النطاق',
    scopeWorkspace: 'مساحة العمل الحالية',
    scopeSession: 'الجلسة الحالية',
    scopeAny: 'أي مساحة عمل على هذا الخادم',
    expiryLabel: 'الصلاحية',
    expiry24h: '24 ساعة',
    expiry7d: '7 أيام',
    expiry30d: '30 يوماً',
    expiryNever: 'بدون انتهاء',
    maxUsesLabel: 'حد الاستخدام',
    maxUsesOne: 'مرة واحدة (إرسال واحد)',
    maxUsesUnlimited: 'غير محدود',
    createAndCopy: 'إنشاء ونسخ الرابط',
    creating: 'جارٍ الإنشاء…',
    createdReady: 'الرابط جاهز:',
    copied: 'تم النسخ',
    copyLink: 'نسخ الرابط',
    refresh: 'تحديث',
    emptyShared: 'لا توجد روابط طلبات مشتركة بعد.',
    loadError: 'تعذر تحميل روابط الطلبات المشتركة.',
    validationEmpty: 'لا يمكن أن يكون نص الطلب فارغاً.',
    validationCommand: 'لا يمكن أن تبدأ روابط الطلبات بـ `/` أو `!`.',
    validationTooLong: 'يتجاوز نص الطلب 8,000 حرف.',
    validationUnsupportedTarget:
      'الجلسة أو مساحة العمل المحددة لا تدعم استقبال روابط الطلبات.',
    actorLocal: 'جلسة محلية',
    actorBearer: 'جلسة رمز',
    oauthScopeHint: 'عرض الروابط المنشأة بواسطة:',
    singleTokenHint:
      'وضع الرمز الفردي: يتم تحديد هوية المستلمين فقط عند تفعيل Remote OAuth.',
    statusRevoked: 'ملغى',
    statusExpired: 'منتهي',
    statusExhausted: 'مستخدم بالكامل',
    stageUnused: 'غير مفتوح',
    stageOpened: 'تم الفتح',
    stageApplied: 'في المسودة',
    stageDismissed: 'تم الإلغاء',
    stageSent: 'تم الإرسال',
    editedBadge: 'معدّل',
    eventOpened: 'فتح',
    eventApplied: 'مسودة',
    eventDismissed: 'إلغاء',
    eventSent: 'إرسال',
    countOpened: 'فتح',
    countApplied: 'مسودة',
    countSent: 'إرسال',
    openSession: 'فتح الجلسة',
    revoke: 'إلغاء الرابط',
    remove: 'حذف',
  },
  ja: {
    title: 'プロンプトリンク',
    description:
      'このデーモンの追跡可能なリンクを作成し、受信者が開いた・下書きに追加した・送信したことを確認します。',
    tabCreate: 'リンクを作成',
    tabShared: '共有済み',
    promptLabel: 'プロンプト本文',
    promptPlaceholder: '下書きとして共有するプロンプトを入力…',
    scopeLabel: '対象',
    scopeWorkspace: '現在のワークスペース',
    scopeSession: '現在のセッション',
    scopeAny: 'このデーモンのすべてのワークスペース',
    expiryLabel: '有効期限',
    expiry24h: '24 時間',
    expiry7d: '7 日間',
    expiry30d: '30 日間',
    expiryNever: '無期限',
    maxUsesLabel: '使用回数上限',
    maxUsesOne: '1 回（1 送信）',
    maxUsesUnlimited: '無制限',
    createAndCopy: '作成してリンクをコピー',
    creating: '作成中…',
    createdReady: 'リンクの準備ができました:',
    copied: 'コピーしました',
    copyLink: 'リンクをコピー',
    refresh: '更新',
    emptyShared: '共有されたプロンプトリンクはまだありません。',
    loadError: '共有プロンプトリンクの読み込みに失敗しました。',
    validationEmpty: 'プロンプト本文は空にできません。',
    validationCommand: 'プロンプトリンクは `/` または `!` で始められません。',
    validationTooLong: 'プロンプト本文は 8,000 文字を超えています。',
    validationUnsupportedTarget:
      '選択した対象セッションまたはワークスペースはプロンプトリンクを受け取れません。',
    actorLocal: 'ローカルセッション',
    actorBearer: 'トークンセッション',
    oauthScopeHint: '作成者で表示中:',
    singleTokenHint:
      'シングルトークンモード: 個々の受信者は Remote OAuth が有効な場合にのみ識別されます。',
    statusRevoked: '取り消し済み',
    statusExpired: '期限切れ',
    statusExhausted: '使用済み',
    stageUnused: '未使用',
    stageOpened: '開封済み',
    stageApplied: '下書き済み',
    stageDismissed: '却下済み',
    stageSent: '送信済み',
    editedBadge: '編集済み',
    eventOpened: '開封',
    eventApplied: '下書き',
    eventDismissed: '却下',
    eventSent: '送信',
    countOpened: '開封',
    countApplied: '下書き',
    countSent: '送信',
    openSession: 'セッションを開く',
    revoke: '取り消す',
    remove: '削除',
  },
};

const EXPIRY_OPTIONS = {
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
  '30d': 30 * 24 * 60 * 60 * 1000,
  never: null,
} as const;

type ExpiryKey = keyof typeof EXPIRY_OPTIONS;
type ScopeKey = 'workspace' | 'session' | 'any';
type MaxUsesKey = '1' | 'unlimited';

function formatTimestamp(ms: number): string {
  try {
    return new Date(ms).toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return new Date(ms).toISOString();
  }
}

function legacyCopyText(text: string): boolean {
  if (
    typeof document === 'undefined' ||
    !document.body ||
    typeof document.execCommand !== 'function'
  ) {
    return false;
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.top = '-9999px';
  document.body.appendChild(textarea);
  textarea.select();
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    textarea.remove();
  }
}

async function copyText(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to the legacy copy path when the clipboard API is
      // unavailable or blocked (e.g. non-HTTPS LAN).
    }
  }
  return legacyCopyText(text);
}

export interface PromptLinksManagerDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  transport: PromptLinkTransport;
  initialDraft?: string;
  cwd?: string;
  workspaceId?: string;
  sessionId?: string;
  onOpenSession?: (sessionId: string, workspaceCwd?: string) => void;
}

export function PromptLinksManagerDialog({
  open,
  onOpenChange,
  transport,
  initialDraft,
  cwd,
  workspaceId,
  sessionId,
  onOpenSession,
}: PromptLinksManagerDialogProps) {
  const { language } = useI18n();
  const copy = COPY[language];
  const canTargetSession = Boolean(sessionId && cwd);

  const [tab, setTab] = useState<'create' | 'shared'>('create');
  const [text, setText] = useState('');
  const [scope, setScope] = useState<ScopeKey>(
    workspaceId ? 'workspace' : 'any',
  );
  const [expiry, setExpiry] = useState<ExpiryKey>('7d');
  const [maxUses, setMaxUses] = useState<MaxUsesKey>('1');
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string>();
  const [createdUrl, setCreatedUrl] = useState<string>();
  const [copiedId, setCopiedId] = useState<string>();

  const [links, setLinks] = useState<readonly DaemonPromptLinkRecord[]>([]);
  const [currentActor, setCurrentActor] = useState<DaemonPromptLinkActor>();
  const [loadingList, setLoadingList] = useState(false);
  const [listError, setListError] = useState<string>();
  const [busyLinkIds, setBusyLinkIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const listRefreshSeqRef = useRef(0);
  const manualRefreshRef = useRef<AbortController | null>(null);

  const refreshList = useCallback(
    async (signal?: AbortSignal) => {
      const seq = ++listRefreshSeqRef.current;
      setLoadingList(true);
      setListError(undefined);
      try {
        const res = await transport.list(signal);
        if (signal?.aborted || seq !== listRefreshSeqRef.current) return;
        setLinks(res.links);
        setCurrentActor(res.currentActor);
      } catch {
        if (signal?.aborted || seq !== listRefreshSeqRef.current) return;
        setListError(copy.loadError);
      } finally {
        if (seq === listRefreshSeqRef.current) setLoadingList(false);
      }
    },
    [transport, copy.loadError],
  );

  const invalidateListRefresh = useCallback(() => {
    listRefreshSeqRef.current += 1;
    manualRefreshRef.current?.abort();
    manualRefreshRef.current = null;
    setLoadingList(false);
  }, []);

  const handleManualRefresh = () => {
    manualRefreshRef.current?.abort();
    const controller = new AbortController();
    manualRefreshRef.current = controller;
    void refreshList(controller.signal).finally(() => {
      if (manualRefreshRef.current === controller) {
        manualRefreshRef.current = null;
      }
    });
  };

  const initialSnapshotRef = useRef({ initialDraft, workspaceId });
  initialSnapshotRef.current = { initialDraft, workspaceId };

  useEffect(() => {
    if (!open) return;
    const { initialDraft: draft, workspaceId: initialWorkspaceId } =
      initialSnapshotRef.current;
    const trimmedDraft = draft?.trim() ?? '';
    if (
      trimmedDraft &&
      !promptLinkTextStartsWithCommand(trimmedDraft) &&
      trimmedDraft.length <= MAX_PROMPT_LINK_LENGTH
    ) {
      setText(trimmedDraft);
    } else {
      setText('');
    }
    setScope(initialWorkspaceId ? 'workspace' : 'any');
    setFormError(undefined);
    setCreatedUrl(undefined);
    setCopiedId(undefined);
    manualRefreshRef.current?.abort();
    manualRefreshRef.current = null;
    const controller = new AbortController();
    void refreshList(controller.signal);
    return () => {
      controller.abort();
      manualRefreshRef.current?.abort();
      manualRefreshRef.current = null;
    };
  }, [open, refreshList]);

  const handleCreate = async () => {
    const trimmed = text.trim();
    if (!trimmed) {
      setFormError(copy.validationEmpty);
      return;
    }
    if (trimmed.length > MAX_PROMPT_LINK_LENGTH) {
      setFormError(copy.validationTooLong);
      return;
    }
    if (promptLinkTextStartsWithCommand(trimmed)) {
      setFormError(copy.validationCommand);
      return;
    }
    if (
      (scope === 'session' && !canTargetSession) ||
      (scope === 'workspace' && !workspaceId)
    ) {
      setScope(workspaceId ? 'workspace' : 'any');
      setFormError(copy.validationUnsupportedTarget);
      return;
    }
    setFormError(undefined);
    setSubmitting(true);
    try {
      const targetWorkspaceId =
        scope === 'workspace' || scope === 'session' ? workspaceId : undefined;
      const targetSessionId =
        scope === 'session' && canTargetSession ? sessionId : undefined;
      const { link } = await transport.create({
        text: trimmed,
        ...(targetWorkspaceId ? { workspaceId: targetWorkspaceId } : {}),
        ...(targetSessionId ? { sessionId: targetSessionId } : {}),
        expiresInMs: EXPIRY_OPTIONS[expiry],
        maxUses: maxUses === '1' ? 1 : null,
      });
      invalidateListRefresh();
      const url = buildTrackedPromptLinkUrl(new URL(window.location.href), {
        id: link.id,
        workspaceId: link.workspaceId,
        sessionId: link.sessionId,
      });
      setCreatedUrl(url);
      if (await copyText(url)) {
        setCopiedId('__created__');
      }
      setLinks((prev) => [link, ...prev.filter((item) => item.id !== link.id)]);
    } catch (error) {
      setFormError(error instanceof Error ? error.message : copy.loadError);
    } finally {
      setSubmitting(false);
    }
  };

  const handleCopyRecord = async (record: DaemonPromptLinkRecord) => {
    const url = buildTrackedPromptLinkUrl(new URL(window.location.href), {
      id: record.id,
      workspaceId: record.workspaceId,
      sessionId: record.sessionId,
    });
    if (await copyText(url)) {
      setCopiedId(record.id);
    } else {
      setCreatedUrl(url);
      setTab('create');
    }
  };

  const handleRevoke = async (id: string) => {
    setBusyLinkIds((prev) => new Set(prev).add(id));
    invalidateListRefresh();
    setListError(undefined);
    try {
      const { link } = await transport.revoke(id);
      invalidateListRefresh();
      setLinks((prev) => prev.map((item) => (item.id === id ? link : item)));
    } catch {
      setListError(copy.loadError);
    } finally {
      setBusyLinkIds((prev) => {
        if (!prev.has(id)) return prev;
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  };

  const handleDelete = async (id: string) => {
    setBusyLinkIds((prev) => new Set(prev).add(id));
    invalidateListRefresh();
    setListError(undefined);
    try {
      await transport.remove(id);
      invalidateListRefresh();
      setLinks((prev) => prev.filter((item) => item.id !== id));
    } catch {
      setListError(copy.loadError);
    } finally {
      setBusyLinkIds((prev) => {
        if (!prev.has(id)) return prev;
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  };

  const actorLabels = { local: copy.actorLocal, bearer: copy.actorBearer };

  const stageLabel = (record: DaemonPromptLinkRecord): string => {
    switch (record.usageStage) {
      case 'sent':
        return copy.stageSent;
      case 'applied':
        return copy.stageApplied;
      case 'opened':
        return copy.stageOpened;
      case 'dismissed':
        return copy.stageDismissed;
      default:
        return copy.stageUnused;
    }
  };

  const statusLabel = (record: DaemonPromptLinkRecord): string | undefined => {
    switch (record.status) {
      case 'revoked':
        return copy.statusRevoked;
      case 'expired':
        return copy.statusExpired;
      case 'exhausted':
        return copy.statusExhausted;
      default:
        return undefined;
    }
  };

  const eventLabel = (kind: string): string => {
    switch (kind) {
      case 'sent':
        return copy.eventSent;
      case 'applied':
        return copy.eventApplied;
      case 'dismissed':
        return copy.eventDismissed;
      default:
        return copy.eventOpened;
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="flex max-h-[85dvh] max-w-[min(36rem,95vw)] flex-col gap-3"
        data-testid="prompt-links-manager-dialog"
      >
        <div className="flex flex-col gap-1">
          <DialogTitle>{copy.title}</DialogTitle>
          <DialogDescription>{copy.description}</DialogDescription>
        </div>

        <div className="flex items-center justify-between gap-2 border-b border-border pb-2">
          <div className="flex items-center gap-1" role="tablist">
            <Button
              type="button"
              role="tab"
              aria-selected={tab === 'create'}
              size="sm"
              variant={tab === 'create' ? 'secondary' : 'ghost'}
              onClick={() => setTab('create')}
              data-testid="prompt-links-tab-create"
            >
              {copy.tabCreate}
            </Button>
            <Button
              type="button"
              role="tab"
              aria-selected={tab === 'shared'}
              size="sm"
              variant={tab === 'shared' ? 'secondary' : 'ghost'}
              onClick={() => setTab('shared')}
              data-testid="prompt-links-tab-shared"
            >
              {copy.tabShared} ({links.length})
            </Button>
          </div>
          {tab === 'shared' && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={loadingList}
              onClick={handleManualRefresh}
              data-testid="prompt-links-refresh"
            >
              <RefreshCwIcon className="h-3.5 w-3.5" aria-hidden="true" />
              {copy.refresh}
            </Button>
          )}
        </div>

        {tab === 'create' ? (
          <div className="flex flex-col gap-3 overflow-y-auto">
            <label className="flex flex-col gap-1 text-sm">
              <span className="flex items-center justify-between font-medium">
                <span>{copy.promptLabel}</span>
                <span className="text-xs font-normal text-muted-foreground">
                  {text.length} / {MAX_PROMPT_LINK_LENGTH}
                </span>
              </span>
              <textarea
                dir="auto"
                rows={4}
                value={text}
                onChange={(event) => {
                  setText(event.target.value);
                  setFormError(undefined);
                }}
                placeholder={copy.promptPlaceholder}
                className="w-full resize-y rounded-md border border-border bg-background p-2 text-sm text-foreground focus:outline-none focus:ring-1 focus:ring-ring"
                data-testid="prompt-links-create-textarea"
              />
            </label>

            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                <span>{copy.scopeLabel}</span>
                <select
                  value={scope}
                  onChange={(event) => setScope(event.target.value as ScopeKey)}
                  className="rounded-md border border-border bg-background px-2 py-1.5 text-sm text-foreground"
                  data-testid="prompt-links-scope-select"
                >
                  {(workspaceId || scope === 'workspace') && (
                    <option value="workspace" disabled={!workspaceId}>
                      {copy.scopeWorkspace}
                    </option>
                  )}
                  {(canTargetSession || scope === 'session') && (
                    <option value="session" disabled={!canTargetSession}>
                      {copy.scopeSession}
                    </option>
                  )}
                  <option value="any">{copy.scopeAny}</option>
                </select>
              </label>

              <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                <span>{copy.expiryLabel}</span>
                <select
                  value={expiry}
                  onChange={(event) =>
                    setExpiry(event.target.value as ExpiryKey)
                  }
                  className="rounded-md border border-border bg-background px-2 py-1.5 text-sm text-foreground"
                >
                  <option value="24h">{copy.expiry24h}</option>
                  <option value="7d">{copy.expiry7d}</option>
                  <option value="30d">{copy.expiry30d}</option>
                  <option value="never">{copy.expiryNever}</option>
                </select>
              </label>

              <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                <span>{copy.maxUsesLabel}</span>
                <select
                  value={maxUses}
                  onChange={(event) =>
                    setMaxUses(event.target.value as MaxUsesKey)
                  }
                  className="rounded-md border border-border bg-background px-2 py-1.5 text-sm text-foreground"
                >
                  <option value="1">{copy.maxUsesOne}</option>
                  <option value="unlimited">{copy.maxUsesUnlimited}</option>
                </select>
              </label>
            </div>

            {formError && (
              <div role="alert" className="text-xs text-destructive">
                {formError}
              </div>
            )}

            <div className="flex justify-end">
              <Button
                type="button"
                disabled={submitting}
                onClick={() => void handleCreate()}
                data-testid="prompt-links-create-submit"
              >
                {submitting ? copy.creating : copy.createAndCopy}
              </Button>
            </div>

            {createdUrl && (
              <div className="flex flex-col gap-1.5 rounded-md border border-border bg-muted/40 p-2.5">
                <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                  <span>{copy.createdReady}</span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() =>
                      void copyText(createdUrl).then((ok) => {
                        if (ok) setCopiedId('__created__');
                      })
                    }
                  >
                    {copiedId === '__created__' ? (
                      <CheckIcon className="h-3.5 w-3.5" aria-hidden="true" />
                    ) : (
                      <CopyIcon className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    {copiedId === '__created__' ? copy.copied : copy.copyLink}
                  </Button>
                </div>
                <code
                  className="break-all text-xs text-foreground"
                  data-testid="prompt-links-created-url"
                >
                  {createdUrl}
                </code>
              </div>
            )}
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto">
            {currentActor && (
              <div className="rounded-md bg-muted/50 px-2.5 py-1.5 text-xs text-muted-foreground">
                {currentActor.kind === 'oauth'
                  ? `${copy.oauthScopeHint} ${formatPromptLinkActor(currentActor, actorLabels)}`
                  : copy.singleTokenHint}
              </div>
            )}

            {listError && (
              <div role="alert" className="text-xs text-destructive">
                {listError}
              </div>
            )}

            {!loadingList && links.length === 0 ? (
              <div className="py-6 text-center text-sm text-muted-foreground">
                {copy.emptyShared}
              </div>
            ) : (
              <ul
                className="flex flex-col gap-2"
                data-testid="prompt-links-shared-list"
              >
                {links.map((record) => {
                  const lifecycle = statusLabel(record);
                  const latestSent = [...record.events]
                    .reverse()
                    .find((event) => event.kind === 'sent');
                  const recentEvents = record.events.slice(-4).reverse();
                  const busy = busyLinkIds.has(record.id);
                  return (
                    <li
                      key={record.id}
                      className="flex flex-col gap-2 rounded-md border border-border p-2.5"
                      data-testid={`prompt-link-row-${record.id}`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <p
                          dir="auto"
                          className="line-clamp-2 min-w-0 flex-1 whitespace-pre-wrap break-words text-sm text-foreground"
                        >
                          {record.text}
                        </p>
                        <div className="flex shrink-0 flex-wrap items-center gap-1">
                          <span className="rounded bg-secondary px-1.5 py-0.5 text-xs font-medium text-secondary-foreground">
                            {stageLabel(record)}
                          </span>
                          {latestSent?.edited && (
                            <span className="rounded border border-border px-1.5 py-0.5 text-xs text-muted-foreground">
                              {copy.editedBadge}
                            </span>
                          )}
                          {lifecycle && (
                            <span className="rounded bg-destructive/15 px-1.5 py-0.5 text-xs text-destructive">
                              {lifecycle}
                            </span>
                          )}
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                        <span>{formatTimestamp(record.createdAt)}</span>
                        <span>
                          {copy.countOpened} {record.openCount} ·{' '}
                          {copy.countApplied} {record.applyCount} ·{' '}
                          {copy.countSent} {record.sentCount}
                        </span>
                      </div>

                      {recentEvents.length > 0 && (
                        <ul className="flex flex-col gap-1 border-t border-border/60 pt-1.5 text-xs text-muted-foreground">
                          {recentEvents.map((event, index) => (
                            <li
                              key={`${event.kind}-${event.at}-${index}`}
                              className="flex flex-wrap items-center justify-between gap-2"
                            >
                              <span>
                                {eventLabel(event.kind)}
                                {event.kind === 'sent' && event.edited
                                  ? ` (${copy.editedBadge})`
                                  : ''}{' '}
                                ·{' '}
                                {formatPromptLinkActor(
                                  event.actor,
                                  actorLabels,
                                )}
                              </span>
                              <span>{formatTimestamp(event.at)}</span>
                            </li>
                          ))}
                        </ul>
                      )}

                      <div className="flex flex-wrap items-center justify-end gap-1.5">
                        {latestSent?.sessionId && onOpenSession && (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() => {
                              onOpenChange(false);
                              onOpenSession(
                                latestSent.sessionId!,
                                latestSent.workspaceCwd,
                              );
                            }}
                            data-testid={`prompt-link-open-session-${record.id}`}
                          >
                            <ExternalLinkIcon
                              className="h-3.5 w-3.5"
                              aria-hidden="true"
                            />
                            {copy.openSession}
                          </Button>
                        )}
                        {record.status === 'active' && (
                          <>
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              disabled={busy}
                              onClick={() => void handleCopyRecord(record)}
                            >
                              {copiedId === record.id ? (
                                <CheckIcon
                                  className="h-3.5 w-3.5"
                                  aria-hidden="true"
                                />
                              ) : (
                                <CopyIcon
                                  className="h-3.5 w-3.5"
                                  aria-hidden="true"
                                />
                              )}
                              {copiedId === record.id
                                ? copy.copied
                                : copy.copyLink}
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              disabled={busy}
                              onClick={() => void handleRevoke(record.id)}
                              data-testid={`prompt-link-revoke-${record.id}`}
                            >
                              {copy.revoke}
                            </Button>
                          </>
                        )}
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={busy}
                          onClick={() => void handleDelete(record.id)}
                          data-testid={`prompt-link-delete-${record.id}`}
                        >
                          <Trash2Icon
                            className="h-3.5 w-3.5"
                            aria-hidden="true"
                          />
                          {copy.remove}
                        </Button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
