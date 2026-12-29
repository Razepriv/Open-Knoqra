import type { components } from '@knoqra/api-client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, throwIfFailed } from './api';

export type DialSession = components['schemas']['DialSession'];
export type DialSessionItem = components['schemas']['DialSessionItem'];
export type CallQueue = components['schemas']['CallQueue'];
export type QueueItem = components['schemas']['QueueItem'];

export const queueKey = ['queue'] as const;
export const dialSessionsKey = ['dial-sessions'] as const;

/** Who to call next, best first. Refreshed when the page is opened again. */
export function useCallQueue(limit = 25) {
  return useQuery({
    queryKey: [...queueKey, limit],
    queryFn: async () =>
      throwIfFailed(
        await api.GET('/api/v1/queue', { params: { query: { limit } } }),
        'Could not load who to call next.',
      ),
    staleTime: 30_000,
  });
}

export function useDialSessions() {
  return useQuery({
    queryKey: dialSessionsKey,
    queryFn: async () =>
      throwIfFailed(await api.GET('/api/v1/dial-sessions'), 'Could not load your call lists.'),
  });
}

function useRefresh() {
  const queryClient = useQueryClient();
  return () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: dialSessionsKey }),
      queryClient.invalidateQueries({ queryKey: queueKey }),
    ]);
}

/** A call list from the top of the queue (the Desk's own way to start one). */
export function useCreateDialSession() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: async (input: { name: string; limit: number }) =>
      throwIfFailed(
        await api.POST('/api/v1/dial-sessions', {
          body: { name: input.name, fromQueue: { limit: input.limit } },
        }),
        'Could not start this call list.',
      ),
    onSuccess: refresh,
  });
}

export function useStartDialSession() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: async (id: string) =>
      throwIfFailed(
        await api.POST('/api/v1/dial-sessions/{id}/start', { params: { path: { id } } }),
        'Could not start this call list.',
      ),
    onSuccess: refresh,
  });
}

/** The contact to call now: the one still open, else the next in the list. Null when none is left. */
export function useNextDialItem() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: async (id: string) =>
      throwIfFailed(
        await api.POST('/api/v1/dial-sessions/{id}/next', { params: { path: { id } } }),
        'Could not get the next contact.',
      ),
    onSuccess: refresh,
  });
}

export function useCompleteDialItem() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: async (input: {
      id: string;
      itemId: string;
      status: 'done' | 'skipped';
      callId?: string;
    }) =>
      throwIfFailed(
        await api.POST('/api/v1/dial-sessions/{id}/items/{itemId}/complete', {
          params: { path: { id: input.id, itemId: input.itemId } },
          body: { status: input.status, ...(input.callId ? { callId: input.callId } : {}) },
        }),
        'Could not save that.',
      ),
    onSuccess: refresh,
  });
}

export function useCancelDialSession() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: async (id: string) =>
      throwIfFailed(
        await api.POST('/api/v1/dial-sessions/{id}/cancel', { params: { path: { id } } }),
        'Could not cancel this call list.',
      ),
    onSuccess: refresh,
  });
}

/** A short line for a list: "3 of 12 called" (skipped ones count as handled). */
export function progressLine(session: Pick<DialSession, 'counts'>): string {
  const { total, done, skipped } = session.counts;
  const handled = done + skipped;
  return `${handled} of ${total} handled`;
}

/** Open lists can still be run; finished and cancelled ones are history. */
export function isOpenSession(session: Pick<DialSession, 'status'>): boolean {
  return session.status === 'ready' || session.status === 'running';
}
