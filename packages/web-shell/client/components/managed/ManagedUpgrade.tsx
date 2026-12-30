import { useEffect, useRef, useState } from 'react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '../ui/dialog';

const messages = {
  en: {
    title: 'Managed upgrade',
    warning:
      'Upgrading stops this entire Managed deployment for all users. Confirm a maintenance window before continuing.',
    apply: 'Confirm downtime and upgrade',
    waiting: 'Waiting for upgrade status…',
    unknown: 'Upgrade not confirmed. Check status before trying again.',
    failed:
      'Upgrade failed. An administrator must recover the deployment manually.',
    success: 'Upgrade complete. Refresh the page.',
  },
  'zh-CN': {
    title: 'Managed 升级',
    warning:
      '升级将暂停整个 Managed 部署，影响所有用户。请先确认停机维护时间。',
    apply: '确认停机并升级',
    waiting: '等待升级状态…',
    unknown: '未确认升级请求，请先检查状态再重试。',
    failed: '升级失败，需要管理员手动恢复部署。',
    success: '升级成功，请刷新页面。',
  },
  'zh-TW': {
    title: 'Managed 升級',
    warning:
      '升級將暫停整個 Managed 部署，影響所有使用者。請先確認停機維護時間。',
    apply: '確認停機並升級',
    waiting: '等待升級狀態…',
    unknown: '未確認升級請求，請先檢查狀態再重試。',
    failed: '升級失敗，需要管理員手動恢復部署。',
    success: '升級成功，請重新整理頁面。',
  },
  ru: {
    title: 'Обновление Managed',
    warning:
      'Обновление остановит всю систему Managed для всех пользователей. Согласуйте время простоя.',
    apply: 'Подтвердить простой и обновить',
    waiting: 'Ожидание статуса обновления…',
    unknown:
      'Запрос не подтверждён. Проверьте статус перед повторной попыткой.',
    failed:
      'Ошибка обновления. Администратор должен вручную восстановить систему.',
    success: 'Обновление завершено. Обновите страницу.',
  },
  ar: {
    title: 'ترقية Managed',
    warning:
      'ستتوقف خدمة Managed بالكامل لجميع المستخدمين. تأكد من تحديد موعد الصيانة قبل المتابعة.',
    apply: 'تأكيد التوقف والترقية',
    waiting: 'بانتظار حالة الترقية…',
    unknown: 'لم يتم تأكيد الطلب. تحقق من الحالة قبل إعادة المحاولة.',
    failed: 'فشلت الترقية. يجب على المسؤول استعادة الخدمة يدويًا.',
    success: 'اكتملت الترقية. أعد تحميل الصفحة.',
  },
  ja: {
    title: 'マネージドアップグレード',
    warning:
      'アップグレードすると、この Managed デプロイ全体がすべてのユーザーに対して停止します。続行する前にメンテナンス時間帯を確認してください。',
    apply: 'ダウンタイムとアップグレードの確認',
    waiting: 'アップグレードのステータスを待っています…',
    unknown:
      'アップグレードを確認できませんでした。再試行する前にステータスを確認してください。',
    failed:
      'アップグレードに失敗しました。管理者がデプロイを手動で復旧する必要があります。',
    success: 'アップグレードが完了しました。ページを再読み込みしてください。',
  },
};

const discoveryError = {
  en: 'Unable to check for updates.',
  'zh-CN': '无法检查更新。',
  'zh-TW': '無法檢查更新。',
  ru: 'Не удалось проверить обновления.',
  ar: 'تعذّر التحقق من التحديثات.',

  ja: '更新を確認できません。',
};

interface Status {
  current: string;
  available: string | null;
  phase: string;
  target: string | null;
  discoveryFailed?: boolean;
}

const running = [
  'preflight',
  'drain',
  'stop',
  'backup',
  'install',
  'harness',
  'start',
  'verify',
  'resume',
];
const options: RequestInit = {
  mode: 'same-origin',
  credentials: 'same-origin',
  cache: 'no-store',
  redirect: 'error',
};

function version(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

async function readStatus(
  signal: AbortSignal,
): Promise<Status | null | 'denied'> {
  const response = await fetch('/managed-upgrade/v1/status', {
    ...options,
    signal,
  });
  if (response.status === 401 || response.status === 403) return 'denied';
  if (
    !response.ok ||
    !/^application\/json(?:\s*;|$)/i.test(
      response.headers.get('content-type') ?? '',
    )
  )
    return null;
  const data: Status = await response.json();
  return data &&
    version(data.current) &&
    (data.available === null || version(data.available)) &&
    (data.target === null || version(data.target)) &&
    ['idle', 'failed', 'succeeded', ...running].includes(data.phase)
    ? data
    : null;
}

export function ManagedUpgrade({
  actionsEnabled = true,
}: {
  actionsEnabled?: boolean;
}) {
  const { language, t } = useI18n();
  const text = messages[language];
  const [status, setStatus] = useState<Status | null>(null);
  const [revision, setRevision] = useState(0);
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<'pending' | 'unknown' | 'success'>();
  const expected = useRef<string | null>(null);
  const submitting = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let unmatched = 0;
    async function check() {
      const next = await readStatus(controller.signal).catch(() => null);
      if (controller.signal.aborted) return;
      setChecking(false);
      if (next === 'denied') {
        setStatus(null);
        return;
      }
      setStatus(next);
      if (next?.phase === 'failed') {
        expected.current = null;
        setResult(undefined);
        return;
      }
      if (next && running.includes(next.phase)) {
        unmatched = 0;
        expected.current = next.target;
        setResult('pending');
      } else if (!expected.current) {
        // A remount after the job finished must still report the completion,
        // unless a newer release is already staged and offerable.
        if (
          next?.phase === 'succeeded' &&
          next.target &&
          next.current === next.target &&
          !next.available
        ) {
          setResult('success');
          return;
        }
        setResult(undefined);
        return;
      } else if (
        next?.phase === 'succeeded' &&
        next.target === expected.current &&
        next.current === expected.current
      ) {
        // The first reads after acceptance can still describe the last job.
        expected.current = null;
        setResult('success');
        return;
      } else if (++unmatched >= 4) {
        // Only the latest job is persisted. A missed result may never reappear.
        expected.current = null;
        setResult('unknown');
        return;
      }
      timer = setTimeout(check, 2000);
    }
    void check();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [revision]);

  async function apply(target: string) {
    if (submitting.current) return;
    submitting.current = true;
    setResult('pending');
    const response = await fetch('/managed-upgrade/v1/apply', {
      ...options,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Managed-Upgrade': '1' },
      body: JSON.stringify({ version: target }),
    }).catch(() => null);
    submitting.current = false;
    if (response?.status === 401 || response?.status === 403) {
      setStatus(null);
      return;
    }
    if (response?.status !== 202) {
      setResult('unknown');
      return;
    }
    expected.current = target;
    setRevision((value) => value + 1);
  }

  if (!status) return null;
  const { current, available, phase } = status;
  const pending = result === 'pending';
  const offer =
    !result && phase !== 'failed' && available !== current && available;
  const notice =
    phase === 'failed'
      ? text.failed
      : pending
        ? running.includes(phase)
          ? `${phase} · ${status.target ?? ''}`
          : text.waiting
        : result
          ? text[result]
          : status.discoveryFailed
            ? discoveryError[language]
            : null;
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button type="button" variant="ghost" size="sm">
          {text.title}
          {notice
            ? ' · ' + (pending ? '…' : result === 'success' ? '✓' : '!')
            : ''}
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{text.title}</DialogTitle>
          <DialogDescription className="break-all" dir="ltr">
            {current}
            {offer && ` → ${offer}`}
          </DialogDescription>
        </DialogHeader>
        <p role="status">
          {notice ?? (offer ? text.warning : t('branchPicker.hint.upToDate'))}
        </p>
        <DialogFooter className="flex-wrap">
          <DialogClose asChild>
            <Button variant="ghost">{t('common.close')}</Button>
          </DialogClose>
          {!pending && (
            <Button
              variant="outline"
              disabled={checking || !actionsEnabled}
              onClick={() => {
                setChecking(true);
                setRevision((value) => value + 1);
              }}
            >
              {t('extensions.manage.checkUpdates')}
            </Button>
          )}
          {offer && (
            <Button
              variant="destructive"
              disabled={checking || !actionsEnabled}
              onClick={() => void apply(offer)}
            >
              {text.apply}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
