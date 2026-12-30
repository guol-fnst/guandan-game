import assert from 'node:assert/strict';
import test from 'node:test';
import { GameRoom } from '../services/GameRoom';
import { createDeck } from './card';
import { generateLegalPlays, findBestPlay, orderHintPlays } from './ai';
import { identifyPattern } from './patterns';
import { canBeat } from './compare';
import { Card, GamePhase } from '../../../shared/types';

test('empty hints leave the turn and timer in place until the player explicitly passes', () => {
  const room = new GameRoom('hint-pass', 'p0');
  for (let i = 0; i < 4; i++) room.addPlayer(`p${i}`, `P${i}`, 2, null);
  const deck = createDeck();
  try {
    room.startGame();
    room.state!.currentPlayerIndex = 0;
    room.state!.lastPlay = identifyPattern([deck.find(c => c.rank === 16)!], 2)!;
    room.state!.lastPlayPlayerIndex = 3;
    room.hands.set('p0', [deck.find(c => c.rank === 3)!]);
    const previousTimer = room.turnTimer;
    assert.deepEqual(room.requestHint('p0'), { cards: [] });
    assert.deepEqual(room.requestHint('p0'), { cards: [] });
    assert.equal(room.state!.currentPlayerIndex, 0);
    assert.equal(room.state!.passCount, 0);
    assert.equal(room.turnTimer, previousTimer);
    assert.equal(room.handlePass('p0').success, true);
    assert.equal(room.state!.currentPlayerIndex, 1);
    assert.equal(room.state!.passCount, 1);
    assert.ok(room.turnTimer && room.turnTimer !== previousTimer);
    assert.equal(room.state!.actionDeadline, null);
    assert.equal(room.requestHint('p0'), null);
    assert.equal(room.state!.passCount, 1);
  } finally { room.clearPlayers(); }
});

test('hint preserves legal responses and rejects invalid requests', () => {
  const room = new GameRoom('hint-guards', 'p0');
  for (let i = 0; i < 4; i++) room.addPlayer(`p${i}`, `P${i}`, 2, null);
  const deck = createDeck();
  try {
    assert.equal(room.requestHint('p0'), null);
    room.startGame();
    room.state!.currentPlayerIndex = 0;
    const hand = [deck.find(c => c.rank === 4)!];
    room.hands.set('p0', hand);
    assert.deepEqual(room.requestHint('p0'), { cards: hand });
    room.state!.lastPlay = identifyPattern([deck.find(c => c.rank === 3)!], 2)!;
    room.state!.lastPlayPlayerIndex = 3;
    assert.deepEqual(room.requestHint('p0'), { cards: hand });
    assert.equal(room.requestHint('p1'), null);
    assert.equal(room.requestHint('spectator'), null);
    assert.equal(room.state!.currentPlayerIndex, 0);
    assert.equal(room.state!.passCount, 0);
    room.state!.phase = GamePhase.RoundEnd;
    assert.equal(room.requestHint('p0'), null);
  } finally { room.clearPlayers(); }
});

test('hint cycles every physical response including four tens and wraps', () => {
  const room = new GameRoom('hint-test', 'p0');
  for (let i = 0; i < 4; i++) room.addPlayer(`p${i}`, `P${i}`, 2, null);
  const deck = createDeck();
  const take = (rank: number, count: number) => deck.filter(c => c.rank === rank).slice(0, count);
  const hand = [...take(16, 1), ...take(2, 1), ...take(13, 1), ...take(12, 2),
    ...take(11, 1), ...take(10, 4), ...take(8, 3), ...take(7, 3),
    ...take(6, 2), ...take(5, 5), ...take(4, 2), ...take(3, 2)];
  try {
    room.startGame();
    room.state!.currentPlayerIndex = 0;
    room.hands.set('p0', hand);
    const last = identifyPattern([...take(11, 2), ...take(12, 2), ...take(13, 2)], 2)!;
    room.state!.lastPlay = last;
    const key = (cards: Card[]) => cards.map(c => c.id).sort((a, b) => a - b).join(',');
    const expected = new Set(generateLegalPlays(hand, 2).filter(p => canBeat(p, last, 2)).map(p => key(p.cards)));
    const seen = new Set<string>();
    let selection: Card[] = [];
    for (let i = 0; i < expected.size; i++) {
      selection = room.getHintCards('p0', selection.map(c => c.id));
      assert.ok(!seen.has(key(selection)));
      seen.add(key(selection));
    }
    assert.deepEqual(seen, expected);
    assert.ok(seen.has(key(take(10, 4))));
    assert.equal(key(room.getHintCards('p0', selection.map(c => c.id))), [...seen][0]);
  } finally { room.clearPlayers(); }
});

test('follow with a lower triple retaining the higher triple as potential recapture', () => {
  const deck = createDeck();
  const hand = [4, 14].flatMap(rank => deck.filter(c => c.rank === rank).slice(0, 3));
  const last = identifyPattern(deck.filter(c => c.rank === 3).slice(0, 3), 2)!;
  const result = findBestPlay(hand, last, false, 2)!;
  assert.equal(result.rank, 4);
  assert.equal(result.cards.length, 3);
});

test('leading hint does not break a bomb for the longest straight', () => {
  const room = new GameRoom('hint-lead', 'p0');
  for (let i = 0; i < 4; i++) room.addPlayer(`p${i}`, `P${i}`, 2, null);
  const deck = createDeck();
  const take = (rank: number, count: number) => deck.filter(c => c.rank === rank).slice(0, count);
  const hand = [...take(4, 1), ...take(5, 1), ...take(6, 1), ...take(7, 1), ...take(8, 1),
    ...take(9, 4), ...take(13, 1)];
  try {
    room.startGame();
    room.state!.currentPlayerIndex = 0;
    room.hands.set('p0', hand);
    const hint = room.getHintCards('p0', []);
    assert.ok(hint.length > 0);
    assert.ok(!hint.some(card => card.rank === 9),
      `first hint broke the four-nines bomb: ${hint.map(card => card.rank).join(',')}`);
  } finally { room.clearPlayers(); }
});

function hintRoom(hand: Card[], last: Card[]) {
  const room = new GameRoom('hint-order', 'p0');
  for (let i = 0; i < 4; i++) room.addPlayer('p' + i, 'P' + i, 2, null);
  room.startGame();
  room.state!.currentPlayerIndex = 0;
  room.state!.lastPlay = last.length ? identifyPattern(last, 2)! : null;
  room.state!.lastPlayPlayerIndex = last.length ? 3 : -1;
  room.hands.set('p0', hand);
  return room;
}

test('hint follows cheaply without splitting consecutive pairs or spending an expensive kicker', t => {
  const deck = createDeck();
  const take = (rank: number, count: number) => deck.filter(c => c.rank === rank).slice(0, count);
  const hand = [...take(4, 3), ...take(5, 2), ...take(6, 2), ...take(7, 2), ...take(9, 2), ...take(13, 2)];
  const room = hintRoom(hand, take(3, 2));
  t.after(() => room.clearPlayers());
  const first = room.getHintCards('p0');
  assert.deepEqual(first.map(c => c.rank), [9, 9]);
  assert.deepEqual(room.getHintCards('p0', first.map(c => c.id).reverse()).map(c => c.rank), [13, 13]);
});

test('hint shows different ranks before suit variants and keeps every physical choice', t => {
  const deck = createDeck();
  const take = (rank: number, count: number) => deck.filter(c => c.rank === rank).slice(0, count);
  const hand = [...take(4, 3), ...take(8, 3), ...take(12, 1)];
  const room = hintRoom(hand, take(3, 2));
  t.after(() => room.clearPlayers());
  const options: Card[][] = [];
  let ids: number[] = [];
  for (let i = 0; i < 6; i++) {
    const cards = room.getHintCards('p0', ids);
    options.push(cards);
    ids = cards.map(c => c.id);
  }
  assert.deepEqual(options.slice(0, 2).map(cards => cards[0].rank), [4, 8]);
  assert.equal(new Set(options.map(cards => cards.map(c => c.id).sort().join(','))).size, 6);
  assert.deepEqual(room.getHintCards('p0', ids), options[0]);
  assert.deepEqual(room.getHintCards('p0', [999]), options[0]);
});

test('ordinary response precedes wildcard and bomb, but going out takes priority', t => {
  const deck = createDeck();
  const take = (rank: number, count: number) => deck.filter(c => c.rank === rank).slice(0, count);
  const wild = take(2, 2)[1];
  const hand = [wild, ...take(4, 1), ...take(9, 2), ...take(11, 4)];
  const room = hintRoom(hand, take(3, 2));
  t.after(() => room.clearPlayers());
  assert.deepEqual(room.getHintCards('p0').map(c => c.rank), [9, 9]);
  room.hands.set('p0', take(11, 4));
  assert.equal(room.getHintCards('p0').length, 4);
  room.hands.set('p0', [wild, ...take(4, 1)]);
  assert.equal(room.getHintCards('p0').length, 2);
});

test('leading hint keeps an arranged straight intact even if it contains a level card', t => {
  const deck = createDeck();
  const cards = [2, 3, 4, 5, 6, 13, 16].map(rank => deck.find(c => c.rank === rank
    && (rank !== 4 || c.suit === 'C'))!);
  const room = hintRoom(cards, []);
  t.after(() => room.clearPlayers());
  const first = room.getHintCards('p0');
  assert.ok(first.length === 5 || (first.length === 1 && first[0].rank === 13));
});

test('the next opponent reporting one changes an ordinary low follow to a blocking single', () => {
  const deck = createDeck();
  const hand = [4, 9, 16].map(rank => deck.find(c => c.rank === rank)!);
  const options = generateLegalPlays(hand, 2);
  const context = {
    selfSeatIndex: 0, partnerSeatIndex: 2, lastPlayPlayerIndex: 3, roundNumber: 1,
    teamLevels: [2, 2] as [number, number], leadingTeam: 0 as const, recentActions: [],
    players: [{ seatIndex: 1, relation: 'opponent' as const, cardCount: 1, finishRank: null }],
  };
  assert.equal(orderHintPlays(options, hand, 2, false)[0].rank, 4);
  assert.equal(orderHintPlays(options, hand, 2, false, options, [], context)[0].rank, 16);
});

test('lead the intact five kings before the last jack and keep the entire hint cycle', t => {
  const deck = createDeck();
  const hand = [...deck.filter(c => c.rank === 13).slice(0, 5), deck[9]];
  const room = hintRoom(hand, []);
  t.after(() => room.clearPlayers());
  room.state!.currentLevel = 14;
  const first = room.requestHint('p0')!.cards;
  assert.equal(first.length, 5);
  assert.ok(first.every(c => c.rank === 13));
  const next = room.requestHint('p0', first.map(c => c.id))!.cards;
  assert.notDeepEqual(next, first);
  assert.equal(room.requestHint('p3'), null);
  assert.equal(room.playCards('p0', first).success, true);
  assert.deepEqual(room['replayHints'], [{ actionNumber: 1, seatIndex: 0, requests: 2,
    first: first.map(c => c.id), last: next.map(c => c.id) }]);
  const actual = room['publicActionHistory'][0];
  assert.equal(actual.pattern?.length, 5);
  assert.ok(!('hints' in actual));
});

test('a later two-card opponent also makes a loose single preferable to feeding a pair', () => {
  const hand = [10, 23, 7, 20, 6, 19, 4].map(i => createDeck()[i]);
  const options = generateLegalPlays(hand, 2);
  const ctx = {
    selfSeatIndex: 0, partnerSeatIndex: 2, lastPlayPlayerIndex: -1, roundNumber: 1,
    teamLevels: [2, 2] as [number, number], leadingTeam: 0 as const, recentActions: [],
    players: [7,19,5,2].map((cardCount, seatIndex) => ({ seatIndex, cardCount, finishRank: null,
      relation: (['self','opponent','partner','opponent'] as const)[seatIndex] })),
  };
  assert.equal(orderHintPlays(options, hand, 2, true, options, [], ctx)[0].rank, 6);
});
