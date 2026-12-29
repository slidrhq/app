/**
 * The slides a reply names by their number ("slide 3", "בשקף 3", "第 3 张幻灯片"): the chat draws
 * each as a link to the slide (ADR-145). The agent answers in the user's language, whatever the
 * app's is, so the words of every language of the app are read at once.
 *
 * Only a number that follows, or in some languages precedes, the word itself is one: a range
 * ("slides 1 to 6") and a bare number stay text.
 */

/** Not the start of a longer number, a decimal, a percentage or a word such as "3D". */
const END = String.raw`(?![\p{N}%A-Za-z]|[.,:]\p{N})`;
const N = String.raw`(\d{1,3})`;

const MENTION = new RegExp(
  [
    // Hebrew: with the letters joined to the word ("בשקף"), which a line break must not part from it.
    String.raw`(?<!\p{L})[ובהלמכש]{0,3}שקף\s?${N}${END}`,
    String.raw`(?<!\p{L})\p{L}{0,3}شريحة\s?${N}${END}`,
    String.raw`(?<!\p{L})(?:slide|folie|diapositiva|diapositive|diapo|salindia|slayt|trang chiếu|слайд(?:а|е|у|ом)?|स्लाइड)\s?${N}${END}`,
    String.raw`(?:スライド|슬라이드|幻灯片)\s?${N}${END}`,
    String.raw`第\s?${N}\s?[张页]幻灯片`,
    String.raw`(?<!\p{N})${N}번(?:째)?\s?슬라이드`,
    String.raw`(?<![\p{N}.,])${N}\.\s?slayt`,
    String.raw`(?<!\p{N})${N}枚目の?スライド`,
  ].join('|'),
  'giu',
);

export interface Mention {
  /** Where the mention starts and ends in the text. */
  from: number;
  to: number;
  /** The number of the slide, from 1. */
  n: number;
}

export function slideMentions(text: string): Mention[] {
  return [...text.matchAll(MENTION)].map((match) => ({
    from: match.index,
    to: match.index + match[0].length,
    n: Number(match.slice(1).find((digits) => digits !== undefined)),
  }));
}

/**
 * Which slide each number of a reply meant, by its id, read while the numbers are still right: a
 * slide that is moved later is still the one the reply was about. A number with no slide is left
 * out. Undefined for a reply that names none.
 */
export function mentionedSlides(
  text: string,
  slides: readonly { id: string }[],
): Record<number, string> | undefined {
  const mentions = slideMentions(text);
  if (mentions.length === 0) return undefined;
  return Object.fromEntries(
    mentions.flatMap(({ n }) => {
      const slide = slides[n - 1];
      return slide ? [[n, slide.id]] : [];
    }),
  );
}
