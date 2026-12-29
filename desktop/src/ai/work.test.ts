import { createDeck, createSlide, type Deck } from '@slidr/model';
import { describe, expect, it } from 'vitest';
import type { AssistantEntry, ChatEntry, ToolPart } from '../agent/transcript';
import { approval } from './outlineDraft';
import { outlineRows, rowsAtWork, turnWork } from './work';

/*
 * What is read out of the agent's calls for the user (ADR-145): the slides of an approved outline
 * that are built, and what a turn changed. Nothing is marked that is not in the deck.
 */

const TITLES = ['פתיחה', 'המהפכה במספרים', 'ציר זמן'];

function deckOf(...slides: [id: string, name?: string][]): Deck {
  return {
    ...createDeck(),
    slides: slides.map(([id, name]) => ({ ...createSlide(), id, ...(name ? { name } : {}) })),
  };
}

let calls = 0;
const call = (name: string, slideId?: string, state: ToolPart['state'] = 'ok'): ToolPart => ({
  type: 'tool',
  id: `c${calls++}`,
  name,
  source: 'app',
  input: {},
  state,
  ...(slideId ? { target: { slideId } } : {}),
});

const turn = (
  id: string,
  parts: AssistantEntry['parts'],
  outcome?: AssistantEntry['outcome'],
): AssistantEntry => ({
  type: 'assistant',
  id,
  at: '',
  parts,
  ...(outcome ? { outcome } : {}),
});

const { message, action } = approval(
  TITLES.map((title) => ({ title })),
  false,
  'Hebrew',
);
const approved: ChatEntry[] = [
  turn('plan', [call('outline_propose')], 'completed'),
  { type: 'user', id: 'yes', at: '', text: message, action },
];
const states = (entries: ChatEntry[], deck: Deck) =>
  outlineRows(entries, 'plan', deck)?.map((row) => row.state);

describe('an approved outline as it is built', () => {
  it('is nothing before it is approved', () => {
    expect(outlineRows(approved.slice(0, 1), 'plan', deckOf(['a']))).toBeNull();
  });

  it('marks the slides that are there, the one at work, and leaves the rest', () => {
    const build = (...parts: ToolPart[]) => [...approved, turn('build', parts)];
    expect(states(build(), deckOf(['a']))).toEqual(['todo', 'todo', 'todo']);
    expect(states(build(call('deck_get_theme')), deckOf(['a']))).toEqual(['todo', 'todo', 'todo']);
    const first = call('slide_replace_from_html', 'a');
    expect(states(build(first), deckOf(['a']))).toEqual(['now', 'todo', 'todo']);
    // The next slide has no id until it is made: the first row with no slide is the one at work.
    const next = call('slide_create_from_html', undefined, 'running');
    expect(states(build(first, next), deckOf(['a']))).toEqual(['built', 'now', 'todo']);
    // Looking at a slide that is done does not take it back.
    expect(
      states(
        build(first, call('slide_create_from_html', 'b'), call('slide_render', 'a')),
        deckOf(['a'], ['b']),
      ),
    ).toEqual(['built', 'now', 'todo']);
  });

  it('ends with what was built, also when the turn was cut', () => {
    const parts = [call('slide_replace_from_html', 'a'), call('slide_create_from_html', 'b')];
    const deck = deckOf(['a'], ['b']);
    const cut = [...approved, turn('build', parts, 'interrupted')];
    expect(states(cut, deck)).toEqual(['built', 'built', 'todo']);
    // A failed call built nothing.
    expect(
      states([...approved, turn('build', [call('slide_update', 'a', 'failed')], 'failed')], deck),
    ).toEqual(['todo', 'todo', 'todo']);
    // The user's next message goes on with the same outline.
    const more: ChatEntry[] = [
      ...cut,
      { type: 'user', id: 'go', at: '', text: 'המשך' },
      turn('rest', [call('slide_create_from_html', 'c')], 'completed'),
    ];
    const whole = deckOf(['a'], ['b'], ['c']);
    expect(states(more, whole)).toEqual(['built', 'built', 'built']);
    // Undone, or deleted: it is not there.
    expect(states(more, deckOf(['a'], ['c']))).toEqual(['built', 'todo', 'built']);
  });

  it('knows a slide by its title when the slides are not built in order', () => {
    const parts = [
      call('slide_create_from_html', 'z'),
      call('slide_replace_from_html', 'a'),
      call('slide_create_from_html', 'b'),
    ];
    const deck = deckOf(['a'], ['b'], ['z', 'ציר זמן']);
    const rows = outlineRows([...approved, turn('build', parts, 'completed')], 'plan', deck);
    expect(rows?.map((row) => row.slideId)).toEqual(['a', 'b', 'z']);
  });

  it('is at work only in the turn that builds it', () => {
    const deck = deckOf(['a']);
    const parts = [call('slide_replace_from_html', 'a')];
    expect(rowsAtWork([...approved, turn('build', parts)], deck)).toHaveLength(3);
    expect(rowsAtWork([...approved, turn('build', parts, 'completed')], deck)).toBeNull();
    const later: ChatEntry[] = [
      ...approved,
      turn('build', parts, 'completed'),
      { type: 'user', id: 'more', at: '', text: 'שנה את הצבע' },
      turn('edit', [call('slide_update', 'a')]),
    ];
    expect(rowsAtWork(later, deck)).toBeNull();
    expect(states(later, deck)).toEqual(['built', 'todo', 'todo']);
  });
});

describe('what a turn did', () => {
  it('tells slides that were made from slides that were changed, each once', () => {
    const parts = [
      call('slide_replace_from_html', 'a'),
      call('slide_create_from_html', 'b'),
      call('element_update', 'b'),
      call('text_set', 'c'),
      call('text_set', 'c'),
      call('slide_render', 'd'),
      call('chart_set', 'e', 'failed'),
    ];
    const entry = turn('t', parts, 'completed');
    expect(turnWork(entry, false)).toEqual({ built: ['b'], changed: ['a', 'c'] });
    // An approved outline fills the empty slide of a new deck: that slide was built too.
    expect(turnWork(entry, true)).toEqual({ built: ['a', 'b'], changed: ['c'] });
  });
});
