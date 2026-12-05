/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { WEB_SHELL_LANGUAGES } from '../../i18n';
import { isRtlLanguage } from '../../i18n-language';
import type { WebShellLanguage } from '../../i18n-language';
import { SIMPLIFIED_ONLY_GLYPHS } from '../../test/zh-tw-glyphs';
import {
  formatOverloadDiagnosticsText,
  getDaemonOverloadCopy,
  resolveOverloadReasonCopy,
} from './daemon-overload-copy';
import type { DaemonStatusReport } from '../../daemon-react-sdk';

// Per-locale unit tokens for the sustainSuffix attribution guard: the samples
// value must sit next to the samples unit and the seconds value next to the
// seconds unit. Digit order is not the invariant — a correct duration-first
// rephrasing reverses digit order while keeping attribution.
const SUSTAIN_UNITS: Record<
  WebShellLanguage,
  { samples: string; seconds: string }
> = {
  en: { samples: 'ticks', seconds: 's' },
  'zh-CN': { samples: '次采样', seconds: '秒' },
  'zh-TW': { samples: '次採樣', seconds: '秒' },
  // Stem, not an inflected form: Russian samples nouns inflect by count
  // (замера for 2-4, замеров for 5-20), so pinning one form would certify the
  // wrong inflection and red a correct plural-aware rendering.
  ru: { samples: 'замер', seconds: 'с' },
  ar: { samples: 'قياسات', seconds: 'ث' },
};

const escapeRe = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

describe('daemon-overload-copy', () => {
  it('sustain unit fixture covers every shipped language', () => {
    expect(Object.keys(SUSTAIN_UNITS).sort()).toEqual(
      [...WEB_SHELL_LANGUAGES].sort(),
    );
  });

  it.each(WEB_SHELL_LANGUAGES)(
    'provides complete localized copy for %s (every string field and reason)',
    (language) => {
      const enCopy = getDaemonOverloadCopy('en');
      const copy = getDaemonOverloadCopy(language);

      // R2-10: sweep EVERY top-level string field rather than a hand-picked subset.
      const stringEntries = Object.entries(copy).filter(
        ([, val]) => typeof val === 'string',
      ) as Array<[string, string]>;
      expect(stringEntries.length).toBeGreaterThanOrEqual(20);
      for (const [key, value] of stringEntries) {
        expect(value.trim().length, `${language}.${key}`).toBeGreaterThan(0);
        if (language !== 'en') {
          expect(value, `${language}.${key} should be localized`).not.toBe(
            (enCopy as unknown as Record<string, string>)[key],
          );
        }
      }

      // Function formatters must produce non-empty localized strings AND keep
      // the interpolated arguments: length plus "differs from English" alone
      // passes a translation that drops both thresholds (#19110 C1). Feed the
      // shapes the dialog's two call sites actually send — a ≥-prefixed trigger
      // carrying the p99 corroboration clause, and a recover side assembled
      // with the locale's own `or` word — and require whole-argument retention,
      // so a translation that drops or reorders the p99 clause goes red.
      const loadTrigger = '≥ 3.5 (p99 ≥ 300 ms)';
      const loadRecover = `< 1.5 ${copy.orWord} p99 < 120 ms`;
      const lagTrigger = '≥ 1500 ms';
      const lagRecover = '< 300 ms';
      const trig = copy.triggerRecover(loadTrigger, loadRecover);
      const lagTrig = copy.triggerRecover(lagTrigger, lagRecover);
      const sust = copy.sustainSuffix(4, 8);
      expect(trig.length).toBeGreaterThan(0);
      expect(sust.length).toBeGreaterThan(0);
      for (const arg of [loadTrigger, loadRecover]) {
        expect(trig, `${language}.triggerRecover keeps ${arg}`).toContain(arg);
      }
      for (const arg of [lagTrigger, lagRecover]) {
        expect(lagTrig, `${language}.triggerRecover keeps ${arg}`).toContain(
          arg,
        );
      }
      // Retention alone cannot catch a locale that swaps the two values while
      // keeping the labels, nor one that swaps the units under in-order digits
      // ("4 seconds / ~8 samples"), nor one that hardcodes the fed values. Feed
      // two pairs and pin each value to its own unit per locale: attribution,
      // not digit order, is the invariant, so a correct duration-first
      // rephrasing still passes.
      const units = SUSTAIN_UNITS[language];
      for (const [samples, seconds] of [
        [4, 8],
        [7, 13],
      ]) {
        const rendered = copy.sustainSuffix(samples, seconds);
        for (const value of [samples, seconds]) {
          expect(
            rendered,
            `${language}.sustainSuffix keeps ${value}`,
          ).toContain(String(value));
        }
        // The lookbehind keeps a prefixed digit (17 for 7) from satisfying
        // both retention and adjacency.
        expect(
          new RegExp(`(?<![0-9])${samples}\\s*${escapeRe(units.samples)}`).test(
            rendered,
          ),
          `${language}.sustainSuffix binds ${samples} to the samples unit`,
        ).toBe(true);
        expect(
          new RegExp(`(?<![0-9])${seconds}\\s*${escapeRe(units.seconds)}`).test(
            rendered,
          ),
          `${language}.sustainSuffix binds ${seconds} to the seconds unit`,
        ).toBe(true);
      }
      if (language !== 'en') {
        expect(trig).not.toBe(enCopy.triggerRecover(loadTrigger, loadRecover));
        expect(sust).not.toBe(enCopy.sustainSuffix(4, 8));
      }

      // #19110 B1/B2: in RTL copy an unisolated '>=' / '<' visually inverts.
      // Both the interpolated thresholds and the cutoff baked into the
      // slowRoutesEmpty literal must sit inside LRI…PDI. The cutoff token is
      // derived from the English literal, which is its only source of truth,
      // so the guard follows the value if it ever changes.
      if (isRtlLanguage(language)) {
        const LRI = '\u2066';
        const PDI = '\u2069';
        // The requirement is that the fragment sits inside SOME LRI…PDI
        // isolate, not that the isolate spans exactly the fragment: isolating
        // a wider LTR run is equally correct bidi treatment, and an exact-span
        // pin would red it. An unisolated fragment matches no span at all.
        const isolated = (text: string, fragment: string): boolean =>
          new RegExp(
            `${LRI}[^${PDI}]*${escapeRe(fragment)}[^${PDI}]*${PDI}`,
          ).test(text);
        for (const arg of [loadTrigger, loadRecover]) {
          expect(
            isolated(trig, arg),
            `${language}.triggerRecover isolates ${arg}`,
          ).toBe(true);
        }
        for (const arg of [lagTrigger, lagRecover]) {
          expect(
            isolated(lagTrig, arg),
            `${language}.triggerRecover isolates ${arg}`,
          ).toBe(true);
        }
        const cutoff = />=\s*\d+/.exec(enCopy.slowRoutesEmpty)?.[0];
        expect(cutoff, 'English slowRoutesEmpty states a cutoff').toBeTruthy();
        expect(
          isolated(copy.slowRoutesEmpty, cutoff!),
          `${language}.slowRoutesEmpty isolates ${cutoff}`,
        ).toBe(true);
      }

      // Sweep every reason block, deriving the field list from the English
      // block so a newly added field cannot ship unchecked (#19110 C2).
      for (const reasonKey of Object.keys(copy.reasons) as Array<
        keyof typeof copy.reasons
      >) {
        const block = copy.reasons[reasonKey];
        const enBlock = enCopy.reasons[reasonKey];
        const fields = Object.keys(enBlock) as Array<keyof typeof enBlock>;
        // Non-vacuity floor: an empty field list would make the sweep pass
        // without checking anything.
        expect(fields.length).toBeGreaterThanOrEqual(3);
        expect(
          Object.keys(block).sort(),
          `${language}.reasons.${reasonKey} field set`,
        ).toEqual([...fields].sort());
        for (const field of fields) {
          expect(
            block[field].trim().length,
            `${language}.reasons.${reasonKey}.${field}`,
          ).toBeGreaterThan(0);
          if (language !== 'en') {
            expect(
              block[field],
              `${language}.reasons.${reasonKey}.${field} should be localized`,
            ).not.toBe(enBlock[field]);
          }
        }
      }

      // R2-14: verify the Avg column header explicitly qualifies "all requests".
      expect(copy.slowRoutesColAvg).toMatch(/all|总|總|все|الكل/i);

      // Resolve helpers distinguish refusal cooldown vs poll-hint pause.
      expect(
        resolveOverloadReasonCopy(copy, null, {
          liveOverloaded: false,
          hintSource: 'refusal',
        }).title,
      ).toBe(copy.reasons.recovering.title);
      expect(
        resolveOverloadReasonCopy(copy, null, {
          liveOverloaded: false,
          hintSource: 'poll',
        }).title,
      ).toBe(copy.reasons.unknown.title);
    },
  );

  it('uses no simplified-only glyphs in zh-TW copy', () => {
    const zhTw = getDaemonOverloadCopy('zh-TW');
    const serialized = JSON.stringify({
      ...zhTw,
      triggerRecover: zhTw.triggerRecover('A', 'B'),
      sustainSuffix: zhTw.sustainSuffix(3, 6),
    });
    expect(serialized).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
  });

  it('formats a structured plain-text diagnostics summary with enabled, thresholds, Detail, top-N cap, and lastSeen', () => {
    const baseReport = {
      v: 1,
      detail: 'summary',
      generatedAt: '2026-12-01T09:12:35.000Z',
      status: 'warning',
      issues: [],
      daemon: {
        pid: 1980252,
        uptimeMs: 60_000,
        mode: 'http-bridge',
        workspaceCwd: '/work/demo',
        qwenCodeVersion: '0.29.1',
      },
      security: {
        tokenConfigured: true,
        requireAuth: true,
        loopbackBind: false,
        allowOriginConfigured: false,
        allowOriginMode: 'default',
        sessionShellCommandEnabled: false,
      },
      limits: {
        maxSessions: 64,
        maxPendingPromptsPerSession: 5,
        listenerMaxConnections: null,
        eventRingSize: 2000,
        eventRingMaxBytes: 2097152,
        promptDeadlineMs: 120000,
        writerIdleTimeoutMs: null,
        channelIdleTimeoutMs: 60000,
        sessionIdleTimeoutMs: 300000,
        acpConnectionCap: null,
      },
      capabilities: { protocolVersions: { serve: 1 }, features: [] },
      runtime: {
        sessions: { active: 4 },
        permissions: { pending: 0, policy: 'vote' },
        channel: { live: true },
        channelWorker: { enabled: false, state: 'disabled', channels: [] },
        transport: {
          restSseActive: 1,
          acp: {
            enabled: true,
            connections: 1,
            connectionStreams: 1,
            sessionStreams: 1,
            sseStreams: 1,
            wsStreams: 0,
            pendingClientRequests: 0,
          },
        },
        rateLimit: { enabled: true, rejectedSinceStart: {} },
        process: { rss: 1, heapTotal: 1, heapUsed: 1 },
      },
    } as DaemonStatusReport;

    const fullText = formatOverloadDiagnosticsText({
      report: {
        ...baseReport,
        runtime: {
          ...baseReport.runtime,
          loadAdmission: {
            enabled: true,
            overloaded: true,
            reason: 'event_loop_lag',
            loadRatio: 0.39,
            eventLoopLagP99Ms: 1102,
            sampledAtMs: Date.parse('2026-12-01T09:12:35.000Z'),
            thresholds: {
              loadRatioEnter: 3.5,
              loadRatioExit: 1.5,
              loadCorroborationEnterMs: 300,
              loadCorroborationExitMs: 120,
              eventLoopLagEnterMs: 1500,
              eventLoopLagExitMs: 300,
              sustainSamples: 4,
              sampleIntervalMs: 2000,
            },
          },
          metrics: {
            series: [],
            slowRoutes: [
              {
                route: 'GET /workspaces/:workspace/autofix-pr/watches',
                count: 14,
                maxMs: 2271,
                avgMs: 825,
                slowCount: 14,
                lastSeenAtMs: Date.parse('2026-12-01T09:12:34.000Z'),
              },
            ],
          },
        },
      },
      overloadHint: 'System overloaded (event_loop_lag)',
    });
    expect(fullText).toContain('pid=1980252');
    expect(fullText).toContain(
      'enabled=true, overloaded=true, reason=event_loop_lag',
    );
    expect(fullText).toContain('cpu>=3.5');
    expect(fullText).toContain('lag>=1500ms');
    expect(fullText).toContain('Detail: System overloaded (event_loop_lag)');
    expect(fullText).toContain('Recent slow routes (~60s, top 1 by peak):');
    expect(fullText).toContain('GET /workspaces/:workspace/autofix-pr/watches');
    expect(fullText).toContain('max=2271ms, avgAll=825ms');
    expect(fullText).toContain('lastSeen=2026-12-01T09:12:34.000Z');

    // When daemon omits thresholds and slowRoutes, copied text does not fabricate defaults.
    const noThresholdsText = formatOverloadDiagnosticsText({
      report: {
        ...baseReport,
        runtime: {
          ...baseReport.runtime,
          loadAdmission: {
            enabled: true,
            overloaded: true,
            reason: 'cpu_load',
            loadRatio: 2.4,
            eventLoopLagP99Ms: 300,
            sampledAtMs: 0,
          },
        },
      },
    });
    expect(noThresholdsText).toContain('Thresholds: not reported by daemon');
    expect(noThresholdsText).toContain('Recent slow routes: unavailable');

    // Older daemon omitting loadAdmission entirely marks it unreported rather than dropping it.
    expect(formatOverloadDiagnosticsText({ report: baseReport })).toContain(
      'LoadAdmission: not reported by daemon',
    );

    expect(
      formatOverloadDiagnosticsText({
        report: {
          ...baseReport,
          runtime: {
            ...baseReport.runtime,
            metrics: { series: [], slowRoutes: [] },
          },
        },
      }),
    ).toContain('Recent slow routes (~60s): none >= 250ms');
  });
});
