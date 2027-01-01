/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { WebShellLanguage } from '../../../i18n';
import {
  describeWorkerNodeVersion,
  formatPersonalWorkerBadgeParts,
  formatPersonalWorkerBadgeText,
  formatPersonalWorkerCapacity,
  formatPersonalWorkerNodeStateLabel,
  formatPersonalWorkerRemotePath,
  formatPersonalWorkerTooltip,
  formatWorkerVersionLabel,
  isPersonalWorkerCapacitySaturated,
  isPersonalWorkerNodeOnline,
  isPersonalWorkerWorkspaceId,
  isWorkerVersionOutdated,
  normalizeWorkerDisplayVersion,
  resolvePersonalWorkerNodeState,
  resolvePersonalWorkerWorkspaceMeta,
  sortPersonalWorkerNodes,
} from './personal-worker-workspace-meta';
import {
  makePersonalWorkspace,
  makeWorkerNode,
} from './personal-worker-test-fixtures';
import { getWorkerWorkspaceMessages } from './worker-workspace-messages';

describe('personal-worker-workspace-meta', () => {
  it('matches only exact 16-hex lowercase pw_ Personal Worker workspace IDs', () => {
    expect(isPersonalWorkerWorkspaceId('pw_e3690eef6ced117d')).toBe(true);
    expect(isPersonalWorkerWorkspaceId('pw_0011223344556677')).toBe(true);
    expect(isPersonalWorkerWorkspaceId('pw_custom-node.1')).toBe(false);
    expect(isPersonalWorkerWorkspaceId('pw_E3690EEF6CED117D')).toBe(false);
    expect(isPersonalWorkerWorkspaceId('pw_short123')).toBe(false);
    expect(isPersonalWorkerWorkspaceId('pw_e3690eef6ced117d0')).toBe(false);
    expect(isPersonalWorkerWorkspaceId('ws_e3690eef6ced117d')).toBe(false);
    expect(isPersonalWorkerWorkspaceId('')).toBe(false);
    expect(isPersonalWorkerWorkspaceId(undefined)).toBe(false);
  });

  it('classifies node states with REVOKED > DRAINING > ONLINE > OFFLINE precedence', () => {
    expect(resolvePersonalWorkerNodeState(makeWorkerNode())).toBe('ONLINE');
    expect(isPersonalWorkerNodeOnline(makeWorkerNode())).toBe(true);

    const draining = makeWorkerNode({ draining: true, online: true });
    expect(resolvePersonalWorkerNodeState(draining)).toBe('DRAINING');
    expect(isPersonalWorkerNodeOnline(draining)).toBe(false);

    const offline = makeWorkerNode({ online: false, onlineState: 'OFFLINE' });
    expect(resolvePersonalWorkerNodeState(offline)).toBe('OFFLINE');
    expect(isPersonalWorkerNodeOnline(offline)).toBe(false);

    const revoked = makeWorkerNode({ status: 'REVOKED', online: true });
    expect(resolvePersonalWorkerNodeState(revoked)).toBe('REVOKED');
    expect(isPersonalWorkerNodeOnline(revoked)).toBe(false);
  });

  it('sorts online nodes first, then draining, offline, revoked, and alphabetically within each group', () => {
    const sorted = sortPersonalWorkerNodes([
      makeWorkerNode({
        nodeId: 'n-rev',
        displayName: 'Alpha',
        status: 'REVOKED',
        online: false,
        onlineState: 'OFFLINE',
      }),
      makeWorkerNode({
        nodeId: 'n-off',
        displayName: 'Beta',
        online: false,
        onlineState: 'OFFLINE',
      }),
      makeWorkerNode({ nodeId: 'n-on-z', displayName: 'Zeta Mac' }),
      makeWorkerNode({
        nodeId: 'n-drain',
        displayName: 'Gamma',
        draining: true,
      }),
      makeWorkerNode({ nodeId: 'n-on-a', displayName: 'Aardvark Mac' }),
    ]);

    expect(sorted.map((n) => n.nodeId)).toEqual([
      'n-on-a',
      'n-on-z',
      'n-drain',
      'n-off',
      'n-rev',
    ]);
  });

  it('resolves full node & path metadata when available, and degrades gracefully on 16-hex pw_ IDs', () => {
    const mac = makeWorkerNode();
    const ws = makePersonalWorkspace();

    expect(
      resolvePersonalWorkerWorkspaceMeta(ws.workspaceId, [ws], [mac]),
    ).toEqual({
      workspaceId: 'pw_e3690eef6ced117d',
      nodeId: 'node-mac-128',
      nodeDisplayName: 'MacBook Pro',
      nodeState: 'ONLINE',
      canonicalRoot: '/Users/wenshao/git/fastjson2',
      capacity: {
        activeSessions: 0,
        maxSessions: 8,
        activeTurns: 0,
        maxTurns: 4,
      },
    });

    const missingNode = resolvePersonalWorkerWorkspaceMeta(
      ws.workspaceId,
      [ws],
      [],
    );
    expect(missingNode?.nodeDisplayName).toBe('node-mac-128');
    expect(missingNode?.canonicalRoot).toBe('/Users/wenshao/git/fastjson2');

    expect(
      resolvePersonalWorkerWorkspaceMeta('pw_abcdef0123456789', [], []),
    ).toEqual({ workspaceId: 'pw_abcdef0123456789' });

    expect(
      resolvePersonalWorkerWorkspaceMeta('pw_custom-non-worker', [], []),
    ).toBeUndefined();
    expect(
      resolvePersonalWorkerWorkspaceMeta('ws_local_fastjson2', [ws], [mac]),
    ).toBeUndefined();
  });

  it('formats badges, remote paths, and tooltips for online, offline, and fallback states', () => {
    const en = getWorkerWorkspaceMessages('en');
    const onlineMeta = resolvePersonalWorkerWorkspaceMeta(
      'pw_e3690eef6ced117d',
      [makePersonalWorkspace()],
      [makeWorkerNode()],
    )!;
    expect(formatPersonalWorkerBadgeText(onlineMeta, en)).toBe('MacBook Pro');
    expect(formatPersonalWorkerTooltip('fastjson2', onlineMeta, en, '.')).toBe(
      'fastjson2 · Remote worker: MacBook Pro · /Users/wenshao/git/fastjson2',
    );
    expect(
      formatPersonalWorkerTooltip('fastjson2', onlineMeta, en, 'core'),
    ).toBe(
      'fastjson2 · Remote worker: MacBook Pro · /Users/wenshao/git/fastjson2/core',
    );

    const offlineMeta = resolvePersonalWorkerWorkspaceMeta(
      'pw_e3690eef6ced117d',
      [makePersonalWorkspace()],
      [makeWorkerNode({ online: false, onlineState: 'OFFLINE' })],
    )!;
    expect(formatPersonalWorkerBadgeText(offlineMeta, en)).toBe(
      'MacBook Pro (Offline)',
    );

    const fallbackMeta = resolvePersonalWorkerWorkspaceMeta(
      'pw_00000000deadbeef',
      [],
      [],
    )!;
    expect(formatPersonalWorkerBadgeText(fallbackMeta, en)).toBe(
      'Remote worker',
    );
    expect(
      formatPersonalWorkerRemotePath('C:\\Users\\dev\\repo', 'src\\app'),
    ).toBe('C:\\Users\\dev\\repo\\src\\app');
  });

  it('drops invalid gateway capacity values instead of fabricating a limit', () => {
    const invalidMeta = resolvePersonalWorkerWorkspaceMeta(
      'pw_e3690eef6ced117d',
      [makePersonalWorkspace()],
      [
        makeWorkerNode({
          activeSessions: -1,
          maxSessions: 0,
          activeTurns: 1.5,
          maxTurns: 0,
        }),
      ],
    )!;
    expect(invalidMeta.capacity).toBeUndefined();
    expect(
      formatPersonalWorkerCapacity(
        invalidMeta,
        getWorkerWorkspaceMessages('en'),
      ),
    ).toBeUndefined();
    expect(
      formatPersonalWorkerBadgeText(
        invalidMeta,
        getWorkerWorkspaceMessages('en'),
      ),
    ).toBe('MacBook Pro');

    const partialMeta = resolvePersonalWorkerWorkspaceMeta(
      'pw_e3690eef6ced117d',
      [makePersonalWorkspace()],
      [makeWorkerNode({ activeSessions: 3, maxSessions: undefined })],
    )!;
    expect(partialMeta.capacity).toEqual({
      activeSessions: 3,
      activeTurns: 0,
      maxTurns: 4,
    });
    expect(
      formatPersonalWorkerCapacity(
        partialMeta,
        getWorkerWorkspaceMessages('en'),
      ),
    ).toBeUndefined();
  });

  it('shows live worker occupancy only when the node reports active work, and flags saturation', () => {
    const en = getWorkerWorkspaceMessages('en');
    const activeMeta = resolvePersonalWorkerWorkspaceMeta(
      'pw_e3690eef6ced117d',
      [makePersonalWorkspace()],
      [makeWorkerNode({ activeSessions: 3, activeTurns: 1 })],
    )!;
    expect(formatPersonalWorkerBadgeText(activeMeta, en)).toBe('MacBook Pro');
    expect(formatPersonalWorkerCapacity(activeMeta, en)).toBe(
      '3/8 sessions · 1/4 turns',
    );
    expect(formatPersonalWorkerTooltip('fastjson2', activeMeta, en, '.')).toBe(
      'fastjson2 · Remote worker: MacBook Pro · 3/8 sessions · 1/4 turns · /Users/wenshao/git/fastjson2',
    );

    const saturatedMeta = resolvePersonalWorkerWorkspaceMeta(
      'pw_e3690eef6ced117d',
      [makePersonalWorkspace()],
      [makeWorkerNode({ activeSessions: 8, activeTurns: 2 })],
    )!;
    expect(isPersonalWorkerCapacitySaturated(saturatedMeta)).toBe(true);
    expect(formatPersonalWorkerBadgeParts(saturatedMeta, en)).toEqual({
      host: 'MacBook Pro',
      status: { state: 'BUSY', suffix: ' (Busy)' },
    });
    expect(formatPersonalWorkerBadgeText(saturatedMeta, en)).toBe(
      'MacBook Pro (Busy)',
    );

    const turnFullMeta = resolvePersonalWorkerWorkspaceMeta(
      'pw_e3690eef6ced117d',
      [makePersonalWorkspace()],
      [
        makeWorkerNode({
          activeSessions: 0,
          maxSessions: 8,
          activeTurns: 4,
          maxTurns: 4,
        }),
      ],
    )!;
    expect(isPersonalWorkerCapacitySaturated(turnFullMeta)).toBe(true);
    expect(formatPersonalWorkerBadgeParts(turnFullMeta, en).status?.state).toBe(
      'BUSY',
    );
    const turnNotFullMeta = resolvePersonalWorkerWorkspaceMeta(
      'pw_e3690eef6ced117d',
      [makePersonalWorkspace()],
      [makeWorkerNode({ activeTurns: 3, maxTurns: 4 })],
    )!;
    expect(isPersonalWorkerCapacitySaturated(turnNotFullMeta)).toBe(false);
    expect(
      formatPersonalWorkerTooltip('fastjson2', saturatedMeta, en, '.'),
    ).toBe(
      'fastjson2 · Remote worker: MacBook Pro · 8/8 sessions · 2/4 turns · /Users/wenshao/git/fastjson2',
    );

    const drainingMeta = resolvePersonalWorkerWorkspaceMeta(
      'pw_e3690eef6ced117d',
      [makePersonalWorkspace()],
      [makeWorkerNode({ draining: true, activeSessions: 8 })],
    )!;
    expect(formatPersonalWorkerBadgeText(drainingMeta, en)).toBe(
      'MacBook Pro (Draining)',
    );

    const zh = getWorkerWorkspaceMessages('zh-CN');
    expect(formatPersonalWorkerBadgeText(saturatedMeta, zh)).toBe(
      'MacBook Pro（忙碌）',
    );
    expect(formatPersonalWorkerCapacity(saturatedMeta, zh)).toBe(
      '8/8 会话 · 2/4 轮次',
    );

    const idleMeta = resolvePersonalWorkerWorkspaceMeta(
      'pw_e3690eef6ced117d',
      [makePersonalWorkspace()],
      [makeWorkerNode()],
    )!;
    expect(formatPersonalWorkerCapacity(idleMeta, en)).toBeUndefined();
  });

  it('provides complete localized messages across all 6 Web Shell locales', () => {
    const locales: WebShellLanguage[] = [
      'en',
      'zh-CN',
      'zh-TW',
      'ja',
      'ru',
      'ar',
    ];
    for (const locale of locales) {
      const msg = getWorkerWorkspaceMessages(locale);
      expect(msg.localTargetTitle.length).toBeGreaterThan(0);
      expect(msg.remoteTargetTitle.length).toBeGreaterThan(0);
      expect(msg.onlineCount(2)).toContain('2');
      expect(msg.continueOnNode('Mac')).toContain('Mac');
      expect(msg.gatewayPairHint.length).toBeGreaterThan(0);
      expect(msg.statusBusy.length).toBeGreaterThan(0);
      expect(msg.capacitySessions(3, 8)).toContain('3/8');
      expect(msg.capacityTurns(1, 4)).toContain('1/4');
      expect(
        formatPersonalWorkerNodeStateLabel('ONLINE', msg).length,
      ).toBeGreaterThan(0);
      expect(
        formatPersonalWorkerNodeStateLabel('OFFLINE', msg).length,
      ).toBeGreaterThan(0);
      expect(msg.versionOutdatedBadge.length).toBeGreaterThan(0);
      expect(msg.versionTooltip('v0.35.0', 2)).toContain('v0.35.0');
      expect(msg.versionOutdatedTooltip('v0.34.0', 'v0.35.1', 1)).toContain(
        'v0.35.1',
      );
    }
  });

  it('normalizes worker versions, strips control/BiDi/format chars, and evaluates outdatedness safely', () => {
    expect(normalizeWorkerDisplayVersion(' v0.35.1 ')).toBe('0.35.1');
    expect(
      normalizeWorkerDisplayVersion('V0.35.1\u202e\x1b[31m'),
    ).toBeUndefined();
    expect(normalizeWorkerDisplayVersion('0.35.1\u200b')).toBe('0.35.1');
    expect(normalizeWorkerDisplayVersion('0.35.1\ufeff')).toBe('0.35.1');
    expect(normalizeWorkerDisplayVersion('0.35.1\u00ad')).toBe('0.35.1');
    expect(normalizeWorkerDisplayVersion('unknown')).toBeUndefined();
    expect(normalizeWorkerDisplayVersion('UNKNOWN')).toBeUndefined();
    expect(normalizeWorkerDisplayVersion('dev')).toBeUndefined();
    expect(normalizeWorkerDisplayVersion('test')).toBeUndefined();
    expect(normalizeWorkerDisplayVersion('v')).toBeUndefined();
    expect(normalizeWorkerDisplayVersion('version')).toBe('version');
    expect(normalizeWorkerDisplayVersion('vbeta')).toBe('vbeta');
    expect(normalizeWorkerDisplayVersion('vv0.35.1')).toBe('0.35.1');
    expect(normalizeWorkerDisplayVersion('vunknown')).toBeUndefined();
    expect(normalizeWorkerDisplayVersion(undefined)).toBeUndefined();
    expect(normalizeWorkerDisplayVersion('1'.repeat(200))).toHaveLength(64);
    expect(formatWorkerVersionLabel('v0.35.1')).toBe('v0.35.1');
    expect(formatWorkerVersionLabel('dev-build')).toBe('dev-build');
    expect(formatWorkerVersionLabel('unknown')).toBeUndefined();

    expect(isWorkerVersionOutdated('v0.34.9', '0.35.0')).toBe(true);
    expect(isWorkerVersionOutdated('0.35.1-beta.1', '0.35.1')).toBe(true);
    expect(
      isWorkerVersionOutdated(
        '0.35.1-nightly.20270101',
        '0.35.1-nightly.20270102',
      ),
    ).toBe(true);
    expect(isWorkerVersionOutdated('0.35.1+abc', '0.35.1+def')).toBe(false);
    expect(isWorkerVersionOutdated('0.36.0', '0.35.1')).toBe(false);
    expect(isWorkerVersionOutdated('unknown', '0.35.1')).toBe(false);
    expect(isWorkerVersionOutdated('0.34.0', 'dev')).toBe(false);
    // Zero-width format characters are stripped, so outdatedness is still detected.
    expect(isWorkerVersionOutdated('0.34.0\u200b', '0.35.1')).toBe(true);
    expect(isWorkerVersionOutdated(undefined, '0.35.1')).toBe(false);

    const en = getWorkerWorkspaceMessages('en');
    const revoked = describeWorkerNodeVersion(
      { clientVersion: '0.34.0', protocolVersion: 1 },
      '0.35.1',
      en,
      true,
    );
    expect(revoked.versionLabel).toBe('v0.34.0');
    expect(revoked.outdated).toBe(false);
    expect(revoked.outdatedNotice).toBeUndefined();
    expect(revoked.tooltip).toBe('Worker v0.34.0 · protocol v1');
  });
});
