import type { TFunction } from 'i18next';
import { plainText, walkElements, type Deck, type Element, type Slide } from '@slidr/model';
import type { OutlineSlide } from '@slidr/prompts';
import type { ToolSource } from '../agent/agent';
import type { Activity } from '../agent/agentService';
import type { AssistantEntry, ChatEntry, ToolPart, ToolTarget } from '../agent/transcript';
import { approvedAfter } from './outlineDraft';

/*
 * The agent's work in the user's words (ADR-145). The chat never lists the agent's tool calls:
 * most users are not technical, and a call says how the agent works, not what they get. What is
 * read out of the calls is what the user can use: what is being done right now, which slides of
 * the approved outline are built, and what a turn that ended changed. No React here.
 */

/*
 * Every turn of a chat asks for the numbers of its slides after every change to the deck, and each
 * one walking the slides, and the elements of each, was a walk for every turn of a long chat. What
 * they ask is found once: where each slide is, for each deck, and which elements a slide holds, for
 * each slide, which a change to another slide leaves the object it was (ADR-007).
 */
const slidePlaces = new WeakMap<Deck, Map<string, number>>();
const slideElements = new WeakMap<Slide, Set<string>>();

function placeOf(deck: Deck, slideId: string): number {
  let places = slidePlaces.get(deck);
  if (!places) {
    places = new Map(deck.slides.map((slide, i) => [slide.id, i]));
    slidePlaces.set(deck, places);
  }
  return places.get(slideId) ?? -1;
}

/** The ids of the elements of a slide, the ones inside groups too. */
function elementsOf(slide: Slide): Set<string> {
  let ids = slideElements.get(slide);
  if (!ids) {
    const found = new Set<string>();
    const walk = (elements: readonly Element[]) => {
      for (const element of elements) {
        found.add(element.id);
        if (element.type === 'group') walk(element.children);
      }
    };
    walk(slide.elements);
    ids = found;
    slideElements.set(slide, ids);
  }
  return ids;
}

/** The number of the slide a call points at, from 1; 0 when it points at none that exists. */
export function targetSlideNumber(deck: Deck, target: ToolTarget | undefined): number {
  if (!target) return 0;
  if (target.slideId) return placeOf(deck, target.slideId) + 1;
  const ids = target.elementIds ?? [];
  if (ids.length === 0) return 0;
  return deck.slides.findIndex((slide) => ids.some((id) => elementsOf(slide).has(id))) + 1;
}

/* ---------------------------------------------------------------- what a call does */

/** What a call does, as far as the user is concerned; null for one that is only thinking. */
type Work =
  | 'create'
  | 'design'
  | 'update'
  | 'image'
  | 'look'
  | 'review'
  | 'deck'
  | 'template'
  | 'media'
  | 'web'
  | 'file'
  | 'options'
  | 'outline'
  | 'import';

function workOf({ name, source }: { name: string; source: ToolSource }): Work | null {
  if (source === 'harness') {
    // A harness's own tools are not known by name, only by what their names give away.
    if (/search|fetch|browse|url/i.test(name)) return 'web';
    return /read|grep|glob|file/i.test(name) ? 'file' : null;
  }
  if (name === 'attachment_read') return 'file';
  if (name === 'ui_present_options') return 'options';
  if (name === 'outline_propose') return 'outline';
  if (/^import_/.test(name)) return 'import';
  if (/^(deck_lint|deck_render)/.test(name)) return 'review';
  if (/^(slide_get|element_get|slide_render|slide_lint)$/.test(name)) return 'look';
  if (/^(stock|icon)_/.test(name)) return 'media';
  if (/^image_/.test(name)) return 'image';
  if (/^slide_(create|duplicate)/.test(name)) return 'create';
  if (name === 'slide_replace_from_html') return 'design';
  if (/^template_(create|save)$/.test(name)) return 'template';
  if (/^(slide_delete|slides_reorder|theme_update|template_apply|deck_apply_ops)$/.test(name)) {
    return 'deck';
  }
  if (/^(slide|elements?|text|table|chart|animation)_/.test(name)) return 'update';
  return null;
}

/** The work that leaves something on the slide it is about. */
const ON_SLIDE: ReadonlySet<Work | null> = new Set(['create', 'design', 'update', 'image']);

/** What the agent is doing right now, in the user's words (CHT-U03). */
export function activityLabel(
  t: TFunction<'ai'>,
  activity: Activity | null,
  slideNumber: number,
): string {
  if (!activity) return t('activity.thinking');
  if (activity.kind !== 'tool') return t(`activity.${activity.kind}`);
  const work = workOf(activity);
  if (!work) return t('activity.thinking');
  if (work === 'design' || work === 'update' || work === 'look' || work === 'image') {
    if (slideNumber > 0) return t(`work.${work}On`, { n: slideNumber });
    if (work === 'image') return t('work.image');
    return t(work === 'look' ? 'work.review' : 'work.deck');
  }
  return t(`work.${work}`);
}

/* ---------------------------------------------------------------- the outline being built */

/** A slide of an approved outline, and how far its building is. */
export interface OutlineRow extends OutlineSlide {
  state: 'built' | 'now' | 'todo';
  /** The slide it became; absent until it is in the deck. */
  slideId?: string;
}

const isTool = (part: AssistantEntry['parts'][number]): part is ToolPart => part.type === 'tool';

/** A title as it is compared: its letters and digits. */
const plain = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/** What a slide is called on itself: its name, and each of its texts. */
const slideWords = new WeakMap<Slide, Set<string>>();
function wordsOf(slide: Slide): Set<string> {
  let words = slideWords.get(slide);
  if (!words) {
    words = new Set([plain(slide.name ?? '')]);
    for (const element of walkElements(slide.elements)) {
      if (element.type === 'text') words.add(plain(plainText(element.content)));
    }
    slideWords.set(slide, words);
  }
  return words;
}

/**
 * The turns that build the outline proposed in `entryId`: the one that answers its approval, and
 * the ones after it for as long as the turn before was cut (stopped, or out of quota), since then
 * the user's next message goes on with the same deck.
 */
function buildTurns(entries: readonly ChatEntry[], entryId: string): AssistantEntry[] {
  const turns: AssistantEntry[] = [];
  const from = entries.findIndex((entry) => entry.id === entryId) + 2;
  for (const entry of entries.slice(from)) {
    if (entry.type !== 'assistant') continue;
    if (entry.parts.some((part) => isTool(part) && part.name === 'outline_propose')) break;
    turns.push(entry);
    if (entry.outcome === 'completed') break;
  }
  return turns;
}

/**
 * The outline proposed in `entryId` as it is being built, once it was approved; null before. A
 * row is built only when its slide is in the deck: nothing here is an estimate.
 *
 * The agent does not say which slide of the outline it is on, so the slides it wrote are matched
 * to the rows: by the title, where the slide carries it as it stands, and the rest in the order
 * they were first written, which is the order the agent is asked to build in.
 */
export function outlineRows(
  entries: readonly ChatEntry[],
  entryId: string,
  deck: Deck,
): OutlineRow[] | null {
  const outline = approvedAfter(entries, entryId);
  if (!outline) return null;
  const turns = buildTurns(entries, entryId);
  const writes = turns.flatMap((turn) =>
    turn.parts.filter(
      (part): part is ToolPart =>
        isTool(part) && part.state !== 'failed' && ON_SLIDE.has(workOf(part)),
    ),
  );
  const slideOf = (part: ToolPart): string | undefined => {
    const n = targetSlideNumber(deck, part.target);
    return n > 0 ? deck.slides[n - 1]!.id : part.target?.slideId;
  };
  const written = [...new Set(writes.flatMap((part) => slideOf(part) ?? []))];
  const inDeck = new Map(deck.slides.map((slide) => [slide.id, slide]));

  const ids: (string | undefined)[] = outline.map(() => undefined);
  const rest = written.filter((id) => {
    const slide = inDeck.get(id);
    const row = slide
      ? outline.findIndex(({ title }, at) => !ids[at] && wordsOf(slide).has(plain(title)))
      : -1;
    if (row >= 0) ids[row] = id;
    return row < 0;
  });
  for (const id of rest) {
    const row = ids.indexOf(undefined);
    if (row >= 0) ids[row] = id;
  }

  // The slide at work is the last one written, until the next begins; once every slide is there,
  // only while a call is still at it.
  let now = -1;
  const last = turns.at(-1);
  if (last && !last.outcome) {
    const write = writes.findLast((part) => last.parts.includes(part));
    const complete = ids.every((id) => id !== undefined && inDeck.has(id));
    if (write && (!complete || write.state === 'running')) {
      const id = slideOf(write);
      now = id ? ids.indexOf(id) : write.state === 'running' ? ids.indexOf(undefined) : -1;
    }
  }
  return outline.map((slide, at) => {
    const id = ids[at];
    const there = id !== undefined && inDeck.has(id);
    return {
      ...slide,
      state: at === now ? 'now' : there ? 'built' : 'todo',
      ...(there ? { slideId: id } : {}),
    };
  });
}

/** The outline the last turn of the chat is building, if it is building one. */
export function rowsAtWork(entries: readonly ChatEntry[], deck: Deck): OutlineRow[] | null {
  const last = entries.at(-1);
  if (last?.type !== 'assistant' || last.outcome) return null;
  const proposal = entries.findLast(
    (entry) =>
      entry.type === 'assistant' &&
      entry.parts.some((part) => isTool(part) && part.name === 'outline_propose'),
  );
  if (!proposal || !buildTurns(entries, proposal.id).includes(last)) return null;
  return outlineRows(entries, proposal.id, deck);
}

/* ---------------------------------------------------------------- what a turn did */

/** The slides a turn made and the ones it changed, by id, as far as its calls say. */
export function turnWork(
  entry: AssistantEntry,
  /** The turn answers an approved outline: the empty slide it filled is a slide it built. */
  building: boolean,
): { built: string[]; changed: string[] } {
  const built = new Set<string>();
  const changed = new Set<string>();
  for (const part of entry.parts) {
    if (!isTool(part) || part.state !== 'ok' || !part.target?.slideId) continue;
    const work = workOf(part);
    if (!ON_SLIDE.has(work)) continue;
    const id = part.target.slideId;
    if (work === 'create' || (building && work === 'design')) {
      built.add(id);
      changed.delete(id);
    } else if (!built.has(id)) changed.add(id);
  }
  return { built: [...built], changed: [...changed] };
}
