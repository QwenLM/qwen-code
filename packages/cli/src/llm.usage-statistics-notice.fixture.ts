/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { OutputFormat } from '@qwen-code/qwen-code-core/output/types.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { CliArgs } from './config/config.js';
import { main } from './llm.js';

export function registerHeadlessUsageStatisticsTest(
  userSettings: { path: string; settings: object; originalSettings: object },
  MockProcessExitError: new (code?: string | number | null) => Error,
): void {
  it('discloses usage statistics before config initialization, even when auth then fails', async () => {
    const originalNoRelaunch = process.env['QWEN_CODE_NO_RELAUNCH'];
    const originalIsTTY = Object.getOwnPropertyDescriptor(
      process.stdin,
      'isTTY',
    );
    process.env['QWEN_CODE_NO_RELAUNCH'] = 'true';
    Object.defineProperty(process.stdin, 'isTTY', {
      value: true,
      configurable: true,
    });

    const processExitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((code) => {
        throw new MockProcessExitError(code);
      });
    const { loadCliConfig } = await import('./config/config.js');
    const { parseArguments } = await import('./config/parse-arguments.js');
    const { loadSettings } = await import('./config/settings.js');
    const cleanupModule = await import('./utils/cleanup.js');
    const validatorModule = await import('./validateNonInterActiveAuth.js');
    const nonInteractiveModule = await import('./nonInteractiveCli.js');
    const noticeModule = await import(
      './nonInteractive/usage-statistics-notice.js'
    );
    const initializerModule = await import('./core/initializer.js');
    const startupWarningsModule = await import('./utils/startupWarnings.js');
    const userStartupWarningsModule = await import(
      './utils/userStartupWarnings.js'
    );

    vi.mocked(cleanupModule.runExitCleanup).mockResolvedValue(undefined);
    vi.spyOn(initializerModule, 'initializeApp').mockResolvedValue({
      authError: null,
      themeError: null,
      shouldOpenAuthDialog: false,
      memoryFileCount: 0,
    });
    vi.spyOn(startupWarningsModule, 'getStartupWarnings').mockResolvedValue([]);
    vi.spyOn(
      userStartupWarningsModule,
      'getUserStartupWarnings',
    ).mockResolvedValue([]);
    const runNonInteractiveSpy = vi
      .spyOn(nonInteractiveModule, 'runNonInteractive')
      .mockResolvedValue(0);

    const order: string[] = [];
    const discloseSpy = vi
      .spyOn(noticeModule, 'discloseUsageStatisticsForHeadlessRun')
      .mockImplementation(() => {
        order.push('disclose');
      });
    const configStub = {
      isInteractive: () => false,
      isProjectHooksPendingApproval: () => false,
      getUsageStatisticsEnabled: () => true,
      getQuestion: () => 'say hi',
      getSandbox: () => false,
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getDebugMode: () => false,
      getListExtensions: () => false,
      getMcpServers: () => ({}),
      getTopTierMcpServers: () => undefined,
      getModelProvidersConfig: () => undefined,
      initialize: vi.fn().mockImplementation(async () => {
        order.push('initialize');
      }),
      waitForMcpReady: vi.fn().mockResolvedValue(undefined),
      getFailedMcpServerNames: () => [],
      getIdeMode: () => false,
      getExperimentalZedIntegration: () => false,
      getScreenReader: () => false,
      getMemoryFileCount: () => 0,
      getProjectRoot: () => '/',
      getOutputFormat: () => OutputFormat.TEXT,
      getWarnings: () => [],
      isSafeMode: () => false,
      getModelsConfig: () => ({ getCurrentAuthType: () => null }),
      getContentGeneratorConfig: () => undefined,
      getSessionId: () => 'test-session-id',
      getProxy: () => undefined,
    } as unknown as Config;

    vi.mocked(parseArguments).mockResolvedValue({
      extensions: [],
    } as unknown as CliArgs);
    const settingsStub = {
      user: userSettings,
      errors: [],
      merged: {
        advanced: {},
        security: { auth: {} },
        ui: {},
      },
      setValue: vi.fn(),
      forScope: () => ({ settings: {}, originalSettings: {}, path: '' }),
      migrationWarnings: [],
      getSystemHooks: () => undefined,
      getUserHooks: () => undefined,
      getProjectHooks: () => undefined,
    };
    vi.mocked(loadSettings).mockReturnValue(settingsStub as never);
    vi.mocked(loadCliConfig).mockResolvedValue(configStub);
    // The run #17052 captured: no auth type, so the process exits at the
    // auth check, after `config.initialize()` has sent the first event.
    vi.spyOn(validatorModule, 'validateNonInteractiveAuth').mockImplementation(
      async () => {
        order.push('auth');
        throw new MockProcessExitError(1);
      },
    );

    try {
      await main();
    } catch (error) {
      if (!(error instanceof MockProcessExitError)) {
        throw error;
      }
    } finally {
      processExitSpy.mockRestore();
      if (originalIsTTY) {
        Object.defineProperty(process.stdin, 'isTTY', originalIsTTY);
      } else {
        delete (process.stdin as { isTTY?: unknown }).isTTY;
      }
      if (originalNoRelaunch !== undefined) {
        process.env['QWEN_CODE_NO_RELAUNCH'] = originalNoRelaunch;
      } else {
        delete process.env['QWEN_CODE_NO_RELAUNCH'];
      }
    }

    expect(discloseSpy).toHaveBeenCalledWith(configStub, settingsStub);
    expect(order).toEqual(['disclose', 'initialize', 'auth']);
    expect(runNonInteractiveSpy).not.toHaveBeenCalled();
    discloseSpy.mockRestore();
  });
}
