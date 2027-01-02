/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockShowInputBox, mockShowQuickPick } = vi.hoisted(() => ({
  mockShowInputBox: vi.fn(),
  mockShowQuickPick: vi.fn(),
}));

vi.mock('vscode', () => ({
  window: {
    showQuickPick: mockShowQuickPick,
    showInputBox: mockShowInputBox,
  },
  workspace: {
    workspaceFolders: [],
    createFileSystemWatcher: vi.fn(() => ({
      onDidCreate: vi.fn(),
      onDidChange: vi.fn(),
      onDidDelete: vi.fn(),
      dispose: vi.fn(),
    })),
  },
  QuickPickItemKind: {
    Separator: -1,
    Default: 0,
  },
}));

import { AuthMessageHandler } from './AuthMessageHandler.js';
import { MessageHandler } from '../providers/MessageHandler.js';

describe('AuthMessageHandler', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it.each(['logout', 'upgrade'] as const)(
    'routes %s directly to the native subscription action',
    async (action) => {
      const handler = new AuthMessageHandler(
        {} as never,
        {} as never,
        null,
        vi.fn(),
      );
      const subscription = vi.fn(async () => undefined);
      handler.setSubscriptionAuthHandler(subscription);
      expect(handler.canHandle(action)).toBe(true);
      await handler.handle({ type: action });
      expect(subscription).toHaveBeenCalledWith(action);
      expect(mockShowQuickPick).not.toHaveBeenCalled();
    },
  );

  it('lists Qwen Account with Subscription first in the native provider picker', async () => {
    mockShowQuickPick.mockResolvedValue(undefined);
    const handler = new AuthMessageHandler(
      {} as never,
      {} as never,
      null,
      vi.fn(),
    );
    await handler.handle({ type: 'auth', data: { subscriptionEnabled: true } });
    const items = mockShowQuickPick.mock.calls[0]![0];
    expect(items[0]).toMatchObject({
      label: 'Qwen Account with Subscription',
      detail: 'Unlock Qwen Code + Agent with Plus/Pro Plan at chat.qwen.ai',
    });
  });

  it('keeps subscription OAuth native after the first-row selection', async () => {
    mockShowQuickPick.mockImplementationOnce(async (items) =>
      items.find(
        (item: { label: string }) =>
          item.label === 'Qwen Account with Subscription',
      ),
    );
    const sendToWebView = vi.fn();
    const handler = new AuthMessageHandler(
      {} as never,
      {} as never,
      null,
      sendToWebView,
    );
    const authInteractiveHandler = vi.fn();
    handler.setAuthInteractiveHandler(authInteractiveHandler);
    const subscriptionAuthHandler = vi.fn(async () => undefined);
    handler.setSubscriptionAuthHandler(subscriptionAuthHandler);
    await handler.handle({ type: 'auth', data: { subscriptionEnabled: true } });
    expect(mockShowQuickPick).toHaveBeenCalledTimes(1);
    expect(mockShowInputBox).not.toHaveBeenCalled();
    expect(authInteractiveHandler).not.toHaveBeenCalled();
    expect(subscriptionAuthHandler).toHaveBeenCalledOnce();
    expect(sendToWebView).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'qwenSubscriptionAuth' }),
    );
  });

  it('keeps the subscription entry absent when capability is disabled', async () => {
    mockShowQuickPick.mockResolvedValue(undefined);
    const handler = new AuthMessageHandler(
      {} as never,
      {} as never,
      null,
      vi.fn(),
    );
    await handler.handle({
      type: 'auth',
      data: { subscriptionEnabled: false },
    });
    expect(mockShowQuickPick.mock.calls[0]![0]).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: 'Qwen Account with Subscription' }),
      ]),
    );
  });

  it('sends authCancelled when the provider picker is dismissed', async () => {
    mockShowQuickPick.mockResolvedValue(undefined);
    const sendToWebView = vi.fn();
    const handler = new AuthMessageHandler(
      {} as never,
      {} as never,
      null,
      sendToWebView,
    );

    await handler.handle({ type: 'auth' });

    expect(mockShowQuickPick).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({ ignoreFocusOut: true }),
    );
    expect(sendToWebView).toHaveBeenCalledWith({ type: 'authCancelled' });
  });

  it('sends authCancelled when the api key input is dismissed mid-flow', async () => {
    // First pick: select provider (coding-plan)
    // Second pick: select base URL region
    mockShowQuickPick
      .mockResolvedValueOnce({ value: 'coding-plan' })
      .mockResolvedValueOnce({
        value: 'https://coding.dashscope.aliyuncs.com/v1',
      });
    // API key input: user cancels
    mockShowInputBox.mockResolvedValue(undefined);

    const sendToWebView = vi.fn();
    const handler = new AuthMessageHandler(
      {} as never,
      {} as never,
      null,
      sendToWebView,
    );

    await handler.handle({ type: 'auth' });

    expect(mockShowInputBox).toHaveBeenCalledWith(
      expect.objectContaining({ ignoreFocusOut: true }),
    );
    expect(sendToWebView).toHaveBeenCalledWith({ type: 'authCancelled' });
  });

  it('drives a fixed-baseUrl third-party provider through to authInteractiveHandler', async () => {
    // Provider pick → DeepSeek (fixed baseUrl, models step shown)
    mockShowQuickPick.mockResolvedValueOnce({ value: 'deepseek' });
    // API key input + comma-separated model IDs
    mockShowInputBox
      .mockResolvedValueOnce('sk-deepseek')
      .mockResolvedValueOnce('deepseek-v4-flash, deepseek-v4-pro');

    const sendToWebView = vi.fn();
    const handler = new AuthMessageHandler(
      {} as never,
      {} as never,
      null,
      sendToWebView,
    );
    const authInteractiveHandler = vi.fn().mockResolvedValue(undefined);
    handler.setAuthInteractiveHandler(authInteractiveHandler);

    await handler.handle({ type: 'auth' });

    // No base URL picker should have been shown (DeepSeek baseUrl is a string)
    expect(mockShowQuickPick).toHaveBeenCalledTimes(1);
    expect(authInteractiveHandler).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'deepseek' }),
      expect.objectContaining({
        baseUrl: 'https://api.deepseek.com',
        apiKey: 'sk-deepseek',
        modelIds: ['deepseek-v4-flash', 'deepseek-v4-pro'],
      }),
    );
    expect(sendToWebView).not.toHaveBeenCalledWith({ type: 'authCancelled' });
  });

  it('sends authError and aborts when validateApiKey rejects the key', async () => {
    // coding-plan validateApiKey requires keys starting with sk-sp-
    mockShowQuickPick
      .mockResolvedValueOnce({ value: 'coding-plan' })
      .mockResolvedValueOnce({
        value: 'https://coding.dashscope.aliyuncs.com/v1',
      });
    mockShowInputBox.mockResolvedValueOnce('not-a-coding-plan-key');

    const sendToWebView = vi.fn();
    const handler = new AuthMessageHandler(
      {} as never,
      {} as never,
      null,
      sendToWebView,
    );
    const authInteractiveHandler = vi.fn().mockResolvedValue(undefined);
    handler.setAuthInteractiveHandler(authInteractiveHandler);

    await handler.handle({ type: 'auth' });

    expect(sendToWebView).toHaveBeenCalledWith({
      type: 'authError',
      data: { message: expect.stringContaining('Coding Plan') },
    });
    expect(authInteractiveHandler).not.toHaveBeenCalled();
  });

  it('shows a baseUrl picker for providers with BaseUrlOption arrays', async () => {
    // coding-plan has baseUrl: BaseUrlOption[] (China / Singapore)
    mockShowQuickPick
      .mockResolvedValueOnce({ value: 'coding-plan' })
      .mockResolvedValueOnce({
        value: 'https://coding-intl.dashscope.aliyuncs.com/v1',
      });
    // User cancels at API key step to keep the test focused on the picker call
    mockShowInputBox.mockResolvedValueOnce(undefined);

    const sendToWebView = vi.fn();
    const handler = new AuthMessageHandler(
      {} as never,
      {} as never,
      null,
      sendToWebView,
    );

    await handler.handle({ type: 'auth' });

    // Second pick is the base URL selector; verify it was shown with the
    // BaseUrlOption entries (China + Singapore international).
    const baseUrlPickerCall = mockShowQuickPick.mock.calls[1];
    expect(baseUrlPickerCall?.[0]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          description: 'https://coding.dashscope.aliyuncs.com/v1',
        }),
        expect.objectContaining({
          description: 'https://coding-intl.dashscope.aliyuncs.com/v1',
        }),
      ]),
    );
  });

  // -- Custom provider flow ------------------------------------------------
  // The custom provider exercises every step in runProviderSetupFlow:
  // protocol pick, free-form URL input + scheme validation, API key,
  // comma-split model IDs + empty-input guard, and advanced config.

  it('drives custom provider through protocol + url + key + models + advanced', async () => {
    // 1) Provider pick → custom (custom-openai-compatible)
    // 2) Protocol pick → Anthropic
    // 3) Advanced config pick → modality-only (no thinking)
    mockShowQuickPick
      .mockResolvedValueOnce({ value: 'custom-openai-compatible' })
      .mockResolvedValueOnce({ value: 'anthropic' })
      .mockResolvedValueOnce({ value: 'no' });
    // URL → API key → model IDs (advanced is a separate pick already mocked)
    mockShowInputBox
      .mockResolvedValueOnce('https://my-proxy.example.com/v1')
      .mockResolvedValueOnce('sk-custom-anthropic')
      .mockResolvedValueOnce('claude-3-opus, claude-3-sonnet');

    const sendToWebView = vi.fn();
    const handler = new AuthMessageHandler(
      {} as never,
      {} as never,
      null,
      sendToWebView,
    );
    const authInteractiveHandler = vi.fn().mockResolvedValue(undefined);
    handler.setAuthInteractiveHandler(authInteractiveHandler);

    await handler.handle({ type: 'auth' });

    expect(authInteractiveHandler).toHaveBeenCalledTimes(1);
    const [providerConfig, inputs] = authInteractiveHandler.mock.calls[0]!;
    expect(providerConfig.id).toBe('custom-openai-compatible');
    expect(inputs).toMatchObject({
      // Protocol from the picker is threaded through.
      protocol: 'anthropic',
      baseUrl: 'https://my-proxy.example.com/v1',
      apiKey: 'sk-custom-anthropic',
      modelIds: ['claude-3-opus', 'claude-3-sonnet'],
    });
  });

  it('labels every custom protocol option with a human-readable name', async () => {
    // Provider pick → custom; then cancel at the protocol pick so the test
    // stays focused on the items the picker was handed.
    mockShowQuickPick
      .mockResolvedValueOnce({ value: 'custom-openai-compatible' })
      .mockResolvedValueOnce(undefined);

    const handler = new AuthMessageHandler(
      {} as never,
      {} as never,
      null,
      vi.fn(),
    );

    await handler.handle({ type: 'auth' });

    const protocolItems = mockShowQuickPick.mock.calls[1]?.[0] as Array<{
      label: string;
      value: string;
    }>;
    // Raw AuthType strings ('openai-responses') must never reach the UI.
    expect(protocolItems).toEqual(
      expect.arrayContaining([
        { label: 'OpenAI Compatible', value: 'openai' },
        { label: 'Anthropic', value: 'anthropic' },
        { label: 'Gemini', value: 'gemini' },
      ]),
    );
  });

  it('rejects a non-http(s) custom base URL with authError', async () => {
    mockShowQuickPick
      .mockResolvedValueOnce({ value: 'custom-openai-compatible' })
      .mockResolvedValueOnce({ value: 'openai' })
      .mockResolvedValueOnce({ value: 'chat-completions' });
    // file:// URL must be rejected before reaching authInteractiveHandler.
    mockShowInputBox.mockResolvedValueOnce('file:///etc/passwd');

    const sendToWebView = vi.fn();
    const handler = new AuthMessageHandler(
      {} as never,
      {} as never,
      null,
      sendToWebView,
    );
    const authInteractiveHandler = vi.fn().mockResolvedValue(undefined);
    handler.setAuthInteractiveHandler(authInteractiveHandler);

    await handler.handle({ type: 'auth' });

    expect(sendToWebView).toHaveBeenCalledWith({
      type: 'authError',
      data: { message: expect.stringContaining('http') },
    });
    expect(authInteractiveHandler).not.toHaveBeenCalled();
  });

  it('falls back to the Responses default endpoint when the URL input is blank after picking Responses', async () => {
    // The API step's pick is part of the effective route: a blank URL after
    // choosing Responses must fall back to the /v1-less Responses default,
    // not the Chat Completions /v1 default.
    mockShowQuickPick
      .mockResolvedValueOnce({ value: 'custom-openai-compatible' })
      .mockResolvedValueOnce({ value: 'openai' })
      .mockResolvedValueOnce({ value: 'responses' })
      .mockResolvedValueOnce({ value: 'no' });
    mockShowInputBox
      .mockResolvedValueOnce('') // blank URL → fallback to the wire's default
      .mockResolvedValueOnce('sk-test')
      .mockResolvedValueOnce('model');

    const handler = new AuthMessageHandler(
      {} as never,
      {} as never,
      null,
      vi.fn(),
    );
    const submit = vi.fn().mockResolvedValue(undefined);
    handler.setAuthInteractiveHandler(submit);
    await handler.handle({ type: 'auth' });

    expect(submit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        protocol: 'openai',
        wireApi: 'responses',
        baseUrl: 'https://api.openai.com',
      }),
    );
  });

  it('collects Responses as an API choice within OpenAI setup', async () => {
    mockShowQuickPick
      .mockResolvedValueOnce({ value: 'custom-openai-compatible' })
      .mockResolvedValueOnce({ value: 'openai' })
      .mockResolvedValueOnce({ value: 'responses' })
      .mockResolvedValueOnce({ value: 'no' });
    mockShowInputBox
      .mockResolvedValueOnce('https://gateway.example/v1')
      .mockResolvedValueOnce('key')
      .mockResolvedValueOnce('model');
    const handler = new AuthMessageHandler(
      {} as never,
      {} as never,
      null,
      vi.fn(),
    );
    const submit = vi.fn().mockResolvedValue(undefined);
    handler.setAuthInteractiveHandler(submit);
    await handler.handle({ type: 'auth' });
    expect(submit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        protocol: 'openai',
        wireApi: 'responses',
        modelIds: ['model'],
      }),
    );
  });

  it('falls back to the protocol-specific default when custom URL input is blank', async () => {
    // User picks Anthropic protocol and hits Enter on the URL with no input.
    mockShowQuickPick
      .mockResolvedValueOnce({ value: 'custom-openai-compatible' })
      .mockResolvedValueOnce({ value: 'anthropic' })
      .mockResolvedValueOnce({ value: 'no' });
    mockShowInputBox
      .mockResolvedValueOnce('') // blank URL → fallback to Anthropic default
      .mockResolvedValueOnce('sk-anthropic')
      .mockResolvedValueOnce('claude-3-opus');

    const sendToWebView = vi.fn();
    const handler = new AuthMessageHandler(
      {} as never,
      {} as never,
      null,
      sendToWebView,
    );
    const authInteractiveHandler = vi.fn().mockResolvedValue(undefined);
    handler.setAuthInteractiveHandler(authInteractiveHandler);

    await handler.handle({ type: 'auth' });

    expect(authInteractiveHandler).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'custom-openai-compatible' }),
      expect.objectContaining({
        // Empty input resolved to Anthropic's default, not the OpenAI one.
        baseUrl: 'https://api.anthropic.com/v1',
        protocol: 'anthropic',
      }),
    );
  });

  it('rejects whitespace-only model IDs with authError', async () => {
    mockShowQuickPick
      .mockResolvedValueOnce({ value: 'custom-openai-compatible' })
      .mockResolvedValueOnce({ value: 'openai' })
      .mockResolvedValueOnce({ value: 'chat-completions' });
    mockShowInputBox
      .mockResolvedValueOnce('https://api.example.com/v1')
      .mockResolvedValueOnce('sk-test')
      // Only whitespace + commas — must not reach authInteractiveHandler.
      .mockResolvedValueOnce(' , , ,');

    const sendToWebView = vi.fn();
    const handler = new AuthMessageHandler(
      {} as never,
      {} as never,
      null,
      sendToWebView,
    );
    const authInteractiveHandler = vi.fn().mockResolvedValue(undefined);
    handler.setAuthInteractiveHandler(authInteractiveHandler);

    await handler.handle({ type: 'auth' });

    expect(sendToWebView).toHaveBeenCalledWith({
      type: 'authError',
      data: { message: expect.stringContaining('Model IDs') },
    });
    expect(authInteractiveHandler).not.toHaveBeenCalled();
  });

  it('does not send authCancelled after a validation authError (would clear the message)', async () => {
    // Pick custom + openai, then enter a non-http(s) URL → scheme validation
    // fails. The webview clears the error on authCancelled, so a validation
    // failure must send ONLY authError, never a trailing authCancelled.
    mockShowQuickPick
      .mockResolvedValueOnce({ value: 'custom-openai-compatible' })
      .mockResolvedValueOnce({ value: 'openai' })
      .mockResolvedValueOnce({ value: 'chat-completions' });
    mockShowInputBox.mockResolvedValueOnce('file:///etc/passwd');

    const sendToWebView = vi.fn();
    const handler = new AuthMessageHandler(
      {} as never,
      {} as never,
      null,
      sendToWebView,
    );
    handler.setAuthInteractiveHandler(vi.fn().mockResolvedValue(undefined));

    await handler.handle({ type: 'auth' });

    const types = sendToWebView.mock.calls.map((c) => c[0]?.type);
    expect(types).toContain('authError');
    expect(types).not.toContain('authCancelled');
  });

  it('lists QwenCloud as the first provider group in the picker', async () => {
    mockShowQuickPick.mockResolvedValue(undefined);
    const sendToWebView = vi.fn();
    const handler = new AuthMessageHandler(
      {} as never,
      {} as never,
      null,
      sendToWebView,
    );

    await handler.handle({ type: 'auth' });

    const items = mockShowQuickPick.mock.calls[0][0] as Array<{
      label: string;
      value: string;
      kind?: number;
    }>;
    // First separator should be QwenCloud, matching the daemon catalog order.
    const separators = items.filter((i) => i.kind === -1);
    expect(separators[0].label).toBe('QwenCloud');
    // QwenCloud group should contain both presets.
    const qwencloudItems = items.filter(
      (i) =>
        i.value === 'qwencloud-token-plan' || i.value === 'qwencloud-standard',
    );
    expect(qwencloudItems).toHaveLength(2);
  });

  describe('getAccountInfo', () => {
    it('queries the injected accountInfoHandler instead of agentManager', async () => {
      const sendToWebView = vi.fn();
      const agentGetAccountInfo = vi.fn();
      const handler = new AuthMessageHandler(
        { getAccountInfo: agentGetAccountInfo } as never,
        {} as never,
        null,
        sendToWebView,
      );
      const accountInfoHandler = vi.fn().mockResolvedValue({
        authType: 'openai',
        baseUrl: 'https://api.deepseek.com',
        envKey: 'DEEPSEEK_API_KEY',
        modelId: 'deepseek-v4-flash',
      });
      handler.setAccountInfoHandler(accountInfoHandler);

      await handler.handle({ type: 'getAccountInfo' });

      expect(accountInfoHandler).toHaveBeenCalledOnce();
      expect(agentGetAccountInfo).not.toHaveBeenCalled();
      expect(sendToWebView).toHaveBeenCalledWith({
        type: 'accountInfo',
        data: {
          authType: 'openai',
          baseUrl: 'https://api.deepseek.com',
          envKey: 'DEEPSEEK_API_KEY',
          modelId: 'deepseek-v4-flash',
        },
      });
    });

    it('reports an error when accountInfoHandler is not initialized', async () => {
      const sendToWebView = vi.fn();
      const agentGetAccountInfo = vi.fn();
      const handler = new AuthMessageHandler(
        { getAccountInfo: agentGetAccountInfo } as never,
        {} as never,
        null,
        sendToWebView,
      );

      await handler.handle({ type: 'getAccountInfo' });

      expect(agentGetAccountInfo).not.toHaveBeenCalled();
      expect(sendToWebView).toHaveBeenCalledWith({
        type: 'accountInfo',
        data: { error: expect.stringContaining('not initialized') },
      });
    });

    it('surfaces accountInfoHandler failures as accountInfo error payload', async () => {
      const sendToWebView = vi.fn();
      const handler = new AuthMessageHandler(
        {} as never,
        {} as never,
        null,
        sendToWebView,
      );
      handler.setAccountInfoHandler(
        vi.fn().mockRejectedValue(new Error('daemon unavailable')),
      );

      await handler.handle({ type: 'getAccountInfo' });

      expect(sendToWebView).toHaveBeenCalledWith({
        type: 'accountInfo',
        data: { error: 'daemon unavailable' },
      });
    });

    it('forwards setAccountInfoHandler through real MessageHandler and MessageRouter', async () => {
      const sendToWebView = vi.fn();
      const agentGetAccountInfo = vi.fn();
      const messageHandler = new MessageHandler(
        { getAccountInfo: agentGetAccountInfo } as never,
        {} as never,
        null,
        sendToWebView,
      );
      const accountInfoHandler = vi.fn().mockResolvedValue({
        authType: 'openai',
        baseUrl: 'https://api.deepseek.com',
        envKey: 'DEEPSEEK_API_KEY',
        modelId: 'deepseek-v4-flash',
      });
      messageHandler.setAccountInfoHandler(accountInfoHandler);

      await messageHandler.route({ type: 'getAccountInfo' });

      expect(accountInfoHandler).toHaveBeenCalledOnce();
      expect(agentGetAccountInfo).not.toHaveBeenCalled();
      expect(sendToWebView).toHaveBeenCalledWith({
        type: 'accountInfo',
        data: {
          authType: 'openai',
          baseUrl: 'https://api.deepseek.com',
          envKey: 'DEEPSEEK_API_KEY',
          modelId: 'deepseek-v4-flash',
        },
      });
    });
  });
});
