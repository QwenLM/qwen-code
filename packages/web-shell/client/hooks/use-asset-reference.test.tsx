// @vitest-environment jsdom
import { redo, undo } from '@codemirror/commands';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { resultSelection } from '../components/table-selection/result';
import { selectionTag } from '../components/table-selection/selection';
import {
  ASSET_PREFIX,
  createInputAnnotationsFromComposerTags,
} from '../utils/composerTag';
import { replyQuote } from '../test/replyQuoteHelper';
import { TABLE_PREVIEW_PREFIX } from '../utils/table-preview';
import { parseReplyQuotesFromMessage } from '../utils/reply-quote';
import { assetTag, type AssetSource } from './use-asset-reference';
import {
  loadComposerDraftData,
  saveComposerDraft,
} from './composer-draft-storage';
import { useComposerCore, type UseComposerCoreReturn } from './useComposerCore';
import { findRetryableManagedTurnError } from '../components/managed/managed-turn-retry';

const row = {
  type: 'table' as const,
  assetId: 'orders-id',
  displayName: 'Orders',
};
it.each(['table', 'column', 'dataset', 'metric'] as const)(
  'projects %s as untrusted data only',
  (type) => {
    const fields = {
      ...row,
      type,
      qualifiedName: 'foo@x<`>&"',
      revision: 'v1',
    };
    const result = {
      ...fields,
      metadata: 'secret',
      provider: 'spoof',
      serialized: '/bad',
      toJSON: () => 'secret',
    };
    const tag = assetTag('catalog', result)!;
    expect(JSON.stringify(tag)).not.toMatch(/secret|spoof|bad/);
    expect(tag.value).toBe(fields.qualifiedName);
    expect(tag.serialized).not.toMatch(/[@<>`&]/);
    expect(tag.serialized.startsWith(ASSET_PREFIX)).toBe(true);
    expect(JSON.parse(tag.serialized.slice(ASSET_PREFIX.length))).toEqual({
      ...fields,
      provider: 'catalog',
    });
  },
);
it.each(['', ' ', 'x'.repeat(257), 'a\nb', 'b\u202ec', 'x\u2029', 'x\u0000'])(
  'rejects invalid identifier %j',
  (value) => {
    expect(assetTag(value, row)).toBeUndefined();
    for (const key of [
      'type',
      'assetId',
      'displayName',
      'qualifiedName',
      'revision',
    ]) {
      expect(assetTag('catalog', { ...row, [key]: value })).toBeUndefined();
    }
  },
);
let container: HTMLElement;
let root: Root;
let core: UseComposerCoreReturn;
const inputChange = vi.fn();
const submit = vi.fn();
const search = vi.fn<AssetSource['catalog']['search']>();
const source = {
  catalog: { provider: 'catalog', label: 'Assets', search },
  sessionId: 's1',
  workspaceId: 'w1',
  owner: {},
};
function Composer({
  assets,
  disabled,
  dialogOpen,
}: {
  assets?: AssetSource;
  disabled: boolean;
  dialogOpen: boolean;
}) {
  core = useComposerCore({
    commands: [],
    editorTheme: {},
    onSubmit: submit,
    onInputTextChange: inputChange,
    assetSource: assets,
    sessionId: assets?.sessionId,
    disabled,
    dialogOpen,
    shellModeEnabled: true,
  });
  return <div ref={core.containerRef} />;
}
function render(assets?: AssetSource, disabled = false, dialogOpen = false) {
  act(() =>
    root.render(
      <I18nProvider language="en">
        <Composer assets={assets} disabled={disabled} dialogOpen={dialogOpen} />
      </I18nProvider>,
    ),
  );
}
beforeEach(() => {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  search.mockReset().mockResolvedValue([row]);
  submit.mockReset();
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  localStorage.clear();
});
async function open() {
  act(() => {
    core.focus();
    core.insertText('ask @');
  });
  const index = core.atMenu?.providers.findIndex((p) => p.id === 'data-assets');
  expect(index).toBeGreaterThanOrEqual(0);
  await act(async () => {
    core.acceptAtCompletion(index);
  });
}
async function select() {
  render(source);
  await open();
  await act(async () => {
    await vi.waitFor(() => expect(search).toHaveBeenCalled());
  });
  expect(core.atMenu?.items[0].label).toContain('Orders');
  act(() => {
    core.acceptAtCompletion(0);
  });
  expect(core.getText().trim()).toBe('ask');
  expect(core.composerTags).toHaveLength(1);
  expect(submit).not.toHaveBeenCalled();
}
function snapshot(revision: string) {
  return selectionTag(
    resultSelection({
      resultId: 'orders',
      revision,
      columns: [{ name: 'region', type: 'text' }],
      rows: [[revision], ['withheld']],
      truncated: false,
    }),
    'en',
  );
}

it.each(['keep', 'remove', 'invalidate'])(
  'submits only retained snapshots after %s asset',
  async (action) => {
    await select();
    const [first, removed, last] = ['a', 'b', 'c'].map(snapshot);
    act(() => core.handle.addTags([first, removed, last]));
    act(() => core.removeTopTag(removed.id));
    const asset = assetTag('catalog', row)!;
    if (action === 'remove') act(() => core.removeTopTag(asset.id));
    if (action === 'invalidate')
      render({ ...source, catalog: { ...source.catalog } });
    const mixed = action === 'keep';
    const retained = mixed ? [asset, first, last] : [first, last];
    expect(core.composerTags).toEqual(retained);
    expect(submit).not.toHaveBeenCalled();
    act(() => core.submitText());
    const [text, , , , metadata] = submit.mock.calls[0];
    expect(text).toBe(
      retained.map((tag) => tag.serialized).join('\n') + '\n\nask',
    );
    expect(text).not.toContain('withheld');
    expect(metadata.assetReference).toBe(mixed ? true : undefined);
    expect(metadata.inputAnnotations).toMatchObject(
      [first, last].map((tag) => ({
        start: text.indexOf(tag.serialized),
        end: text.indexOf(tag.serialized) + tag.serialized!.length,
        reference: { id: tag.id },
      })),
    );
    const retry = findRetryableManagedTurnError(
      [
        { id: 'u', role: 'user', content: text, timestamp: 1 },
        {
          id: 'e',
          role: 'system',
          variant: 'error',
          source: 'turn_error',
          content: 'timeout',
          timestamp: 2,
        },
      ],
      true,
    );
    expect(retry?.promptText).toBe(mixed ? undefined : text);
    expect(core.composerTags).toEqual([]);
  },
);

it('restores draft protection on redo and undo of deletion', () => {
  render(source);
  const view = core.viewRef.current!;
  const text = 'Analyze the release architecture';
  act(() => core.insertText(text, { suppressSessionSuggestion: true }));
  act(() => {
    undo(view);
  });
  expect(core.getText()).toBe('');
  act(() => {
    redo(view);
  });
  expect(inputChange).toHaveBeenLastCalledWith(text, true);
  act(() => view.dispatch({ changes: { from: 0, to: text.length } }));
  expect(core.getText()).toBe('');
  act(() => {
    undo(view);
  });
  expect(inputChange).toHaveBeenLastCalledWith(text, true);
});

it.each(['sql', 'table'])('protects edited and restored %s drafts', (kind) => {
  render(source);
  const text = 'Analyze the release architecture';
  inputChange.mockClear();
  act(() => {
    core.handle.insertText(text, {
      position: 'end',
      suppressSessionSuggestion: true,
    });
    if (kind === 'table') core.handle.addTags([snapshot('a')]);
  });
  expect(inputChange).toHaveBeenLastCalledWith(text, true);
  act(() => core.insertText(' more', { position: 'end' }));
  expect(inputChange).toHaveBeenLastCalledWith(`${text} more`, true);
  render({ ...source, sessionId: 's2' });
  act(() => core.setText(text));
  expect(inputChange).toHaveBeenLastCalledWith(text);
  render(source);
  expect(core.getText()).toBe(`${text} more`);
  expect(inputChange).toHaveBeenLastCalledWith(`${text} more`, true);
  act(() => core.setText(''));
  act(() => core.setText(text));
  expect(inputChange).toHaveBeenLastCalledWith(text);
});

it.each(['/', '!', '　！', 'shell'])(
  'keeps snapshots out of %s commands after staging',
  async (prefix) => {
    await select();
    const tags = [snapshot('a'), snapshot('b')];
    act(() => core.handle.addTags(tags));
    if (prefix === 'shell') act(() => core.setShellMode(true));
    else act(() => core.setText(prefix, { prepend: true }));
    const before = core.handle.getText();
    act(() => core.submitText());
    expect(submit).not.toHaveBeenCalled();
    expect(core.handle.getText()).toBe(before);
    expect(core.composerTags.slice(-2)).toEqual(tags);
  },
);

it.each(['/', '!', '！'])(
  'omits the asset from %s commands but clears the accepted draft',
  async (prefix) => {
    await select();
    act(() => core.setText(prefix, { prepend: true }));
    expect(core.composerTags).toHaveLength(1);
    act(() => core.submitText());
    expect(submit.mock.calls[0][0]).toBe(`${prefix}ask`);
    expect(submit.mock.calls[0][4].assetReference).toBeUndefined();
    expect(core.getText()).toBe('');
    expect(core.composerTags).toEqual([]);
  },
);

it('preserves edits made while a command awaits acceptance', async () => {
  await select();
  act(() => core.setText('/', { prepend: true }));
  submit.mockReturnValueOnce(false);
  act(() => core.submitText());
  expect(core.composerTags).toHaveLength(1);
  act(() => core.insertText('more', { position: 'end' }));
  const edited = core.getText();
  expect(edited).toContain('more');
  act(() => submit.mock.calls[0][3]());
  expect(core.getText()).toBe(edited);
  expect(core.composerTags).toHaveLength(1);
});
it('submits only on send, without annotations, history tags or Managed turn retry', async () => {
  await select();
  expect(search).toHaveBeenCalledWith(
    expect.objectContaining({
      sessionId: 's1',
      workspaceId: 'w1',
      signal: expect.any(AbortSignal),
    }),
  );
  act(() => core.submitText());
  const [text, , , , metadata] = submit.mock.calls[0];
  expect(text).toBe(`${assetTag('catalog', row)!.serialized}\n\nask`);
  expect(metadata.draftText).toBe('ask');
  expect(metadata.assetReference).toBe(true);
  expect(metadata.inputAnnotations).toBeUndefined();
  expect(metadata.draftTags).toBeUndefined();
  expect(core.composerTags).toEqual([]);
  expect(JSON.stringify(localStorage)).not.toContain('orders-id');
  expect(
    findRetryableManagedTurnError(
      [
        { id: 'u', role: 'user', content: text, timestamp: 1 },
        {
          id: 'e',
          role: 'system',
          variant: 'error',
          source: 'turn_error',
          content: 'timeout',
          timestamp: 2,
        },
      ],
      true,
    ),
  ).toBeUndefined();
});
it('keeps the selected asset when adding a point from the chart dialog', async () => {
  await select();
  render(source, true, true);
  const point = { id: 'point', value: 'chart point' };
  act(() => core.handle.addTags([point], { placement: 'top' }));
  render(source);
  expect(core.composerTags).toEqual([assetTag('catalog', row), point]);
  act(() => core.submitText());
  const [text, , , , metadata] = submit.mock.calls[0];
  expect(text).toBe(
    `${assetTag('catalog', row)!.serialized}\nchart point\n\nask`,
  );
  expect(metadata.assetReference).toBe(true);
  expect(metadata.draftTags).toEqual([point]);
  expect(JSON.stringify(localStorage)).not.toContain('orders-id');
});
it('keeps reply quotes but not assets or snapshots in mixed input history', async () => {
  await select();
  const tag = snapshot('v1');
  const quote = replyQuote('reply-1', 'Review Orders');
  act(() => {
    core.addReplyQuote(quote);
    core.handle.addTags([tag], { placement: 'top' });
  });
  act(() => core.submitText());
  const [text, , , , metadata] = submit.mock.calls[0];
  const parsed = parseReplyQuotesFromMessage(text);
  expect(parsed.quotes).toEqual([quote]);
  expect(parsed.body).toBe(
    `${assetTag('catalog', row)!.serialized}\n${tag.serialized}\n\nask`,
  );
  expect(metadata.inputAnnotations).toHaveLength(1);
  const [annotation] = metadata.inputAnnotations;
  expect(text.slice(annotation.start, annotation.end)).toBe(tag.serialized);
  expect(metadata.draftTags).toEqual([tag]);
  expect(JSON.stringify(localStorage)).not.toContain('orders-id');
  act(() => core.retryLast());
  const retry = parseReplyQuotesFromMessage(submit.mock.calls[1][0]);
  expect(retry.quotes).toEqual([quote]);
  expect(retry.body).toBe('ask');
});

it('drops malformed reference drafts without exposing their serialized tags', () => {
  const key = 'snapshot-draft';
  saveComposerDraft(key, 'ask', { tags: [snapshot('sample')], inlineTags: [] });
  const stored = localStorage.getItem(key)!;
  expect(loadComposerDraftData(key)?.text).toBe('ask');
  localStorage.setItem(
    key,
    stored.replace('"inlineTags":[]', '"inlineTags":{}'),
  );
  expect(loadComposerDraftData(key)).toBeNull();
  localStorage.setItem(key, 'plain text');
  expect(loadComposerDraftData(key)?.text).toBe('plain text');
});

it.each(['edit', 'reload', 'save', 'mixed', 'prefix', 'blank line', 'file'])(
  'keeps only the question in history after snapshot %s without a valid range',
  (action) => {
    render(source);
    const tag = snapshot('sample');
    const tags =
      action === 'mixed' ? [snapshot('a'), snapshot('b'), tag] : [tag];
    const block = tags.map((item) => item.serialized).join('\n');
    const text = block + (action === 'file' ? '\n@notes.txt' : '') + '\n\nask';
    const from = action === 'prefix' ? 3 : text.lastIndexOf('sample') + 1;
    const insert = action === 'blank line' || action === 'mixed' ? '\n\n' : 'X';
    const edited = text.slice(0, from) + insert + text.slice(from);
    if (action === 'reload') {
      act(() => core.handle.setText(edited));
    } else {
      act(() => {
        core.handle.setText(text);
        core.handle.restoreInputAnnotations?.(
          createInputAnnotationsFromComposerTags(text, tags),
        );
      });
      act(() => core.viewRef.current!.dispatch({ changes: { from, insert } }));
    }
    if (action === 'save') {
      act(() => core.handle.saveCurrentDraftToHistory());
    } else {
      act(() => core.submitText());
      expect(submit.mock.calls[0][0]).toBe(edited);
      expect(submit.mock.calls[0][4]?.inputAnnotations ?? []).toHaveLength(
        tags.length - 1,
      );
    }
    act(() => core.retryLast());
    expect(submit.mock.calls.at(-1)?.[0]).toBe('ask');
  },
);

it.each([
  'between',
  'single newline',
  'question first',
  'partial',
  'banner',
  'unannotated',
] as const)(
  'recalls only the question after changing restored preview layout: %s',
  (layout) => {
    render(source);
    const first = snapshot('alpha');
    const second = snapshot('beta');
    const question =
      layout === 'banner' ? `Explain "${TABLE_PREVIEW_PREFIX}"` : 'ask';
    const text = {
      between: `${first.serialized}\n\n${second.serialized}\n\nask`,
      'single newline': `${first.serialized}\nask`,
      'question first': `ask\n\n${first.serialized}`,
      partial:
        first.serialized!.slice(first.serialized!.indexOf('"rowCount"')) +
        '\n\nask',
      banner: question,
      unannotated: `${first.serialized}\n\n${second.serialized}\nask`,
    }[layout];
    const annotations =
      layout === 'unannotated'
        ? []
        : createInputAnnotationsFromComposerTags(text, [first, second]);
    act(() => {
      core.handle.setText(text);
      core.handle.restoreInputAnnotations?.(annotations);
    });
    act(() => core.submitText());
    expect(submit.mock.calls[0][0]).toBe(text);
    act(() => core.retryLast());
    expect(submit.mock.calls[1]?.[0]).toBe(question);
  },
);

it.each(['submit', 'save', 'shell', 'slash'])(
  'recognizes restored snapshot ranges on %s',
  (action) => {
    render(source);
    const tag = snapshot('restored');
    const body = `ask about literal text\n${tag.serialized}`;
    const text = `${tag.serialized}\n\n${body}`;
    const annotations = createInputAnnotationsFromComposerTags(text, [tag]);
    act(() => {
      core.handle.setText(text);
      core.handle.restoreInputAnnotations?.(annotations);
    });
    if (action === 'shell' || action === 'slash') {
      if (action === 'shell') act(() => core.setShellMode(true));
      else act(() => core.setText('/test ', { prepend: true }));
      act(() => core.submitText());
      expect(submit).not.toHaveBeenCalled();
      expect(core.getText()).toContain(text);
      return;
    }
    act(() => core.setText('  ', { prepend: true }));
    if (action === 'submit') {
      act(() => core.submitText());
      expect(submit.mock.calls[0][0]).toBe(text);
      expect(submit.mock.calls[0][4].inputAnnotations).toEqual(annotations);
    } else {
      act(() => core.handle.saveCurrentDraftToHistory());
    }
    act(() => core.retryLast());
    expect(submit.mock.calls.at(-1)?.[0]).toBe(body);
  },
);

it('annotates a top tag after the same name in the asset prefix', async () => {
  await select();
  const tag = { id: 'ordinary', serialized: 'Orders', value: 'Orders' };
  act(() => core.handle.addTags([tag]));
  act(() => core.submitText());
  const [text, , , , metadata] = submit.mock.calls[0];
  const start = assetTag('catalog', row)!.serialized.length + 1;
  expect(text).toBe(`${assetTag('catalog', row)!.serialized}\nOrders\n\nask`);
  expect(metadata.inputAnnotations).toMatchObject([
    { start, end: start + 6, text: 'Orders', reference: { id: tag.id } },
  ]);
});
it('removes a reference without touching text', async () => {
  await select();
  act(() => core.removeTopTag(core.composerTags[0].id));
  act(() => core.submitText());
  expect(submit.mock.calls[0][0]).toBe('ask');
});
it.each([
  'provider',
  'workspace',
  'revision',
  'session',
  'shell',
  'disabled',
  'replacement',
  'absent',
])('drops the selection on %s', async (change) => {
  await select();
  switch (change) {
    case 'provider':
      render({ ...source, catalog: { ...source.catalog } });
      break;
    case 'workspace':
      render({ ...source, workspaceId: 'w2' });
      break;
    case 'revision':
      render({ ...source, revision: 2 });
      break;
    case 'session':
      render({ ...source, sessionId: 's2' });
      break;
    case 'shell':
      act(() => core.setShellMode(true));
      break;
    case 'disabled':
      render(source, true);
      break;
    case 'replacement':
      act(() => core.setText('new'));
      break;
    default:
      render();
  }
  expect(core.composerTags).toEqual([]);
});
it('aborts on provider replacement and ignores results from a noncooperative host', async () => {
  let finish!: () => void;
  search.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = () => resolve([row]);
      }),
  );
  render(source);
  await open();
  await vi.waitFor(() => expect(search).toHaveBeenCalled());
  render({ ...source, catalog: { ...source.catalog } });
  expect(search.mock.calls[0][0].signal.aborted).toBe(true);
  await act(async () => finish());
  expect(core.atMenu).toBeNull();
  expect(core.composerTags).toEqual([]);
});
it('submits a history selection without attaching the live asset', async () => {
  await select();
  act(() => core.searchState.submitSearchMatch('previous prompt'));
  expect(submit.mock.calls[0][0]).toBe('previous prompt');
  expect(core.composerTags).toEqual([]);
});
it('retries only the user text after a tagged submission', async () => {
  await select();
  act(() => core.submitText());
  act(() => core.retryLast());
  expect(submit.mock.calls[1]).toEqual(['ask']);
});
it('does not change file priority or contact the catalog for a path', async () => {
  render(source);
  act(() => {
    core.focus();
    core.insertText('@');
  });
  expect(core.atMenu?.providers[0].id).toBe('files');
  act(() => core.insertText('src/index.ts'));
  expect(core.atMenu?.selectedProviderId).toBe('files');
  expect(search).not.toHaveBeenCalled();
});
it('leaves files alone without a catalog', () => {
  render();
  act(() => {
    core.focus();
    core.insertText('@');
  });
  const ids = core.atMenu?.providers.map((p) => p.id);
  expect(ids).toContain('files');
  expect(ids).not.toContain('data-assets');
  expect(search).not.toHaveBeenCalled();
});
