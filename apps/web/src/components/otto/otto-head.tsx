import ottoAvatar from '@knoqra/brand/assets/mascot/otto-avatar.png';
import type { OttoMood } from '../../lib/otto';
import { useMediaQuery } from '../../lib/use-media-query';

export const OTTO_LABEL = 'Otto, the KNOQRA assistant';
const REDUCED_MOTION = '(prefers-reduced-motion: reduce)';

export interface OttoHeadProps {
  mood: OttoMood;
  /** Width and height in CSS pixels. */
  size: number;
  /** Hold Otto still whatever the motion setting. */
  still?: boolean;
}

/**
 * Otto as the site shows him: the official mascot art in a circle. The art is never redrawn; each
 * mood is light CSS motion on the image and a ring around it (`.kq-otto` in styles.css). Idle
 * breathes, thinking tilts while the ring pulses, listening pulses the ring, happy hops once and
 * keeps a soft glow. With reduced motion, or when `still` is set, he is the still image only.
 */
export function OttoHead({ mood, size, still = false }: OttoHeadProps) {
  const reduceMotion = useMediaQuery(REDUCED_MOTION);
  return (
    <span
      className="kq-otto relative block shrink-0 rounded-full"
      data-mood={mood}
      data-motion={still || reduceMotion ? 'off' : 'on'}
      style={{ width: size, height: size }}
    >
      <img
        src={ottoAvatar}
        alt={OTTO_LABEL}
        width={size}
        height={size}
        decoding="async"
        draggable={false}
        className="block size-full select-none rounded-full object-cover"
      />
    </span>
  );
}
