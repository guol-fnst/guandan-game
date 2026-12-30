import { Card, CardPattern, PatternType } from '../../../shared/types';
import { effectiveRank, isJoker } from './card';
import { canBeat, isBombPattern } from './compare';
import { guaranteedTeamFinish } from './finishPlan';
import { isWildCard } from './patterns';
import type { AiDecisionContext } from './llmAi';

export function hintKey(ids: number[]): string {
  return [...ids].sort((a, b) => a - b).join(',');
}

/** The player chooses whether to pass. Present useful legal selections first,
 * then alternate physical copies so a manual selection can still be cycled. */
export function orderHintPlays(
  plays: CardPattern[], hand: Card[], level: number, free: boolean,
  allPlays: CardPattern[] = plays, groups: CardPattern[] = [], context?: AiDecisionContext, last?: CardPattern | null,
): CardPattern[] {
  // Follow hints must prove the first move against the actual table.
  // A winning PASS is never an instruction to play the next lead now.
  const plan = free || last ? guaranteedTeamFinish(hand, free ? null : last!, level, context, allPlays) : null;
  const planKey = plan && hintKey(plan.cards.map(c => c.id));
  const held = new Map<number, number>();
  for (const c of hand) held.set(c.rank, (held.get(c.rank) || 0) + 1);
  const protectedIds = new Set((groups.length ? groups : allPlays)
    .filter(p => p.type === PatternType.KingBomb || p.type === PatternType.FlushStraight)
    .flatMap(p => p.cards.map(c => c.id)));
  const next = context && [1, 2, 3].map(offset => (context.selfSeatIndex + offset) % 4)
    .map(seat => context.players.find(p => p.seatIndex === seat && p.finishRank === null))
    .find(Boolean);
  const danger = next?.relation === 'opponent' ? next.cardCount : undefined;
  const partner = context?.players.find(p => p.relation === 'partner' && p.finishRank === null);
  const shortEnemies = context?.players.filter(p => p.relation === 'opponent'
    && p.finishRank === null && p.cardCount <= 2) ?? [];
  const ranked = plays.map(play => {
    const ids = new Set(play.cards.map(c => c.id));
    const bomb = isBombPattern(play);
    const spent = new Map<number, number>();
    for (const c of play.cards) spent.set(c.rank, (spent.get(c.rank) || 0) + 1);
    let splitBomb = false, splits = 0;
    for (const [rank, count] of spent) {
      const before = held.get(rank)!;
      if (before >= 4 && count < before) splitBomb = true;
      if (count < before) splits++;
    }
    if (!bomb && play.cards.some(c => protectedIds.has(c.id))) splitBomb = true;
    // A full house can take another kicker. Following with its intact
    // pair or triple need not cost more than spending a higher loose group.
    const broken = groups.filter(g => g.length > 1
      && (free || g.type !== PatternType.TriplePair)
      && g.cards.some(c => ids.has(c.id)) && !g.cards.every(c => ids.has(c.id))).length;
    const wilds = play.cards.filter(c => isWildCard(c, level)).length;
    const high = play.cards.filter(c => isJoker(c) || c.rank === level).length;
    const sequence = [PatternType.Straight, PatternType.ConsecutivePair, PatternType.Plane].includes(play.type);
    const strength = sequence ? play.rank : effectiveRank(play.rank, level);
    const exposed = !bomb && (play.length === danger && play.length <= 2
      || free && shortEnemies.some(p => p.cardCount === play.length));
    const splitControl = play.cards.some(c => (isJoker(c) || c.rank === level)
      && held.get(c.rank)! > spent.get(c.rank)!);
    const bombExit = free && bomb && !splitBomb && play.length === hand.length - 1;
    const feed = free && partner?.cardCount === 1 && play.type === PatternType.Single && !exposed;
    // Ignore deck copy and suit for the first pass through the choices.
    const shape = play.type + ':' + play.rank + ':' + hintKey(play.cards.map(c =>
      play.substitutions?.find(s => s.id === c.id)?.rank ?? c.rank));
    return { play, key: hintKey([...ids]), shape, bomb, strength, exposed, feed, high, wilds,
      finish: ids.size === hand.length, splitBomb, splits, broken, splitControl, bombExit };
  });
  ranked.sort((a, b) => {
    const priority = +b.finish - +a.finish || +(b.key === planKey) - +(a.key === planKey)
      || +b.bombExit - +a.bombExit || +a.splitBomb - +b.splitBomb || +a.bomb - +b.bomb;
    if (priority) return priority;
    if (a.bomb) return canBeat(a.play, b.play, level) ? 1 : canBeat(b.play, a.play, level) ? -1
      : a.wilds - b.wilds;
    if (a.exposed && b.exposed) return b.strength - a.strength || a.wilds - b.wilds;
    return +a.exposed - +b.exposed || +b.feed - +a.feed
      || (free ? a.broken - b.broken : 0)
      || +a.splitControl - +b.splitControl || a.wilds - b.wilds || a.high - b.high
      || a.splits - b.splits || a.broken - b.broken
      || (free ? b.play.length - a.play.length : 0)
      || a.strength - b.strength;
  });
  const seen = new Set<string>(), shapes = new Set<string>();
  const choices: CardPattern[] = [], copies: CardPattern[] = [];
  for (const { key, shape, play } of ranked) {
    if (seen.has(key)) continue;
    seen.add(key);
    (shapes.has(shape) ? copies : choices).push(play);
    shapes.add(shape);
  }
  return choices.concat(copies);
}
