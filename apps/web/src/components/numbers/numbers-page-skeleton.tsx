import { Panel, Skeleton } from '@knoqra/ui';
import { deskSlot } from '../../extensions';
import { editionProvidesNumbers } from '../../lib/setup-steps';
import {
  CapabilityTilesSkeleton,
  NumberListSkeleton,
  SetupChecksSkeleton,
} from './numbers-skeletons';

/**
 * The whole Numbers page as a placeholder: header, checks, capability tiles and number rows. Where
 * the edition provides numbers, its panel's outline comes first and the checks have no credential
 * row, in the order the page draws them (routes/_app/numbers.tsx).
 */
export function NumbersPageSkeleton() {
  const providesNumbers = editionProvidesNumbers();
  const PanelSkeleton = providesNumbers ? deskSlot('NumbersPanelSkeleton') : null;
  return (
    <section className="flex flex-1 flex-col gap-4" aria-label="Loading numbers">
      <Panel className="flex flex-wrap items-center justify-between gap-3 p-5 sm:p-6">
        <Skeleton lines={1} widths={[20]} height={34} label="Loading numbers title" />
        <Skeleton height={34} width={130} label="Loading setup link" />
      </Panel>
      {PanelSkeleton ? <PanelSkeleton /> : null}
      <SetupChecksSkeleton rows={providesNumbers ? 5 : 6} />
      <CapabilityTilesSkeleton />
      <NumberListSkeleton />
    </section>
  );
}
