/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState, type RefObject } from 'react';
import { useI18n } from '../../i18n';
import type { WebShellLanguage } from '../../i18n-language';
import {
  MAX_PREVIEW_DIAGNOSTICS,
  PREVIEW_BRIDGE_CHANNEL,
  type PreviewBridgeSession,
} from './preview-bridge';

const messages = {
  en: [
    'Failed requests',
    'Waiting for same-origin fetch errors (400–599). Root-relative paths only, masked. Stops at 50.',
    'Request diagnostics unavailable.',
  ],
  'zh-CN': [
    '失败请求',
    '等待同源 fetch 错误（400–599）。仅限根相对路径，路径已隐藏。满 50 条停止。',
    '无法获取请求诊断。',
  ],
  'zh-TW': [
    '失敗請求',
    '等待同源 fetch 錯誤（400–599）。僅限根相對路徑，路徑已隱藏。滿 50 筆停止。',
    '無法取得請求診斷。',
  ],
  ja: [
    '失敗したリクエスト',
    '同一オリジンの fetch エラー（400–599）を待機中。ルート相対パスのみ、マスク済み。50 件で停止。',
    'リクエスト診断を利用できません。',
  ],
  ru: [
    'Ошибки запросов',
    'Ожидание ошибок fetch (400–599) того же источника. Только пути от корня, скрыты. До 50 записей.',
    'Диагностика запросов недоступна.',
  ],
  ar: [
    'الطلبات الفاشلة',
    'بانتظار أخطاء fetch من نفس المصدر (400–599). مسارات مخفية من الجذر فقط. يتوقف عند 50.',
    'تشخيص الطلبات غير متاح.',
  ],
} satisfies Record<WebShellLanguage, string[]>;

export function requestLine(data: unknown) {
  if (!data || typeof data !== 'object') return;
  const { method, status, ms, path } = data as Record<string, unknown>;
  if (
    typeof method !== 'string' ||
    !/^(GET|POST|PUT|DELETE|HEAD|OPTIONS|PATCH)$/.test(method) ||
    typeof status !== 'number' ||
    !Number.isInteger(status) ||
    status < 400 ||
    status > 599 ||
    typeof ms !== 'number' ||
    !Number.isSafeInteger(ms) ||
    ms < 0 ||
    typeof path !== 'string' ||
    !/^(\/\*){1,6}$/.test(path)
  )
    return;
  return `${status} ${method} ${path} · ${ms} ms`;
}

export interface RequestSource {
  session: PreviewBridgeSession;
  frame: RefObject<HTMLIFrameElement | null>;
}

export function RequestDiagnostics({
  session,
  frame,
  enabled,
  onChange,
}: RequestSource & { enabled: boolean; onChange: (value: boolean) => void }) {
  const { language } = useI18n();
  const [label, waiting, unavailable] = messages[language];
  const [state, setState] = useState<'pending' | 'ready' | 'missing'>(
    'pending',
  );
  const [lines, setLines] = useState<string[]>([]);
  useEffect(() => {
    if (!enabled) return;
    const { port1, port2 } = new MessageChannel();
    let ready = false;
    let count = 0;
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      port1.onmessage = null;
      port1.postMessage('stop');
      port1.close();
    };
    const timer = window.setTimeout(() => {
      setState('missing');
      close();
    }, 2500);
    port1.onmessage = ({ data }) => {
      if (!ready && data === 'ready') {
        window.clearTimeout(timer);
        ready = true;
        setState('ready');
      } else if (ready) {
        const line = requestLine(data);
        if (!line) return;
        setLines((prev) => [line, ...prev]);
        if (++count === MAX_PREVIEW_DIAGNOSTICS) close();
      }
    };
    frame.current?.contentWindow?.postMessage(
      {
        channel: PREVIEW_BRIDGE_CHANNEL,
        nonce: session.nonce,
        type: 'observe-requests',
      },
      session.proxyOrigin,
      [port2],
    );
    return () => {
      window.clearTimeout(timer);
      close();
      setLines([]);
      setState('pending');
    };
  }, [enabled, session, frame]);
  return (
    <div className="space-y-1 border-b border-border pb-2">
      <label className="flex min-h-7 cursor-pointer items-center gap-2">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(e) => onChange(e.target.checked)}
        />
        {label}
        {enabled &&
          lines.length > 0 &&
          ` (${lines.length}/${MAX_PREVIEW_DIAGNOSTICS})`}
      </label>
      {enabled &&
        (lines.length ? (
          <ol dir="ltr" className="font-mono tabular-nums">
            {lines.map((line, index) => (
              <li key={lines.length - index}>{line}</li>
            ))}
          </ol>
        ) : (
          <p role="status" className="text-muted-foreground">
            {state === 'missing'
              ? unavailable
              : state === 'ready'
                ? waiting
                : '…'}
          </p>
        ))}
    </div>
  );
}
