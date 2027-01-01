/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  createWebShellSlotRegistry,
  EMPTY_WEB_SHELL_SLOT_REGISTRY,
  WebShellSlotConflictError,
  type WebShellPlugin,
} from './slot-registry';

describe('WebShellSlotRegistry', () => {
  describe('single slots', () => {
    it('selects the highest priority entry and restores shadowed entries on dispose', () => {
      const registry = createWebShellSlotRegistry();
      const disposeBase = registry.registerSingle('welcome.header', {
        id: 'base',
        priority: 0,
        render: () => 'base',
      });
      expect(registry.getSingle('welcome.header')?.id).toBe('base');

      const disposeOverride = registry.registerSingle('welcome.header', {
        id: 'override',
        priority: 10,
        render: () => 'override',
      });
      expect(registry.getSingle('welcome.header')?.id).toBe('override');

      const disposeLower = registry.registerSingle('welcome.header', {
        id: 'lower',
        priority: -5,
        render: () => 'lower',
      });
      expect(registry.getSingle('welcome.header')?.id).toBe('override');

      disposeOverride();
      // Idempotent second dispose must not remove the restored base entry.
      disposeOverride();
      expect(registry.getSingle('welcome.header')?.id).toBe('base');

      disposeBase();
      expect(registry.getSingle('welcome.header')?.id).toBe('lower');

      disposeLower();
      expect(registry.getSingle('welcome.header')).toBeUndefined();
      expect(registry.hasSlotEntries('welcome.header')).toBe(false);
    });

    it('throws WebShellSlotConflictError on same-priority collisions and rejects non-finite priority', () => {
      const registry = createWebShellSlotRegistry();
      registry.registerSingle('welcome.header', {
        id: 'first',
        priority: 5,
        render: () => 'first',
      });

      expect(() =>
        registry.registerSingle('welcome.header', {
          id: 'second',
          priority: 5,
          render: () => 'second',
        }),
      ).toThrowError(WebShellSlotConflictError);

      expect(() =>
        registry.registerSingle('welcome.footer', {
          priority: Number.NaN,
          render: () => null,
        }),
      ).toThrowError(RangeError);
    });
  });

  describe('list slots', () => {
    it('sorts ascending by order with insertion-order tie-breaking and rejects duplicate or blank ids', () => {
      const registry = createWebShellSlotRegistry();
      const d1 = registry.registerList('tool.annotation', {
        id: 'second-tie',
        order: 10,
        render: () => null,
      });
      registry.registerList('tool.annotation', {
        id: 'first',
        order: -1,
        render: () => null,
      });
      registry.registerList('tool.annotation', {
        id: 'third-tie',
        order: 10,
        render: () => null,
      });
      registry.registerList('tool.annotation', {
        id: 'default-order',
        render: () => null,
      });

      expect(registry.getList('tool.annotation').map((e) => e.id)).toEqual([
        'first',
        'default-order',
        'second-tie',
        'third-tie',
      ]);

      expect(() =>
        registry.registerList('tool.annotation', {
          id: 'first',
          render: () => null,
        }),
      ).toThrowError(WebShellSlotConflictError);

      expect(() =>
        registry.registerList('tool.annotation', {
          id: '   ',
          render: () => null,
        }),
      ).toThrowError(WebShellSlotConflictError);

      d1();
      expect(registry.getList('tool.annotation').map((e) => e.id)).toEqual([
        'first',
        'default-order',
        'third-tie',
      ]);
    });
  });

  describe('keyed slots', () => {
    it('dispatches safely by exact key including prototype keys and supports per-key priority', () => {
      const registry = createWebShellSlotRegistry();
      const disposeProto = registry.registerKeyed('tool.view', {
        key: '__proto__',
        id: 'proto-view',
        render: () => null,
      });
      registry.registerKeyed('tool.view', {
        key: 'toString',
        id: 'tostring-view',
        render: () => null,
      });
      const disposeBase = registry.registerKeyed('tool.view', {
        key: 'mcp__demo__chart',
        id: 'base-chart',
        priority: 0,
        render: () => null,
      });
      const disposeTop = registry.registerKeyed('tool.view', {
        key: 'mcp__demo__chart',
        id: 'top-chart',
        priority: 5,
        render: () => null,
      });

      expect(registry.getKeyed('tool.view', '__proto__')?.id).toBe(
        'proto-view',
      );
      expect(registry.getKeyed('tool.view', 'toString')?.id).toBe(
        'tostring-view',
      );
      expect(registry.getKeyed('tool.view', 'constructor')).toBeUndefined();
      expect(registry.getKeyed('tool.view', 'mcp__demo__chart')?.id).toBe(
        'top-chart',
      );

      expect(() =>
        registry.registerKeyed('tool.view', {
          key: 'mcp__demo__chart',
          id: 'dup-priority',
          priority: 5,
          render: () => null,
        }),
      ).toThrowError(WebShellSlotConflictError);

      expect(() =>
        registry.registerKeyed('tool.view', {
          key: '  ',
          render: () => null,
        }),
      ).toThrowError(WebShellSlotConflictError);

      disposeTop();
      expect(registry.getKeyed('tool.view', 'mcp__demo__chart')?.id).toBe(
        'base-chart',
      );
      disposeBase();
      disposeProto();
      expect(registry.getKeyed('tool.view', '__proto__')).toBeUndefined();
    });
  });

  describe('chain slots', () => {
    it('evaluates matchers by descending priority and isolates throwing predicates', () => {
      const registry = createWebShellSlotRegistry();
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      registry.registerChain('tool.header.extra', {
        id: 'catch-all',
        priority: 0,
        render: () => 'catch-all',
      });
      registry.registerChain('tool.header.extra', {
        id: 'broken-matcher',
        priority: 20,
        match: () => {
          throw new Error('bad predicate');
        },
        render: () => 'broken',
      });
      const disposeSpecific = registry.registerChain('tool.header.extra', {
        id: 'specific',
        priority: 10,
        match: (info) => info.tool.toolName === 'custom_tool',
        render: () => 'specific',
      });

      const fakeToolInfo = (toolName: string) => ({
        kind: 'other' as const,
        tool: { callId: 'c1', toolName, status: 'completed' as const },
        displayName: toolName,
        description: '',
        elapsed: '',
      });

      expect(
        registry.resolveChain('tool.header.extra', fakeToolInfo('custom_tool'))
          ?.id,
      ).toBe('specific');
      expect(errorSpy).toHaveBeenCalledTimes(1);

      expect(
        registry.resolveChain('tool.header.extra', fakeToolInfo('other_tool'))
          ?.id,
      ).toBe('catch-all');

      disposeSpecific();
      expect(
        registry.resolveChain('tool.header.extra', fakeToolInfo('custom_tool'))
          ?.id,
      ).toBe('catch-all');

      errorSpy.mockRestore();
    });
  });

  describe('plugin lifecycle and subscription isolation', () => {
    it('rolls back partial registrations atomically when setup throws and cleans up on dispose', () => {
      const registry = createWebShellSlotRegistry();
      const cleanup = vi.fn();

      const failingPlugin: WebShellPlugin = {
        id: 'broken-plugin',
        setup(api) {
          api.registerList('tool.annotation', {
            id: 'partial-annotation',
            render: () => null,
          });
          throw new Error('setup boom');
        },
      };

      expect(() => registry.use(failingPlugin)).toThrowError('setup boom');
      expect(registry.hasPlugin('broken-plugin')).toBe(false);
      expect(registry.getList('tool.annotation')).toHaveLength(0);

      let capturedApi: Parameters<WebShellPlugin['setup']>[0] | undefined;
      const healthyPlugin: WebShellPlugin = {
        id: 'healthy-plugin',
        setup(api) {
          capturedApi = api;
          api.registerList('assistant.turn.footer', {
            id: 'footer-item',
            render: () => null,
          });
          api.registerKeyed('tool.view', {
            key: 'my_tool',
            render: () => null,
          });
          return cleanup;
        },
      };

      const dispose = registry.use(healthyPlugin);
      expect(registry.hasPlugin('healthy-plugin')).toBe(true);
      expect(registry.getPluginIds()).toEqual(['healthy-plugin']);
      expect(() => registry.use(healthyPlugin)).toThrowError(
        WebShellSlotConflictError,
      );

      dispose();
      dispose();
      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(registry.hasPlugin('healthy-plugin')).toBe(false);
      expect(registry.getList('assistant.turn.footer')).toHaveLength(0);
      expect(registry.getKeyed('tool.view', 'my_tool')).toBeUndefined();

      // Late async registrations from a disposed plugin must be ignored.
      capturedApi?.registerList('assistant.turn.footer', {
        id: 'late-ghost',
        render: () => null,
      });
      expect(registry.getList('assistant.turn.footer')).toHaveLength(0);
    });

    it('notifies only subscribers of the mutated slot and preserves snapshot identity', () => {
      const registry = createWebShellSlotRegistry();
      const footerListener = vi.fn();
      const annotationListener = vi.fn();

      const unsubFooter = registry.subscribeSlot(
        'assistant.turn.footer',
        footerListener,
      );
      const unsubAnnotation = registry.subscribeSlot(
        'tool.annotation',
        annotationListener,
      );

      const initialAnnotations = registry.getList('tool.annotation');
      const disposeFooter = registry.registerList('assistant.turn.footer', {
        id: 'f1',
        render: () => null,
      });

      expect(footerListener).toHaveBeenCalledTimes(1);
      expect(annotationListener).toHaveBeenCalledTimes(0);
      expect(registry.getList('tool.annotation')).toBe(initialAnnotations);

      const footerSnap1 = registry.getList('assistant.turn.footer');
      const footerSnap2 = registry.getList('assistant.turn.footer');
      expect(footerSnap1).toBe(footerSnap2);

      disposeFooter();
      expect(footerListener).toHaveBeenCalledTimes(2);
      unsubFooter();
      unsubAnnotation();
    });

    it('rejects mutations on EMPTY_WEB_SHELL_SLOT_REGISTRY', () => {
      expect(EMPTY_WEB_SHELL_SLOT_REGISTRY.getList('tool.annotation')).toEqual(
        [],
      );
      expect(EMPTY_WEB_SHELL_SLOT_REGISTRY.hasSlotEntries('tool.view')).toBe(
        false,
      );
      expect(() =>
        EMPTY_WEB_SHELL_SLOT_REGISTRY.registerList('tool.annotation', {
          id: 'nope',
          render: () => null,
        }),
      ).toThrow();
    });
  });
});
