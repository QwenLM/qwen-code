// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ACPToolCall } from '../../adapters/types';
import { WebShellCustomizationProvider } from '../../customization';
import { getTranslator, I18nProvider, loadLanguage } from '../../i18n';
import { TranscriptRenderModeProvider } from '../../transcriptRenderMode';
import { ToolGroup } from './ToolGroup';

const shell: ACPToolCall = {
  callId: 'build',
  status: 'in_progress',
  toolName: 'run_shell_command',
  startTime: 1000,
  args: {
    description: 'Build project',
    command: 'TOKEN=secret npm run build -- --token=hidden',
  },
};
const wait: ACPToolCall = {
  ...shell,
  callId: 'wait',
  toolName: 'Bash',
  startTime: 6000,
  args: {
    command: 'sleep 6 # intentional-sleep: secret',
    description: 'Allow sync',
  },
};
let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(10000);
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
});
function render(...tools: ACPToolCall[]) {
  act(() =>
    root.render(
      <I18nProvider language="en">
        <ToolGroup tools={tools} />
      </I18nProvider>,
    ),
  );
  return container.querySelector('button')!;
}

it('shows the command and description without assignment values or argument tails', () => {
  const button = render(shell);
  const summary = button.children[1];
  expect(summary.children).toHaveLength(1);
  expect(summary.textContent).toContain('Build project');
  expect(summary.textContent).toContain('npm run build');
  expect(summary.textContent).toContain('0:09');
  expect(button.querySelector('code bdi[dir=ltr]')?.textContent).toBe(
    'npm run build',
  );
  expect(button.outerHTML).not.toMatch(/secret|token=hidden/);
  expect(button.querySelector('time')?.textContent).toBe('0:09');
  act(() => button.click());
  expect(button.getAttribute('aria-expanded')).toBe('true');
  expect(button.querySelector('time')?.textContent).toBe('0:09');
  act(() => {
    vi.advanceTimersByTime(3000);
  });
  expect(button.querySelector('time')?.textContent).toBe('0:12');
  act(() => button.click());
  expect(button.querySelector('time')).not.toBeNull();
});

it('shares a clock, keeps Waiting at zero and removes rows only on status updates', () => {
  const button = render(shell, wait);
  const times = () =>
    Array.from(button.querySelectorAll('time'), (el) => el.textContent);
  expect(times()).toEqual(['0:09']);
  expect(button.textContent).toContain('Waiting');
  expect(button.textContent).toContain('Allow sync');
  expect(button.textContent).toContain('sleep 6');
  expect(button.textContent).not.toContain('secret');
  expect(button.textContent).toContain('0:02 left');
  expect(vi.getTimerCount()).toBe(1);
  act(() => {
    vi.advanceTimersByTime(3000);
  });
  expect(times()).toEqual(['0:12']);
  expect(button.textContent).toContain('Waiting');
  expect(button.textContent).toContain('0:00 left');
  const done = { ...wait, status: 'completed' as const };
  expect(render(shell, done).textContent).not.toContain('Waiting');
  expect(times()).toEqual(['0:12']);
  expect(
    render({ ...shell, status: 'failed' }, done).querySelector('time'),
  ).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
});

it.each([
  'sleep 5 && npm test',
  'sleep 5; git status',
  'sleep 5 | cat',
  'sleep 5 &',
  'sleep 5 # intentional-sleep\necho ok',
  'sleep $TIME',
  'sleep 1 2',
  'sleep 5#not-comment',
  'echo sleep 5',
  'SLEEP 3',
  'sleep 4 > out',
  'sleep 5\ntrue',
  'sleep 5\n\n',
])('keeps %s running', (command) => {
  const button = render({ ...shell, args: { command } });
  expect(button.textContent).toContain('Running');
  expect(button.textContent).not.toMatch(/Waiting|left/);
});

it('accepts a single trailing line terminator on a literal sleep', () => {
  for (const command of ['sleep 5\n', 'sleep 5 # intentional-sleep\r\n']) {
    const button = render({ ...wait, args: { command } });
    expect(button.textContent).toContain('Waiting');
    expect(button.textContent).toContain('0:01 left');
    expect(button.querySelector('time')).toBeNull();
    expect(button.querySelector('code')?.textContent).toBe('sleep 5');
  }
});

it('caps the command prefix scan at 256 characters', () => {
  const withoutDescription = render({
    ...shell,
    args: {
      command: `${' '.repeat(300)}npm run build --secret`,
    },
  });
  expect(withoutDescription.querySelectorAll('code')).toHaveLength(1);
  expect(withoutDescription.querySelector('code')?.textContent).toBe('Shell');
  expect(withoutDescription.outerHTML).not.toContain('secret');

  const withDescription = render({
    ...shell,
    args: {
      ...shell.args,
      command: `${' '.repeat(300)}npm run build --secret`,
    },
  });
  expect(withDescription.textContent).toContain('Build project');
  expect(withDescription.querySelectorAll('code')).toHaveLength(0);
  expect(withDescription.outerHTML).not.toContain('secret');
});

it('omits the redundant generic Shell second row when a description exists and inlines commands without descriptions', () => {
  const describedGeneric = render({
    ...shell,
    args: {
      description: 'Search bundle for disk warnings',
      command: 'TOKEN="private" rg disk dist/',
    },
  });
  expect(describedGeneric.textContent).toContain(
    'Search bundle for disk warnings',
  );
  expect(describedGeneric.querySelectorAll('code')).toHaveLength(0);
  expect(describedGeneric.querySelector('time')?.textContent).toBe('0:09');

  const undescribed = render({
    ...shell,
    args: { command: 'git diff --stat' },
  });
  const undescribedCodes = undescribed.querySelectorAll('code');
  expect(undescribedCodes).toHaveLength(1);
  expect(undescribedCodes[0]?.textContent).toBe('git diff');
  expect(undescribedCodes[0]?.parentElement?.textContent).toContain('Running');
});

it.each([
  ['git status --short', 'git status'],
  ['git diff --private', 'git diff'],
  ['git; diff private', 'git'],
  ['npm run | build', 'npm'],
  ['npm run lint --private', 'npm run lint'],
  ['npm test --private', 'npm test'],
  ['pnpm test --private', 'pnpm test'],
  ['yarn install --private', 'yarn install'],
  ['curl https://private:token@example.invalid', 'curl'],
  ['node -e "private"', 'node'],
  ['TOKEN="private text" yarn build', 'Shell'],
])('limits the core of %s to %s', (command, core) => {
  const button = render({ ...shell, args: { command } });
  expect(button.querySelectorAll('code')).toHaveLength(1);
  expect(button.querySelector('code')?.textContent).toBe(core);
  expect(button.outerHTML).not.toContain('private');
});

it('keeps the literal sleep unit suffix in the command label', () => {
  for (const [command, label] of [
    ['sleep 6', 'sleep 6'],
    ['sleep 2m', 'sleep 2m'],
    ['sleep 2h', 'sleep 2h'],
  ] as const) {
    expect(
      render({ ...wait, args: { command } }).querySelector('code')?.textContent,
    ).toBe(label);
  }
});

it('rounds remaining fractions up, but does not invent a start time', () => {
  expect(
    render({ ...wait, args: { command: ' sleep 1.01m ' } }).textContent,
  ).toContain('0:57 left');
  const button = render({ ...wait, startTime: undefined });
  expect(button.textContent).toContain('Waiting');
  expect(button.textContent).not.toContain('left');
  expect(button.querySelector('time')).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
});

it('preserves mixed tools, pending approval and background launchers', () => {
  const mixed = render(wait, {
    ...shell,
    toolName: 'ReadFile',
    args: { file_path: 'index.ts' },
  });
  expect(mixed.textContent).toContain('index.ts');
  expect(mixed.textContent).not.toContain('Waiting');
  expect(render({ ...wait, status: 'pending' }).textContent).not.toContain(
    'Waiting',
  );
  expect(
    render({ ...wait, args: { ...wait.args, is_background: true } })
      .textContent,
  ).not.toContain('Waiting');
  act(() =>
    root.render(
      <ToolGroup
        tools={[wait]}
        pendingApproval={{
          id: 'permission',
          toolCallId: wait.callId,
          content: [],
          options: [],
        }}
      />,
    ),
  );
  expect(container.querySelector('time')).toBeNull();
  expect(container.textContent).toContain('sleep 6');
});

it('defers to a host header override instead of live rows', () => {
  act(() =>
    root.render(
      <WebShellCustomizationProvider
        value={{ renderToolHeaderExtra: () => <span>custom header</span> }}
      >
        <I18nProvider language="en">
          <ToolGroup tools={[wait]} />
        </I18nProvider>
      </WebShellCustomizationProvider>,
    ),
  );
  const button = container.querySelector('button')!;
  expect(button.textContent).toContain('custom header');
  expect(button.textContent).not.toContain('Waiting');
  expect(button.querySelector('time')).toBeNull();
  act(() => button.click());
  expect(container.textContent).toContain('sleep 6');
});

it.each([
  ['cancelled', { ...shell, wasCancelled: true }],
  ['ended', { ...shell, endTime: 12000 }],
  ['background-mode', { ...shell, executionMode: 'background' }],
  [
    'run_in_background',
    { ...shell, args: { ...shell.args, run_in_background: true } },
  ],
  [
    'background-subagent',
    { ...shell, subContent: 'nested', rawOutput: { status: 'background' } },
  ],
] as Array<[string, ACPToolCall]>)(
  'keeps the old summary for a %s shell',
  (_name, tool) => {
    const button = render(tool);
    expect(button.querySelector('time')).toBeNull();
    expect(button.textContent).not.toContain('Waiting');
    expect(button.textContent).toContain('Build project');
  },
);

it('keeps the old summary for a lone background subagent', () => {
  const button = render({
    ...shell,
    callId: 'agent-bg',
    toolName: 'agent',
    args: { description: 'Background work', run_in_background: true },
  });
  expect(button.querySelector('time')).toBeNull();
  expect(button.textContent).toContain('Background work');
});

it('refuses unsafe or oversized sleep values', () => {
  for (const command of ['sleep 9999999999999991', 'sleep 00000000000000001']) {
    const button = render({ ...shell, args: { command } });
    expect(button.textContent).toContain('Running');
    expect(button.textContent).not.toMatch(/Waiting|left/);
    expect(button.querySelector('code')?.textContent).toBe('sleep');
  }
});

it('clamps a future start to zero elapsed and scales hour and day units', () => {
  const future = render({ ...shell, startTime: 12000 });
  expect(future.querySelector('time')?.textContent).toBe('0:00');
  expect(render({ ...wait, startTime: 12000 }).textContent).toContain(
    '0:06 left',
  );
  expect(
    render({ ...wait, args: { command: 'sleep 2h' } }).textContent,
  ).toContain('119:56 left');
  expect(
    render({ ...wait, args: { command: 'sleep 1d' } }).textContent,
  ).toContain('1439:56 left');
});

it('escapes control characters and truncates long descriptions', () => {
  const escaped = render({
    ...shell,
    args: { ...shell.args, description: 'Build\x07\bnow' },
  });
  expect(escaped.textContent).toContain('Build\\u0007\\bnow');
  const long = render({
    ...shell,
    args: { ...shell.args, description: 'a'.repeat(130) },
  });
  expect(long.textContent).toContain(`${'a'.repeat(120)}...`);
  expect(long.textContent).not.toContain('a'.repeat(121));
});

it('keeps a streaming thought ahead of live rows', () => {
  act(() =>
    root.render(
      <I18nProvider language="en">
        <ToolGroup
          tools={[wait]}
          thoughts={[{ id: 't1', content: 'Pondering', isStreaming: true }]}
        />
      </I18nProvider>,
    ),
  );
  const button = container.querySelector('button')!;
  expect(button.textContent).toContain('Thinking');
  expect(button.textContent).not.toContain('Waiting');
  expect(button.querySelector('time')).toBeNull();
});

it.each(['readonly', 'document'] as const)(
  'does not add live rows to %s',
  (mode) => {
    act(() =>
      root.render(
        <TranscriptRenderModeProvider value={mode}>
          <ToolGroup tools={[wait]} />
        </TranscriptRenderModeProvider>,
      ),
    );
    expect(container.querySelector('button')?.textContent).toContain(
      'Allow sync',
    );
    expect(container.querySelector('button time')).toBeNull();
  },
);

it('does not add live rows when built for transcripts', () => {
  vi.stubEnv('MODE', 'transcript');
  try {
    const button = render(wait);
    expect(button.textContent).toContain('Allow sync');
    expect(button.textContent).not.toContain('Waiting');
    expect(button.querySelector('time')).toBeNull();
  } finally {
    vi.unstubAllEnvs();
  }
});

it.each([
  ['en', 'Running', 'Waiting', '0:02 left'],
  ['zh-CN', '正在执行', '等待中', '剩余 0:02'],
  ['zh-TW', '正在執行', '等待中', '剩餘 0:02'],
  ['ru', 'Выполняется', 'Ожидание', 'Осталось 0:02'],
  ['ar', 'قيد التنفيذ', 'قيد الانتظار', 'المتبقي 0:02'],
] as const)(
  'renders the %s catalog',
  async (language, running, waiting, remaining) => {
    await loadLanguage(language);
    expect(getTranslator(language)('runningCommands.live.running')).toBe(
      running,
    );
    act(() =>
      root.render(
        <I18nProvider language={language}>
          <ToolGroup tools={[wait]} />
        </I18nProvider>,
      ),
    );
    expect(container.textContent).toContain(waiting);
    expect(container.textContent).toContain(remaining);
  },
);

const liveOutput = {
  ansiOutput: [[{ text: 'PASS src/a.test.ts' }], [{ text: 'Tests 2 passed' }]],
  totalLines: 2,
  totalBytes: 40,
};

it('keeps the sleep countdown in the header while expanded', () => {
  const button = render(wait);
  expect(button.textContent).toContain('0:02 left');
  act(() => button.click());
  expect(button.getAttribute('aria-expanded')).toBe('true');
  expect(button.textContent).toContain('0:02 left');
  act(() => {
    vi.advanceTimersByTime(3000);
  });
  expect(button.textContent).toContain('Waiting');
  expect(button.textContent).toContain('0:00 left');
});

it('appends output progress to running command rows but not sleep rows', () => {
  const button = render({ ...shell, rawOutput: liveOutput });
  expect(button.textContent).toContain('Build project');
  expect(button.textContent).toContain('npm run build');
  expect(button.textContent).toContain('0:09');
  expect(button.textContent).toContain('2 lines');
  expect(button.textContent).toContain('Tests 2 passed');
  const waited = render({ ...wait, rawOutput: liveOutput });
  expect(waited.textContent).toContain('0:02 left');
  expect(waited.textContent).not.toContain('2 lines');
  expect(waited.textContent).not.toContain('Tests 2 passed');
});

it('redacts secrets from the live output tail and truncates long lines', () => {
  const secrets = render({
    ...shell,
    rawOutput: {
      ansiOutput: [
        [
          {
            text: 'Authorization: Bearer supersecret token=abcd https://u:p@example.invalid/x ghp_abcdefghijklmnopqrstuvwx',
          },
        ],
      ],
      totalLines: 2,
      totalBytes: 100,
    },
  });
  expect(secrets.outerHTML).not.toMatch(/supersecret|token=abcd|u:p@|ghp_/);
  expect(secrets.textContent).toContain('2 lines');
  const long = render({
    ...shell,
    rawOutput: { ansiOutput: [[{ text: 'x'.repeat(100) }]], totalLines: 2 },
  });
  expect(long.textContent).toContain(`${'x'.repeat(80)}...`);
  expect(long.textContent).not.toContain('x'.repeat(81));
  const escaped = render({
    ...shell,
    rawOutput: {
      ansiOutput: [[{ text: `\u0007${'y'.repeat(100)}` }]],
      totalLines: 2,
    },
  });
  expect(escaped.textContent).toContain('\\u0007');
  expect(escaped.outerHTML).not.toContain('\u0007');
});

it('redacts common credential shapes and keeps benign tail text intact', () => {
  const renderTail = (text: string) =>
    render({
      ...shell,
      rawOutput: { ansiOutput: [[{ text }]], totalLines: 2 },
    }).querySelector('[class*="tail"]')?.textContent ?? '';
  const secrets = [
    ['{"token":"supersecret"}', 'supersecret', '{"token":…}'],
    ['{"password": "hunter2"}', 'hunter2', '{"password": …}'],
    [
      'postgres://user:supersecret@db.invalid/app',
      'supersecret',
      'postgres://user:…@db.invalid/app',
    ],
    [
      'redis://:supersecret@cache.invalid:6379',
      'supersecret',
      'redis://:…@cache.invalid:6379',
    ],
    [
      'ssh://deploy:hunter2@example.invalid/repo',
      'hunter2',
      'ssh://deploy:…@example.invalid/repo',
    ],
    ['https://user:pa@ss@host/x', 'ss@host', 'https://user:…@host/x'],
    ['https://user:a@b@c@host/x', 'b@c', 'https://user:…@host/x'],
    ['https://:pa@ss@host/x', 'ss@host', 'https://:…@host/x'],
    ['https://u@1:pass@host/x', 'pass', 'https://u@1:…@host/x'],
    [
      'Authorization: Basic dXNlcjpwYXNz',
      'dXNlcjpwYXNz',
      'Authorization: Basic …',
    ],
    [
      'Authorization: Token tok_1234567890abcdef',
      'tok_1234567890abcdef',
      'Authorization: Token …',
    ],
    [
      'Proxy-Authorization: Basic dXNlcjpwYXNz',
      'dXNlcjpwYXNz',
      'Proxy-Authorization: Basic …',
    ],
    [
      'HTTP_AUTHORIZATION=Basic dXNlcjpwYXNz',
      'dXNlcjpwYXNz',
      'HTTP_AUTHORIZATION=Basic …',
    ],
    [
      'curl --token abcdef123456 https://example.invalid',
      'abcdef123456',
      'curl --token … https://example.invalid',
    ],
    [
      'curl --token "abc def" https://example.invalid',
      'abc def',
      'curl --token … https://example.invalid',
    ],
    ['curl --token "unclosed secret', 'unclosed secret', 'curl --token …'],
    [
      'curl --access-token abcdef123456 https://example.invalid',
      'abcdef123456',
      'curl --access-token … https://example.invalid',
    ],
    [
      'curl --passphrase hunter2 https://example.invalid',
      'hunter2',
      'curl --passphrase … https://example.invalid',
    ],
    [
      'tool --private-key supersecretkey https://example.invalid',
      'supersecretkey',
      'tool --private-key … https://example.invalid',
    ],
    [
      'tool --access-key supersecretkey https://example.invalid',
      'supersecretkey',
      'tool --access-key … https://example.invalid',
    ],
    ['passphrase=hunter2', 'hunter2', 'passphrase=…'],
    ['private_key=supersecretkey', 'supersecretkey', 'private_key=…'],
    ['access_key=supersecretkey', 'supersecretkey', 'access_key=…'],
    ['cmd --arg --token supersecret', 'supersecret', 'cmd --arg --token …'],
    ['url=https://x?token=supersecret', 'supersecret', 'url=https://x?token=…'],
    ['token="unclosed secret value', 'unclosed secret', 'token=…'],
    [
      '{"Authorization":"Basic dXNlcjpwYXNz"}',
      'dXNlcjpwYXNz',
      '{"Authorization":"Basic …"}',
    ],
    [
      'Authorization: AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20261218, SignedHeaders=host, Signature=deadbeef',
      'deadbeef',
      'Authorization: AWS4-HMAC-SHA256 …',
    ],
    [
      'curl -u admin:s3cr3t https://example.invalid',
      's3cr3t',
      'curl -u … https://example.invalid',
    ],
    [
      'curl -uadmin:s3cr3t https://example.invalid',
      's3cr3t',
      'curl -u… https://example.invalid',
    ],
    [
      'curl -u user:p@ss@word https://example.invalid',
      '@word',
      'curl -u … https://example.invalid',
    ],
    [
      'curl -u alice@corp.com:p@ssword https://example.invalid',
      'p@ssword',
      'curl -u … https://example.invalid',
    ],
    [
      'curl -u :supersecret https://example.invalid',
      'supersecret',
      'curl -u … https://example.invalid',
    ],
    [
      'curl -u supersecret: https://example.invalid',
      'supersecret',
      'curl -u … https://example.invalid',
    ],
    [
      'curl -u "admin:p@ss word" https://example.invalid',
      'p@ss word',
      'curl -u … https://example.invalid',
    ],
    [
      'curl --user=admin:s3cr3t https://example.invalid',
      's3cr3t',
      'curl --user=… https://example.invalid',
    ],
    ['github_pat_11ABCDEFG0123456789abcdef', '11ABCDEFG', '…'],
    ['xoxb-123456789012-abcdefghij', '123456789012', '…'],
    ['AKIAIOSFODNN7EXAMPLE', 'IOSFODNN7EXAMPLE', '…'],
    ['glpat-abcdefghij1234567890', 'abcdefghij1234567890', '…'],
    ['AIzaSyA1234567890abcdefghijk', 'SyA1234567890', '…'],
    ['npm_abcdefghijklmnopqrstuvwxyz0123456789', 'abcdefghijklmnop', '…'],
    ['sk-1234567890abcdef- done', '1234567890abcdef', '… done'],
    [
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9',
      'eyJhbGciOiJIUzI1NiJ9',
      '…',
    ],
    [
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.sig-end- done',
      'sig-end-',
      '… done',
    ],
    [
      `https://user:${'B'.repeat(300)}@host/x`,
      'BBBBBBBBBBBBBBBB',
      'https://user:…@host/x',
    ],
    [
      `https://user:${'C'.repeat(4200)}@host/x`,
      'CCCCCCCCCCCCCCCC',
      'https://user:…@host/x',
    ],
    [
      'tool --signing-key supersecretkey https://example.invalid',
      'supersecretkey',
      'tool --signing-key … https://example.invalid',
    ],
    ['signing_key=supersecretkey', 'supersecretkey', 'signing_key=…'],
    ['secret_key=supersecretkey', 'supersecretkey', 'secret_key=…'],
    ['password_hash=supersecretkey', 'supersecretkey', 'password_hash=…'],
    ['Cookie: session=abc123secret', 'abc123secret', 'Cookie: …'],
    ['Set-Cookie: session=abc123secret', 'abc123secret', 'Set-Cookie: …'],
    ['cmd:--token hunter2', 'hunter2', 'cmd:--token …'],
    ['cmd --other,--token hunter2', 'hunter2', 'cmd --other,--token …'],
    ['cmd;--token hunter2', 'hunter2', 'cmd;--token …'],
    ['cmd&--token hunter2', 'hunter2', 'cmd&--token …'],
    ['{"accessToken":"supersecret"}', 'supersecret', '{"accessToken":…}'],
    ['{"refreshToken":"supersecret"}', 'supersecret', '{"refreshToken":…}'],
    ['{"clientSecret":"supersecret"}', 'supersecret', '{"clientSecret":…}'],
    ['accessToken=supersecret', 'supersecret', 'accessToken=…'],
    ['clientSecret=supersecret', 'supersecret', 'clientSecret=…'],
    ['secretKey=supersecret', 'supersecret', 'secretKey=…'],
    ['passwordHash=supersecret', 'supersecret', 'passwordHash=…'],
    ['tool --accessToken supersecret', 'supersecret', 'tool --accessToken …'],
    ['sessionToken=supersecret', 'supersecret', 'sessionToken=…'],
    ['authToken=supersecret', 'supersecret', 'authToken=…'],
    ['csrfToken=supersecret', 'supersecret', 'csrfToken=…'],
    ['oauthToken=supersecret', 'supersecret', 'oauthToken=…'],
    ['apiToken=supersecret', 'supersecret', 'apiToken=…'],
    ['bearerToken=supersecret', 'supersecret', 'bearerToken=…'],
    ['secretAccessKey=supersecret', 'supersecret', 'secretAccessKey=…'],
    ['awsSecretAccessKey=supersecret', 'supersecret', 'awsSecretAccessKey=…'],
    ['{"sessionToken":"supersecret"}', 'supersecret', '{"sessionToken":…}'],
    [
      '{"secretAccessKey":"supersecret"}',
      'supersecret',
      '{"secretAccessKey":…}',
    ],
    ['tool --sessionToken supersecret', 'supersecret', 'tool --sessionToken …'],
    ['tool --secretKey supersecret', 'supersecret', 'tool --secretKey …'],
    [
      'proxyAuthorization: Basic dXNlcjpwYXNz',
      'dXNlcjpwYXNz',
      'proxyAuthorization: Basic …',
    ],
    [
      'ProxyAuthorization: Basic dXNlcjpwYXNz',
      'dXNlcjpwYXNz',
      'ProxyAuthorization: Basic …',
    ],
    ['AccessToken=supersecret', 'supersecret', 'AccessToken=…'],
    ['ClientSecret=supersecret', 'supersecret', 'ClientSecret=…'],
    ['SecretAccessKey=supersecret', 'supersecret', 'SecretAccessKey=…'],
    ['tool --pass hunter2', 'hunter2', 'tool --pass …'],
    ['tool --pwd hunter2', 'hunter2', 'tool --pwd …'],
    ['tool --pat hunter2abcdef', 'hunter2abcdef', 'tool --pat …'],
    ['mysql -phunter2', 'hunter2', 'mysql -p…'],
    ['mysqldump -phunter2 db', 'hunter2', 'mysqldump -p… db'],
    ['mysql -u root -psecret db', 'secret', 'mysql -u root -p… db'],
    ['mysqladmin -phunter2 status', 'hunter2', 'mysqladmin -p… status'],
    ['MYSQL -phunter2', 'hunter2', 'MYSQL -p…'],
    ['MARIADB -phunter2', 'hunter2', 'MARIADB -p…'],
    ['MYSQLDUMP -phunter2 db', 'hunter2', 'MYSQLDUMP -p… db'],
    ['pass=hunter2', 'hunter2', 'pass=…'],
    ['{"pass":"hunter2"}', 'hunter2', '{"pass":…}'],
    ['pass: hunter2', 'hunter2', 'pass: …'],
    ['PASS=hunter2', 'hunter2', 'PASS=…'],
    ['DB_PASS=supersecret', 'supersecret', 'DB_PASS=…'],
    ['MYSQL_PASS=supersecret', 'supersecret', 'MYSQL_PASS=…'],
    ['REDIS_PASS=supersecret', 'supersecret', 'REDIS_PASS=…'],
    ['API_PASS=supersecret', 'supersecret', 'API_PASS=…'],
    ['pat=hunter2', 'hunter2', 'pat=…'],
    ['GITHUB_PAT=supersecret', 'supersecret', 'GITHUB_PAT=…'],
    ['pwd=hunter2', 'hunter2', 'pwd=…'],
    ['credentials=supersecret', 'supersecret', 'credentials=…'],
    ['token2=supersecret', 'supersecret', 'token2=…'],
    ['accessToken2=supersecret', 'supersecret', 'accessToken2=…'],
    ['auth=supersecret', 'supersecret', 'auth=…'],
    ['auth: hunter2', 'hunter2', 'auth: …'],
    ['AUTH=supersecret', 'supersecret', 'AUTH=…'],
    ['token=Basic,dXNlcjpwYXNz', 'dXNlcjpwYXNz', 'token=Basic,…'],
    [
      'tool --auth-header "Basic dXNlcjpwYXNz"',
      'dXNlcjpwYXNz',
      'tool --auth-header …',
    ],
    ['x-auth=supersecret', 'supersecret', 'x-auth=…'],
    [
      'authorization_header=Basic dXNlcjpwYXNz',
      'dXNlcjpwYXNz',
      'authorization_header=Basic …',
    ],
    ['tool --auth hunter2', 'hunter2', 'tool --auth …'],
    ['tool --pass=hunter2', 'hunter2', 'tool --pass=…'],
    ['tool --pwd=hunter2', 'hunter2', 'tool --pwd=…'],
    ['tool --auth=hunter2', 'hunter2', 'tool --auth=…'],
    ['tool --pat=hunter2', 'hunter2', 'tool --pat=…'],
    ['tool --token = hunter2', 'hunter2', 'tool --token = …'],
    ['tool --pass == hunter2', 'hunter2', 'tool --pass == …'],
    ['tool --pass = hunter2', 'hunter2', 'tool --pass = …'],
    [
      'authorizationHeader: Basic dXNlcjpwYXNz',
      'dXNlcjpwYXNz',
      'authorizationHeader: Basic …',
    ],
    [
      'authorizationHeader=Basic+dXNlcjpwYXNz',
      'dXNlcjpwYXNz',
      'authorizationHeader=…',
    ],
    [
      'authorization_header: Basic dXNlcjpwYXNz',
      'dXNlcjpwYXNz',
      'authorization_header: Basic …',
    ],
    [
      'AuthorizationHeader: Basic dXNlcjpwYXNz',
      'dXNlcjpwYXNz',
      'AuthorizationHeader: Basic …',
    ],
    [
      'authorizationData: Basic dXNlcjpwYXNz',
      'dXNlcjpwYXNz',
      'authorizationData: Basic …',
    ],
    [
      'AuthorizationValue: Basic dXNlcjpwYXNz',
      'dXNlcjpwYXNz',
      'AuthorizationValue: Basic …',
    ],
    [
      'HTTPAuthorization: Basic dXNlcjpwYXNz',
      'dXNlcjpwYXNz',
      'HTTPAuthorization: Basic …',
    ],
    [
      'XAuthorization: Basic dXNlcjpwYXNz',
      'dXNlcjpwYXNz',
      'XAuthorization: Basic …',
    ],
    ['DB_PASSWORD_V2=supersecret', 'supersecret', 'DB_PASSWORD_V2=…'],
    ['API_KEY_PROD=supersecret', 'supersecret', 'API_KEY_PROD=…'],
    ['JWT_SECRET_OLD=supersecret', 'supersecret', 'JWT_SECRET_OLD=…'],
    ['password_backup=supersecret', 'supersecret', 'password_backup=…'],
    ['token_prev=supersecret', 'supersecret', 'token_prev=…'],
    ['hmac_secret_v2=supersecret', 'supersecret', 'hmac_secret_v2=…'],
    ['SECRET_PROD=supersecret', 'supersecret', 'SECRET_PROD=…'],
    ['TOKEN_OLD=supersecret', 'supersecret', 'TOKEN_OLD=…'],
    ['secret_key_id=abc123secretvalue', 'abc123secretvalue', 'secret_key_id=…'],
    ['access_key_id=abcdef123', 'abcdef123', 'access_key_id=…'],
    ['accesstoken=supersecret', 'supersecret', 'accesstoken=…'],
    ['refreshtoken=supersecret', 'supersecret', 'refreshtoken=…'],
    ['idtoken=supersecret', 'supersecret', 'idtoken=…'],
    ['clientsecret=supersecret', 'supersecret', 'clientsecret=…'],
    ['secretkey=supersecret', 'supersecret', 'secretkey=…'],
    ['passwordhash=supersecret', 'supersecret', 'passwordhash=…'],
    ['SECRETKEY=supersecret', 'supersecret', 'SECRETKEY=…'],
    ['ACCESSTOKEN=supersecret', 'supersecret', 'ACCESSTOKEN=…'],
    ['--accessToken=supersecret', 'supersecret', '--accessToken=…'],
    ['--secretKey=supersecret', 'supersecret', '--secretKey=…'],
    ['--passwordHash=supersecret', 'supersecret', '--passwordHash=…'],
    ['my_accessToken=supersecret', 'supersecret', 'my_accessToken=…'],
    ['aws_secretAccessKey=supersecret', 'supersecret', 'aws_secretAccessKey=…'],
    ['x-apiToken=supersecret', 'supersecret', 'x-apiToken=…'],
    ['x_authToken=supersecret', 'supersecret', 'x_authToken=…'],
    ['prod_apiToken=supersecret', 'supersecret', 'prod_apiToken=…'],
    ['dbpassword=supersecret', 'supersecret', 'dbpassword=…'],
    [
      'X-Auth-Token: Basic dXNlcjpwYXNz',
      'dXNlcjpwYXNz',
      'X-Auth-Token: Basic …',
    ],
    ['accessToken: Basic dXNlcjpwYXNz', 'dXNlcjpwYXNz', 'accessToken: Basic …'],
    ['token: Basic dXNlcjpwYXNz', 'dXNlcjpwYXNz', 'token: Basic …'],
    [
      'curl -H "Bearer abcdef123456" https://example.invalid',
      'abcdef123456',
      'curl -H "Bearer …" https://example.invalid',
    ],
  ] as const;
  for (const [line, secret, expected] of secrets) {
    const tail = renderTail(line);
    expect(tail).not.toContain(secret);
    expect(tail).toBe(expected);
  }
  expect(renderTail('Authorization: Basic …')).toBe('Authorization: Basic …');
  for (const benign of [
    'https://example.invalid:8443/path?x=1',
    'https://example.invalid:8443/path?email=a@b',
    'https://example.invalid:8443#a@b',
    'https://example.invalid:8443/path?tokenize=yes',
    'ssh://git@github.com/repo.git',
    'ssh://git@github.com:22/org/repo.git',
    'Authorization required',
    'token expiry in 5m',
    'password policy updated',
    'prompt_tokens=123 completion_tokens=45',
    'passwordless=true',
    'docker run -u 1000:1000 image',
    'docker run -u 1000:1000:1000 image',
    'token_count=7',
    'token_limit=5',
    'token_type=bearer',
    'token_expiry=3600',
    'password_expiry=90d',
    'password_policy=strict',
    'secret_name=app-config',
    'authorization_required=true',
    'credential_helper=store',
    'api_key_name=foo',
    'secretKeyName=my-key',
    'SecretKeyName=my-key',
    'AccessTokenCount=3',
    'accessTokenCount=3',
    'passwordHashAlgorithm=sha256',
    'idTokenStatus=ok',
    'token_count_v2=7',
    'secret_name_prod=app-config',
    'authorization_required_v2=true',
    'credential_helper_path=store',
    'password_policy_v2=strict',
    'oauth=github',
    'tool --oauth-provider github',
    'auth_enabled=true',
    'auth_mode=basic',
    'auth_method=oauth2',
    'auth_scheme=Bearer',
    'auth_provider=github',
    'auth=none',
    'auth=basic',
    'auth=oauth2',
    'auth=pkce',
    'token_endpoint=https://login.example.invalid/oauth/token',
    'authorization_endpoint=https://login.example.invalid/authorize',
    'token_url=https://login.example.invalid/oauth/token',
    'authorization_url=https://login.example.invalid/auth',
    'credential_store=keyring',
    'api_key_header=X-API-Key',
    'password_ttl=3600',
    'token_issuer=https://issuer.example.invalid',
    'docker login --password-stdin https://registry.example.invalid',
    'mycli --password-file /run/secrets/dbpass',
    'mycli --token-file /run/secrets/token',
    'authorization_flow=pkce',
    'credential_format=pem',
    'token_usage=42',
    'password_min_length=12',
    'token_length=32',
    'token_scopes=repo,read:org',
    'PWD=/home/user',
    'pwd="/home/user"',
    'pass_through=true',
    'authorization_enabled=true',
    'token_enabled=true',
    'secret_mode=prod',
    'password_method=argon2',
    'sort_key=foo',
    'primary_key=id',
    'curl -u alice https://example.invalid',
    'curl --user-agent agent https://example.invalid',
    'curl --user-agent:foo https://example.invalid',
    'tool --passive value',
    'tool --patch value',
    'tool --author value',
    'tool --pass-through value',
    '--token-count 5',
    '--token-version 2',
    'docker run -p8080:80 image',
  ]) {
    expect(renderTail(benign)).toBe(benign);
  }
});

it('renders singular line progress, ignores trailing blank lines, rejects malformed live output, and isolates tail direction', () => {
  const single = render({
    ...shell,
    rawOutput: {
      ansiOutput: [[{ text: 'done' }], [], [{ text: '   ' }]],
      totalLines: 1,
    },
  });
  expect(single.textContent).toContain('1 line');
  expect(single.textContent).not.toContain('1 lines');
  const tail = single.querySelector('[class*="tail"]');
  expect(tail?.textContent).toBe('done');
  expect(tail?.getAttribute('dir')).toBe('ltr');

  const malformed = render({
    ...shell,
    rawOutput: { ansiOutput: 'invalid', totalLines: 5 },
  });
  expect(malformed.textContent).not.toContain('5 lines');

  const fractional = render({
    ...shell,
    rawOutput: { totalLines: 0.5 },
  });
  expect(fractional.textContent).not.toContain('0 lines');
});

it('caps parallel live commands and summarizes the rest', () => {
  const tools: ACPToolCall[] = ['alpha', 'beta', 'gamma', 'delta'].map(
    (callId, index) => ({
      ...shell,
      callId,
      args: {
        ...shell.args,
        description: `Task ${index + 1}`,
        command: 'npm test',
      },
    }),
  );
  const button = render(...tools);
  expect(button.querySelectorAll('code')).toHaveLength(3);
  expect(button.textContent).toContain('Task 3');
  expect(button.textContent).not.toContain('Task 4');
  expect(button.textContent).toContain('+1 more');
});
