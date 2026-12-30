import { Card, CardPattern } from '../../../shared/types';
import { buildPublicKnowledge, passPosition, publicControlEvidence } from './aiAnalysis';
import { canBeat, isBombPattern } from './compare';
import type { AiDecisionContext } from './llmAi';

// Bound synchronous work even for long hands with many wildcard declarations.
const MAX_CONTROL_CHECKS = 500_000;

/**
 * Lock first place or the next available place for our side. Return null
 * for a winning pass, undefined when the regular policy still needs to decide.
 */
export function guaranteedTeamFinish(
  hand: Card[], last: CardPattern | null, level: number, context: AiDecisionContext | undefined,
  all: CardPattern[],
): CardPattern | null | undefined {
  if (!context) return;
  const partnerOut = context.players.some(p => p.relation === 'partner' && p.finishRank !== null);
  const defending = context.players.some(p => p.relation === 'opponent' && p.finishRank === 1);
  const partnerLed = last !== null && context.lastPlayPlayerIndex === context.partnerSeatIndex;
  // Before anyone finishes, limit the synchronous search to short hands.
  // Preserve the existing long-chain solver for securing the next place.
  if (!partnerOut && !defending && hand.length > 12) return;

  const whole = all.filter(p => p.length === hand.length);
  const finish = whole.find(p => canBeat(p, last, level));
  if (finish) return finish;
  // Never take an active partner's trick to start a multi-play route.
  if (partnerLed && !partnerOut) return;
  const wind = partnerLed ? passPosition(context, last) : undefined;
  const catchWind = wind?.closesTrick && wind.nextLead === context.selfSeatIndex;
  if (whole.length && catchWind) return null;
  if (last && !catchWind && !all.some(play => canBeat(play, last, level))) return;

  // Include an active partner in the bound. We never depend on anyone choosing
  // to pass. A forced pass leaves the unseen pool unchanged for the next lead.
  const others = context.players.filter(p => p.seatIndex !== context.selfSeatIndex);
  if (others.length !== 3 || hand.length > 27
    || context.players.find(p => p.seatIndex === context.selfSeatIndex)?.cardCount !== hand.length
    || buildPublicKnowledge(hand, context)?.unseen.length !== others.reduce((n, p) => n + p.cardCount, 0)) return;
  const maxReply = Math.max(...others.map(p => p.cardCount));

  // A mask describes physical cards. Keep different declarations of a wild
  // until we know which of them beats the trick and is impossible to overtake.
  const bits = new Map(hand.map((card, i) => [card.id, 1 << i]));
  const full = (1 << hand.length) - 1;
  const masks = all.map(p => p.cards.reduce((mask, card) => mask | bits.get(card.id)!, 0));
  const exits = new Set(masks);
  const controls = new Set<number>();
  const queue: { remaining: number; first: CardPattern }[] = [];
  const visited = new Set<number>();
  for (const [i, play] of all.entries()) {
    const mask = masks[i];
    const remaining = full ^ mask;
    if (!remaining || visited.has(remaining)) continue;
    const legal = catchWind || canBeat(play, last, level);
    if (!legal && controls.has(mask)) continue;
    const evidence = publicControlEvidence(play, hand, level, context, maxReply, true);
    if (!evidence || !(evidence.unbeatable || (isBombPattern(play) && !evidence.bombPossible))) continue;
    controls.add(mask);
    if (!legal) continue;
    if (exits.has(remaining)) return catchWind ? null : play;
    visited.add(remaining);
    queue.push({ remaining, first: play });
  }

  // Breadth first for the shortest guaranteed route. Only the first play
  // has to beat the current trick. If we run out of work, claim no proof.
  let checks = 0;
  for (const { remaining, first } of queue) {
    for (const part of controls) {
      if (++checks > MAX_CONTROL_CHECKS) return;
      if ((part & remaining) !== part) continue;
      const rest = remaining ^ part;
      if (exits.has(rest)) return catchWind ? null : first;
      if (visited.has(rest)) continue;
      visited.add(rest);
      queue.push({ remaining: rest, first });
    }
  }
}
