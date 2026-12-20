import { Card, Suit, Rank, CardPattern, PatternType } from '../../../shared/types';
import { effectiveRank, isJoker } from './card';

export { CardPattern, PatternType, Suit, Rank };

export function rankRuns(length: 2 | 3 | 5): Rank[][] {
  const runs: Rank[][] = [[
    Rank.Ace,
    ...Array.from({ length: length - 1 }, (_, index) => (Rank.Two + index) as Rank),
  ]];
  for (let start = Rank.Two; start + length - 1 <= Rank.Ace; start++) {
    runs.push(Array.from({ length }, (_, index) => (start + index) as Rank));
  }
  return runs;
}

export function isSingle(cards: Card[]): boolean {
  return cards.length === 1;
}

/**
 * 连牌类允许 A 作 1（A2345），也允许 2 出现在连牌中（23456）。
 * 返回连牌的比较点数；A2345 的最高点按 5 计算，而不是按 A 计算。
 */
function consecutiveHighRank(ranks: Rank[]): Rank | null {
  if (ranks.length === 0 || new Set(ranks).size !== ranks.length) return null;
  const wanted = new Set(ranks);
  for (let start = 1; start <= Rank.Ace - ranks.length + 1; start++) {
    const run = Array.from({ length: ranks.length }, (_, index) => {
      const value = start + index;
      return value === 1 ? Rank.Ace : value as Rank;
    });
    if (run.every(rank => wanted.has(rank))) return run[run.length - 1];
  }
  return null;
}

export function isPair(cards: Card[]): boolean {
  return cards.length === 2 && cards[0].rank === cards[1].rank;
}

export function isTriple(cards: Card[]): boolean {
  return cards.length === 3
    && cards[0].rank === cards[1].rank
    && cards[1].rank === cards[2].rank;
}

export function isTriplePair(cards: Card[]): boolean {
  if (cards.length !== 5) return false;
  const ranks = cards.map(c => c.rank).sort((a, b) => a - b);
  const countMap = new Map<number, number>();
  for (const r of ranks) countMap.set(r, (countMap.get(r) || 0) + 1);
  let triple: number | null = null;
  let pair: number | null = null;
  for (const [rank, count] of countMap) {
    if (count === 3) {
      if (triple !== null) return false;
      triple = rank;
    } else if (count === 2) {
      if (pair !== null) return false;
      pair = rank;
    } else return false;
  }
  return triple !== null && pair !== null;
}

export function isStraight(cards: Card[]): boolean {
  // 掼蛋顺子固定为 5 张，不允许连出 6 张或更多。
  if (cards.length !== 5) return false;
  if (cards.some(isJoker)) return false;
  return consecutiveHighRank(cards.map(card => card.rank)) !== null;
}

export function isConsecutivePair(cards: Card[]): boolean {
  // 掼蛋的连对固定为三连对：三个连续对子，共 6 张。
  if (cards.length !== 6) return false;
  const pairCount = 3;

  if (cards.some(isJoker)) return false;

  const rankCount = new Map<number, number>();
  for (const c of cards) {
    rankCount.set(c.rank, (rankCount.get(c.rank) || 0) + 1);
  }

  const ranks: number[] = [];
  for (const [rank, count] of rankCount) {
    if (count !== 2) return false;
    ranks.push(rank);
  }

  if (ranks.length !== pairCount) return false;
  return consecutiveHighRank(ranks as Rank[]) !== null;
}

export function isPlane(cards: Card[]): boolean {
  if (cards.length !== 6) return false;
  const tripleCount = cards.length / 3;
  if (tripleCount < 2) return false;

  if (cards.some(isJoker)) return false;

  const rankCount = new Map<number, number>();
  for (const c of cards) {
    rankCount.set(c.rank, (rankCount.get(c.rank) || 0) + 1);
  }

  const triples: number[] = [];
  for (const [rank, count] of rankCount) {
    if (count !== 3) return false;
    triples.push(rank);
  }

  if (triples.length !== tripleCount) return false;
  return consecutiveHighRank(triples as Rank[]) !== null;
}


export function isBomb(cards: Card[]): boolean {
  if (cards.length < 4 || cards.length > 10) return false;
  const rank = cards[0].rank;
  return cards.every(c => c.rank === rank);
}

export function isKingBomb(cards: Card[]): boolean {
  if (cards.length !== 4) return false;
  const jokerCount = cards.filter(c => isJoker(c)).length;
  return jokerCount === 4;
}

export function isFlushStraight(cards: Card[]): boolean {
  if (cards.length !== 5) return false;
  if (cards.some(isJoker)) return false;
  const suit = cards[0].suit;
  if (!cards.every(c => c.suit === suit)) return false;
  return consecutiveHighRank(cards.map(card => card.rank)) !== null;
}

export function isWildCard(card: Card, currentLevel: number): boolean {
  return card.rank === (currentLevel as Rank) && card.suit === Suit.Heart;
}

/** 逢人配只能替代普通牌；不允许生成、补齐任何大小王。 */
export function validWildSubstitutions(cards: Card[], substitutions: Card[], level: number): boolean {
  const ids = new Set<number>();
  return substitutions.every(replacement => {
    if (ids.has(replacement.id)) return false;
    ids.add(replacement.id);
    return Number.isInteger(replacement.rank)
      && replacement.rank >= Rank.Two && replacement.rank <= Rank.Ace
      && cards.some(card => card.id === replacement.id && isWildCard(card, level));
  });
}

function trySameRankWithWilds(
  regulars: Card[],
  allCards: Card[],
  size: 2 | 3,
): CardPattern | null {
  if (allCards.length !== size || regulars.length === 0 || regulars.some(isJoker)) return null;
  const rank = regulars[0].rank;
  if (!regulars.every(card => card.rank === rank)) return null;
  return {
    type: size === 2 ? PatternType.Pair : PatternType.Triple,
    cards: allCards,
    rank,
    length: size,
  };
}

function tryStraightWithWilds(
  regulars: Card[],
  wildCount: number,
  totalLength: number,
  currentLevel: number
): CardPattern | null {
  if (totalLength !== 5) return null;

  const rankSet = new Set<number>();
  for (const c of regulars) {
    if (isJoker(c)) return null;
    rankSet.add(c.rank);
  }
  if (rankSet.size !== regulars.length) return null;

  const wheel = [Rank.Ace, Rank.Two, Rank.Three, Rank.Four, Rank.Five];
  if (Array.from(rankSet).every(rank => wheel.includes(rank as Rank))) {
    const missing = wheel.filter(rank => !rankSet.has(rank)).length;
    if (missing === wildCount && missing > 0) {
      const allCards = [...regulars, ...Array(wildCount).fill(null).map(() => ({
        id: -1, suit: Suit.Heart, rank: currentLevel as Rank,
      }))];
      return { type: PatternType.Straight, cards: allCards, rank: Rank.Five, length: totalLength };
    }
  }

  const ranks = Array.from(rankSet).sort((a, b) => a - b);
  const minRank = ranks[0];
  const maxRank = ranks[ranks.length - 1];

  for (let start = minRank; start <= maxRank + 1; start++) {
    const end = start + totalLength - 1;
    if (end > Rank.Ace) continue;

    let gaps = 0;
    let ok = true;
    for (let r = start; r <= end; r++) {
      if (!rankSet.has(r)) gaps++;
    }
    if (gaps === wildCount && gaps > 0) {
      const allCards = [...regulars, ...Array(wildCount).fill(null).map(() => ({
        id: -1, suit: Suit.Heart, rank: currentLevel as Rank,
      }))];
      return { type: PatternType.Straight, cards: allCards, rank: end as Rank, length: totalLength };
    }
  }
  return null;
}

function tryConsecutivePairWithWilds(
  regulars: Card[],
  wildCount: number,
  totalLength: number,
  currentLevel: number
): CardPattern | null {
  // 逢人配只能补成固定 6 张的三连对，不能扩展成四连对或更长。
  if (totalLength !== 6) return null;
  const pairCount = 3;

  for (const c of regulars) {
    if (isJoker(c)) return null;
  }

  const rankCount = new Map<number, number>();
  for (const c of regulars) rankCount.set(c.rank, (rankCount.get(c.rank) || 0) + 1);
  const ranks = Array.from(rankCount.keys()).sort((a, b) => a - b);

  if (ranks.length === 0) return null;

  const wheel = [Rank.Ace, Rank.Two, Rank.Three, Rank.Four, Rank.Five];
  if (pairCount <= 5 && ranks.every(rank => wheel.includes(rank as Rank))) {
    let needed = 0;
    let ok = true;
    for (const rank of wheel.slice(0, pairCount)) {
      const have = rankCount.get(rank) || 0;
      if (have > 2) { ok = false; break; }
      needed += 2 - have;
    }
    if (ok && needed === wildCount && needed > 0) {
      const allCards = [...regulars, ...Array(wildCount).fill(null).map(() => ({
        id: -1, suit: Suit.Heart, rank: currentLevel as Rank,
      }))];
      return { type: PatternType.ConsecutivePair, cards: allCards, rank: wheel[pairCount - 1], length: totalLength };
    }
  }

  for (let start = ranks[0]; start <= ranks[ranks.length - 1] + 1; start++) {
    const end = start + pairCount - 1;
    if (end > Rank.Ace) continue;

    let needed = 0;
    let ok = true;
    for (let r = start; r <= end; r++) {
      const have = rankCount.get(r) || 0;
      if (have > 2) { ok = false; break; }
      needed += Math.max(0, 2 - have);
    }
    if (ok && needed === wildCount && needed > 0) {
      const allCards = [...regulars, ...Array(wildCount).fill(null).map(() => ({
        id: -1, suit: Suit.Heart, rank: currentLevel as Rank,
      }))];
      return { type: PatternType.ConsecutivePair, cards: allCards, rank: end as Rank, length: totalLength };
    }
  }
  return null;
}

function tryFlushStraightWithWilds(
  regulars: Card[],
  wildCount: number,
  totalLength: number,
  currentLevel: number
): CardPattern | null {
  if (regulars.length === 0 || regulars.some(card => isJoker(card))) return null;
  if (!regulars.every(card => card.suit === regulars[0].suit)) return null;
  const straight = tryStraightWithWilds(regulars, wildCount, totalLength, currentLevel);
  return straight && straight.type === PatternType.Straight
    ? { ...straight, type: PatternType.FlushStraight }
    : null;
}

function tryTriplePairWithWilds(
  regulars: Card[],
  wildCount: number,
  currentLevel: number
): CardPattern | null {
  if (regulars.length + wildCount !== 5) return null;

  // Every natural card must belong to one of two distinct groups. Wildcards
  // may fill ordinary ranks only, never a missing joker.
  for (let triple = Rank.Two; triple <= Rank.Ace; triple++) {
    for (let pair = Rank.Two; pair <= Rank.BigJoker; pair++) {
      if (pair === triple || regulars.some(card => card.rank !== triple && card.rank !== pair)) continue;
      const triples = regulars.filter(card => card.rank === triple).length;
      const pairs = regulars.filter(card => card.rank === pair).length;
      if (triples > 3 || pairs > 2 || (pair > Rank.Ace && pairs !== 2)) continue;
      if (3 - triples + 2 - pairs !== wildCount) continue;
      return { type: PatternType.TriplePair, rank: triple, length: 5,
        cards: [...regulars, ...Array.from({ length: wildCount }, () => ({ id: -1, suit: Suit.Heart, rank: currentLevel as Rank }))] };
    }
  }
  return null;
}


function tryPlaneWithWilds(
  regulars: Card[],
  wildCount: number,
  totalLength: number,
  currentLevel: number
): CardPattern | null {
  if (totalLength !== 6) return null;
  const tripleCount = totalLength / 3;
  if (tripleCount < 2) return null;

  for (const c of regulars) {
    if (isJoker(c)) return null;
  }

  const rankCount = new Map<number, number>();
  for (const c of regulars) rankCount.set(c.rank, (rankCount.get(c.rank) || 0) + 1);
  const ranks = Array.from(rankCount.keys()).sort((a, b) => a - b);
  if (ranks.length === 0) return null;

  const wheel = [Rank.Ace, Rank.Two, Rank.Three, Rank.Four, Rank.Five];
  if (tripleCount <= 5 && ranks.every(rank => wheel.includes(rank as Rank))) {
    let needed = 0;
    let ok = true;
    for (const rank of wheel.slice(0, tripleCount)) {
      const have = rankCount.get(rank) || 0;
      if (have > 3) { ok = false; break; }
      needed += 3 - have;
    }
    if (ok && needed === wildCount && needed > 0) {
      const allCards = [...regulars, ...Array(wildCount).fill(null).map(() => ({
        id: -1, suit: Suit.Heart, rank: currentLevel as Rank,
      }))];
      return { type: PatternType.Plane, cards: allCards, rank: wheel[tripleCount - 1], length: totalLength };
    }
  }

  for (let start = ranks[0]; start <= ranks[ranks.length - 1] + 1; start++) {
    const end = start + tripleCount - 1;
    if (end > Rank.Ace) continue;

    let needed = 0;
    for (let r = start; r <= end; r++) {
      const have = rankCount.get(r) || 0;
      if (have > 3) return null;
      needed += Math.max(0, 3 - have);
    }
    if (needed === wildCount && needed > 0) {
      const allCards = [...regulars, ...Array(wildCount).fill(null).map(() => ({
        id: -1, suit: Suit.Heart, rank: currentLevel as Rank,
      }))];
      return { type: PatternType.Plane, cards: allCards, rank: end as Rank, length: totalLength };
    }
  }
  return null;
}

function identifyRawPattern(
  cards: Card[],
  currentLevel: number,
  wildCards: Card[] = []
): CardPattern | null {
  if (cards.length === 0) return null;

  const allCards = [...cards];
  const wilds = allCards.filter(c => isWildCard(c, currentLevel));
  const regulars = allCards.filter(c => !isWildCard(c, currentLevel));

  if (isKingBomb(allCards)) {
    return { type: PatternType.KingBomb, cards: allCards, rank: Rank.BigJoker, length: 4 };
  }

  if (isFlushStraight(allCards)) {
    return { type: PatternType.FlushStraight, cards: allCards, rank: consecutiveHighRank(allCards.map(card => card.rank))!, length: 5 };
  }

  if (wilds.length > 0) {
    const flushStraight = tryFlushStraightWithWilds(regulars, wilds.length, allCards.length, currentLevel);
    if (flushStraight) return flushStraight;
  }

  if (cards.length >= 4 && cards.length <= 10) {
    if (isBomb(allCards)) {
      const bombType = `bomb${cards.length}` as PatternType;
      return { type: bombType, cards: allCards, rank: allCards[0].rank, length: cards.length };
    }
    if (wilds.length > 0) {
      const rankCount = new Map<number, number>();
      for (const c of regulars) rankCount.set(c.rank, (rankCount.get(c.rank) || 0) + 1);
      if (rankCount.size === 1 && regulars.length > 0 && !isJoker(regulars[0])) {
        const total = regulars.length + wilds.length;
        const bombType = `bomb${total}` as PatternType;
        return { type: bombType, cards: allCards, rank: regulars[0].rank, length: total };
      }
    }
  }

  if (isSingle(allCards)) {
    return { type: PatternType.Single, cards: allCards, rank: allCards[0].rank, length: 1 };
  }

  if (isPair(allCards)) {
    return { type: PatternType.Pair, cards: allCards, rank: allCards[0].rank, length: 2 };
  }

  if (isTriple(allCards)) {
    return { type: PatternType.Triple, cards: allCards, rank: allCards[0].rank, length: 3 };
  }

  if (isTriplePair(allCards)) {
    const tripleCard = allCards.find(c =>
      allCards.filter(x => x.rank === c.rank).length === 3
    );
    return { type: PatternType.TriplePair, cards: allCards, rank: tripleCard!.rank, length: 5 };
  }

  if (isStraight(allCards)) {
    return { type: PatternType.Straight, cards: allCards, rank: consecutiveHighRank(allCards.map(card => card.rank))!, length: cards.length };
  }

  if (isConsecutivePair(allCards)) {
    const rankCount = new Map<number, number>();
    for (const c of allCards) rankCount.set(c.rank, (rankCount.get(c.rank) || 0) + 1);
    const ranks = Array.from(rankCount.keys()) as Rank[];
    return { type: PatternType.ConsecutivePair, cards: allCards, rank: consecutiveHighRank(ranks)!, length: cards.length };
  }

  if (isPlane(allCards)) {
    const rankCount = new Map<number, number>();
    for (const c of allCards) rankCount.set(c.rank, (rankCount.get(c.rank) || 0) + 1);
    const ranks = Array.from(rankCount.keys()) as Rank[];
    return { type: PatternType.Plane, cards: allCards, rank: consecutiveHighRank(ranks)!, length: cards.length };
  }


  if (wilds.length > 0) {
    const totalLen = regulars.length + wilds.length;
    return trySameRankWithWilds(regulars, allCards, 2)
      || trySameRankWithWilds(regulars, allCards, 3)
      || tryStraightWithWilds(regulars, wilds.length, totalLen, currentLevel)
      || tryConsecutivePairWithWilds(regulars, wilds.length, totalLen, currentLevel)
      || tryTriplePairWithWilds(regulars, wilds.length, currentLevel)
      || tryPlaneWithWilds(regulars, wilds.length, totalLen, currentLevel);
  }

  return null;
}

export function isValidPlay(
  cards: Card[],
  currentLevel: number,
  wildCards: Card[] = []
): boolean {
  return identifyPattern(cards, currentLevel, wildCards) !== null;
}

/** All distinct legal declarations, retaining the original physical card IDs. */
export function declarePatterns(cards: Card[], level: number): CardPattern[] {
  const wilds = cards.filter(card => isWildCard(card, level));
  if (wilds.length > 2) return [];
  if (wilds.length === 0 || cards.length === 1) {
    const p = identifyRawPattern(cards, level);
    return p ? [{ ...p, cards }] : [];
  }
  const found = new Map<string, CardPattern>();
  const visit = (index: number, substitutions: Card[]) => {
    if (index === wilds.length) {
      if (!validWildSubstitutions(cards, substitutions, level)) return;
      const resolved = cards.map(card => substitutions.find(item => item.id === card.id) || card);
      const pattern = identifyRawPattern(resolved, -1);
      if (pattern) {
        const key = `${pattern.type}:${pattern.rank}`;
        if (!found.has(key)) found.set(key, { ...pattern, cards, substitutions: [...substitutions] });
      }
      return;
    }
    for (let rank = Rank.Two; rank <= Rank.Ace; rank++) {
      for (const suit of [Suit.Spade, Suit.Heart, Suit.Club, Suit.Diamond]) {
        visit(index + 1, [...substitutions, { id: wilds[index].id, rank, suit }]);
      }
    }
  };
  visit(0, []);
  return [...found.values()];
}

export function identifyPattern(cards: Card[], currentLevel: number, _wildCards: Card[] = []): CardPattern | null {
  const pattern = identifyRawPattern(cards, currentLevel);
  if (!pattern) return null;
  if (cards.length > 1 && cards.some(card => isWildCard(card, currentLevel))) {
    return declarePatterns(cards, currentLevel).find(candidate => candidate.type === pattern.type && candidate.rank === pattern.rank) || null;
  }
  return { ...pattern, cards };
}
