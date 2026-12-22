/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import process from 'node:process';
import eslint from '@eslint/js';
import tseslint from 'typescript-eslint';
import reactPlugin from 'eslint-plugin-react';
import reactHooks from 'eslint-plugin-react-hooks';
import prettierConfig from 'eslint-config-prettier';
import importPlugin from 'eslint-plugin-import';
import oxlint from 'eslint-plugin-oxlint';
import vitest from '@vitest/eslint-plugin';
import globals from 'globals';
import checkFile from 'eslint-plugin-check-file';
import noCoreRootBarrelImport, {
  CORE_BARREL_SPECIFIERS,
  noCoreRootBarrelTypeSideEffect,
} from './eslint-rules/no-core-root-barrel-import.js';
import noUtilsUpwardImport from './eslint-rules/no-utils-upward-import.js';
import noCoreUtilsUpwardImport from './eslint-rules/no-core-utils-upward-import.js';
import { legacyFilenames } from './eslint.legacy-filenames.mjs';
import { legacyCoreBarrelImports } from './eslint.legacy-core-barrel-imports.mjs';
import noConfigObjectCreate from './eslint-rules/no-config-object-create.js';

const architecturePlugin = {
  rules: {
    'no-utils-upward-import': noUtilsUpwardImport,
    'no-core-root-barrel-import': noCoreRootBarrelImport,
    'no-core-utils-upward-import': noCoreUtilsUpwardImport,
    'no-core-root-barrel-type-side-effect': noCoreRootBarrelTypeSideEffect,
  },
};

// General syntax restrictions applied to every TS/TSX source file. Hoisted so
// surface-specific overrides (flat config keeps only the last
// no-restricted-syntax setting per file) can repeat them without drift.
const generalRestrictedSyntaxSelectors = [
  {
    selector: 'CallExpression[callee.name="require"]',
    message: 'Avoid using require(). Use ES6 imports instead.',
  },
  {
    selector: 'ThrowStatement > Literal:not([value=/^\\w+Error:/])',
    message:
      'Do not throw string literals or non-Error objects. Throw new Error("...") instead.',
  },
];

// Core-barrel paths for `@typescript-eslint/no-restricted-imports`. Hoisted
// so the cli-wide core-barrel block and the mid-turn-constants leaf block —
// which must sit below it, since flat config keeps only the last setting of
// a rule per file — can share them without drift.
const coreBarrelPaths = [...CORE_BARREL_SPECIFIERS].map((name) => ({
  name,
  allowTypeImports: true,
  message:
    "Import from the core module that defines the symbol, e.g. '@qwen-code/qwen-code-core/utils/debugLogger.js'. The package root evaluates all of core in every test that reaches this file (#10908).",
}));

// Undeclared imports are checked in shipped sources only: tests resolve
// shared tooling such as vitest from the root manifest by design.
const extraneousDependencyTestFiles = [
  '**/*.test.{ts,tsx}',
  '**/*.spec.{ts,tsx}',
  '**/__tests__/**',
  '**/test/**',
  '**/tests/**',
];

const extraneousDependencyOptions = {
  devDependencies: true,
  optionalDependencies: true,
  peerDependencies: true,
};

// Shared by the two core-barrel guards below: the value-import rule exempts
// tests and legacy entries, the inline-type rule does not.
const cliServeSettingsSources = [
  'packages/cli/src/**/*.{ts,tsx}',
  'packages/serve/src/**/*.{ts,tsx}',
  'packages/settings/src/**/*.{ts,tsx}',
];

const oxlintConfigs = oxlint.buildFromOxlintConfigFile(
  `${import.meta.dirname}/.oxlintrc.json`,
);
const oxlintDelegatedRules = new Set(
  oxlintConfigs.flatMap((config) =>
    Object.entries(config.rules ?? {})
      .filter(([, value]) => value === 'off' || value === 0)
      .map(([rule]) => rule),
  ),
);
const UNUSED_DISABLE_DIRECTIVE_RE =
  /^Unused eslint-disable directive \(no problems were reported from (.+)\)\.$/;

function isDelegatedUnusedDisableDirective(message) {
  if (message.ruleId !== null) return false;
  const match = UNUSED_DISABLE_DIRECTIVE_RE.exec(message.message);
  if (!match) return false;
  const rules = [...match[1].matchAll(/'([^']+)'/g)].map(([, name]) => name);
  return (
    rules.length > 0 && rules.every((rule) => oxlintDelegatedRules.has(rule))
  );
}

const filterDelegatedUnusedDisablesProcessor = {
  preprocess: (text) => [text],
  postprocess: ([messages]) =>
    messages.filter((message) => !isDelegatedUnusedDisableDirective(message)),
  supportsAutofix: true,
};

// The previous glob matcher also treated backslashes as separators on Windows.
const servePathSeparator =
  process.platform === 'win32' ? String.raw`[/\\]` : '/';

export default tseslint.config(
  {
    // Global ignores
    ignores: [
      'node_modules/*',
      'packages/**/dist/**',
      // Built host bundle; the glob above needs a literal `dist` segment.
      'packages/web-shell/dist-managed-host/**',
      'packages/web-templates/src/generated/**',
      // Generated UTS #39 confusables table (6.5k-entry literal): the
      // type-aware rules OOM the eslint heap on it, and generated data
      // has no idiom to enforce. Regenerate via
      // packages/web-shell/scripts/generate-confusables.mjs.
      'packages/web-shell/client/utils/unicodeConfusables.ts',
      'integrations/**/dist/**',
      'bundle/**',
      'package/bundle/**',
      '.integration-tests/**',
      'packages/**/.integration-test/**',
      'dist/**',
      'demo/**/dist/**',
      'docs-site/.next/**',
      'docs-site/out/**',
      '.qwen/**',
      'scripts/codemod/fixtures/**', // codemod test data; intentionally non-idiomatic ink input/output
      'packages/desktop/runtime/**',
      'packages/core/src/skills/bundled/browser-use/runtime/**',
      'packages/desktop/src-tauri/target/**',
      'packages/managed-agent-server/**/target/**',
      'packages/sdk-java/**/target/**',
      'packages/live-host/**', // standalone Electron app with its own Node test conventions
      'packages/cua-driver/**', // vendored trycua/cua driver (Rust + scripts); not qwen-code TS
      'packages/mobile-mcp/**', // vendored mobile-next/mobile-mcp; has own eslint config
      'packages/harness/**', // synced from the Harness repository by its scripts/sync-to-qwen-code.mjs
      'scripts/lib/vendor/**', // vendored single-file CommonMark parser for dependency-free CI scripts
    ],
  },
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  reactHooks.configs['recommended-latest'],
  reactPlugin.configs.flat.recommended,
  reactPlugin.configs.flat['jsx-runtime'], // Add this if you are using React 17+
  {
    // Settings for eslint-plugin-react
    settings: {
      react: {
        version: 'detect',
      },
    },
  },
  {
    // Keep unused eslint-disable directive enforcement active for every rule
    // still owned by ESLint; filter out only unused-directive warnings whose
    // rules are delegated to Oxlint via `oxlintConfigs`.
    processor: filterDelegatedUnusedDisablesProcessor,
  },
  {
    // Import specific config
    // Target only TS/TSX in the cli, serve and settings packages
    files: [
      'packages/cli/src/**/*.{ts,tsx}',
      'packages/serve/src/**/*.{ts,tsx}',
      'packages/settings/src/**/*.{ts,tsx}',
    ],
    plugins: {
      import: importPlugin,
    },
    settings: {
      'import/resolver': {
        node: true,
      },
    },
    rules: {
      ...importPlugin.configs.recommended.rules,
      ...importPlugin.configs.typescript.rules,
      'import/no-default-export': 'warn',
      'import/no-unresolved': 'off', // Disable for now, can be noisy with monorepos/paths
      'import/namespace': 'off', // Disabled due to https://github.com/import-js/eslint-plugin-import/issues/2866
    },
  },
  {
    // ACP integration and the daemon are separate runtime surfaces that happen
    // to share a package directory. ACP may consume neutral contracts under
    // `runtime/`, but never `serve/` implementation modules — see #8084.
    files: ['packages/cli/src/acp-integration/**/*.{ts,tsx,js}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              // A `serve` path segment anywhere, except under the serve
              // package's support/ directory: a module that serve needs moves
              // there from the CLI and leaves a re-export at its old path,
              // which for an acp-integration module is in this directory
              // (#19476). A gitignore-style `!` negation cannot do this,
              // because `**/serve` already excludes the parent directory.
              // The dev loader resolves parent segments with either kind of
              // separator and also decodes percent-encoded dots.
              regex: String.raw`^(?!@qwen-code/serve/support/(?!(?:.*[/\\])?(?:\.|%2e){2}(?:[/\\]|$)))(?:.*${servePathSeparator})?serve(?:${servePathSeparator}.*)?$`,
              message:
                'acp-integration must not import serve/ internals. Put shared, lifecycle-free logic in packages/cli/src/runtime/ instead (#8084).',
            },
          ],
        },
      ],
    },
  },
  {
    // `utils/` is the leaf layer that every other directory imports, so it
    // must not import back up into a domain directory. Type-only imports are
    // exempt: they are erased at compile time and cannot create a runtime
    // cycle. See #9146.
    files: ['packages/cli/src/utils/**/*.{ts,tsx}'],
    plugins: {
      architecture: architecturePlugin,
    },
    rules: {
      'architecture/no-utils-upward-import': 'error',
    },
  },
  {
    // General overrides and rules for the project (TS/TSX files)
    files: [
      'packages/**/src/**/*.{ts,tsx}',
      'integrations/**/src/**/*.{ts,tsx}',
    ],
    plugins: {
      import: importPlugin,
    },
    settings: {
      'import/resolver': {
        node: true,
      },
    },
    languageOptions: {
      globals: {
        ...globals.node,
        ...globals.es2021,
      },
    },
    rules: {
      // We use TypeScript for React components; prop-types are unnecessary
      'react/prop-types': 'off',
      // General Best Practice Rules (subset adapted for flat config)
      '@typescript-eslint/array-type': ['error', { default: 'array-simple' }],
      'arrow-body-style': ['error', 'as-needed'],
      curly: ['error', 'multi-line'],
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      '@typescript-eslint/consistent-type-assertions': [
        'error',
        { assertionStyle: 'as' },
      ],
      '@typescript-eslint/explicit-member-accessibility': [
        'error',
        { accessibility: 'no-public' },
      ],
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-inferrable-types': [
        'error',
        { ignoreParameters: true, ignoreProperties: true },
      ],
      '@typescript-eslint/consistent-type-imports': [
        'error',
        { disallowTypeAnnotations: false },
      ],
      '@typescript-eslint/no-namespace': ['error', { allowDeclarations: true }],
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
        },
      ],
      'import/no-internal-modules': [
        'error',
        {
          allow: [
            'react-dom/test-utils',
            'react-dom/client',
            'memfs/lib/volume.js',
            'mime/lite',
            'yargs/**',
            'msw/node',
            '**/generated/**',
            './styles/tailwind.css',
            './styles/App.css',
            './styles/style.css'
          ],
        },
      ],
      'import/no-relative-packages': 'error',
      'no-cond-assign': 'error',
      'no-debugger': 'error',
      'no-duplicate-case': 'error',
      'no-restricted-syntax': ['error', ...generalRestrictedSyntaxSelectors],
      'no-unsafe-finally': 'error',
      'no-console': 'error',
      'no-unused-expressions': 'off', // Disable base rule
      '@typescript-eslint/no-unused-expressions': [
        // Enable TS version
        'error',
        { allowShortCircuit: true, allowTernary: true },
      ],
      'no-var': 'error',
      'object-shorthand': 'error',
      'one-var': ['error', 'never'],
      'prefer-arrow-callback': 'error',
      'prefer-const': ['error', { destructuring: 'all' }],
      radix: 'error',
      'default-case': 'error',
    },
  },
  {
    // A package must declare what its own sources import. npm and the hoisted
    // pnpm layout both resolve a sibling's or the root's dependency, so a
    // missing declaration stays invisible until the package is installed on
    // its own — the check an isolated node_modules layout would add. Type-only
    // imports are exempt because they disappear at build time.
    files: [
      'packages/**/src/**/*.{ts,tsx}',
      'integrations/**/src/**/*.{ts,tsx}',
      // web-shell is published and keeps its shipped sources in client/, not
      // src/, so the globs above reach none of it.
      'packages/web-shell/client/**/*.{ts,tsx}',
    ],
    ignores: extraneousDependencyTestFiles,
    rules: {
      'import/no-extraneous-dependencies': [
        'error',
        extraneousDependencyOptions,
      ],
    },
  },
  {
    // export-html and insight carry a package.json only for "type" and their
    // build script; web-templates declares what they import.
    files: ['packages/web-templates/src/**/*.{ts,tsx}'],
    ignores: extraneousDependencyTestFiles,
    rules: {
      'import/no-extraneous-dependencies': [
        'error',
        {
          ...extraneousDependencyOptions,
          packageDir: `${import.meta.dirname}/packages/web-templates`,
        },
      ],
    },
  },
  {
    // The rule itself exempts tests, __tests__, and fixtures; repeating that
    // here would give the exemption two sources of truth. The utils-upward
    // rule self-scopes to packages/core/src/utils production files, so it can
    // share this block without redefining the architecture plugin.
    files: ['packages/core/src/**/*.{ts,tsx}'],
    plugins: {
      architecture: architecturePlugin,
    },
    rules: {
      'architecture/no-core-root-barrel-import': 'error',
      'architecture/no-core-utils-upward-import': 'error',
    },
  },
  {
    // Under verbatimModuleSyntax an inline `{ type X }` from the core package
    // root is not erased: it emits a bare side-effect import that evaluates all
    // of core in every test graph reaching the file (#10908). Tests are where
    // that cost lands, so no file class is exempt here.
    files: cliServeSettingsSources,
    plugins: {
      architecture: architecturePlugin,
    },
    rules: {
      'architecture/no-core-root-barrel-type-side-effect': 'error',
    },
  },
  {
    // Importing a value from core's package root evaluates all of core in
    // every test whose import graph reaches the importing file, which is
    // where most cli test time goes (#10908). Declaration-level `import type`
    // is erased and stays allowed. Files that predate this rule are listed in
    // eslint.legacy-core-barrel-imports.mjs; drop an entry when migrating it.
    files: cliServeSettingsSources,
    ignores: [
      '**/*.{test,spec}.{ts,tsx}',
      '**/__tests__/**',
      '**/fixtures/**',
      ...legacyCoreBarrelImports,
    ],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          paths: coreBarrelPaths,
        },
      ],
    },
  },
  {
    // no-restricted-imports only sees static import/export declarations, so a
    // dynamic `await import('../serve/...')` would slip past the #8084 guard
    // above. Kept after the general TS block because flat config applies only
    // the last no-restricted-syntax setting per file, hence the repeated
    // general selectors.
    files: ['packages/cli/src/acp-integration/**/*.{ts,tsx,js}'],
    rules: {
      'no-restricted-syntax': [
        'error',
        ...generalRestrictedSyntaxSelectors,
        {
          // \x2f is '/' — esquery selector regexes cannot contain a literal '/'.
          selector: "ImportExpression[source.value=/(^|\\x2f)serve(\\x2f|$)/i]",
          message:
            'acp-integration must not dynamically import serve/ internals. Put shared, lifecycle-free logic in packages/cli/src/runtime/ instead (#8084).',
        },
      ],
    },
  },
  {
    // `settings/config/mid-turn-constants.ts` exists only to be importable
    // from the settings schema without dragging the peer runtime in with it:
    // the constants are read at schema-definition time, and importing them
    // through `peer-messaging.ts` reaches core at import time, which breaks the
    // CLI suites that partially mock core — at collection, with an error naming
    // a mock rather than this file. So this module imports nothing at runtime:
    // type-only imports are exempt (erased at compile time, as in the core
    // barrel guard). This block must sit below the cli-wide core-barrel block:
    // flat config keeps only the last setting of a rule per file, so a block
    // above it would lose both this patterns group and the core-barrel paths
    // for the leaf — hence the shared `coreBarrelPaths`. The dynamic-import
    // companion below closes the hole `no-restricted-imports` cannot see.
    files: ['packages/settings/src/config/mid-turn-constants.ts'],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          paths: coreBarrelPaths,
          patterns: [
            {
              group: [
                '*',
                './*',
                './**',
                '../*',
                '../**',
                '@qwen-code/qwen-code-core',
                '@qwen-code/qwen-code-core/**',
              ],
              allowTypeImports: true,
              message:
                'mid-turn-constants.ts must import nothing at runtime: it is read by the settings schema at definition time, and any value import reaching the peer runtime or core breaks partially-mocking CLI suites at collection. Keep the constants here, or move the unreadable-value reader into this leaf beside them.',
            },
          ],
        },
      ],
    },
  },
  {
    // Same hole as the #8084 guard above, for the mid-turn-constants leaf: a
    // dynamic `await import('./peer-messaging.js')` would slip past its
    // no-restricted-imports patterns and drag the peer runtime in at call
    // time. Any dynamic import counts — the leaf's contract is to reach no
    // module at runtime.
    files: ['packages/settings/src/config/mid-turn-constants.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        ...generalRestrictedSyntaxSelectors,
        {
          selector: 'ImportExpression',
          message:
            'mid-turn-constants.ts must import nothing at runtime: it is read by the settings schema at definition time, and any dynamic import reaching the peer runtime or core breaks partially-mocking CLI suites at collection. Keep the constants here, or move the unreadable-value reader into this leaf beside them.',
        },
      ],
    },
  },
  {
    // The reverse direction of the mid-turn-constants leaf guard: the config
    // modules must not reach the peer runtime at all. The settings schema
    // reads the mid-turn constants through the dependency-free leaf, and any
    // other runtime import from `peerMessaging/` would evaluate the peer
    // graph at schema-definition time and break the partially-mocking CLI
    // suites at collection with an error naming a mock, not this import.
    // Must sit below the cli-wide core-barrel block and carry its paths:
    // flat config keeps only the last setting of a rule per file, so a
    // patterns-only block would strip core-barrel coverage from the config
    // files. The leaf itself is ignored so its own no-runtime-imports block
    // above stays the last matching setting for that file. Test files stay
    // exempt, matching the core-barrel block (config.test.ts legitimately
    // imports peerMessaging/enabled.js), and so do the legacy core-barrel
    // files the cli-wide block still exempts.
    files: [
      'packages/cli/src/config/**/*.{ts,tsx}',
      'packages/settings/src/config/**/*.{ts,tsx}',
    ],
    ignores: [
      '**/*.{test,spec}.{ts,tsx}',
      '**/__tests__/**',
      '**/fixtures/**',
      '**/mid-turn-constants.ts',
      ...legacyCoreBarrelImports,
    ],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          paths: coreBarrelPaths,
          patterns: [
            {
              group: ['**/peerMessaging/**'],
              allowTypeImports: true,
              message:
                'config must not import the peer runtime at runtime: the settings schema reads the mid-turn constants through the dependency-free leaf, and any other import evaluates the peer graph at schema-definition time and breaks partially-mocking CLI suites at collection. Import from @qwen-code/settings/config/mid-turn-constants.js, or move the unreadable-value reader into the leaf beside it.',
            },
          ],
        },
      ],
    },
  },
  {
    files: [
      'packages/web-shell/client/**/*.{ts,tsx}',
      'packages/web-shell/*.config.ts',
    ],
    plugins: {
      import: importPlugin,
    },
    settings: {
      'import/resolver': {
        node: true,
      },
    },
    languageOptions: {
      globals: {
        ...globals.browser,
        ...globals.es2021,
        ...globals.node,
      },
    },
    rules: {
      'react/prop-types': 'off',
      '@typescript-eslint/consistent-type-imports': [
        'error',
        { disallowTypeAnnotations: false },
      ],
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
        },
      ],
      'no-console': ['error', { allow: ['warn', 'error'] }],
      'no-debugger': 'error',
      'object-shorthand': 'error',
      'prefer-const': ['error', { destructuring: 'all' }],
    },
  },
  {
    files: ['packages/web-shell/client/daemon/**/*.{ts,tsx}'],
    rules: {
      'no-console': ['error', { allow: ['debug', 'warn', 'error'] }],
    },
  },
  {
    files: [
      'packages/web-shell/client/**/*.test.{ts,tsx}',
      'packages/web-shell/client/test/**/*.{ts,tsx}',
    ],
    plugins: {
      vitest,
    },
    languageOptions: {
      globals: {
        ...globals.browser,
        ...globals.es2021,
        ...globals.vitest,
      },
    },
    rules: {
      ...vitest.configs.recommended.rules,
      'vitest/expect-expect': 'off',
      'vitest/no-commented-out-tests': 'off',
      'no-console': 'off',
    },
  },
  {
    files: ['packages/web-shell/client/e2e/**/*.{ts,tsx}'],
    languageOptions: {
      globals: {
        ...globals.browser,
        ...globals.es2021,
        ...globals.node,
      },
    },
    rules: {
      'no-console': 'off',
    },
  },
  {
    files: ['packages/core/src/**/*.ts'],
    ignores: [
      'packages/core/src/config/config.ts',
      '**/*.test.ts',
      '**/*.spec.ts',
      '**/__tests__/**',
      '**/generated/**',
      '**/*.generated.ts',
    ],
    plugins: {
      'qwen-code': {
        rules: {
          'no-config-object-create': noConfigObjectCreate,
        },
      },
    },
    rules: {
      'qwen-code/no-config-object-create': 'error',
    },
  },
  {
    // Enforce kebab-case filenames
    files: [
      'packages/core/src/**/*.ts',
      'packages/cli/src/**/*.ts',
      'packages/serve/src/**/*.ts',
      'packages/settings/src/**/*.ts',
    ],
    ignores: legacyFilenames.flatMap((name) => [
      `**/${name}.ts`,
      `**/${name}.*.ts`,
    ]),
    plugins: {
      'check-file': checkFile,
    },
    rules: {
      'check-file/filename-naming-convention': [
        'error',
        { '**/*.ts': 'KEBAB_CASE' },
        { ignoreMiddleExtensions: true },
      ],
    },
  },
  {
    files: [
      'packages/*/src/**/*.test.{ts,tsx}',
      'packages/**/test/**/*.test.{ts,tsx}',
      'integrations/**/src/**/*.test.{ts,tsx}',
    ],
    plugins: {
      vitest,
    },
    languageOptions: {
      globals: {
        ...globals.vitest,
      },
    },
    rules: {
      ...vitest.configs.recommended.rules,
      'vitest/expect-expect': 'off',
      'vitest/no-commented-out-tests': 'off',
      'no-console': 'off', // Allow console in tests
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
        },
      ],
    },
  },
  // extra settings for scripts that we run directly with node
  {
    files: [
      './scripts/**/*.js',
      './scripts/**/*.mjs',
      'esbuild.config.js',
      'packages/*/scripts/**/*.js',
      'packages/*/scripts/**/*.mjs',
      'packages/*/build.mjs',
      'packages/managed-agent-server/verification/src/test/resources/**/*.mjs',
      // The same CSI fixtures cold-archived under sdk-java keep the node globals.
      'packages/sdk-java/managed-kubernetes-archive/verification/src/test/resources/**/*.mjs',
      // Cold-archived Kubernetes deployment scripts and their tests (#17427).
      'packages/sdk-java/managed-kubernetes-archive/scripts/**/*.js',
      'packages/sdk-java/managed-kubernetes-archive/scripts/**/*.mjs',
      // web-templates' export-html template build scripts also run with `node`.
      'packages/*/src/export-html/*.mjs',
      // Verification reproducer scripts under docs/ also run with `node`.
      'docs/**/*.mjs',
      // Plan C CDP-tunnel acceptance harness (issue #5626) runs with `node`.
      'packages/cli/src/serve/cdp-tunnel/acceptance/**/*.mjs',
      // Desktop skill helper scripts also run with `node`.
      'packages/desktop/.agents/skills/**/scripts/**/*.mjs',
    ],
    languageOptions: {
      globals: {
        ...globals.node,
        ...globals.browser,
        process: 'readonly',
        console: 'readonly',
      },
    },
    rules: {
      'no-console': 'off', // Allow console in scripts
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
        },
      ],
    },
  },
  {
    // The Managed trajectory real-environment rig server runs with `node`
    // only: browser globals stay undefined so a `window`/`document` typo is
    // caught here instead of passing as a script global.
    files: ['packages/web-shell/client/e2e/utils/real-managed-server.mjs'],
    languageOptions: {
      globals: {
        ...globals.node,
        process: 'readonly',
        console: 'readonly',
      },
    },
    rules: {
      'no-console': 'off', // Allow console in scripts
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
        },
      ],
    },
  },
  {
    files: ['**/*.cjs'],
    languageOptions: {
      globals: {
        ...globals.node,
        module: 'readonly',
        require: 'readonly',
      },
    },
    rules: {
      '@typescript-eslint/no-require-imports': 'off',
      'no-undef': 'off',
    },
  },
  {
    files: ['.github/scripts/**/*.{js,mjs,cjs}'],
    languageOptions: {
      globals: {
        ...globals.node,
      },
    },
  },
  {
    files: ['packages/desktop/bootstrap/**/*.js'],
    languageOptions: {
      globals: {
        ...globals.browser,
      },
    },
  },

  // The VS Code companion renders through @qwen-code/web-shell; the legacy
  // @qwen-code/webui surface must not re-enter the extension bundle.
  {
    files: ['packages/vscode-ide-companion/src/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@qwen-code/webui', '@qwen-code/webui/*'],
              message:
                'vscode-ide-companion must render through @qwen-code/web-shell; do not re-introduce @qwen-code/webui.',
            },
          ],
        },
      ],
    },
  },

  // ==================== no-console allowlist ====================
  // The following files/packages are allowed to use console.*

  // VS Code IDE companion - out of scope for no-console rule
  {
    files: ['packages/vscode-ide-companion/**/*.ts', 'packages/vscode-ide-companion/**/*.tsx', 'packages/vscode-ide-companion/**/*.js'],
    rules: { 'no-console': 'off' },
  },
  // Chrome extension (chrome-extension) - the MV3 background service
  // worker and content scripts run in the browser with no stdio; console is
  // the only logging / debugging channel available there.
  {
    files: ['packages/chrome-extension/**/*.ts', 'packages/chrome-extension/**/*.tsx'],
    rules: { 'no-console': 'off' },
  },
  // Specific CLI files that intentionally wrap console usage
  {
    files: [
      'packages/cli/src/acp-integration/acpAgent.ts',      // console infrastructure for ACP mode
      'packages/serve/src/support/utils/stdioHelpers.ts',  // wraps console.clear()
    ],
    rules: { 'no-console': 'off' },
  },
  // Specific esbuild configs not covered by scripts pattern
  {
    files: ['packages/vscode-ide-companion/esbuild.js'],
    languageOptions: {
      globals: {
        ...globals.node,
        process: 'readonly',
        console: 'readonly',
      },
    },
    rules: {
      'no-restricted-syntax': 'off',
      '@typescript-eslint/no-require-imports': 'off',
      'no-console': 'off',
    },
  },
  // Settings for web-templates assets
  {
    files: [
      'packages/web-templates/src/**/*.{js,jsx,ts,tsx}',
      'packages/web-templates/*.mjs',
    ],
    languageOptions: {
      globals: {
        ...globals.browser,
        ...globals.node,
      },
      parserOptions: {
        ecmaFeatures: {
          jsx: true,
        },
      },
    },
    rules: {
      'react/react-in-jsx-scope': 'off',
      'react/prop-types': 'off',
      'no-console': 'off',
      'no-undef': 'off',
    },
  },
  // Prettier config must be last
  prettierConfig,
  // extra settings for scripts that we run directly with node
  {
    files: ['./integration-tests/**/*.{js,ts,tsx}'],
    languageOptions: {
      globals: {
        ...globals.node,
        process: 'readonly',
        console: 'readonly',
      },
    },
    rules: {
      'no-console': 'off', // Allow console in integration tests
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
        },
      ],
    },
  },
  // Settings for docs-site directory
  {
    files: ['docs-site/**/*.{js,jsx}'],
    languageOptions: {
      globals: {
        ...globals.browser,
        ...globals.node,
      },
      parserOptions: {
        ecmaFeatures: {
          jsx: true,
        },
      },
    },
    rules: {
      // Allow relaxed rules for documentation site
      '@typescript-eslint/no-unused-vars': 'off',
      'react/prop-types': 'off',
      'react/react-in-jsx-scope': 'off',
    },
  },
  // Disable rules already enforced by Oxlint (must stay last so every block
  // above yields its delegated rules while keeping plugin definitions loaded).
  ...oxlintConfigs,
);
