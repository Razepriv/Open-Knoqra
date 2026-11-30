import { Link } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { GET_NUMBER_ANCHOR, type SetupStep, stepOnNumbersPage } from '../../lib/setup-steps';

export interface SetupStepLinkProps {
  step: SetupStep;
  /** The link's words when it opens the wizard step. */
  children: ReactNode;
  /** The link's words when the step is the Numbers page's panel in this build. */
  numbersLabel?: ReactNode;
  className?: string;
}

/**
 * A link that fixes something through a setup step: the wizard on that step, or, when the edition
 * provides numbers and the step is connect or number, the Numbers page's panel for getting one.
 */
export function SetupStepLink({
  step,
  children,
  numbersLabel = 'Get a number',
  className,
}: SetupStepLinkProps) {
  if (stepOnNumbersPage(step)) {
    return (
      <Link to="/numbers" hash={GET_NUMBER_ANCHOR} className={className}>
        {numbersLabel}
      </Link>
    );
  }
  return (
    <Link to="/setup" search={{ step }} className={className}>
      {children}
    </Link>
  );
}
