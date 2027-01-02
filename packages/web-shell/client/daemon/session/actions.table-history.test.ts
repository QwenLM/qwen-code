import type { DaemonSessionClient } from '@qwen-code/sdk/daemon';
import { expect, it, vi } from 'vitest';
import { TABLE_PREVIEW_PREFIX } from '../../utils/table-preview';
import { selectionTag } from '../../components/table-selection/selection';
import {
  createActionsHarness,
  createMockSession,
} from '../../test/daemon-session-actions';

it.each([
  ['sendPrompt', 'table-selection'],
  ['submitPrompt', 'table-selection'],
  ['sendDetachedPrompt', 'table-selection'],
  ['sendPrompt', 'preview-selection'],
  ['submitPrompt', 'preview-selection'],
  ['sendDetachedPrompt', 'preview-selection'],
] as const)(
  '%s keeps %s snapshots in the payload but out of workspace history',
  async (method, kind) => {
    const session = createMockSession('session-a');
    const { actions } = createActionsHarness({ session });
    const text = 'sample';
    const inputAnnotations = [
      {
        type: 'reference' as const,
        text,
        start: 0,
        end: text.length,
        reference: { id: 'selection', kind },
      },
    ];
    const options = { submittedPrompt: text, inputAnnotations };
    const pending =
      method === 'sendDetachedPrompt'
        ? actions.sendDetachedPrompt(
            session as unknown as DaemonSessionClient,
            text,
            options,
          )
        : actions[method](text, options);
    await vi.waitFor(() => expect(session.submitPrompt).toHaveBeenCalled());
    expect(session.submitPrompt.mock.calls[0][0]).toMatchObject({
      prompt: [{ type: 'text', text }],
      _meta: { 'qwen.submittedPrompt': text, inputAnnotations },
      suppressInputHistory: true,
    });
    if (method === 'sendPrompt') await actions.cancel();
    await pending;
  },
);

it.each(['text', 'submittedPrompt'])(
  'suppresses unannotated table previews in %s after an edit',
  async (field) => {
    const session = createMockSession('session-a');
    const { actions } = createActionsHarness({ session });
    const edited =
      TABLE_PREVIEW_PREFIX + '{"rows":[{"values":["Xsample"]}]}\n\nask';
    const text = field === 'text' ? edited : 'ask';
    await actions.submitPrompt(text, {
      submittedPrompt: field === 'submittedPrompt' ? edited : 'ask',
    });
    expect(session.submitPrompt.mock.calls[0][0]).toMatchObject({
      prompt: [{ type: 'text', text }],
      suppressInputHistory: true,
    });
  },
);

it.each(['text', 'submittedPrompt'])(
  'suppresses unannotated preview selection snapshots in %s after an edit',
  async (field) => {
    const session = createMockSession('session-a');
    const { actions } = createActionsHarness({ session });
    const edited =
      '[Web Preview Element]\n- URL: http://localhost:4000/\n- Selector: `#savf`\n- Element: <button> · bounds=1,2 80x32\n\nask';
    const text = field === 'text' ? edited : 'ask';
    await actions.submitPrompt(text, {
      submittedPrompt: field === 'submittedPrompt' ? edited : 'ask',
    });
    expect(session.submitPrompt.mock.calls[0][0]).toMatchObject({
      prompt: [{ type: 'text', text }],
      suppressInputHistory: true,
    });
  },
);

it('recognizes an edited preview prefix from the remaining table data', async () => {
  const session = createMockSession('session-a');
  const { actions } = createActionsHarness({ session });
  const tag = selectionTag(
    {
      source: 'CSV',
      columns: [0],
      rowCount: 1,
      sourceRow: () => 2,
      heading: () => 'heading',
      value: () => 'sample',
    },
    'en',
  );
  const text = tag.serialized!.replace('Table', 'TabXle') + '\n\nask';
  await actions.submitPrompt(text);
  expect(session.submitPrompt.mock.calls[0][0]).toMatchObject({
    suppressInputHistory: true,
  });
});

it.each([
  ['"rows":[{"row":1,"values":["sample"]}],"omitted":{"rows":0}}', true],
  ['{"row":1,"values":["sample"]}], "omitted" : { "rows" : 0 }}', true],
  ['"rowBasis" : "worksheet", "rows" : [{"row":1}]}', true],
  ['"row\nBasis":"worksheet","rows":[{"row":1}]}', true],
  ['compare\n"values":["Bob",27]}]}', true],
  ['Why "values":["Bob",27]}]}', false],
  ['"rowBasis":"worksheet","rowCount":1,"rows":[{"row":1}]}', true],
  [
    '"rowBasis":"worksheet","rowCount":1,"columns":[{"column":"A","name":"heading"}],"rows":[{"row":1}]}',
    true,
  ],
  [`What does "${TABLE_PREVIEW_PREFIX}" mean?`, false],
] as const)('checks the history policy for %s', async (text, suppress) => {
  const session = createMockSession('session-a');
  const { actions } = createActionsHarness({ session });
  await actions.submitPrompt(text);
  const request = session.submitPrompt.mock.calls[0][0];
  if (suppress) expect(request).toHaveProperty('suppressInputHistory', true);
  else expect(request).not.toHaveProperty('suppressInputHistory');
});

it('suppresses a space-edited banner-less preview with empty annotations', async () => {
  const session = createMockSession('session-a');
  const { actions } = createActionsHarness({ session });
  const tag = selectionTag(
    {
      source: 'CSV',
      columns: [0],
      rowCount: 1,
      sourceRow: () => 2,
      heading: () => 'heading',
      value: () => 'CONFIDENTIAL-alpha',
    },
    'en',
  );
  const edited =
    tag
      .serialized!.slice(TABLE_PREVIEW_PREFIX.length + 1)
      .replace('"rowBasis":', '"rowBasis": ')
      .replace('"omitted":', '"omitted": ') + '\n\nask';
  await actions.submitPrompt(edited);
  expect(session.submitPrompt.mock.calls[0][0]).toMatchObject({
    suppressInputHistory: true,
  });
});

it('keeps ordinary file references eligible for workspace history', async () => {
  const session = createMockSession('session-a');
  const { actions } = createActionsHarness({ session });
  const text = '@report.csv';
  await actions.submitPrompt(text, {
    submittedPrompt: text,
    inputAnnotations: [
      {
        type: 'reference',
        text,
        start: 0,
        end: text.length,
        reference: { id: 'report.csv', kind: 'file' },
      },
    ],
  });
  expect(session.submitPrompt.mock.calls[0][0]).not.toHaveProperty(
    'suppressInputHistory',
  );
});
