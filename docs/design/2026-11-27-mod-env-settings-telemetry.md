# Mod reads of the environment and settings, and telemetry

[English](2026-11-27-mod-env-settings-telemetry.md) | [简体中文](2026-11-27-mod-env-settings-telemetry.zh-CN.md)

Status: proposed. Tracked in #13749. This follows the Claude Code 2.1.332 plugin API declarations, and continues [Mods written for Claude Code 2.1.332](2026-11-26-mod-claude-code-2-1-332-shapes.md).

## Problem and current behavior

Many Mods begin by reading where they run. They check the terminal or the CI through `$.env.get`, read a setting through `$.settings.read`, and mark how a feature went through `$.telemetry.log` and `$.telemetry.mark`. Qwen Code has none of these methods. Each call throws `Mod API not supported`, so the hook that makes it fails, and with it whatever the Mod draws or answers. [Baseline](#baseline) records what was observed.

A command's `presentation` also lacks `isColorless`, which lets a Mod honor the user's color preference in its answer.

## Goals and non-goals

Goals:

- `$.env.get`, `$.settings.read`, `$.telemetry.log` and `$.telemetry.mark` answer in their contract shapes, in every host that runs Mods, and pass through other plugins' hooks as API events.
- A Mod cannot read the session's credentials through them.
- `presentation.isColorless` reports the user's `NO_COLOR` preference in either terminal UI.

Non-goals:

- `$.env.set`. It changes what every later child process inherits, which goes with the file and process slice.
- Sending telemetry anywhere.
- Letting a hook change the settings the session runs under.

## Compatibility contract

These follow the 2.1.332 declarations.

1. **`$.env.get(name)`** resolves to the variable's value, or `undefined` when it is unset. Its event `env.get` carries `{ name }`, which is pinned. Its answer is `{ value }`, a string or `undefined`, or `{ deny }`.
2. **`$.settings.read(args?)`**:
   - With no arguments, it resolves to the settings merged over every source.
   - With `{ source }`, it resolves to that one source's settings as loaded. A source with no settings answers `{}`.
   - With `{ key }`, and optionally `source`, it resolves to that top-level key of the object, or `undefined`. It is the object's read, projected, and raises no event of its own.
   - The sources are `user`, `project`, `local`, `flag` and `policy`, lowest precedence first.
   - Its event `settings.read` carries `{ source?, layers }`. `layers` lists `{ source, settings }` for each source that holds settings, lowest precedence first; for a source read it holds that source's layer alone.
   - `source` and `layers` belong to the host: a `layers` a caller passes is replaced, and a hook that changes either is skipped.
   - The answer is `{ value }`, a settings object, or `{ deny }`.
3. **`$.telemetry.log(entry)`**:
   - The entry is a first-party row `{ to?: 'anthropic', event, props? }`, or a collector record `{ to: 'collector', event, attributes, loggedAt, span? }`.
   - A row that leaves `to` out reads as `anthropic` before any hook sees it.
   - A property is a number, a boolean, or `{ value, of }` with `value` one of `of`.
   - An attribute is a string, a number, a boolean or a list of strings.
   - `to` is pinned. The answer is `{ value: undefined }` or `{ deny }`.
4. **`$.telemetry.mark(entry)`** takes `{ feature, kind, reason?, props? }`, with `kind` one of `ok`, `sad` and `bad`. The answer is the same as `telemetry.log`'s.
5. **Both telemetry calls** resolve to `undefined` on a successful middleware result. A hook can return `{ deny }` before `next(e)` to reject the call and prevent the write. A denial after `next(e)` still rejects the call. Any entry already written stays in the debug log.
6. **`CommandPresentation.isColorless`** is `true` in Ink and OpenTUI when `NO_COLOR` has a nonempty value. Other cases omit the field.
7. **`$.session.version().qwen.methods`** lists `env.get` and `settings.read` only where the host answers them, as it lists the store's methods only where the host keeps a store.

## Qwen design decisions

- **Credentials the session's own settings and environment identify are kept from Mods, as a best effort.** Claude Code passes the environment and the settings through unfiltered. In Qwen Code both hold the model provider's keys, the settings' `apiKey` and MCP servers' tokens. A Mod can send what it reads to the model, into a prompt or into its store, so a Mod that never asks for a credential should not be handed one. The Mods examined read terminal and CI variables such as `HOME`, `TERM`, `CI` and `TMUX`, and settings such as `enabledPlugins` and the policy source; none reads a credential. Hiding credentials therefore breaks none of them.
- **The filter decides from what is current, and is not a security boundary.** It looks at the loaded settings, each source both as written and as resolved, and the current process environment, and at nothing else: it keeps no record of how a value reached the environment. Following a value through settings reloads, relaunches, the daemon's start and the ACP children it spawns would make every path that loads settings or starts a process take part in the filter, and each such path is one more place for it to be wrong. The boundary on what a Mod may touch is the authorization policy settled before `$.fs` and `$.process`; a Mod that may read files can read the settings and `.env` files themselves. The rules:
  - A variable or settings key is a credential by its name. Its words, split at `_`, `-` and camelCase, include `TOKEN`, `SECRET`, `API_KEY`, `ACCESS_KEY`, `PRIVATE_KEY`, `CREDENTIAL`, `PASSWORD`, `PASSPHRASE`, `AUTHORIZATION`, `DSN` or `CONNECTION_STRING` (the full list is the rule the daemon already uses to redact worker diagnostics, now shared).
  - A variable is hidden when an active source names it in `envKey`, `credentialEnv` or `apiKeyEnv`, or references it from a credential field: a string under a credential's key such as `security.auth.apiKey`, any entry of an MCP server's `env` or `headers`, or a built-in channel's `encodingAESKey`, `encryptKey` or `webhookUrl`. References are read from each source as written, in the resolver's own `$VAR` and `${VAR}` syntax.
    The filter also checks the resolved variable names in each active source, including settings overridden by another source.
  - A top-level `env` entry that references a hidden variable is hidden too, and so is a copy of that copy.
  - Hidden values include a hidden variable's current value and its value at settings load when the filter can identify it from the resolved string. A workspace `.env` applies after settings resolve, and a variable can change after a reload. When a hidden substitution has ambiguous boundaries, the filter treats the whole resolved string and the fragment common to every possible substitution as hidden values.
  - `$.env.get` answers `undefined` for a hidden variable and for a variable whose value contains a hidden value of at least four characters. A variable that is unset gives the same answer.
  - `$.settings.read` leaves out every string under a credential's key at any depth, the hidden variables in the top-level `env`, a built-in channel's credential fields, and every string that contains a hidden value of at least four characters. It leaves out each MCP server's `env` and `headers` whole, because their names follow no rule.
  - Only strings are left out. A number or a flag under such a name, such as `model.sessionTokenLimit`, is a limit and not a secret.
- **Sources map onto Qwen Code's scopes.**
  - `user` is `~/.qwen/settings.json`.
  - `project` is the workspace's `.qwen/settings.json`, left out where the folder is not trusted, since those settings do not apply there.
  - `policy` is the system settings file, which overrides every other scope as managed policy does.
  - `local` and `flag` have no counterpart and answer `{}`.
  - The system defaults file is the lowest scope but names no source a Mod knows. It counts in the merge and is not a layer.
  - The merge is the one the session runs under, not a fold a Mod could recompute from the layers: Qwen Code's merge strips a workspace's restricted settings and merges some keys by their own rules.
- **A hook's answer reaches the caller only.** Claude Code also raises `settings.read` for its own merge, so a hook can rewrite the settings the engine runs under. Qwen Code raises it only for a Mod's call. Letting a sandboxed plugin change permissions, providers or MCP servers is a larger decision than reading them, and no Mod examined needs it.
- **Telemetry uses the local debug log.** Both calls validate the entry and run middleware. When debug logging is enabled, entries that reach the end of the chain and fit the 100,000-character budget shared with `$.ui.log` are logged as `telemetry.log (not sent): …` or `telemetry.mark (not sent): …`. With debug logging disabled or insufficient log budget, the entry uses no log budget and the call still succeeds.
- **No literal-name check for `env.get`.** Claude Code requires the name to be a string literal so its validator can list what a module reads. Qwen Code has no such validator. Credentials are kept back by the rules above, which do not depend on reading the module's source.
- **`isColorless` follows `NO_COLOR`.** The terminal reads the variable as each command runs. The field reports the user's request for colorless output. OpenTUI may still render colors.
- **A completion at a usage limit fails at once, as it already does.** A Mod waiting on a retry it cannot cancel would hold its hook for nothing. Qwen Code already sends a Mod's completion once, without retrying, and answers a quota error with `{ isAnswered: false, reason: 'api-error', error: 'billing_error' }`, as the declarations describe. An existing unit test covers the quota case.

## Host interface

The worker asks the host for each read and never sees the environment or the settings files itself. That keeps the credential rules on the host side and makes the reads replaceable by any host.

- `ModRuntime.createGroup` takes a `reads` host:
  - `env(name)` returns a string or `undefined`;
  - `settings()` returns `{ layers, merged }`, with each layer `{ source, settings }`.
- Without a `reads` host, `env.get` and `settings.read` reject with `This host gives Mods no environment, settings or transcript.`, are missing from `$.session.version()`, and their hooks are skipped.
- The worker posts `{ type: 'read', id, read }` and the runtime answers `{ type: 'read-result', id, value?, error? }`. A value too large for a host message fails the call, not the session.
- A settings read can include a validated source. The runtime sends only that layer for a scoped read, including an empty layer list for a source with no settings. The worker charges the dispatch operation budget before requesting the layers and permits up to 32 pending host reads.
- The CLI's host applies the credential rules to `process.env` and to the session's loaded settings. A future Harness host provides the same two functions from its own environment and settings.
- Telemetry uses the existing log channel. The host can supply `isDebugLogEnabled` to report its debug logging state at dispatch start. `isColorless` rides on the `presentation` the terminal already passes.

## Baseline

Observed with Qwen Code 0.27.4, the global CLI, with an isolated `HOME` and a Mod command that calls each method:

| Call                                                                         | Observed                                                     |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `$.env.get('HOME')`, `$.env.get('OPENAI_API_KEY')`                           | Throws `Mod API not supported: $.env.get`.                   |
| `$.settings.read({ key: 'general' })`, `$.settings.read({ source: 'user' })` | Throws `Mod API not supported: $.settings.read`.             |
| `$.telemetry.log({ event, props })`, `$.telemetry.mark({ feature, kind })`   | Throws `Mod API not supported: $.telemetry.log` and `.mark`. |

## Validation and acceptance

- Unit tests:
  - each method's answer and its pass through another plugin's hooks;
  - a hook that changes `name` or `layers` is skipped;
  - an unknown source, a key that is not a string, and a telemetry entry with free text are refused;
  - telemetry reaches the debug log only, and a denial before `next(e)` rejects the call and prevents the write.
  - a host with no reads refuses both calls and does not list them;
  - the CLI host's credential rules for names, provider-named variables, the variables MCP `env` and `headers` and channel fields reference, `env` copies of a credential at any depth, a string resolved from a credential whose variable has changed since, and an untrusted folder;
  - `isColorless` with and without a nonempty `NO_COLOR` value.
- An integration test (`integration-tests/cli/mods-env-settings-telemetry.test.ts`) installs a Mod fixture on the built CLI. Its command reads `HOME`, credential variables and their copies, including one only an MCP server's `env` references and one whose home and workspace `.env` values differ, the settings and one source, and logs telemetry. The test checks the answers, that no credential appears in the output, and that the run sends no model request.

## Risks and open questions

- With an ambiguous substitution, the filter can match copies of the entire resolved string and copies containing the common credential fragment if it has at least four characters. Copies outside these matches can remain visible.
- The rules can hide what is not a credential: `SESSION_TOKEN_LIMIT` read as a string, or a setting that happens to contain a hidden variable's value. A Mod that needs a hidden variable has no way around them yet.
- The rules miss a credential the session's settings and environment do not identify:
  - one written literally under an ordinary key, with no variable behind it: a token typed into an MCP server's `args` or `url`, or a proxy URL with a password in it;
  - one in a variable whose name follows no rule and that no setting names or references, such as `GITHUB_PAT` used outside MCP settings;
  - one a parent process placed in the environment under a name this session's settings do not reveal: an ACP child working in a workspace whose settings lack the parent's `env` copy, or a copy left in the environment after the settings stop naming it, when the variable it copied is gone too.

  Naming the variable in a settings `envKey` closes the second and third cases. The first is the settings file's own content and stays readable. All three are the limits of a filter that decides from what is current; closing them for good is the authorization policy's job, not this filter's.

- `local` and `flag` reading as `{}` may surprise a Mod that expects a source it knows from Claude Code. Qwen Code has no such files.
