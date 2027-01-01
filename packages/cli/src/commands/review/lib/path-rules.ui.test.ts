/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { pathRulesFor, PATH_RULES } from './path-rules.js';

const UI_TITLE = 'User interfaces — usability and accessibility';

describe('pathRulesFor — the UI usability and accessibility rule', () => {
  it('attaches for production view and stylesheet files and names only them', () => {
    const out = pathRulesFor([
      'packages/web-shell/client/components/Composer.tsx',
      'packages/web-shell/client/styles/Composer.module.css',
      'src/pay.ts',
      'packages/web-shell/client/components/Composer.test.tsx',
    ]);
    expect(out).toContain(UI_TITLE);
    expect(out).toContain('packages/web-shell/client/components/Composer.tsx');
    expect(out).toContain(
      'packages/web-shell/client/styles/Composer.module.css',
    );
    expect(out).not.toContain('src/pay.ts');
    expect(out).not.toContain('Composer.test.tsx');
  });

  it.each([
    // Supported view & stylesheet extensions across stacks.
    ['src/components/Button.tsx', true],
    ['src/components/Button.jsx', true],
    ['src/views/Settings.vue', true],
    ['src/routes/Inbox.svelte', true],
    ['src/pages/Home.astro', true],
    ['src/styles/app.css', true],
    ['src/styles/Card.module.css', true],
    ['src/styles/theme.scss', true],
    ['src/styles/theme.sass', true],
    ['src/styles/theme.less', true],
    ['SRC/COMPONENTS/MODAL.TSX', true],
    // Real feature directories whose names merely contain excluded substrings
    // must remain governed (segment boundaries matter).
    ['src/components/build/BuildStatus.tsx', true],
    ['packages/web/src/components/build/BuildStatus.tsx', true],
    ['packages/web/src/build/Widget.tsx', true],
    ['apps/admin/src/out/index.css', true],
    ['src/components/test-panel/Panel.tsx', true],
    ['src/components/latest/Banner.css', true],
    ['src/components/contest/Card.tsx', true],
    ['src/components/myvendor/Modal.tsx', true],
    ['src/testing-panel/App.tsx', true],
    ['src/test-utils-panel/App.tsx', true],
    ['src/components/Contest.tsx', true],
    // Non-UI code and static HTML stay silent.
    ['src/utils/format.ts', false],
    ['src/utils/format.js', false],
    ['src/App.css.d.ts', false],
    ['docs/dockerfile.html', false],
    ['templates/email.html', false],
    ['README.md', false],
    // GitHub helper scripts are governed by workflow/lane rules, not UI rules.
    ['.github/scripts/helper.tsx', false],
    ['.github/actions/setup/render.jsx', false],
    // Test, story, snapshot, mock, and E2E files stay silent.
    ['src/components/Button.test.tsx', false],
    ['src/components/Button.spec.jsx', false],
    ['src/components/Button.test-utils.tsx', false],
    ['src/components/Button.test-helpers.tsx', false],
    ['src/components/Button.test_helpers.tsx', false],
    ['packages/web-shell/client/voice/useVoiceCapture.test-helpers.tsx', false],
    [
      'packages/web-shell/client/components/messages/context-usage-message.test-helpers.tsx',
      false,
    ],
    [
      'packages/web-shell/client/components/artifacts/trajectory-panel-test-helpers.tsx',
      false,
    ],
    ['src/components/Button.mobile.spec.tsx', false],
    ['src/components/Button.stories.tsx', false],
    ['src/components/Button.story.svelte', false],
    ['src/components/Button.e2e.tsx', false],
    ['src/components/Button.cy.tsx', false],
    ['src/components/Button.mock.tsx', false],
    ['src/components/Button.mocks.tsx', false],
    ['src/__tests__/App.tsx', false],
    ['src/__mocks__/Icon.tsx', false],
    ['src/__stories__/Button.tsx', false],
    ['src/stories/Button.tsx', false],
    ['src/__snapshots__/Card.tsx', false],
    ['.storybook/preview.tsx', false],
    ['packages/web/test/render.tsx', false],
    ['packages/web/tests/render.tsx', false],
    ['src/test-utils/render.tsx', false],
    ['packages/cli/src/test-utils/render.tsx', false],
    ['packages/harness/cli/src/test-utils/tuiFixture.tsx', false],
    ['src/test-helpers/App.tsx', false],
    ['src/testutils/App.tsx', false],
    ['e2e-tests/App.tsx', false],
    ['src/e2e-test/App.tsx', false],
    ['src/testing/App.tsx', false],
    ['packages/web/e2e/App.tsx', false],
    ['cypress/support/mount.tsx', false],
    ['playwright/index.tsx', false],
    // Generated, minified, build output, and vendored trees stay silent.
    ['src/components/Icons.generated.tsx', false],
    ['public/bootstrap.min.css', false],
    ['build/assets/index.css', false],
    ['out/assets/index.css', false],
    ['packages/web/build/assets/index.css', false],
    ['apps/web/out/index.css', false],
    ['packages/scope/pkg/build/assets/index.css', false],
    ['apps/admin/web/out/index.css', false],
    ['android/app/build/intermediates/ui.css', false],
    ['storybook-static/index.css', false],
    ['packages/ui/storybook-static/index.css', false],
    ['.next/static/css/app.css', false],
    ['apps/web/.next/static/css/app.css', false],
    ['.nuxt/app.css', false],
    ['packages/docs/.nuxt/app.css', false],
    ['.output/public/app.css', false],
    ['dist/assets/index.css', false],
    ['packages/web/dist/assets/index.css', false],
    ['coverage/lcov-report/base.css', false],
    ['src/generated/theme.css', false],
    ['vendor/ui/modal.css', false],
    ['third_party/ui/Button.tsx', false],
    ['node_modules/pkg/index.css', false],
    ['test/fixtures/Card.tsx', false],
    ['src/__fixtures__/Card.tsx', false],
  ])('%s → UI rule matches: %s', (path, expected) => {
    const uiRule = PATH_RULES.find((r) => r.title === UI_TITLE);
    expect(uiRule).toBeDefined();
    expect(uiRule!.matches(path)).toBe(expected);
  });

  it('keeps a multiline UI filename on one inert heading line', () => {
    const out = pathRulesFor(['src/one\n## fake\x1b[0m.tsx']);
    expect(out).toContain(`${UI_TITLE} — src/one ## fake [0m.tsx`);
    expect(out).not.toContain('\n## fake');
  });

  it('stays completely silent on test-only UI diffs', () => {
    expect(
      pathRulesFor([
        'packages/web-shell/client/components/Composer.test.tsx',
        'packages/web-shell/client/components/Composer.stories.tsx',
        'packages/web-shell/client/e2e/composer.spec.tsx',
      ]),
    ).toBe('');
  });

  it('covers L1 blockers, anchored L2 suggestions, static-evidence honesty, and L3 exclusions', () => {
    const out = pathRulesFor(['src/components/Dialog.tsx']);
    // Diff-scoped & static-evidence discipline.
    expect(out).toContain(
      'You are reviewing this diff, not auditing this file',
    );
    expect(out).toContain('do not guess rendered layout from CSS');
    expect(out).toContain('terminal UI (e.g. Ink)');
    // L1 blockers.
    expect(out).toContain('Blockers (Critical)');
    expect(out).toContain(':hover');
    expect(out).toContain('<div onClick>');
    expect(out).toContain('aria-label');
    expect(out).toContain('Escape');
    expect(out).toContain('unreachable or unrecoverable');
    expect(out).toContain('empty, loading, error, disabled');
    expect(out).toContain('Theme or contrast breakage');
    // L2 anchored suggestions.
    expect(out).toContain('Recommendations (Suggestion)');
    expect(out).toContain('Reinventing an existing shared UI primitive');
    expect(out).toContain('Persistent chrome or redundant surface');
    // L3 explicit exclusions (prevents subjective nits & unrequested UI additions).
    expect(out).toContain('Not a finding, ever');
    expect(out).toContain('Subjective aesthetic preferences');
    expect(out).toContain('unrequested UI chrome');
    expect(out).toContain('Favour precision over recall here');
  });

  it('keeps matcher cost linear on attacker-shaped near-miss UI paths', () => {
    // Locally this batch runs in ~12-18 ms; the loose bound exists only to
    // catch catastrophic regex backtracking (which would blow past it), not to
    // benchmark the matcher on a shared runner.
    const BOUND_MS = 2_000;
    const msOf = (fn: () => unknown): number => {
      const t0 = performance.now();
      fn();
      return performance.now() - t0;
    };

    const nearMissDir = `${'testx/'.repeat(40_000)}App.tsx`;
    const nearMissFile = `${'a.test.'.repeat(20_000)}App.tsx`;
    const nearMissVendor = `${'vendorx/'.repeat(40_000)}theme.css`;
    const nearMissNestedOut = `packages/${'a'.repeat(100_000)}/buildx/App.tsx`;

    expect(msOf(() => pathRulesFor([nearMissDir]))).toBeLessThan(BOUND_MS);
    expect(msOf(() => pathRulesFor([nearMissFile]))).toBeLessThan(BOUND_MS);
    expect(msOf(() => pathRulesFor([nearMissVendor]))).toBeLessThan(BOUND_MS);
    expect(msOf(() => pathRulesFor([nearMissNestedOut]))).toBeLessThan(
      BOUND_MS,
    );
  }, 60_000);

  it('caps the heading path list at 10 files and stacks cleanly with other path rules', () => {
    const many = Array.from({ length: 14 }, (_, i) => `src/ui/Comp${i}.tsx`);
    const capped = pathRulesFor(many);
    expect(capped).toContain('src/ui/Comp0.tsx');
    expect(capped).toContain('src/ui/Comp9.tsx');
    expect(capped).not.toContain('src/ui/Comp10.tsx');
    expect(capped).toContain('…and 4 more');

    const mixed = pathRulesFor([
      'src/ui/Modal.tsx',
      'src/main/java/com/x/Service.java',
    ]);
    expect(mixed).toContain(UI_TITLE);
    expect(mixed).toContain('Java / JVM performance');
  });
});
