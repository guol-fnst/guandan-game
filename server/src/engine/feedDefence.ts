import { Card, CardPattern, PatternType, Rank } from '../../../shared/types';
import { analysisKey, passPosition, publicControlEvidence, rankBombChanges } from './aiAnalysis';
import type { DecisionAnalysis } from './aiAnalysis';
import { canBeat, isBombPattern } from './compare';
import type { AiDecisionContext } from './llmAi';

// When we close the trick, the opponent who won it can change shape to
// feed their partner. The short seat need not be the current trick leader.
export function interceptFeed(
  selected: CardPattern | null, candidates: CardPattern[], hand: Card[], last: CardPattern,
  level: number, ctx: AiDecisionContext, analysis: DecisionAnalysis,
): CardPattern | undefined {
  const opponents = ctx.players.filter(p => p.relation === 'opponent' && p.finishRank === null);
  const leader = opponents.find(p => p.seatIndex === ctx.lastPlayPlayerIndex);
  const receiver = opponents.find(p => p !== leader && p.cardCount <= 2);
  if (!leader || leader.cardCount <= 2 || !receiver || !passPosition(ctx, last).closesTrick
    || !analysis.handTurns.exact || analysis.handTurns.turns <= 1
    || selected?.length === hand.length || (selected && !isBombPattern(selected))) return;

  const turns = (play: CardPattern) => analysis.candidates[analysisKey(play)]?.remainingTurns;
  const evidence = (play: CardPattern) => publicControlEvidence(play, hand, level, ctx,
    Math.max(leader.cardCount, receiver.cardCount));
  const replies = candidates.filter(p => canBeat(p, last, level) && turns(p)?.exact
    && turns(p).turns < analysis.handTurns.turns);
  const preferShorter = (a: CardPattern, b: CardPattern) => turns(a).turns - turns(b).turns
    || (canBeat(a, b, level) ? 1 : canBeat(b, a, level) ? -1 : 0);
  if (!selected) {
    // No rank split or control spend for an uncertain ordinary interception.
    const cheap = replies.filter(p => !isBombPattern(p) && !rankBombChanges(hand, p).length
      && p.cards.every(c => c.rank < Rank.Ace && c.rank !== level
        && hand.filter(x => x.rank === c.rank).length === p.cards.filter(x => x.rank === c.rank).length)
      && (p.length > receiver.cardCount || evidence(p)?.unbeatable));
    if (cheap.length) return cheap.sort(preferShorter)[0];
  }

  // Only extend a natural rank bomb. Spare wildcards and preserve any
  // equally fast smaller bomb that already excludes the same counters.
  const whole = replies.filter(p => p.type.startsWith('bomb') && turns(p).turns <= 3
    && p.cards.every(c => c.rank === p.rank)
    && hand.filter(c => c.rank === p.rank).length === p.length);
  const improves = (larger: CardPattern, smaller: CardPattern) => {
    if (!smaller.type.startsWith('bomb') || larger.rank !== smaller.rank || larger.length <= smaller.length
      || !turns(smaller)?.exact || turns(larger).turns > turns(smaller).turns) return false;
    const before = evidence(smaller), after = evidence(larger);
    return before && after && after.counterBombCount < before.counterBombCount;
  };
  return whole.filter(p => selected ? improves(p, selected)
    : evidence(p)?.bombPossible === false || candidates.some(q => improves(p, q)))
    .sort(preferShorter)[0];
}

// A small joker spent on a level single can invite a big-joker recapture
// followed by a feed. Keep the local PASS only for a near tie, while our
// partner still has a response and the joker would not set up a direct exit.
export function preserveJoker(
  play: CardPattern, last: CardPattern, hand: Card[], level: number,
  ctx: AiDecisionContext, analysis: DecisionAnalysis,
): boolean {
  const after = analysis.candidates[analysisKey(play)]?.remainingTurns;
  return play.type === PatternType.Single && play.rank === Rank.SmallJoker
    && last.type === PatternType.Single && last.rank === level
    && hand.filter(c => c.rank >= Rank.SmallJoker).length === 1
    && !!after?.exact && after.turns > 1
    && ctx.players.some(p => p.seatIndex === ctx.lastPlayPlayerIndex && p.relation === 'opponent'
      && p.finishRank === null && p.cardCount > 2)
    && ctx.players.some(p => p.relation === 'opponent' && p.finishRank === null && p.cardCount === 2)
    && passPosition(ctx, last).partnerMayRespond
    && publicControlEvidence(play, hand, level, ctx)?.ordinaryResponsePossible === true;
}
