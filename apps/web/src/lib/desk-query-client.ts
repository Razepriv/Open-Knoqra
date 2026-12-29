import { QueryClient } from '@tanstack/react-query';
import { forgetDrafts } from './drafts';
import { forgetRefusedSends } from './refused-sends';

/**
 * The Desk's query client. Every way out of an account, and every way into one, clears it so the
 * next person sees nothing of the last; what the last person had written and not sent goes with it.
 */
export class DeskQueryClient extends QueryClient {
  override clear(): void {
    super.clear();
    forgetDrafts();
    forgetRefusedSends();
  }
}
