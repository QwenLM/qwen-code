/** WebShell interaction controls only; daemon APIs and external provisioning remain available. */
export interface WebShellModelManagementOptions {
  /** Allow provider/model setup, including /auth and /config model/auth writes. Defaults to true. */
  allowAdd?: boolean;
  /** Allow model deletion. Defaults to true. */
  allowDelete?: boolean;
}

export function resolveModelManagement(
  options?: WebShellModelManagementOptions,
): Required<WebShellModelManagementOptions> {
  return {
    allowAdd: options?.allowAdd ?? true,
    allowDelete: options?.allowDelete ?? true,
  };
}

// Mirrors the daemon's auth command (`authCommand.altNames`), `/config`
// provisioning writes (`configCommand` in packages/cli), and slash
// tokenization (`query.trim().substring(1).trim().split(/\s+/)` in
// parseSlashCommand) so an alias or whitespace after the slash cannot slip
// past the host policy. Keep in sync with packages/cli authCommand and
// configCommand.
const MODEL_SETUP_COMMAND_NAMES = new Set(['auth', 'connect', 'login']);
const CONFIG_COMMAND_NAME = 'config';
const MODEL_CONFIG_WRITE_KEYS = new Set(['model.name', 'model.baseUrl']);
const MODEL_CONFIG_TOGGLE_KEYS = new Set(['security.auth.useExternal']);
const AUTH_CONFIG_KEY_PREFIX = 'security.auth.';

function isModelProvisioningConfigArgs(args: string): boolean {
  if (!args) return false;
  const eqIndex = args.indexOf('=');
  if (eqIndex === -1) {
    // Without `=`, /config is read-only except for boolean settings, which it
    // toggles and persists to User settings.
    return MODEL_CONFIG_TOGGLE_KEYS.has(args);
  }
  const key = args.slice(0, eqIndex).trim();
  return (
    MODEL_CONFIG_WRITE_KEYS.has(key) || key.startsWith(AUTH_CONFIG_KEY_PREFIX)
  );
}

/** The command identity a session's command snapshot carries per entry. */
export interface ModelSetupCommandInfo {
  name: string;
  source?: string;
  altNames?: readonly string[];
}

export function isModelCommandSnapshotReady(
  commands?: readonly ModelSetupCommandInfo[],
): boolean {
  return (
    commands?.some((command) => command.source === 'builtin-command') ?? false
  );
}

export function isModelSetupCommand(
  input: string,
  commands?: readonly ModelSetupCommandInfo[],
): boolean {
  const trimmed = input.trim();
  if (!trimmed.startsWith('/')) return false;
  const commandText = trimmed.slice(1).trim();
  if (!commandText) return false;
  const firstToken = commandText.split(/\s+/, 1)[0] ?? '';
  const args = commandText.slice(firstToken.length).trim();
  const isBareSetupCommand = () =>
    MODEL_SETUP_COMMAND_NAMES.has(firstToken) ||
    (firstToken === CONFIG_COMMAND_NAME && isModelProvisioningConfigArgs(args));
  // With a fully loaded snapshot (a builtin entry marks it, per
  // daemon/session/actions.ts), classify by the RESOLVED command exactly as
  // the daemon does — exact name, then altNames, both case-sensitive
  // (commands.ts findCommandByName): a project/user command named `auth`,
  // `connect`, `login` or `config` replaces the builtin and must stay
  // runnable. Until the snapshot loads, fail closed on the bare names.
  if (commands && isModelCommandSnapshotReady(commands)) {
    const resolved =
      commands.find((command) => command.name === firstToken) ??
      commands.find((command) => command.altNames?.includes(firstToken));
    // A ready snapshot with no entry for a bare setup name means the daemon
    // dropped the builtin (disabled list, SSH whitelist) and no project/user
    // command shadows it — fail closed instead of dispatching past the host.
    if (!resolved) return isBareSetupCommand();
    if (resolved.source !== 'builtin-command') return false;
    if (resolved.name === 'auth') return true;
    return (
      resolved.name === CONFIG_COMMAND_NAME &&
      isModelProvisioningConfigArgs(args)
    );
  }
  return isBareSetupCommand();
}
