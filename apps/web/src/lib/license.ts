import { useQuery } from '@tanstack/react-query';
import { api, throwIfFailed } from './api';

/**
 * This instance's edition: `cloud` on KNOQRA's hosted service, `selfhost` anywhere else. Every
 * signed-in member may read it.
 */
export function useLicense(enabled = true) {
  return useQuery({
    queryKey: ['license'],
    enabled,
    // The edition never changes while the page is open.
    staleTime: Number.POSITIVE_INFINITY,
    queryFn: async ({ signal }) =>
      throwIfFailed(await api.GET('/api/v1/license', { signal }), 'Could not check the edition.'),
  });
}
