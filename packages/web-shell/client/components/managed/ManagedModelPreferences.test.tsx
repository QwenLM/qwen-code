// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { createJavaManagedAgentProvider } from './java-managed-agent-provider';
import { ManagedModelPreferences } from './ManagedModelPreferences';
import { ManagedSettingsDraftContext } from './managed-settings-draft';

const models = [
  { modelId: 'a', label: 'Alpha', reasoningEfforts: ['high', 'low'] },
  { modelId: 'b', label: 'Beta' },
];
const user = { modelId: 'a', reasoningEffort: 'high' };
let root: Root;
const container = document.createElement('div');
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function mount(
  fetch: typeof globalThis.fetch,
  query = '',
  guardNavigation: (action: () => void) => void = (action) => action(),
) {
  const provider = createJavaManagedAgentProvider({
    baseUrl: 'https://example.test',
    productScope: 'actor-a',
    enableWorkspaceBinding: true,
    fetch,
  });
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <ManagedSettingsDraftContext.Provider
          value={{ dirty: false, setDirty: () => undefined, guardNavigation }}
        >
          <ManagedModelPreferences provider={provider} query={query} />
        </ManagedSettingsDraftContext.Provider>
      </I18nProvider>,
    ),
  );
}

async function choose(index: number, label: string) {
  const trigger =
    container.querySelectorAll<HTMLButtonElement>('[role=combobox]')[index];
  await act(async () => {
    trigger.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    );
  });
  const item = Array.from(
    document.querySelectorAll<HTMLElement>('[role=option]'),
  ).find((element) => element.textContent === label);
  expect(item).toBeDefined();
  await act(async () => {
    item!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    );
  });
}

it.each(['serve.newSessionModel', 'serve.newSessionEffort'])(
  'matches the raw setting key %s in settings search',
  async (query) => {
    await mount(async () => Response.json({ models, user }), query);
    expect(
      container.querySelector('[aria-label="New session model"]'),
    ).not.toBeNull();
    expect(container.textContent).toContain('Alpha');
  },
);

it('guards switching scope while a managed default draft is unsaved', async () => {
  const guardNavigation = vi.fn<(action: () => void) => void>();
  const bodies: Array<Record<string, unknown>> = [];
  await mount(
    async (url, init) => {
      if (String(url).endsWith('/workspaces/query'))
        return Response.json({
          capabilities: { workspaceBinding: true },
          data: [
            {
              workspaceId: 'w',
              displayName: 'Project',
              canCreateSession: true,
            },
          ],
        });
      const body = JSON.parse(String(init?.body ?? '{}'));
      bodies.push(body);
      return Response.json({ models, user });
    },
    '',
    guardNavigation,
  );
  await choose(1, 'Beta');
  await choose(0, 'Workspace · Project');
  expect(guardNavigation).toHaveBeenCalledTimes(1);
  expect(bodies).toEqual([{}]);
  expect(
    container.querySelector('[aria-label="New session model"]')?.textContent,
  ).toContain('Beta');
  await act(async () => guardNavigation.mock.calls[0][0]());
  expect(bodies).toEqual([{}, { workspaceId: 'w' }]);
});

it('guards the Retry reload while a managed default draft is unsaved', async () => {
  const guardNavigation = vi.fn<(action: () => void) => void>();
  let queries = 0;
  await mount(
    async (url) => {
      if (String(url).endsWith('/workspaces/query'))
        return Response.json(
          { error: { code: 'unavailable' } },
          { status: 503 },
        );
      queries += 1;
      return Response.json({ models, user });
    },
    '',
    guardNavigation,
  );
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(container.textContent).toContain('Alpha');
  expect(queries).toBe(1);
  await choose(0, 'Beta');
  const retry = Array.from(container.querySelectorAll('button')).find(
    (button) => button.textContent === 'Retry',
  );
  expect(retry).toBeDefined();
  await act(async () => retry!.click());
  expect(guardNavigation).toHaveBeenCalledTimes(1);
  expect(queries).toBe(1);
  await act(async () => guardNavigation.mock.calls[0][0]());
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(queries).toBe(2);
});

it('clears the draft when the selection returns to the effective value', async () => {
  await mount(async (url) => {
    if (String(url).endsWith('/workspaces/query'))
      return Response.json({
        capabilities: { workspaceBinding: true },
        data: [
          { workspaceId: 'w', displayName: 'Project', canCreateSession: true },
        ],
      });
    return Response.json({ models, user });
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await choose(0, 'Workspace · Project');
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const save = () =>
    Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Save',
    )!;
  expect(save().disabled).toBe(true);
  await choose(1, 'Beta');
  expect(save().disabled).toBe(false);
  await choose(1, 'Alpha');
  expect(save().disabled).toBe(true);
  await choose(2, 'Low');
  expect(save().disabled).toBe(false);
  await choose(2, 'Model default');
  expect(save().disabled).toBe(false);
  await choose(2, 'High');
  expect(save().disabled).toBe(true);
});

it('clears an unsupported stored reasoning effort when the model is selected', async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const limited = [{ modelId: 'a', label: 'Alpha', reasoningEfforts: ['low'] }];
  await mount(async (url, init) => {
    if (String(url).endsWith('/workspaces/query'))
      return Response.json({
        capabilities: { workspaceBinding: true },
        data: [],
      });
    if (String(url).endsWith('/model-preferences/update')) {
      const body = JSON.parse(String(init?.body ?? '{}'));
      bodies.push(body);
      return Response.json({ models: limited, user: body.selection });
    }
    return Response.json({
      models: limited,
      user: { modelId: 'a', reasoningEffort: 'max' },
    });
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(
    container.querySelector('[aria-label="New session model"]')?.textContent,
  ).toContain('Alpha');
  expect(
    container.querySelector('[aria-label="New session reasoning effort"]'),
  ).not.toBeNull();
  const save = Array.from(container.querySelectorAll('button')).find(
    (button) => button.textContent === 'Save',
  )!;
  expect(save.disabled).toBe(false);
  await act(async () => save.click());
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(bodies).toEqual([{ selection: { modelId: 'a' } }]);
});

it('does not create a workspace draft for an inherited stale user effort', async () => {
  const writes: unknown[] = [];
  const limited = [{ modelId: 'a', label: 'Alpha', reasoningEfforts: ['low'] }];
  await mount(async (url, init) => {
    if (String(url).endsWith('/workspaces/query'))
      return Response.json({
        capabilities: { workspaceBinding: true },
        data: [
          { workspaceId: 'w', displayName: 'Project', canCreateSession: true },
        ],
      });
    if (String(url).endsWith('/model-preferences/update')) {
      writes.push(JSON.parse(String(init?.body ?? '{}')));
      return Response.json({ models: limited, user });
    }
    return Response.json({
      models: limited,
      user: { modelId: 'a', reasoningEffort: 'max' },
    });
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await choose(0, 'Workspace · Project');
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const save = Array.from(container.querySelectorAll('button')).find(
    (button) => button.textContent === 'Save',
  )!;
  expect(save.disabled).toBe(true);
  expect(writes).toEqual([]);
});

it('keeps a discarded stale layer dismissed after switching scope', async () => {
  const limited = [{ modelId: 'a', label: 'Alpha', reasoningEfforts: ['low'] }];
  const provider = createJavaManagedAgentProvider({
    baseUrl: 'https://example.test',
    productScope: 'actor-a',
    enableWorkspaceBinding: true,
    fetch: async (url, init) => {
      if (String(url).endsWith('/workspaces/query'))
        return Response.json({
          capabilities: { workspaceBinding: true },
          data: [
            {
              workspaceId: 'w',
              displayName: 'Project',
              canCreateSession: true,
            },
          ],
        });
      if (String(url).endsWith('/model-preferences/query')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          workspaceId?: string;
        };
        return Response.json({
          models: limited,
          user: { modelId: 'a', reasoningEffort: 'max' },
          ...(body.workspaceId ? { workspace: undefined } : {}),
        });
      }
      return Response.json({ models: limited });
    },
  });
  const guarded: Array<() => void> = [];
  function Wrapper() {
    const [resetToken, setResetToken] = useState(0);
    return (
      <I18nProvider language="en">
        <ManagedSettingsDraftContext.Provider
          value={{
            dirty: false,
            setDirty: () => undefined,
            resetToken,
            guardNavigation: (action) => {
              guarded.push(() => {
                setResetToken((value) => value + 1);
                action();
              });
            },
          }}
        >
          <ManagedModelPreferences provider={provider} query="" />
        </ManagedSettingsDraftContext.Provider>
      </I18nProvider>
    );
  }
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(<Wrapper />));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const save = () =>
    Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Save',
    )!;
  expect(save().disabled).toBe(false);
  await choose(0, 'Workspace · Project');
  expect(guarded).toHaveLength(1);
  await act(async () => guarded[0]!());
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(save().disabled).toBe(true);
  await choose(0, 'User');
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(save().disabled).toBe(true);
});

it('does not auto-draft from the previous scope snapshot when switching workspaces', async () => {
  const limited = [
    { modelId: 'a', label: 'Alpha', reasoningEfforts: ['low'] },
    { modelId: 'b', label: 'Beta', reasoningEfforts: ['low'] },
  ];
  const provider = createJavaManagedAgentProvider({
    baseUrl: 'https://example.test',
    productScope: 'actor-a',
    enableWorkspaceBinding: true,
    fetch: async (url, init) => {
      if (String(url).endsWith('/workspaces/query'))
        return Response.json({
          capabilities: { workspaceBinding: true },
          data: [
            {
              workspaceId: 'wa',
              displayName: 'Project A',
              canCreateSession: true,
            },
            {
              workspaceId: 'wb',
              displayName: 'Project B',
              canCreateSession: true,
            },
          ],
        });
      if (String(url).endsWith('/model-preferences/query')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          workspaceId?: string;
        };
        if (body.workspaceId === 'wa')
          return Response.json({
            models: limited,
            workspace: { modelId: 'a', reasoningEffort: 'max' },
          });
        if (body.workspaceId === 'wb')
          return Response.json({
            models: limited,
            workspace: { modelId: 'b', reasoningEffort: 'high' },
          });
        return Response.json({ models: limited });
      }
      return Response.json({ models: limited });
    },
  });
  const guarded: Array<() => void> = [];
  function Wrapper() {
    const [resetToken, setResetToken] = useState(0);
    return (
      <I18nProvider language="en">
        <ManagedSettingsDraftContext.Provider
          value={{
            dirty: false,
            setDirty: () => undefined,
            resetToken,
            guardNavigation: (action) => {
              guarded.push(() => {
                setResetToken((value) => value + 1);
                action();
              });
            },
          }}
        >
          <ManagedModelPreferences provider={provider} query="" />
        </ManagedSettingsDraftContext.Provider>
      </I18nProvider>
    );
  }
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(<Wrapper />));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const save = () =>
    Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Save',
    )!;
  expect(save().disabled).toBe(true);
  await choose(0, 'Workspace · Project A');
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(save().disabled).toBe(false);
  await choose(0, 'Workspace · Project B');
  expect(guarded).toHaveLength(1);
  await act(async () => guarded.shift()!());
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(save().disabled).toBe(false);
  await choose(0, 'Workspace · Project A');
  expect(guarded).toHaveLength(1);
  await act(async () => guarded.shift()!());
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(save().disabled).toBe(true);
  await choose(0, 'Workspace · Project B');
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(save().disabled).toBe(true);
});

it('offers a server-default option to clear a draft when no layer exists', async () => {
  await mount(async (url) => {
    if (String(url).endsWith('/workspaces/query'))
      return Response.json({
        capabilities: { workspaceBinding: true },
        data: [],
      });
    return Response.json({ models });
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(
    container.querySelector('[aria-label="New session model"]')?.textContent,
  ).toContain('Server default model');
  const save = Array.from(container.querySelectorAll('button')).find(
    (button) => button.textContent === 'Save',
  )!;
  await choose(0, 'Beta');
  expect(save.disabled).toBe(false);
  await choose(0, 'Server default model');
  expect(save.disabled).toBe(true);
  expect(
    container.querySelector('[aria-label="New session model"]')?.textContent,
  ).toContain('Server default model');
});

it('falls back to the user scope when a selected workspace disappears from the directory', async () => {
  const queries: Array<Record<string, unknown>> = [];
  let directoryGone = false;
  await mount(async (url, init) => {
    if (String(url).endsWith('/workspaces/query'))
      return Response.json({
        capabilities: { workspaceBinding: true },
        data: directoryGone
          ? []
          : [
              {
                workspaceId: 'w',
                displayName: 'Project',
                canCreateSession: true,
              },
            ],
      });
    if (String(url).endsWith('/model-preferences/query')) {
      const body = JSON.parse(String(init?.body ?? '{}'));
      queries.push(body);
      if (body.workspaceId === 'w')
        return Response.json(
          { error: { code: 'workspace_not_found' } },
          { status: 404 },
        );
      return Response.json({ models, user });
    }
    return Response.json({ models, user });
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await choose(0, 'Workspace · Project');
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(queries).toEqual([{}, { workspaceId: 'w' }]);
  const retry = Array.from(container.querySelectorAll('button')).find(
    (button) => button.textContent === 'Retry',
  )!;
  directoryGone = true;
  await act(async () => retry.click());
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(queries.at(-1)).toEqual({});
});

it('ignores a late workspace response after switching back to personal settings', async () => {
  const pending = Promise.withResolvers<Response>();
  await mount(async (url, init) => {
    if (String(url).endsWith('/workspaces/query'))
      return Response.json({
        capabilities: { workspaceBinding: true },
        data: [
          { workspaceId: 'w', displayName: 'Project', canCreateSession: true },
        ],
      });
    if (JSON.parse(String(init?.body)).workspaceId) return pending.promise;
    return Response.json({ models, user });
  });
  await choose(0, 'Workspace · Project');
  expect(container.textContent).toContain('Loading available models');
  await choose(0, 'User');
  await act(async () =>
    pending.resolve(
      Response.json({ models, user, workspace: { modelId: 'b' } }),
    ),
  );
  expect(container.textContent).toContain('Alpha');
  expect(container.textContent).not.toContain('Beta');
});

it('writes only the personal workspace layer and reset reveals the inherited model', async () => {
  const writes: unknown[] = [];
  await mount(async (url, init) => {
    if (String(url).endsWith('/workspaces/query'))
      return Response.json({
        capabilities: { workspaceBinding: true },
        data: [
          { workspaceId: 'w', displayName: 'Project', canCreateSession: true },
        ],
      });
    if (String(url).endsWith('/model-preferences/update')) {
      const body = JSON.parse(String(init?.body));
      writes.push(body);
      return Response.json({ models, user, workspace: body.selection });
    }
    return Response.json({ models, user });
  }, 'reasoning');
  expect(container.textContent).toContain('Alpha');
  await choose(0, 'Workspace · Project');
  await choose(1, 'Beta');
  expect(container.querySelectorAll('[role=combobox]')).toHaveLength(2);
  const click = async (label: string) =>
    act(async () =>
      Array.from(container.querySelectorAll('button'))
        .find((button) => button.textContent === label)!
        .click(),
    );
  await click('Save');
  expect(writes).toEqual([{ workspaceId: 'w', selection: { modelId: 'b' } }]);
  await click('Reset to inherited');
  expect(writes[1]).toEqual({ workspaceId: 'w' });
  expect(container.textContent).toContain('Alpha');
  expect(container.textContent).toContain('High');
});

it('keeps the draft after a failed save and retries the same effort', async () => {
  const writes: unknown[] = [];
  await mount(async (url, init) => {
    if (String(url).endsWith('/workspaces/query'))
      return Response.json({ data: [] });
    if (String(url).endsWith('/model-preferences/update')) {
      writes.push(JSON.parse(String(init?.body)));
      if (writes.length === 1) return Response.json({}, { status: 500 });
      return Response.json({
        models,
        user: { modelId: 'a', reasoningEffort: 'low' },
      });
    }
    return Response.json({ models, user });
  });
  await choose(1, 'Low');
  const save = Array.from(container.querySelectorAll('button')).find(
    (item) => item.textContent === 'Save',
  )!;
  await act(async () => save.click());
  expect(container.querySelector('[role=alert]')?.textContent).toContain(
    'Could not save',
  );
  await act(async () => save.click());
  expect(writes).toEqual(
    Array(2).fill({ selection: { modelId: 'a', reasoningEffort: 'low' } }),
  );
  expect(container.querySelector('[role=status]')?.textContent).toBe('Saved');
});

it('shows an unavailable notice on a legacy server', async () => {
  await mount(async () => Response.json({}, { status: 404 }));
  expect(container.textContent).toContain('No models available');
  expect(container.querySelectorAll('[role=combobox]')).toHaveLength(0);
  expect(container.querySelectorAll('button')).toHaveLength(0);
});

it('shows an unavailable notice when no models are configured', async () => {
  await mount(async () => Response.json({ models: [] }));
  expect(container.textContent).toContain('No models available');
  expect(container.querySelectorAll('[role=combobox]')).toHaveLength(0);
});

it('keeps a reset entry when the catalog is empty but a saved layer exists', async () => {
  const writes: unknown[] = [];
  await mount(async (url, init) => {
    if (String(url).endsWith('/workspaces/query'))
      return Response.json({ data: [] });
    if (String(url).endsWith('/model-preferences/update')) {
      writes.push(JSON.parse(String(init?.body)));
      return Response.json({ models: [] });
    }
    return Response.json({ models: [], user });
  });
  expect(container.textContent).toContain('No models available');
  expect(container.querySelectorAll('[role=combobox]')).toHaveLength(0);
  expect(
    Array.from(container.querySelectorAll('button')).some(
      (button) => button.textContent === 'Save',
    ),
  ).toBe(false);
  const reset = Array.from(container.querySelectorAll('button')).find(
    (button) => button.textContent === 'Reset to inherited',
  );
  expect(reset).toBeDefined();
  await act(async () => reset!.click());
  expect(writes).toEqual([{}]);
  expect(container.querySelector('[role=status]')?.textContent).toBe('Saved');
});

it('treats an early missing-route 404 during the initial load as unsupported', async () => {
  const pendingUser = Promise.withResolvers<Response>();
  await mount(async (url, init) => {
    if (String(url).endsWith('/workspaces/query'))
      return Response.json({
        capabilities: { workspaceBinding: true },
        data: [
          { workspaceId: 'w', displayName: 'Project', canCreateSession: true },
        ],
      });
    if (JSON.parse(String(init?.body)).workspaceId)
      return Response.json({ error: { code: 'not_found' } }, { status: 404 });
    return pendingUser.promise;
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await choose(0, 'Workspace · Project');
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(container.textContent).toContain('No models available');
  expect(container.textContent).not.toContain(
    'Could not load available models.',
  );
  await act(async () => {
    pendingUser.resolve(Response.json({ models, user }));
  });
});

it('treats an early coded workspace 404 during the initial load as a failure', async () => {
  const pendingUser = Promise.withResolvers<Response>();
  await mount(async (url, init) => {
    if (String(url).endsWith('/workspaces/query'))
      return Response.json({
        capabilities: { workspaceBinding: true },
        data: [
          { workspaceId: 'w', displayName: 'Project', canCreateSession: true },
        ],
      });
    if (JSON.parse(String(init?.body)).workspaceId)
      return Response.json(
        { error: { code: 'workspace_not_found' } },
        { status: 404 },
      );
    return pendingUser.promise;
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await choose(0, 'Workspace · Project');
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(container.textContent).toContain('Could not load available models.');
  expect(container.textContent).not.toContain('No models available');
  expect(
    Array.from(container.querySelectorAll('button')).some(
      (button) => button.textContent === 'Retry',
    ),
  ).toBe(true);
  await act(async () => {
    pendingUser.resolve(Response.json({ models, user }));
  });
});

it('treats a workspace 404 after a successful query as a failure', async () => {
  await mount(async (url, init) => {
    if (String(url).endsWith('/workspaces/query'))
      return Response.json({
        capabilities: { workspaceBinding: true },
        data: [
          { workspaceId: 'w', displayName: 'Project', canCreateSession: true },
        ],
      });
    if (JSON.parse(String(init?.body)).workspaceId)
      return Response.json(
        { error: { code: 'workspace_not_found' } },
        { status: 404 },
      );
    return Response.json({ models, user });
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(container.textContent).toContain('Alpha');
  await choose(0, 'Workspace · Project');
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(container.textContent).toContain('Could not load available models.');
  expect(container.textContent).not.toContain('No models available');
  expect(
    Array.from(container.querySelectorAll('button')).some(
      (button) => button.textContent === 'Retry',
    ),
  ).toBe(true);
});
