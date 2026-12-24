/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState } from 'react';
import { useWorkspaceActions } from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';

const messages = {
  missing: [
    'Codex CLI not found. Check PATH or QWEN_AGENT_CODEX_PATH.',
    '未找到 Codex CLI，请检查 PATH 或 QWEN_AGENT_CODEX_PATH。',
  ],
  outdated: ['Update Codex CLI to at least', '请升级 Codex CLI，最低版本：'],
  version_failed: [
    'Could not run codex --version. Check executable permissions.',
    '无法运行 codex --version，请检查执行权限。',
  ],
  failed: [
    'Cannot connect to Codex app-server. Check the CLI and retry.',
    '无法连接 Codex app-server，请检查 CLI 后重试。',
  ],
  signed_in: ['Connected · Signed in', '已连接 · 已登录'],
  signed_out: [
    'Connected · Not signed in. Run codex login in a local terminal.',
    '已连接 · 未登录，请在本机终端运行 codex login。',
  ],
  unknown: ['Connected · Account status unknown', '已连接 · 登录状态未知'],
  unavailable: [
    'Test unavailable. Check workspace permissions and retry.',
    '无法测试，请检查工作区权限后重试。',
  ],
};

function version(value: unknown) {
  return typeof value === 'string' &&
    /^\d{1,16}\.\d{1,16}\.\d{1,16}$/.test(value)
    ? value
    : '';
}

function resultText(data: unknown, lang: number) {
  const result = data as {
    status?: unknown;
    version?: unknown;
    minimum?: unknown;
  } | null;
  const status = result?.status;
  if (typeof status !== 'string' || !Object.hasOwn(messages, status))
    return messages.unavailable[lang];
  return [
    version(result?.version),
    messages[status as keyof typeof messages][lang],
    status === 'outdated' ? version(result?.minimum) : '',
  ]
    .filter(Boolean)
    .join(' ');
}

export function CodexDiagnostics({ workspaceId }: { workspaceId: string }) {
  const { language } = useI18n();
  const zh = language.startsWith('zh');
  const { testCodexConnection } = useWorkspaceActions();
  const [result, setResult] = useState<unknown>();
  const [busy, setBusy] = useState(false);
  if (!testCodexConnection) return null;
  const test = async () => {
    setBusy(true);
    try {
      setResult((await testCodexConnection(workspaceId)) ?? null);
    } catch {
      setResult(null);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 py-3">
      <div className="min-w-0 flex-1 basis-48">
        <div className="text-sm font-medium">Codex CLI</div>
        <div
          role="status"
          className="text-xs text-muted-foreground [overflow-wrap:anywhere]"
        >
          {busy
            ? zh
              ? '正在检查版本和登录状态…'
              : 'Checking version and account…'
            : result === undefined
              ? zh
                ? '检查本机连接，不发送模型请求。'
                : 'Check the local connection without sending a model request.'
              : resultText(result, zh ? 1 : 0)}
        </div>
      </div>
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={busy}
        onClick={() => void test()}
      >
        {zh ? '测试连接' : 'Test connection'}
      </Button>
    </div>
  );
}
