import { Card, Rank } from '../../../shared/types';
import { effectiveRank } from './card';
import { isWildCard } from './patterns';
import type { PublicKnowledge } from './aiAnalysis';

// On the first 490 archived rounds the uniform pool predicted 37.8 pairs
// in 303 observations, versus 94 held. Fourfold odds predicts 90.9.
// This is a soft retention prior, never a constraint on legal allocations.
const PAIR_ODDS = 4;

function pairRank(a: Card, b: Card, level: number): Rank | undefined {
  if (a.rank === b.rank) return a.rank; // includes two wilds played as level cards
  if (isWildCard(a, level) && b.rank <= Rank.Ace) return b.rank;
  if (isWildCard(b, level) && a.rank <= Rank.Ace) return a.rank;
}

export function retentionWeight(cards: Card[], level: number): number {
  // A lone card is often a retained control. Use a soft prior, so a pass
  // that would have ended the hand can still outweigh it. Ace is always
  // strength 14 or higher, even when the current level itself is Ace.
  if (cards.length === 1 && effectiveRank(cards[0].rank, level) >= Rank.Ace) return 2;
  return cards.length === 2 && pairRank(cards[0], cards[1], level) !== undefined ? PAIR_ODDS : 1;
}

// Marginal over possible physical two-card holdings, conditional on public
// transfers. Full rollouts additionally account for behavior and seat order.
export function pairBelief(knowledge: PublicKnowledge, seat: number, level: number) {
  const known = knowledge.knownBySeat[seat];
  if (!known || known.length > 2) return;
  const assigned = new Set(knowledge.knownBySeat.flat().map(c => c.id));
  const pool = knowledge.unseen.filter(c => !assigned.has(c.id));
  const mass = new Map<number, number>();
  let total = 0, pairs = 0;
  const count = (a: Card, b: Card) => {
    const rank = pairRank(a, b, level);
    if (rank === undefined) { total++; return; }
    total += PAIR_ODDS;
    pairs += PAIR_ODDS;
    const strength = effectiveRank(rank, level);
    mass.set(strength, (mass.get(strength) || 0) + PAIR_ODDS);
  };
  if (known.length === 2) count(known[0], known[1]);
  else if (known.length === 1) {
    for (const card of pool) count(known[0], card);
  } else {
    for (let i = 0; i < pool.length; i++) {
      for (let j = i + 1; j < pool.length; j++) count(pool[i], pool[j]);
    }
  }
  if (!total) return;
  return {
    probability: pairs / total,
    beats(rank: Rank) {
      const threshold = effectiveRank(rank, level);
      let wins = 0;
      for (const [strength, weight] of mass) if (strength > threshold) wins += weight;
      return wins / total;
    },
  };
}
