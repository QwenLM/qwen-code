/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useId, useRef } from 'react';
import { REASONING_EFFORT_TIERS } from '@qwen-code/qwen-code-core/utils/reasoning-effort-tiers.js';
import type {
  DaemonInboxAgentSettings,
  DaemonInboxAgentState,
} from '@qwen-code/sdk/daemon';
import { InboxModelPicker } from './InboxModelPicker';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Checkbox } from '../ui/checkbox';
import { Input } from '../ui/input';
import { inboxModelPoolMessages } from './inbox-model-pool-messages';

type Pools = NonNullable<DaemonInboxAgentSettings['modelPools']>;
type Pool = Pools[number];
type Props = {
  pools: Pools;
  sessionModels: string[];
  models?: DaemonInboxAgentState['models'];
  busy?: boolean;
  errors: Map<string, string>;
  onChange: (pools: Pools) => void;
};

const grid =
  'grid min-w-0 grid-cols-[repeat(auto-fit,minmax(min(100%,10rem),1fr))] gap-2';
const row = 'flex min-w-0 flex-wrap items-center gap-2';
const action = {
  type: 'button',
  variant: 'outline',
  size: 'sm',
  className: 'h-auto min-h-11 min-w-0 max-w-full whitespace-normal',
} as const;

export function InboxModelPools({
  pools,
  sessionModels,
  models,
  busy,
  errors,
  onChange,
}: Props) {
  const { t, language } = useI18n();
  const label = (key: string) => t(`eventInbox.schedulerSettings.${key}`);
  const { copy, confirm } = inboxModelPoolMessages[language];
  const maintenance = pools.filter((pool) => pool.purpose === 'maintenance');
  const maintenanceConflict = pools.some(
    (pool, i) =>
      pool.purpose === 'maintenance' && errors.has(`pool:${i}:routing`),
  );
  let defaultHint: string | undefined;
  if (!maintenanceConflict) {
    if (maintenance.some((pool) => pool.costTier === 'flash')) {
      defaultHint = 'flashDefault';
    } else if (maintenance.length === 1 && maintenance[0].costTier === 'high') {
      defaultHint = 'highDefault';
    }
  }
  const prefix = useId();
  const root = useRef<HTMLElement>(null);
  const focus = useRef<string | null>(null);
  const keys = useRef(new WeakMap<object, number>());
  const sequence = useRef(0);
  function key(item: object) {
    let id = keys.current.get(item);
    if (id === undefined) {
      id = ++sequence.current;
      keys.current.set(item, id);
    }
    return id;
  }
  useEffect(() => {
    const wanted = focus.current;
    if (!wanted) return;
    const target = root.current?.querySelector<HTMLElement>(
      `[data-focus="${wanted}"]`,
    );
    if (!target) {
      focus.current = null;
      return;
    }
    const card = target.closest('details');
    if (card && target.tagName !== 'SUMMARY' && !card.open) card.open = true;
    if (target.matches(':disabled')) return;
    target.focus();
    if (document.activeElement === target) {
      focus.current = null;
      return;
    }
    const frame = requestAnimationFrame(() => {
      if (target.isConnected && !target.matches(':disabled')) {
        target.focus();
      }
      if (document.activeElement === target || !target.matches(':disabled')) {
        focus.current = null;
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [busy, pools]);

  function append(source?: Pool) {
    const ids = new Set(pools.map((pool) => pool.id));
    let n = 1;
    while (ids.has(`pool-${n}`)) n++;
    const id = `pool-${n}`;
    const pool: Pool = source
      ? {
          ...source,
          id,
          members: source.members.map((member) => ({ ...member })),
        }
      : {
          id,
          name: '',
          purpose: 'maintenance',
          costTier: 'flash',
          members: [{ modelServiceId: '', enabled: true }],
        };
    focus.current = `id-${pools.length}`;
    onChange([...pools, pool]);
  }
  function invalid(field: string) {
    return errors.has(field)
      ? ({
          'aria-invalid': true,
          'aria-describedby': `${prefix}-${field}`,
        } as const)
      : {};
  }
  function error(field: string) {
    const message = errors.get(field);
    return (
      message && (
        <span className="text-destructive" id={`${prefix}-${field}`}>
          {label(message)}
        </span>
      )
    );
  }
  function select<T extends string>(
    name: string,
    value: T,
    choices: readonly T[],
    set: (value: T) => void,
    display: (v: T) => string,
    field = name,
  ) {
    return (
      <label className="grid min-w-0 flex-[1_1_12rem] content-start gap-1">
        {label(name)}
        <select
          className="h-11 w-full min-w-0 rounded-md border bg-background px-1"
          aria-label={label(name)}
          {...invalid(field)}
          data-focus={field}
          value={value}
          onChange={(event) => set(event.target.value as T)}
        >
          {!choices.includes(value) && (
            <option value={value} disabled>
              {value} — {label('unavailable')}
            </option>
          )}
          {choices.map((choice) => (
            <option key={choice} value={choice}>
              {display(choice)}
            </option>
          ))}
        </select>
        {error(field)}
      </label>
    );
  }
  return (
    <section ref={root} className="grid min-w-0 gap-2 [overflow-wrap:anywhere]">
      <h3 className="font-medium" tabIndex={-1} data-focus="title">
        {label('pools')} ({pools.length}) · {label('poolStatus')}
      </h3>
      <p className="text-muted-foreground">{label('poolHint')}</p>
      {maintenance.length > 0 && (
        <p aria-live="polite">
          {label('maintenancePreference')} {defaultHint && label(defaultHint)}{' '}
          {label('samePoolOnly')}
        </p>
      )}
      {pools.map((pool, i) => {
        const { members, purpose } = pool;
        const first = members.findIndex((member) => member.enabled);
        const backup =
          pool.allowFallback === false ? 'fallbackDisabled' : 'backupCandidate';
        const field = `pool:${i}`;
        const issue = Array.from(errors).find(([name]) =>
          name.startsWith(`${field}:`),
        )?.[1];
        const purposeLabel = (v: string) =>
          v === 'maintenance' || v === 'development' ? label(v) : v;
        function change(patch: Partial<Pool>) {
          const next = { ...pool, ...patch };
          keys.current.set(next, key(pool));
          onChange(pools.map((item, k) => (k === i ? next : item)));
        }
        return (
          <details key={key(pool)} className="min-w-0 rounded-md border p-2">
            <summary
              className="min-h-8 cursor-pointer py-1"
              data-focus={`summary-${i}`}
            >
              <strong>{pool.name || `${label('pool')} ${i + 1}`}</strong> ·{' '}
              <bdi>{pool.id}</bdi>
              <span className="block text-muted-foreground">
                {purposeLabel(purpose)} · {pool.costTier} · {label('enabled')}{' '}
                {members.filter((m) => m.enabled).length}/{members.length}
              </span>
              {issue && (
                <span className="block text-destructive">{label(issue)}</span>
              )}
            </summary>
            <fieldset className="mt-2 grid min-w-0 gap-2">
              <legend className="sr-only">
                {label('pool')} {i + 1}
              </legend>
              {errors.has(`${field}:routing`) && (
                <div tabIndex={-1} {...invalid(`${field}:routing`)}>
                  {error(`${field}:routing`)}
                </div>
              )}
              <div className={grid}>
                {(['id', 'name'] as const).map((prop) => {
                  const name = prop === 'id' ? 'poolId' : 'poolName';
                  const path = `${field}:${name}`;
                  return (
                    <label key={prop} className="grid min-w-0 gap-1">
                      {label(name)}
                      <Input
                        aria-label={label(name)}
                        className="h-11"
                        {...invalid(path)}
                        data-focus={`${prop}-${i}`}
                        value={pool[prop]}
                        onChange={(event) =>
                          change({ [prop]: event.target.value })
                        }
                      />
                      {error(path)}
                    </label>
                  );
                })}
                {select(
                  'purpose',
                  purpose,
                  Array.from(new Set(['maintenance', 'development', purpose])),
                  (purpose) => change({ purpose }),
                  purposeLabel,
                  `${field}:purpose`,
                )}
                {select(
                  'costTier',
                  pool.costTier,
                  ['flash', 'high'] as const,
                  (costTier) => change({ costTier }),
                  (v) => v,
                  `${field}:costTier`,
                )}
              </div>
              {errors.has(`${field}:enabled`) && (
                <div tabIndex={-1} {...invalid(`${field}:enabled`)}>
                  {error(`${field}:enabled`)}
                </div>
              )}
              <p className="text-muted-foreground">{label('draftOrder')}</p>
              {members.map((member, j) => {
                const path = `${field}:member:${j}`;
                function update(next: typeof member) {
                  keys.current.set(next, key(member));
                  change({
                    members: members.map((item, k) => (k === j ? next : item)),
                  });
                }
                function move(to: number) {
                  const next = [...members];
                  next.splice(j, 1);
                  next.splice(to, 0, member);
                  const down = to === 0 || (to > j && to < next.length - 1);
                  focus.current = `${field}:member:${to}:${down ? 'down' : 'up'}`;
                  change({ members: next });
                }
                return (
                  <fieldset
                    key={key(member)}
                    aria-describedby={`${prefix}-${path}-order`}
                    className="grid min-w-0 gap-2 border-t pt-1"
                  >
                    <legend>
                      {label('member')} {j + 1}
                    </legend>
                    <span
                      id={`${prefix}-${path}-order`}
                      className="text-muted-foreground"
                    >
                      {label(
                        !member.enabled
                          ? 'memberDisabled'
                          : j === first
                            ? 'firstCandidate'
                            : backup,
                      )}
                    </span>
                    <div className="flex min-w-0 flex-wrap items-start gap-2">
                      <div className="min-w-0 flex-[2_1_16rem]">
                        <InboxModelPicker
                          label={label('memberModel')}
                          value={member.modelServiceId}
                          ids={sessionModels}
                          models={models}
                          emptyLabel={label('choose')}
                          disabled={busy}
                          data-focus={path}
                          {...invalid(path)}
                          onChange={(modelServiceId) =>
                            update({ ...member, modelServiceId })
                          }
                        />
                        {error(path)}
                      </div>
                      {select(
                        'effort',
                        member.reasoningEffort ?? '',
                        ['', ...REASONING_EFFORT_TIERS] as const,
                        (reasoningEffort) => {
                          const next = { ...member };
                          if (reasoningEffort)
                            next.reasoningEffort = reasoningEffort;
                          else delete next.reasoningEffort;
                          update(next);
                        },
                        (v) => v || label('defaultEffort'),
                        `${path}:effort`,
                      )}
                    </div>
                    <div className="grid min-w-0 grid-cols-[repeat(auto-fit,minmax(min(100%,8rem),1fr))] gap-2">
                      <label className="flex min-h-11 min-w-0 items-center gap-2">
                        <Checkbox
                          checked={member.enabled}
                          onCheckedChange={(v) =>
                            update({ ...member, enabled: v === true })
                          }
                        />
                        {label('enabled')}
                      </label>
                      <Button
                        {...action}
                        data-focus={`${path}:up`}
                        disabled={j === 0}
                        onClick={() => move(j - 1)}
                      >
                        {label('up')}
                      </Button>
                      <Button
                        {...action}
                        data-focus={`${path}:down`}
                        disabled={j === members.length - 1}
                        onClick={() => move(j + 1)}
                      >
                        {label('down')}
                      </Button>
                      <Button
                        {...action}
                        onClick={() => {
                          const next = members.filter((_, k) => k !== j);
                          const neighbor = Math.min(j, next.length - 1);
                          focus.current =
                            next.length > 1
                              ? `${field}:member:${neighbor}:${neighbor ? 'up' : 'down'}`
                              : sessionModels.length
                                ? `add-${i}`
                                : `id-${i}`;
                          change({ members: next });
                        }}
                      >
                        {label('remove')}
                      </Button>
                    </div>
                  </fieldset>
                );
              })}
              <div className={row}>
                <Button
                  {...action}
                  data-focus={`add-${i}`}
                  disabled={!sessionModels.length}
                  onClick={() => {
                    focus.current = `${field}:member:${members.length}`;
                    change({
                      members: [
                        ...members,
                        { modelServiceId: '', enabled: true },
                      ],
                    });
                  }}
                >
                  {label('addMember')}
                </Button>
                <Button
                  {...action}
                  disabled={!sessionModels.length}
                  onClick={() => append(pool)}
                >
                  {copy}
                </Button>
                <Button
                  {...action}
                  onClick={() => {
                    if (
                      !window.confirm(`${confirm}\n${pool.name} · ${pool.id}`)
                    )
                      return;
                    const next = pools.filter((_, k) => k !== i);
                    focus.current = next.length
                      ? `summary-${Math.min(i, next.length - 1)}`
                      : sessionModels.length
                        ? 'addPool'
                        : 'title';
                    onChange(next);
                  }}
                >
                  {label('removePool')}
                </Button>
              </div>
            </fieldset>
          </details>
        );
      })}
      <Button
        {...action}
        className={`${action.className} justify-self-start`}
        data-focus="addPool"
        disabled={!sessionModels.length}
        onClick={() => append()}
      >
        {label('addPool')}
      </Button>
      {!sessionModels.length && <p>{label('noModels')}</p>}
    </section>
  );
}
