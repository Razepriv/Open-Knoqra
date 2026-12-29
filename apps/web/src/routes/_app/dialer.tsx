import { createFileRoute } from '@tanstack/react-router';
import { CallsPageSkeleton } from '../../components/calls/call-skeletons';
import { PowerDialer } from '../../components/dialer/power-dialer';

export const Route = createFileRoute('/_app/dialer')({
  staticData: { title: 'Power dialer' },
  pendingComponent: CallsPageSkeleton,
  component: PowerDialer,
});
