import assert from 'node:assert/strict';
import test from 'node:test';
import { Rank, Suit, createDeck } from './card';
import { pairBelief } from './pairBelief';
import { generateLegalPlays } from './ai';

const deck = createDeck();
const fives = deck.filter(c => c.rank === Rank.Five);
const wilds = deck.filter(c => c.rank === Rank.Two && c.suit === Suit.Heart);
const jokers = deck.filter(c => c.rank === Rank.SmallJoker);

test('pair odds count physical copies and respect ownership of both transferred cards', () => {
  const unseen = [fives[0], fives[1], jokers[0], fives[2]];
  const knowledge = { unseen, knownBySeat: [[], [], [], [fives[2]]], played: [] };
  const estimate = pairBelief(knowledge, 1, Rank.Two)!;
  assert.equal(estimate.probability, 4 / 6);
  assert.equal(estimate.beats(Rank.Four), 4 / 6);
  assert.equal(estimate.beats(Rank.Five), 0);
  assert.equal(pairBelief({ ...knowledge, knownBySeat: [[], [fives[0]], [], [fives[2]]] },
    1, Rank.Two)!.probability, 4 / 5);
});

test('publicly known pairs agree with legal wildcard, level and joker responses', () => {
  for (const held of [wilds, jokers, [wilds[0], fives[0]], [wilds[0], jokers[0]], [fives[1], jokers[1]]]) {
    const belief = pairBelief({ unseen: held, knownBySeat: [[], held, [], []], played: [] }, 1, Rank.Two)!;
    const legal = generateLegalPlays(held, Rank.Two).filter(p => p.length === 2);
    assert.equal(belief.probability, Number(legal.length > 0));
    assert.equal(belief.beats(Rank.Ace), Number(legal.some(p => p.rank === Rank.Two || p.rank === Rank.SmallJoker)));
    assert.equal(belief.beats(Rank.Two), Number(legal.some(p => p.rank === Rank.SmallJoker)));
  }
});
