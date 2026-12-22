import { useSyncExternalStore, type Context } from 'react';
import {
  ServiceAvailabilityContext,
  useServiceAvailability,
  useServiceAvailabilityController,
  type DaemonUnavailableReason,
} from '../utils/service-availability.js';
import type {
  DaemonAvailability,
  DaemonAvailabilityState,
} from './availability.js';

const noopUnsubscribe = () => {};

export const DaemonAvailabilityContext =
  ServiceAvailabilityContext as unknown as Context<
    DaemonAvailability | undefined
  >;

export function useDaemonAvailabilityController():
  | DaemonAvailability
  | undefined {
  return useServiceAvailabilityController() as DaemonAvailability | undefined;
}

export function useDaemonAvailability(): DaemonAvailabilityState {
  return useServiceAvailability();
}

export function useDaemonAvailabilityReason():
  | DaemonUnavailableReason
  | undefined {
  const controller = useServiceAvailabilityController();
  return useSyncExternalStore(
    (listener) => controller?.subscribe(listener) ?? noopUnsubscribe,
    () => controller?.getReason?.(),
    () => undefined,
  );
}
