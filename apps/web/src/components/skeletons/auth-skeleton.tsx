import { SkeletonAuth, SkeletonButton, type SkeletonFieldProps, SkeletonText } from '@knoqra/ui';
import type { ReactNode } from 'react';
import type { AuthSkeletonId } from '../../lib/skeleton-routes';

interface AuthShape {
  label: string;
  fields: ReadonlyArray<SkeletonFieldProps>;
  afterFields?: ReactNode;
  afterButton?: ReactNode;
  afterForm?: ReactNode;
  /** The title wraps to two lines in the narrow card ("Forgot your password?"). */
  titleWraps?: boolean;
}

/** The "Forgot password?" link under the sign-in fields (it sits 8px closer, as on the form). */
const forgotLink = <SkeletonText widths={['38%']} className="-mt-2" />;

/** A checkbox's 18px box, as CheckboxField draws it beside its label. */
const checkBox = (
  <span className="mt-[3px] size-[18px] shrink-0 rounded-[5px] border border-[color:var(--pillBorder)] bg-[color:var(--cell)]" />
);

/** The "Trust this device" checkbox: an 18px box beside one line of label. */
const trustCheckbox = (
  <span aria-hidden="true" className="flex items-start gap-3">
    {checkBox}
    <SkeletonText widths={['62%']} lineHeight={19.25} className="flex-1" />
  </span>
);

/**
 * Sign-up's two checkboxes: the terms (one line of label, two below 640px, 24px tall each there
 * for the links' tap targets) and product news (one line of label, two below 640px, then two lines
 * of hint), as CheckboxField draws them.
 */
const signUpCheckboxes = (
  <>
    <span aria-hidden="true" className="flex items-start gap-3">
      {checkBox}
      <span className="flex min-w-0 flex-1 flex-col">
        <SkeletonText widths={['86%']} lineHeight={19.25} className="max-sm:hidden" />
        <SkeletonText lines={2} widths={['86%', '30%']} lineHeight={24} className="sm:hidden" />
      </span>
    </span>
    <span aria-hidden="true" className="flex items-start gap-3">
      {checkBox}
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="flex flex-col">
          <SkeletonText widths={['80%']} lineHeight={19.25} />
          <SkeletonText widths={['28%']} lineHeight={19.25} className="sm:hidden" />
        </span>
        <SkeletonText lines={2} widths={['96%', '58%']} lineHeight={17.875} />
      </span>
    </span>
  </>
);

/** Sign-in's passkey option under the form: an "or" rule, then the passkey button. */
const passkeyOption = (
  <span aria-hidden="true" className="mt-5 flex flex-col gap-5">
    <span className="flex h-[19.5px] items-center gap-3">
      <span className="h-px flex-1 bg-[color:var(--panelBorder)]" />
      <SkeletonText widths={['14px']} lineHeight={19.5} className="w-[14px]" />
      <span className="h-px flex-1 bg-[color:var(--panelBorder)]" />
    </span>
    <SkeletonButton size="lg" width="100%" />
  </span>
);

const SHAPES: Record<AuthSkeletonId, AuthShape> = {
  'sign-in': {
    label: 'Loading sign in',
    fields: [{}, {}],
    afterFields: forgotLink,
    afterForm: passkeyOption,
  },
  'sign-up': {
    label: 'Loading sign up',
    fields: [{}, {}, { hint: true }],
    afterFields: signUpCheckboxes,
  },
  'forgot-password': { label: 'Loading password reset', fields: [{}], titleWraps: true },
  'reset-password': {
    label: 'Loading password reset',
    fields: [{ hint: true }, {}],
    titleWraps: true,
  },
  'two-factor': {
    label: 'Loading two-factor check',
    fields: [{ hint: true }],
    afterFields: trustCheckbox,
    titleWraps: true,
    // "Use a backup code instead" under the Verify button.
    afterButton: <SkeletonText widths={['52%']} />,
  },
  // No fields: two lines of text above the Confirm button.
  'confirm-email': {
    label: 'Loading email confirmation',
    fields: [],
    afterFields: <SkeletonText lines={2} widths={['100%', '64%']} />,
    titleWraps: true,
  },
};

/** The outline of one auth page: AuthLayout's two panels with that form's fields. */
export function AuthSkeleton({
  route,
  compactHero = false,
}: {
  route: AuthSkeletonId;
  /** As AuthLayout's `compactHero`, for a page that draws its hero that way. */
  compactHero?: boolean;
}) {
  const shape = SHAPES[route];
  return (
    <SkeletonAuth
      data-skeleton={route}
      label={shape.label}
      fields={shape.fields}
      afterFields={shape.afterFields}
      afterButton={shape.afterButton}
      afterForm={shape.afterForm}
      titleWraps={shape.titleWraps}
      compactHero={compactHero}
    />
  );
}
