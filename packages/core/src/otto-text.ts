/**
 * Otto's text for a phone or desk screen. A model can still write Markdown, a title with asterisks
 * and its source refs in square brackets, however the prompt asks it not to. The API cleans every
 * answer it returns (stored rows included) and the Desk cleans the stream as it grows, so the same
 * text reads the same everywhere. Citations come from the refs, so they are read before cleaning.
 */

/** One source ref as the API writes it: a short prefix, an underscore and the id (`te_9f3a…`). */
const REF = '[a-z]{1,6}_[A-Za-z0-9]+';
/** An ellipsis a model writes to shorten a list of refs: `…` or `...`. */
const ELLIPSIS = '(?:…|\\.\\.\\.)(?!\\.)';
/** `[ref]`, `[ref, ref]`, `[ref; ref]` or `[ref, ref, ...]`. */
const REF_GROUP = `\\[[ \\t]*${REF}(?:[ \\t]*[,;][ \\t]*(?:${REF}|${ELLIPSIS}))*[ \\t]*\\]`;
/**
 * Between two items: spaces, then an optional `,` or `;` and an optional `and`, each with the spaces
 * after it (`[a] [b]`, `[a], [b]`, `[a] and [b]`, `[a], and [b]`). Each stretch of spaces can be
 * matched one way only, so a long run that fails does not backtrack.
 */
const BETWEEN = '[ \\t]*(?:[,;][ \\t]*)?(?:and[ \\t]*)?';
/** A shortened list goes on after an ellipsis: `[a], [b], …, [c]` or `[a], [b], ...`. */
const MORE = `[ \\t]*[,;][ \\t]*${ELLIPSIS}`;
/** Inside round brackets everything is refs, so an ellipsis after one group goes too. */
const GROUPS = `${REF_GROUP}(?:(?:${MORE})?${BETWEEN}${REF_GROUP})*(?:${MORE})?`;
/** One item of a run: a group, or round brackets that hold only groups (`([a], [b])`). */
const ITEM = `(?:\\([ \\t]*${GROUPS}[ \\t]*\\)|${REF_GROUP})`;
/**
 * Items in a sentence. An ellipsis goes with them only between two items or after two or more, so
 * the model's own list keeps its ellipsis (`#101 [a], #102 [b], …, #113` keeps `, …`).
 */
const ITEMS = `${ITEM}(?:(?:(?:${MORE})?${BETWEEN}${ITEM})+(?:${MORE})?)?`;
/** On a line of its own, any ellipsis belongs to the refs. */
const LINE_ITEMS = `${ITEM}(?:${BETWEEN}${ITEM}|${MORE})*`;
/**
 * A run of items, with the spaces before it and, captured, the spaces after it. It starts only where
 * a stretch of spaces starts, so a long one is not scanned again from each of its spaces.
 */
const REF_RUN = new RegExp(`(?<![ \\t])[ \\t]*${ITEMS}([ \\t]*)`, 'g');
/** A line that holds only refs, with the line break before it, so no blank line is left. */
const REF_LINE = new RegExp(`\\n[ \\t]*${LINE_ITEMS}[ \\t]*(?=\\n|$)`, 'g');
/**
 * After a removed run, these need no space before them: ASCII punctuation, the danda, the Arabic and
 * Urdu marks, and the CJK and fullwidth marks.
 */
const CLOSES = /[,.;:!?)\]।॥،؛؟۔、。」』！），．：；？]/;
/**
 * A letter or digit in any script: Latin, accented Latin and the scripts above it, but not the
 * punctuation and symbol blocks (quotes, dashes, ellipsis, arrows).
 */
const WORD = /[A-Za-z0-9\u00c0-\u1fff\u2c00-\uffff]/;
/**
 * A ref that is still being written at the very end of a stream: `[te_9f`, `[te_9f, ct_`, `[`, or
 * a shortened group (`[te_9f, …`, `[te_9f, ..`).
 */
const PARTIAL_ITEM = '[a-z]{1,6}(?:_[A-Za-z0-9]*)?';
const PARTIAL_REF = new RegExp(
  `(?<![ \\t])[ \\t]*\\[[ \\t]*(?:${PARTIAL_ITEM}[ \\t]*)?(?:[,;][ \\t]*(?:(?:${PARTIAL_ITEM}|…|\\.{1,3})[ \\t]*)?)*$`,
);

/**
 * What a removed run leaves: nothing at the start or end of a line or before punctuation, and one
 * space between two words. A run that touches the next character leaves a space only between two
 * letters or digits (`called [a]and left` reads `called and left`, `"call me [a]".` reads
 * `"call me".`).
 */
function refRunGap(run: string, trail: string, offset: number, text: string): string {
  const before = text[offset - 1];
  const after = text[offset + run.length];
  if (before === undefined || before === '\n') return '';
  if (after === undefined || after === '\n' || CLOSES.test(after)) return '';
  if (trail === '' && !(WORD.test(before) && WORD.test(after))) return '';
  return ' ';
}

export interface CleanOttoTextOptions {
  /**
   * The text is still streaming: also hide a ref that is not finished yet (`[te_9f` with no `]`)
   * and a lone `*` at the end, so neither flashes on screen.
   */
  partial?: boolean;
}

/**
 * Plain text for Otto's answers: no source refs, no Markdown emphasis or heading marks, `- `
 * bullets, tidy spaces and blank lines. Bullets that start with `•` or `- ` stay as they are.
 */
export function cleanOttoText(text: string, options: CleanOttoTextOptions = {}): string {
  let out = text.replace(/\r\n?/g, '\n').replace(REF_LINE, '').replace(REF_RUN, refRunGap);
  if (options.partial) out = out.replace(PARTIAL_REF, '').replace(/(?<!\*)\*$/, '');
  out = out
    // Bold: **x** and __x__.
    .replace(/\*\*(?=\S)([^\n]*?\S)\*\*/g, '$1')
    .replace(/(?<![A-Za-z0-9_])__(?=\S)([^\n]*?\S)__(?![A-Za-z0-9_])/g, '$1')
    // An asterisk pair left without its partner.
    .replace(/\*\*/g, '')
    // Headings: `## Title` at the start of a line.
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, '')
    // `* item` is a bullet; Otto's bullets are `- `.
    .replace(/^([ \t]*)\*[ \t]+/gm, '$1- ')
    // Spaces before punctuation, doubled spaces inside a line, trailing spaces.
    .replace(/(?<![ \t])[ \t]+([,.;:!?])(?=\s|$)/g, '$1')
    .replace(/(?<=\S)[ \t]{2,}(?=\S)/g, ' ')
    .replace(/(?<![ \t])[ \t]+$/gm, '')
    // A bullet with nothing after it, and runs of blank lines.
    .replace(/^[ \t]*[-•][ \t]*$/gm, '')
    .replace(/\n{3,}/g, '\n\n');
  return out.trim();
}
