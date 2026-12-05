# How to Contribute

We would love to accept your patches and contributions to this project.

## Contribution Process

### Code Reviews

All submissions, including submissions by project members, require review. We
use [GitHub pull requests](https://docs.github.com/articles/about-pull-requests)
for this purpose.

### Pull Request Guidelines

To help us review and merge your PRs quickly, please follow these guidelines. PRs that do not meet these standards may be closed.

#### 1. Link to an Existing Issue

All PRs should be linked to an existing issue in our tracker. This ensures that every change has been discussed and is aligned with the project's goals before any code is written.

- **For bug fixes:** The PR should be linked to the bug report issue.
- **For features:** The PR should be linked to the feature request or proposal issue that has been approved by a maintainer.

If an issue for your change doesn't exist, please **open one first** and wait for feedback before you start coding.

#### 2. Keep It Small and Focused

We favor small, atomic PRs that address a single issue or add a single, self-contained feature.

- **Do:** Create a PR that fixes one specific bug or adds one specific feature.
- **Don't:** Bundle multiple unrelated changes (e.g., a bug fix, a new feature, and a refactor) into a single PR.

As a rule of thumb, start splitting a PR once it exceeds about 1,200 changed
lines. PRs above about 2,000 changed lines should either be split into a series
of smaller, logical PRs that can be reviewed and merged independently, or
explain in the PR description why the change needs to land together.

#### 3. Use Draft PRs for Work in Progress

If you'd like to get early feedback on your work, please use GitHub's **Draft Pull Request** feature. This signals to the maintainers that the PR is not yet ready for a formal review but is open for discussion and initial feedback.

#### 4. Ensure All Checks Pass

Before submitting your PR, ensure that all automated checks are passing by running `npm run preflight`. This command runs all tests, linting, and other style checks.

#### 5. Update Documentation

If your PR introduces a user-facing change (e.g., a new command, a modified flag, or a change in behavior), you must also update the relevant documentation in the `/docs` directory.

#### 6. Include a Screenshot or Video Demo

To help reviewers understand your change quickly and prioritize reviews, please attach a screenshot or short video to your PR showing the change in action.

- **For bug fixes:** Show the before and after behavior.
- **For new features:** Show the feature working end-to-end.
- **For refactors or internal-only changes:** Simply note "N/A — no user-facing change" in the demo section.

PRs with visual demos tend to get reviewed much faster, so this is in your interest too!

#### 7. Write Clear Commit Messages and a Good PR Description

Your PR should have a clear, descriptive title and a detailed description of the changes. Follow the [Conventional Commits](https://www.conventionalcommits.org/) standard for your commit messages.

- **Good PR Title:** `feat(cli): Add --json flag to 'config get' command`
- **Bad PR Title:** `Made some changes`

In the PR description, explain the "why" behind your changes and link to the relevant issue (e.g., `Fixes #123`).

#### 8. Meet the Merge Gate Before Requesting Review

A PR merges when the automated review has no unresolved **Critical** findings and deep verification reports **`merge-ready`**, on top of green CI and maintainer approval. Both results come from skills that ship with the project: `/review` is bundled with the CLI, and `/verify-pr` lives in `.qwen/skills/verify-pr/`.

Deep verification applies to changes it can execute. A PR is treated as `n/a` and needs no verification round only when every changed file (including the previous path of any rename) ends in one of the lowercase extensions `.md`, `.txt`, `.png`, `.jpg`, `.jpeg`, `.gif`, or `.svg`, and no changed path contains a `.qwen/`, `.github/workflows/`, or `scripts/` directory at any depth. An automatic round posts no comment for such a PR; a `@qwen-code /verify` comment does.

**If you have write access to this repository**, CI produces both for you — the review bot runs on your PR automatically, and a deep-verification round runs on every push to a non-draft PR whose branch lives in this repository. You do not need to run them locally.

**If you are contributing from a fork**, the verification lane can only be sponsored by someone with write access, so every round waits on a maintainer. Running both skills yourself before requesting review is the fastest way to get merged: you fix findings in your own loop instead of waiting for a bot round-trip.

Install, build, and start the CLI in your clone:

```bash
corepack pnpm install --frozen-lockfile
npm run build
npm start
```

Then invoke the skills in the session:

```text
/review <pr-number>
/verify-pr <pr-number> --repo QwenLM/qwen-code
```

- `/review` reports Critical and Suggestion findings. Fix every Critical and re-run until none remain.
- `/verify-pr` writes `tmp/pr<n>-verify-<ts>/report.md` and a verdict — `merge-ready`, `findings`, `blocked`, or `inconclusive`. Aim for `merge-ready`.
- Keep an `upstream` remote pointing at `QwenLM/qwen-code`, and pass `--repo` to `/verify-pr`: in a fork layout `origin` is your fork, where the same PR number is a different PR.

`/verify-pr` needs a credential-free container and two separate checkouts: a trusted one that supplies its scripts, and a clean clone of the PR head to run in. Follow the [local container recipe](https://github.com/QwenLM/qwen-code/blob/main/.qwen/skills/verify-pr/SKILL.md#local-container-recipe-docker--model-proxy). Without that setup, ask a maintainer to run verification instead.

By default, a local `/verify-pr` run keeps its report on disk (`--publish` is a maintainer path). Paste the verdict and the report's summary into your PR description so reviewers can see the change was already exercised. `/review` is separate: it posts to the PR when you pass `--comment` or enable the `review.comment` setting.

<details>
<summary>中文说明</summary>

**8. 提评审前先达到合并门禁**

PR 能合入的条件是：自动评审没有未解决的 **Critical** 发现，深度验证给出 **`merge-ready`**，再加上 CI 全绿和维护者批准。这两个结果都来自随项目一起发布的 skill：`/review` 内置在 CLI 里，`/verify-pr` 位于 `.qwen/skills/verify-pr/`。

深度验证只针对它能执行的改动。只有当每个改动文件（包括重命名文件的原路径）都以小写扩展名 `.md`、`.txt`、`.png`、`.jpg`、`.jpeg`、`.gif` 或 `.svg` 结尾，且没有改动路径在任意层级包含 `.qwen/`、`.github/workflows/` 或 `scripts/` 目录时，PR 才会被视为 `n/a`，不需要再跑一轮验证。自动轮次不会为这类 PR 发布评论；评论 `@qwen-code /verify` 触发的轮次会。

**如果你对本仓库有 write 权限**，CI 会替你产出这两个结果——评审 bot 会自动评审你的 PR，只要分支在本仓库且 PR 不是 draft，每次 push 都会自动跑一轮深度验证。你不需要在本地跑。

**如果你从 fork 提交贡献**，验证 lane 只能由有 write 权限的人发起，因此每一轮都要等维护者。在请求评审之前自己先跑这两个 skill，是最快的合入路径：你在自己的循环里修掉发现，而不是等 bot 往返。

在你的 clone 里安装、构建并启动 CLI：

```bash
corepack pnpm install --frozen-lockfile
npm run build
npm start
```

然后在会话里调用：

```text
/review <pr-number>
/verify-pr <pr-number> --repo QwenLM/qwen-code
```

- `/review` 给出 Critical 与 Suggestion 发现。修掉每一条 Critical，重跑直到没有为止。
- `/verify-pr` 产出 `tmp/pr<n>-verify-<ts>/report.md` 和一个判定——`merge-ready`、`findings`、`blocked` 或 `inconclusive`。目标是 `merge-ready`。
- 保留指向 `QwenLM/qwen-code` 的 `upstream` remote，并给 `/verify-pr` 传 `--repo`：fork 布局下 `origin` 是你的 fork，同一个 PR 编号在那里是另一个 PR。

`/verify-pr` 需要一个无凭据容器和两个独立检出：一个可信检出提供脚本，另一个是 PR head 的干净 clone 供运行。按[本地容器配方](https://github.com/QwenLM/qwen-code/blob/main/.qwen/skills/verify-pr/SKILL.md#local-container-recipe-docker--model-proxy)操作。没有这套环境时，请维护者代为发起验证。

默认情况下，本地 `/verify-pr` 只把报告留在磁盘上（`--publish` 是维护者路径）。把判定和报告摘要贴进 PR 描述，让评审者看到改动已经被实际验证过。`/review` 则不同：传 `--comment` 或启用 `review.comment` 设置时，它会向 PR 发布评论。

</details>

### Adding a Provider (Preset or Documentation)

A built-in preset or a named third-party section in official documentation (such as `docs/users/configuration/model-providers.md`) is an **endorsement**, not just a convenience. Users route API keys, prompts, and private code through these endpoints, so both paths share the same bar.

**Eligibility for named setup guides in official documentation**

- **First-party model vendors and major public cloud platforms** (for example OpenAI, Anthropic, Google / Vertex AI, Alibaba Cloud / QwenCloud, Oracle OCI, AWS, Azure, DeepSeek, MiniMax, Moonshot, Z.AI, xAI), or **mature aggregators with an approved Tier 1 built-in preset** (such as OpenRouter and Requesty).
- A vendor-specific guide should explain protocol or configuration details beyond the generic setup. A standard OpenAI-compatible `/v1` endpoint with Bearer authentication is covered by the custom-provider guide.

**Not eligible (rejected by default)**:

- **Third-party API relays, proxy/reseller gateways, and model aggregators without an approved Tier 1 preset.** We do not accept named sections, example configs pointing to their endpoints, or signup/homepage links in official documentation.
- **Unverified commercial or security claims** (for example "150+ models with one key" or "zero data retention") that Qwen Code cannot independently audit or endorse.

**Shared vetting requirements**

Maintainers apply the following criteria when considering a new Tier 1 preset or a named setup guide. An aggregator must have an approved Tier 1 preset before it can be listed in official docs. Proposals for a first preset are reviewed directly against these criteria.

- **Affiliation Disclosure** — PR author must disclose any employment, commercial, or maintenance relationship with the provider.
- **Operational Maturity** — publicly operational with an established domain and demonstrated uptime; a verifiable operating entity and public status page or SLA are preferred.
- **Organic User Demand** — evidence of independent community demand (issues, discussions, or non-affiliated users), not just a vendor self-listing.
- **Data and Security Transparency** — publicly accessible Privacy Policy and Terms of Service stating data retention practices and whether prompts or code are logged or used for training.
- **Maintenance Commitment** — provider team commits to tracking Qwen Code protocol changes and keeping listed details accurate.

**Default Path — Custom Provider**: for providers that don't meet Tier 1, users connect via the built-in custom-provider flow (`/auth` or `/model` → Custom Provider) or standard `settings.json` configuration. No code change, named docs section, or project endorsement is needed. Providers are welcome to publish a "Use with Qwen Code" guide on their own documentation site.

**Generic protocol documentation**: docs-only PRs that clarify general protocol or lookup behavior (such as `vendor/model` matching, `modalities` overrides, or `wireApi` routing) should be documented generically without naming a specific non-Tier-1 vendor.

**Lifecycle & Removal**: listed providers whose endpoints become unreachable, whose domains expire or change ownership, or whose documentation drifts without maintenance may be removed without notice to protect users from dead links and domain-takeover risks.

**If a Tier 1 preset is approved**, the PR should follow the existing `openrouter.ts` / `requesty.ts` pattern: use `customHeaders` for attribution, implement `ownsModel` with a dual-gate (env key + hostname), and add the env key to `SECRET_ENV_VARS` in `packages/cli/src/serve/envSnapshot.ts` with corresponding test assertions in `auth.test.ts` and `provider-config.test.ts`.

## Development Setup and Workflow

This section guides contributors on how to build, modify, and understand the development setup of this project.

### Setting Up the Development Environment

**Prerequisites:**

1.  **Node.js**:
    - **Development:** Please use Node.js `>=22`. Ink 7 (used by the TUI) requires Node 22, and `react@^19.2.0` is the matching peer. You can use a tool like [nvm](https://github.com/nvm-sh/nvm) to manage Node.js versions.
    - **Production:** For running the CLI in a production environment, any version of Node.js `>=22` is acceptable.
2.  **Git**

### Build Process

To clone the repository:

```bash
git clone https://github.com/QwenLM/qwen-code.git # Or your fork's URL
cd qwen-code
```

To install dependencies defined in `package.json` as well as root dependencies, use the pnpm version the repository pins in `packageManager` (Corepack, bundled with Node.js, fetches it):

```bash
corepack pnpm install --frozen-lockfile
```

The install also applies `patches/ink+7.0.3.patch` through the root `postinstall` (`patch-package`). `packages/cli` compiles against the `ink` frame-controller types that patch adds, and no published `ink` release exports them, so an install that skipped lifecycle scripts (`--ignore-scripts`, or `ignore-scripts=true` in your npm/pnpm config) leaves the build failing with many `Module 'ink' has no exported member ...` errors. `npm run build` re-applies the patch when it is missing; to apply it by hand, run `npm run postinstall`.

To build the entire project (all packages):

```bash
npm run build
```

This command typically compiles TypeScript to JavaScript, bundles assets, and prepares the packages for execution. Refer to `scripts/build.js` and `package.json` scripts for more details on what happens during the build.

### Enabling Sandboxing

[Sandboxing](#sandboxing) is highly recommended and requires, at a minimum, setting `QWEN_SANDBOX=true` in your `~/.env` and ensuring a sandboxing provider (e.g. `macOS Seatbelt`, `docker`, or `podman`) is available. See [Sandboxing](#sandboxing) for details.

To build both the `qwen-code` CLI utility and the sandbox container, run `build:all` from the root directory:

```bash
npm run build:all
```

To skip building the sandbox container, you can use `npm run build` instead.

### Running

To start the Qwen Code application from the source code (after building), run the following command from the root directory:

```bash
npm start
```

If you'd like to run the source build outside of the qwen-code folder, you can utilize `npm link path/to/qwen-code/packages/cli` (see: [docs](https://docs.npmjs.com/cli/v9/commands/npm-link)) to run with `qwen`

### Running Tests

This project contains two types of tests: unit tests and integration tests.

#### Unit Tests

To execute the unit test suite for the project:

```bash
npm run test
```

This will run tests located in the `packages/core` and `packages/cli` directories. Ensure tests pass before submitting any changes. For a more comprehensive check, it is recommended to run `npm run preflight`.

#### Integration Tests

The integration tests are designed to validate the end-to-end functionality of Qwen Code. They are not run as part of the default `npm run test` command.

To run the integration tests, use the following command:

```bash
npm run test:e2e
```

For more detailed information on the integration testing framework, please see the [Integration Tests documentation](./docs/developers/development/integration-tests.md).

### Linting and Preflight Checks

To ensure code quality and formatting consistency, run the preflight check:

```bash
npm run preflight
```

This command will run ESLint, Prettier, all tests, and other checks as defined in the project's `package.json`.

_ProTip_

after cloning create a git precommit hook file to ensure your commits are always clean.

```bash
echo "
# Run npm build and check for errors
if ! npm run preflight; then
  echo "npm build failed. Commit aborted."
  exit 1
fi
" > .git/hooks/pre-commit && chmod +x .git/hooks/pre-commit
```

#### Formatting

To separately format the code in this project by running the following command from the root directory:

```bash
npm run format
```

This command uses Prettier to format the code according to the project's style guidelines.

#### Linting

To separately lint the code in this project, run the following command from the root directory:

```bash
npm run lint
```

### Coding Conventions

- Please adhere to the coding style, patterns, and conventions used throughout the existing codebase.
- **Imports:** Pay special attention to import paths. The project uses ESLint to enforce restrictions on relative imports between packages.
- **Sub-agent concurrency is a resource guard, not an optimization knob.** Every top-level sub-agent launch that goes through the Agent tool's reservation — background or foreground, whatever model it resolves — must reserve a slot through `BackgroundTaskRegistry` (against both `agents.maxParallelAgents` and `agents.maxParallelAgentsByModel` for the model that will actually serve it) and release it on every exit path. On a machine with a local LLM that serves one request at a time, extra parallel agents do not finish the work sooner: they contend for the same GPU and every agent slows down. When you add a launch path that goes through the Agent tool — a skill, a batch helper — wire it through the same reservation instead of calling the agent runtime directly. The documented exceptions (nested sub-agents, teammate fan-out, interactive forks, external-executor subagents, workflow-dispatched agents) intentionally do not reserve. The guard tests live in `packages/core/src/agents/background-tasks.test.ts` ("foreground per-model slot claims", "parks a foreground launch behind the global cap and admits it on release") and `packages/core/src/tools/agent/agent.test.ts` ("reserves a foreground per-model slot").

### Project Structure

- `packages/`: Contains the individual sub-packages of the project.
  - `cli/`: The command-line interface.
  - `core/`: The core backend logic for Qwen Code.
- `docs/`: Contains all project documentation.
- `scripts/`: Utility scripts for building, testing, and development tasks.

For more detailed architecture, see `docs/architecture.md`.

## Documentation Development

This section describes how to develop and preview the documentation locally.

### Prerequisites

1. Ensure you have Node.js (version 22+) installed
2. Have npm or yarn available

### Setup Documentation Site Locally

To work on the documentation and preview changes locally:

1. Navigate to the `docs-site` directory:

   ```bash
   cd docs-site
   ```

2. Install dependencies:

   ```bash
   npm install
   ```

3. Link the documentation content from the main `docs` directory:

   ```bash
   npm run link
   ```

   This creates a symbolic link from `../docs` to `content` in the docs-site project, allowing the documentation content to be served by the Next.js site.

4. Start the development server:

   ```bash
   npm run dev
   ```

5. Open [http://localhost:3000](http://localhost:3000) in your browser to see the documentation site with live updates as you make changes.

Any changes made to the documentation files in the main `docs` directory will be reflected immediately in the documentation site.

## Debugging

### VS Code:

0.  Run the CLI to interactively debug in VS Code with `F5`
1.  Start the CLI in debug mode from the root directory:
    ```bash
    npm run debug
    ```
    This command runs `node --inspect-brk dist/index.js` within the `packages/cli` directory, pausing execution until a debugger attaches. You can then open `chrome://inspect` in your Chrome browser to connect to the debugger.
2.  In VS Code, use the "Attach" launch configuration (found in `.vscode/launch.json`).

Alternatively, you can use the "Launch Program" configuration in VS Code if you prefer to launch the currently open file directly, but 'F5' is generally recommended.

To hit a breakpoint inside the sandbox container run:

```bash
DEBUG=1 qwen
```

**Note:** If you have `DEBUG=true` in a project's `.env` file, it won't affect qwen-code due to automatic exclusion. Use `.qwen/.env` files for qwen-code specific debug settings.

### React DevTools

To debug the CLI's React-based UI, you can use React DevTools. Ink, the library used for the CLI's interface, is compatible with React DevTools version 4.x.

1.  **Start the Qwen Code application in development mode:**

    ```bash
    DEV=true npm start
    ```

2.  **Install and run React DevTools version 4.28.5 (or the latest compatible 4.x version):**

    You can either install it globally:

    ```bash
    npm install -g react-devtools@4.28.5
    react-devtools
    ```

    Or run it directly using npx:

    ```bash
    npx react-devtools@4.28.5
    ```

    Your running CLI application should then connect to React DevTools.

## Sandboxing

> TBD

## Manual Publish

We publish an artifact for each commit to our internal registry. But if you need to manually cut a local build, then run the following commands:

```
npm run clean
corepack pnpm install --frozen-lockfile
npm run auth
npm run prerelease:dev
npm publish --workspaces
```
