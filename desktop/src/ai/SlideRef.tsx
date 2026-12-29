import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { shallow } from 'zustand/shallow';
import { useStoreWithEqualityFn } from 'zustand/traditional';
import { findSlide } from '@slidr/model';
import { ScaledSlide } from '@slidr/renderer';
import { slideMentions } from '../agent/slideMentions';
import { useAssetResolver, useDeck, useEditor } from '../shell';
import { navigateTo } from './runtime';

/*
 * The slides the agent names in its replies, as links with a small picture of the slide
 * (ADR-145): with the agent's tool calls out of the chat, its own words are the way to the
 * slides it worked on.
 */

/** As wide as the picture in the link is drawn. */
const PICTURE_WIDTH = 32;

/** The slide a number of the reply means: an id, or undefined for a number that is not a link. */
type SlideOf = (n: number) => string | undefined;
const SlideRefs = createContext<SlideOf | null>(null);

/** Makes the slides that the text inside names into links. Without it they are words. */
export function WithSlideRefs({
  slides,
  children,
}: {
  /** What the numbers meant when the reply was written; without it, what they mean now. */
  slides: Record<number, string> | undefined;
  children: ReactNode;
}) {
  const { bus } = useEditor();
  return (
    <SlideRefs value={(n) => (slides ? slides[n] : bus.deck.slides[n - 1]?.id)}>
      {children}
    </SlideRefs>
  );
}

/** Words of a reply, with a link for each slide they name. */
export function TextWithSlides({ text }: { text: string }) {
  const slideOf = useContext(SlideRefs);
  if (!slideOf) return text;
  const out: ReactNode[] = [];
  let at = 0;
  for (const { from, to, n } of slideMentions(text)) {
    const slideId = slideOf(n);
    if (!slideId) continue;
    out.push(text.slice(at, from));
    out.push(<SlideRef key={from} slideId={slideId} label={text.slice(from, to)} />);
    at = to;
  }
  if (at === 0) return text;
  out.push(text.slice(at));
  return out;
}

/** A link to a slide; only its words once the slide is no longer in the deck. */
export function SlideRef({ slideId, label }: { slideId: string; label: string }) {
  const editor = useEditor();
  const there = useDeck((s) => findSlide(s.deck, slideId) !== undefined);
  if (!there) return label;
  return (
    <button
      type="button"
      data-testid="slide-ref"
      data-slide={slideId}
      onClick={() => navigateTo(editor, { slideId })}
      className="inline-flex cursor-default items-center gap-1 rounded-inset bg-ui-accent-soft px-1 align-middle text-sm leading-5 text-ui-accent-fg transition-colors select-text hover:bg-ui-accent-soft-hover"
    >
      {label}
      <SlidePicture slideId={slideId} />
    </button>
  );
}

/**
 * The slide, small. A long chat names many slides, and each picture is a whole slide drawn: it is
 * drawn only while it is in view, and again only when its own slide or the deck's look changes.
 */
function SlidePicture({ slideId }: { slideId: string }) {
  const editor = useEditor();
  const resolveAsset = useAssetResolver();
  const frame = useRef<HTMLSpanElement>(null);
  const [seen, setSeen] = useState(false);
  const { slide, size } = useStoreWithEqualityFn(
    editor.deck,
    ({ deck }) => ({
      slide: findSlide(deck, slideId),
      size: deck.size,
      theme: deck.theme,
      layouts: deck.layouts,
    }),
    shallow,
  );
  useEffect(() => {
    const observer = new IntersectionObserver((entries) =>
      setSeen(entries.at(-1)?.isIntersecting ?? false),
    );
    if (frame.current) observer.observe(frame.current);
    return () => observer.disconnect();
  }, []);
  return (
    <span
      ref={frame}
      aria-hidden
      inert
      className="block shrink-0 overflow-hidden rounded-small bg-ui-field select-none"
      style={{ width: PICTURE_WIDTH, height: (PICTURE_WIDTH * size.h) / size.w }}
    >
      {seen && slide && (
        <ScaledSlide
          deck={editor.bus.deck}
          slide={slide}
          width={PICTURE_WIDTH}
          mode="thumbnail"
          resolveAsset={resolveAsset}
        />
      )}
    </span>
  );
}
