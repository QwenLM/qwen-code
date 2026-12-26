import type {
  ChannelConfigFieldDescriptor,
  ChannelConfigFieldKind,
  ChannelPlugin,
  SessionScope,
} from '@qwen-code/channel-base';
import { CHANNEL_OUTPUT_MODE_FIELD } from '@qwen-code/channel-base/output-mode';
import { MAX_CHANNEL_DELIVERY_TARGET_ID_LENGTH } from '@qwen-code/qwen-code-core/services/cronTasksFile.js';

export interface ChannelTypeDescriptor {
  type: string;
  displayName: string;
  manageable: boolean;
  supportsQrLogin?: boolean;
  fields: readonly ChannelConfigFieldDescriptor[];
  outboundOnly?: boolean;
  defaultDeliveryTarget?: ChannelPlugin['defaultDeliveryTarget'];
}

const registry = new Map<string, ChannelPlugin>();
const builtinChannelTypes = new Set<string>();
let builtinsPromise: Promise<void> | null = null;
export const UNSAFE_OBJECT_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const FIELD_KINDS: ReadonlySet<ChannelConfigFieldKind> = new Set([
  'string',
  'secret',
  'boolean',
  'number',
  'enum',
  'string-list',
  'record',
  'object',
]);

const SHARED_ACCESS_FIELDS: readonly ChannelConfigFieldDescriptor[] = [
  {
    key: 'messageRoutes',
    label: 'Message Routes',
    kind: 'record',
    description:
      'Map message prefixes to instructions in separate route sessions',
  },
  {
    key: 'defaultMessageRoute',
    label: 'Default Message Route',
    kind: 'string',
    description:
      'Route unmatched messages through this configured message route',
  },
  {
    key: 'privatePolicy',
    label: 'Private Policy',
    kind: 'enum',
    required: true,
    default: 'pairing',
    description: 'Controls who can start direct conversations',
    options: [
      { value: 'disabled', label: 'Disabled' },
      { value: 'pairing', label: 'Pairing' },
      { value: 'allowlist', label: 'Allowlist' },
      { value: 'open', label: 'Open' },
    ],
  },
  {
    key: 'allowedUsers',
    label: 'Allowed Users',
    kind: 'string-list',
    description: 'Stable user IDs allowed without pairing',
  },
  {
    key: 'groupPolicy',
    label: 'Group Policy',
    kind: 'enum',
    required: true,
    default: 'disabled',
    description: 'Controls which group conversations can use this Channel',
    options: [
      { value: 'disabled', label: 'Disabled' },
      { value: 'pairing', label: 'Pairing' },
      { value: 'allowlist', label: 'Allowlist' },
      { value: 'open', label: 'Open' },
    ],
  },
  {
    key: 'operators',
    label: 'Session Operators',
    kind: 'string-list',
    description:
      'User IDs who may approve tool use and run /cancel, /clear or /loop in shared sessions; empty grants no shared-session operator permissions',
  },
];

const SESSION_SCOPE_OPTIONS: ReadonlyArray<{
  value: SessionScope;
  label: string;
}> = [
  { value: 'user', label: 'Per User and Chat' },
  { value: 'thread', label: 'Per Thread (Legacy)' },
  { value: 'chat_thread', label: 'Per Chat and Thread' },
  { value: 'single', label: 'One Shared Session' },
];

function managementFieldsWithSharedControls(
  fields: readonly ChannelConfigFieldDescriptor[],
  defaultSessionScope: SessionScope,
  supportsOutputMode: boolean,
): readonly ChannelConfigFieldDescriptor[] {
  const declared = new Set(fields.map((field) => field.key));
  const normalizedFields = fields.map((field) =>
    field.key === 'sessionScope' && field.default === undefined
      ? { ...field, default: defaultSessionScope }
      : field,
  );
  return [
    ...normalizedFields,
    ...(supportsOutputMode ? [CHANNEL_OUTPUT_MODE_FIELD] : []),
    ...SHARED_ACCESS_FIELDS.filter((field) => !declared.has(field.key)),
    ...(declared.has('sessionScope')
      ? []
      : [
          {
            key: 'sessionScope',
            label: 'Session Scope',
            kind: 'enum' as const,
            required: true,
            default: defaultSessionScope,
            description:
              'Controls how conversations share persistent agent sessions',
            options: SESSION_SCOPE_OPTIONS,
          },
        ]),
    ...(declared.has('multiSession')
      ? []
      : [
          {
            key: 'multiSession',
            label: 'Named Sessions',
            kind: 'boolean' as const,
            description:
              'Retain an owner-scoped catalog of named tasks in daemon-managed mode',
          },
        ]),
    ...(declared.has('instructions')
      ? []
      : [
          {
            key: 'instructions',
            label: 'Instructions',
            kind: 'string' as const,
            multiline: true,
            description:
              'Guidance injected into each channel session context; some channels replace their own default guidance when this is set',
          },
        ]),
  ];
}

function assertManagementFields(
  fields: readonly ChannelConfigFieldDescriptor[],
  parentPath?: string,
  nested = false,
): void {
  const seen = new Set<string>();
  for (const field of fields) {
    const path = parentPath ? `${parentPath}.${field.key}` : field.key;
    if (typeof field.key !== 'string' || field.key.length === 0) {
      throw new Error(
        `Channel field "${path}" must declare a non-empty string key.`,
      );
    }
    if (seen.has(field.key)) {
      throw new Error(`Channel field "${path}" is declared more than once.`);
    }
    seen.add(field.key);
    assertManagementField(field, path, nested);
  }
}

function assertManagementField(
  field: ChannelConfigFieldDescriptor,
  path: string,
  nested: boolean,
): void {
  if (!FIELD_KINDS.has(field.kind)) {
    throw new Error(
      `Channel field "${path}" declares an unknown kind "${field.kind}".`,
    );
  }
  if (UNSAFE_OBJECT_KEYS.has(field.key)) {
    throw new Error(`Channel field "${path}" cannot use a reserved key.`);
  }
  if (!nested && field.key === 'type') {
    throw new Error(
      `Channel field "${path}" cannot use the reserved key "type".`,
    );
  }
  if (!nested && field.key === 'outputMode') {
    throw new Error(
      'Channel field "outputMode" is shared; declare supportsOutputMode instead.',
    );
  }
  if (typeof field.label !== 'string' || field.label.length === 0) {
    throw new Error(`Channel field "${path}" must declare a string label.`);
  }
  if (
    field.description !== undefined &&
    typeof field.description !== 'string'
  ) {
    throw new Error(
      `Channel field "${path}" must declare a string description.`,
    );
  }
  if (field.default !== undefined && typeof field.default !== 'string') {
    throw new Error(`Channel field "${path}" must declare a string default.`);
  }
  const envResolvable = Boolean(field.envResolvable);
  const required = Boolean(field.required);
  if (field.kind === 'secret' && nested) {
    throw new Error(`Channel field "${path}" cannot declare a nested secret.`);
  }
  if (
    envResolvable &&
    (nested || (field.kind !== 'string' && field.kind !== 'secret'))
  ) {
    throw new Error(
      `Channel field "${path}" cannot resolve environment references.`,
    );
  }
  const exclusiveMinimum = (field as { exclusiveMinimum?: unknown })
    .exclusiveMinimum;
  if (exclusiveMinimum !== undefined) {
    if (field.kind !== 'number') {
      throw new Error(
        `Channel field "${path}" can only declare exclusiveMinimum on number fields.`,
      );
    }
    if (
      typeof exclusiveMinimum !== 'number' ||
      !Number.isFinite(exclusiveMinimum)
    ) {
      throw new Error(
        `Channel field "${path}" must declare a finite exclusiveMinimum.`,
      );
    }
  }
  const minimum = (field as { minimum?: unknown }).minimum;
  if (minimum !== undefined) {
    if (field.kind !== 'number') {
      throw new Error(
        `Channel field "${path}" can only declare minimum on number fields.`,
      );
    }
    if (typeof minimum !== 'number' || !Number.isFinite(minimum)) {
      throw new Error(`Channel field "${path}" must declare a finite minimum.`);
    }
  }
  const maximum = (field as { maximum?: unknown }).maximum;
  if (maximum !== undefined) {
    if (field.kind !== 'number') {
      throw new Error(
        `Channel field "${path}" can only declare maximum on number fields.`,
      );
    }
    if (typeof maximum !== 'number' || !Number.isFinite(maximum)) {
      throw new Error(`Channel field "${path}" must declare a finite maximum.`);
    }
    if (
      (field.exclusiveMinimum !== undefined &&
        maximum <= field.exclusiveMinimum) ||
      (field.minimum !== undefined && maximum < field.minimum)
    ) {
      throw new Error(
        `Channel field "${path}" declares a maximum that leaves no valid value.`,
      );
    }
  }
  if (field.kind === 'enum') {
    if (!Array.isArray(field.options) || field.options.length === 0) {
      throw new Error(
        `Channel field "${path}" must declare at least one option.`,
      );
    }
    if (
      field.options.some(
        (option) =>
          typeof option?.value !== 'string' || option.value.length === 0,
      )
    ) {
      throw new Error(
        `Channel field "${path}" must declare non-empty string option values.`,
      );
    }
    if (
      new Set(field.options.map((option) => option.value)).size !==
      field.options.length
    ) {
      throw new Error(
        `Channel field "${path}" declares duplicate option values.`,
      );
    }
    if (
      field.default !== undefined &&
      !field.options.some((option) => option.value === field.default)
    ) {
      throw new Error(
        `Channel field "${path}" declares a default that is not one of its options.`,
      );
    }
  }
  if (field.kind !== 'object') return;
  if (required) {
    throw new Error(`Channel field "${path}" cannot be a required object.`);
  }
  if (!Array.isArray(field.properties)) {
    throw new Error(`Channel field "${path}" must declare a properties array.`);
  }
  if (field.properties.length === 0) {
    throw new Error(
      `Channel field "${path}" must declare at least one property.`,
    );
  }
  assertManagementFields(field.properties, path, true);
}

function assertManagementDescriptor(plugin: ChannelPlugin): void {
  if (
    plugin.outboundOnly !== undefined &&
    typeof plugin.outboundOnly !== 'boolean'
  ) {
    throw new Error('Channel outboundOnly must be a boolean.');
  }
  const target = plugin.defaultDeliveryTarget;
  if (
    target !== undefined &&
    (target === null ||
      typeof target !== 'object' ||
      Array.isArray(target) ||
      (target.type !== 'user' && target.type !== 'chat') ||
      typeof target.id !== 'string' ||
      target.id.trim().length === 0 ||
      /^[a-z][a-z0-9+.-]*:\/\//i.test(target.id.trim()) ||
      target.id.length > MAX_CHANNEL_DELIVERY_TARGET_ID_LENGTH ||
      (target.label !== undefined && typeof target.label !== 'string') ||
      Object.keys(target).some(
        (key) => key !== 'type' && key !== 'id' && key !== 'label',
      ))
  ) {
    throw new Error('Channel defaultDeliveryTarget is invalid.');
  }
  const management = plugin.management;
  if (management === undefined) return;
  const defaultSessionScope: unknown = plugin.defaultSessionScope ?? 'user';
  if (
    !SESSION_SCOPE_OPTIONS.some(
      (option) => option.value === defaultSessionScope,
    )
  ) {
    throw new Error('Channel defaultSessionScope is invalid.');
  }
  if (
    management.validateConfig !== undefined &&
    (typeof management.validateConfig !== 'function' ||
      management.validateConfig.constructor.name === 'AsyncFunction')
  ) {
    throw new Error(
      'Channel management metadata must declare validateConfig as a synchronous function.',
    );
  }
  if (
    management.qrLogin !== undefined &&
    (management.qrLogin === null ||
      typeof management.qrLogin !== 'object' ||
      typeof management.qrLogin.start !== 'function')
  ) {
    throw new Error(
      'Channel management metadata must declare qrLogin.start as a function.',
    );
  }
  if (!Array.isArray(management.fields)) {
    throw new Error('Channel management metadata must declare a fields array.');
  }
  assertManagementFields(management.fields);
  const sessionScopeField = management.fields.find(
    (field) => field.key === 'sessionScope',
  );
  if (sessionScopeField) {
    if (sessionScopeField.kind !== 'enum') {
      throw new Error('Channel field "sessionScope" must be an enum.');
    }
    if (
      !sessionScopeField.options?.some(
        (option: { value: string }) => option.value === defaultSessionScope,
      )
    ) {
      throw new Error(
        'Channel field "sessionScope" must include the channel defaultSessionScope.',
      );
    }
  }
}

function ensureBuiltins(): Promise<void> {
  if (!builtinsPromise) {
    builtinsPromise = (async () => {
      const labelled = [
        { name: 'telegram', promise: import('@qwen-code/channel-telegram') },
        { name: 'weixin', promise: import('@qwen-code/channel-weixin') },
        { name: 'dingtalk', promise: import('@qwen-code/channel-dingtalk') },
        {
          name: 'dingtalk-webhook',
          promise: import('@qwen-code/channel-dingtalk').then(
            ({ webhookPlugin }) => ({ plugin: webhookPlugin }),
          ),
        },
        { name: 'dws', promise: import('@qwen-code/channel-dws') },
        { name: 'email', promise: import('@qwen-code/channel-email') },
        { name: 'wecom', promise: import('@qwen-code/channel-wecom') },
        {
          name: 'wecom-callback',
          promise: import('@qwen-code/channel-wecom').then(
            ({ callbackPlugin }) => ({ plugin: callbackPlugin }),
          ),
        },
        {
          name: 'wecom-webhook',
          promise: import('@qwen-code/channel-wecom').then(
            ({ webhookPlugin }) => ({ plugin: webhookPlugin }),
          ),
        },
        { name: 'feishu', promise: import('@qwen-code/channel-feishu') },
        {
          name: 'feishu-webhook',
          promise: import('@qwen-code/channel-feishu').then(
            ({ webhookPlugin }) => ({ plugin: webhookPlugin }),
          ),
        },
        {
          name: 'generic-webhook',
          promise: import('@qwen-code/channel-generic-webhook'),
        },
        { name: 'qqbot', promise: import('@qwen-code/channel-qqbot') },
        { name: 'github', promise: import('@qwen-code/channel-github') },
        { name: 'gitlab', promise: import('@qwen-code/channel-gitlab') },
      ];

      const results = await Promise.allSettled(labelled.map((l) => l.promise));

      for (let i = 0; i < results.length; i++) {
        const result = results[i]!;
        if (result.status === 'fulfilled') {
          builtinChannelTypes.add(result.value.plugin.channelType);
          registerWithManagementValidation(
            result.value.plugin,
            labelled[i]!.name,
          );
        } else {
          process.stderr.write(
            `[channel-registry] Failed to load "${labelled[i]!.name}" channel: ${result.reason}\n`,
          );
        }
      }
    })();
  }
  return builtinsPromise;
}

export function registerPlugin(plugin: ChannelPlugin): void {
  if (registry.has(plugin.channelType)) {
    throw new Error(
      `Channel type "${plugin.channelType}" is already registered.`,
    );
  }
  registerWithManagementValidation(plugin, plugin.channelType);
}

function registerWithManagementValidation(
  plugin: ChannelPlugin,
  label: string,
): void {
  try {
    assertManagementDescriptor(plugin);
  } catch (error) {
    // Fail closed on the management surface only; the channel runtime keeps
    // working with management stripped. The copy over the original prototype
    // keeps prototype methods (e.g. class-instance plugins) alive, and
    // defineProperty shadows getter-only accessors that would reject an
    // assignment. The copy only carries own enumerable state, so ES #private
    // fields and non-enumerable own properties do not survive it.
    process.stderr.write(
      `[channel-registry] Invalid management metadata in "${label}" channel: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    const stripped = Object.assign(
      Object.create(
        Object.getPrototypeOf(plugin) ?? Object.prototype,
      ) as ChannelPlugin,
      plugin,
    );
    for (const key of ['management', 'outboundOnly', 'defaultDeliveryTarget']) {
      Object.defineProperty(stripped, key, {
        value: undefined,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    registry.set(plugin.channelType, stripped);
    return;
  }
  registry.set(plugin.channelType, plugin);
}

export async function getPlugin(
  channelType: string,
): Promise<ChannelPlugin | undefined> {
  await ensureBuiltins();
  return registry.get(channelType);
}

export async function isBuiltinChannelType(
  channelType: string,
): Promise<boolean> {
  await ensureBuiltins();
  return builtinChannelTypes.has(channelType);
}

export async function supportedTypes(): Promise<string[]> {
  await ensureBuiltins();
  return [...registry.keys()];
}

export async function supportedChannelCatalog(): Promise<
  ChannelTypeDescriptor[]
> {
  await ensureBuiltins();
  return [...registry.values()].map(
    ({
      channelType,
      displayName,
      management,
      defaultSessionScope,
      supportsOutputMode,
      outboundOnly,
      defaultDeliveryTarget,
    }) => ({
      type: channelType,
      displayName,
      manageable: management !== undefined,
      supportsQrLogin: management?.qrLogin !== undefined,
      ...(outboundOnly !== undefined ? { outboundOnly } : {}),
      ...(defaultDeliveryTarget !== undefined
        ? {
            defaultDeliveryTarget: {
              type: defaultDeliveryTarget.type,
              id: defaultDeliveryTarget.id,
              ...(defaultDeliveryTarget.label !== undefined
                ? { label: defaultDeliveryTarget.label }
                : {}),
            },
          }
        : {}),
      fields: management
        ? outboundOnly === true
          ? management.fields
          : managementFieldsWithSharedControls(
              management.fields,
              defaultSessionScope ?? 'user',
              supportsOutputMode === true,
            )
        : [],
    }),
  );
}
