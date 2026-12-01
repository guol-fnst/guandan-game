import { Card, CardPattern } from '../../../shared/types';
import { buildPublicKnowledge } from './aiAnalysis';
import { canBeat } from './compare';
import type { AiDecisionContext } from './llmAi';

// The two remaining seats contest third place. With the other hands empty,
// public history determines the opponent's entire hand, including physical wilds.
export function provenHeadsUpPlay(
  hand: Card[],
  last: CardPattern | null,
  level: number,
  ctx: AiDecisionContext | undefined,
  ownPlays: CardPattern[],
  generate: (cards: Card[], level: number) => CardPattern[],
): CardPattern | null | undefined {
  if (!ctx || hand.length === 0 || hand.length > 11) return;
  const active = ctx.players.filter((p) => p.finishRank === null);
  const enemy = active.find((p) => p.relation === 'opponent');
  if (
    active.length !== 2 ||
    !enemy ||
    hand.length + enemy.cardCount > 12 ||
    active.find((p) => p.seatIndex === ctx.selfSeatIndex)?.cardCount !== hand.length
  )
    return;
  const knowledge = buildPublicKnowledge(hand, ctx);
  if (!knowledge || knowledge.unseen.length !== enemy.cardCount) return;

  const hands = [hand, knowledge.unseen];
  const moves = [ownPlays, generate(hands[1], level)].map((plays, side) => {
    const bits = new Map(hands[side].map((c, i) => [c.id, 1 << i]));
    return plays
      .map((play) => ({
        play,
        mask: play.cards.reduce((m, c) => m | bits.get(c.id)!, 0),
      }))
      .sort((a, b) => b.play.length - a.play.length || a.play.rank - b.play.rank);
  });
  const catchSide = ctx.lastPlayPlayerIndex % 2 === ctx.selfSeatIndex % 2 ? 0 : 1;
  const full = hands.map((cards) => (1 << cards.length) - 1);
  const memo = new Map<string, boolean>();
  // A winning result needs one winning move at our nodes and coverage of
  // every legal response at enemy nodes. An exhausted search proves neither.
  let nodes = 0;
  const exhausted = Symbol('node budget');
  type Move = { play: CardPattern; mask: number } | null;
  let rootPlay: CardPattern | null | undefined;
  function win(
    ours: number,
    theirs: number,
    side: number,
    trick: CardPattern | null,
    owner: number,
    passes: number,
    atRoot = false,
  ): boolean {
    const key = [ours, theirs, side, trick?.type, trick?.rank, trick?.length, owner, passes].join('/');
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    if (++nodes > 16000) throw exhausted;
    const mask = side === 0 ? ours : theirs;
    const target = side === 0;
    const accept = (value: boolean, move: Move) => {
      if (value !== target) return false;
      if (atRoot) rootPlay = move?.play ?? null;
      memo.set(key, value);
      return true;
    };
    for (const move of moves[side]) {
      if ((move.mask & mask) !== move.mask || !canBeat(move.play, trick, level)) continue;
      const result =
        move.mask === mask
          ? target
          : win(
              side === 0 ? ours ^ move.mask : ours,
              side === 1 ? theirs ^ move.mask : theirs,
              1 - side,
              move.play,
              side,
              0,
            );
      if (accept(result, move)) return target;
    }
    if (trick) {
      // An already finished leader needs both active seats to pass. Once
      // cleared, that leader's (still active) partner catches the wind.
      const closed = passes + 1 >= (owner >= 0 ? 1 : 2);
      const next = closed ? (owner >= 0 ? owner : catchSide) : 1 - side;
      if (
        accept(win(ours, theirs, next, closed ? null : trick, closed ? -1 : owner, closed ? 0 : passes + 1), null)
      )
        return target;
    }
    memo.set(key, !target);
    return !target;
  }
  const owner =
    ctx.lastPlayPlayerIndex === enemy.seatIndex ? 1 : ctx.lastPlayPlayerIndex === ctx.selfSeatIndex ? 0 : -1;
  try {
    if (win(full[0], full[1], 0, last, owner, ctx.passCount ?? 0, true)) return rootPlay;
  } catch (error) {
    if (error !== exhausted) throw error;
  }
  return undefined;
}
