/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { useEffect, useRef, useState } from 'react';
import type { DaemonSessionSavedWorkflowDetail } from '@qwen-code/sdk/daemon';
import {
  useActions,
  useConnection,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Textarea } from '../ui/textarea';

function changedRange(before: string, after: string) {
  const oldLines = before.split('\n');
  const newLines = after.split('\n');
  let start = 0;
  while (start < oldLines.length && oldLines[start] === newLines[start])
    start++;
  while (
    oldLines.length > start &&
    newLines.length > start &&
    oldLines.at(-1) === newLines.at(-1)
  ) {
    oldLines.pop();
    newLines.pop();
  }
  return [
    ...oldLines.slice(start).map((line) => `- ${line}`),
    ...newLines.slice(start).map((line) => `+ ${line}`),
  ].join('\n');
}

export function WorkflowScriptEditor({
  sessionId,
  initialScript,
  original,
}: {
  sessionId: string;
  initialScript: string;
  original?: DaemonSessionSavedWorkflowDetail;
}) {
  const { language } = useI18n();
  const zh = language === 'zh-CN';
  const actions = useActions();
  const connection = useConnection();
  const commands = connection.supportedCommands;
  const supported =
    connection.sessionId === sessionId &&
    commands?.sessionId === sessionId &&
    commands.workflowToolFeatures?.saveCopy === true;
  const [open, setOpen] = useState(!original);
  const [script, setScript] = useState(initialScript);
  const [name, setName] = useState('');
  const [state, setState] = useState<
    'idle' | 'pending' | 'stale' | 'failed' | 'saved'
  >('idle');
  const pending = state === 'pending';
  const taken =
    state !== 'saved' &&
    (name === original?.name ||
      commands?.savedWorkflows?.some((item) => item.name === name));
  const valid =
    /^[a-z][a-z0-9-]{0,40}$/.test(name) && !taken && !!script.trim();
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  async function save() {
    if (!supported || pending || !valid) return;
    setState('pending');
    try {
      if (original && state !== 'stale') {
        const current = await actions
          .readSavedWorkflow(original.name)
          .catch(() => null);
        if (!mounted.current) return;
        if (
          current?.sessionId !== sessionId ||
          current.name !== original.name ||
          current.source !== original.source ||
          current.scriptPath !== original.scriptPath ||
          current.script !== original.script
        ) {
          setState('stale');
          return;
        }
      }
      const saved = await actions.saveWorkflowCopy(name, script, sessionId);
      setState(saved ? 'saved' : 'failed');
    } catch {
      setState('failed');
    }
  }

  return (
    <div className="grid min-w-0 grid-cols-1 gap-2 text-sm">
      {original && (
        <Button
          className="justify-self-start"
          size="sm"
          variant="outline"
          disabled={pending}
          aria-expanded={open}
          onClick={() => {
            setOpen(!open);
            setScript(initialScript);
            setName('');
            setState('idle');
          }}
        >
          {open
            ? zh
              ? '关闭并丢弃草稿'
              : 'Close and discard draft'
            : zh
              ? '编辑副本'
              : 'Edit a copy'}
        </Button>
      )}
      {open && (
        <>
          <label>
            {zh ? '脚本草稿' : 'Script draft'}
            <Textarea
              className="min-h-36 font-mono"
              disabled={pending}
              spellCheck={false}
              value={script}
              onChange={(event) => {
                setScript(event.target.value);
                setState('idle');
              }}
            />
          </label>
          {script !== initialScript && (
            <div>
              {zh
                ? '变化区间（− 原稿 / + 草稿）'
                : 'Changed range (− original / + draft)'}
              <pre
                className="max-h-40 overflow-auto rounded-md bg-muted p-2 text-xs"
                tabIndex={0}
              >
                {changedRange(initialScript, script)}
              </pre>
            </div>
          )}
          <label>
            {zh ? '项目副本名称' : 'Project copy name'}
            <Input
              value={name}
              disabled={pending}
              onChange={(event) => {
                setName(event.target.value);
                setState('idle');
              }}
            />
          </label>
          <div className="text-xs text-muted-foreground">
            {taken
              ? zh
                ? '名称已存在，请换一个。'
                : 'Name taken. Choose another.'
              : zh
                ? '以小写字母开头，仅限小写字母、数字和短横线，最多 41 字符。'
                : 'Start with a lowercase letter. Use a–z, digits and hyphens, up to 41 characters.'}{' '}
            {zh ? '只新建，不覆盖。' : 'Creates a new file only.'}
          </div>
          {!supported && (
            <div role="status">
              {zh
                ? '此会话不支持保存副本。'
                : 'Saving copies is unavailable in this session.'}
            </div>
          )}
          {state === 'stale' && (
            <div role="alert">
              {zh
                ? '原件已变化或无法核对。仍要从当前草稿新建副本吗？'
                : 'Original changed or could not be verified. Create a copy from this draft anyway?'}
            </div>
          )}
          {state === 'failed' && (
            <div role="alert">
              {zh
                ? '未确认保存，请刷新检查名称和权限后再试。'
                : 'Save not confirmed. Refresh and check the name and permissions before retrying.'}
            </div>
          )}
          {state === 'saved' ? (
            <div role="status" className="break-all">
              {zh ? '已新建' : 'Created'} .qwen/workflows/{name}.js
            </div>
          ) : (
            <Button
              className="justify-self-start"
              size="sm"
              disabled={!supported || pending || !valid}
              onClick={() => void save()}
            >
              {pending
                ? zh
                  ? '保存中…'
                  : 'Saving…'
                : state === 'stale'
                  ? zh
                    ? '仍然新建副本'
                    : 'Create copy anyway'
                  : zh
                    ? '另存副本'
                    : 'Save a copy'}
            </Button>
          )}
        </>
      )}
    </div>
  );
}
