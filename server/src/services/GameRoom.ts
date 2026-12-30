import { v4 as uuidv4 } from 'uuid';
import {
  Card, GamePhase, GameState, PlayerInfo, CardPattern, PatternType,
  RoundResult, Rank, Suit, ChatMessage, AiModelSelection, SpectatorInfo, SpectatorHands, TributeExchange,
} from '../../../shared/types';
import { createDeck, shuffleDeck, dealCards, sortCards, isJoker, effectiveRank } from '../engine/card';
import { identifyPattern, isValidPlay, declarePatterns } from '../engine/patterns';
import { canBeat, canFreePlay } from '../engine/compare';
import { getTeam, getLevelDelta, canResistTribute, selectTributeCard, selectReturnTributeCard, isValidReturnTributeCard } from '../engine/rules';
import type { AiDecisionTrace } from '../engine/ai';
import { findSmartPlay, generateLegalPlays } from '../engine/ai';
import { hintKey, orderHintPlays } from '../engine/hints';
import type { AiDecisionContext, AiRecentAction, AiStrategyPlan, AiStrategyMemory } from '../engine/llmAi';
import { DEFAULT_AI_SELECTION } from '../engine/llmAi';
import { recordAiDecision } from '../engine/aiTelemetry';
import { saveRoundReplay, type ReplayHint } from '../db/replays';
import { arrangeHand } from '../engine/arrangeHand';

const MAX_PLAYERS = 4;
const PLAYER_ACTION_TIMEOUT = 90000;
const TURN_TIMEOUT = PLAYER_ACTION_TIMEOUT;
const RETURN_TRIBUTE_TIMEOUT = PLAYER_ACTION_TIMEOUT;

export class GameRoom {
  id: string;
  name: string;
  password: string;
  ownerId: string;
  players: { id: string; name: string; level: number; socket: any; isAI: boolean }[] = [];
  private seatAssignments: Array<string | null> = Array(MAX_PLAYERS).fill(null);
  private spectators: Map<string, { id: string; name: string; socket: any }> = new Map();
  state: GameState | null = null;
  hands: Map<string, Card[]> = new Map();
  rankings: { playerId: string; rank: number }[] = [];
  currentLevel: number = Rank.Two;
  turnTimer: ReturnType<typeof setTimeout> | null = null;
  private turnGeneration = 0;
  private replayHints: ReplayHint[] = [];
  private hintCycle?: { key: string; cards: Card[][]; indices: Map<string, number> };
  private preparedPlay: CardPattern | null | undefined;
  recentActions: AiRecentAction[] = [];
  private aiStrategyMemory = new Map<string, AiStrategyMemory>();
  private publicActionHistory: AiRecentAction[] = [];
  private roundReplay: string[] = [];
  roundNumber: number = 0;
  teamLevels: [Rank, Rank] = [Rank.Two, Rank.Two];
  leadingTeam: 0 | 1 = 0;
  private reportedCounts = new Map<string, number>();
  competition = { maxRounds: 0, maxMinutes: 0, tripleDoublePenalty: false };
  private matchStartedAt = 0;
  private consecutiveDoubles: [number, number] = [0, 0];
  aiModelSelection: AiModelSelection;
  aiUseLLM: boolean;
  /** Set while an empty room is kept alive for disconnected players to rejoin. */
  emptyRoomCleanupTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    name: string,
    ownerId: string,
    password: string = '',
    aiModelSelection: AiModelSelection = DEFAULT_AI_SELECTION,
    aiUseLLM: boolean = true,
  ) {
    this.id = uuidv4();
    this.name = name;
    this.password = password;
    this.aiModelSelection = aiModelSelection;
    // LLM-assisted decisions are the default; rooms may explicitly opt out.
    this.aiUseLLM = aiUseLLM;
    this.ownerId = ownerId;
  }

  addPlayer(
    id: string, name: string, level: number, socket: any, isAI: boolean = false,
    preferredSeatIndex?: number,
  ): number {
    const existingIdx = this.players.findIndex(p => p.id === id);
    if (existingIdx >= 0) {
      const existing = this.players[existingIdx];
      const wasTrusteed = this.isTrusteed(existing);
      existing.name = name;
      existing.level = level;
      existing.socket = socket;
      existing.isAI = isAI;
      if (!this.state || this.state.phase === GamePhase.Waiting) {
        this.syncWaitingState();
      } else if (wasTrusteed) {
        this.resumeHumanControl(id);
      }
      return this.seatAssignments.indexOf(id);
    }

    if (this.players.length >= MAX_PLAYERS) return -1;
    const seatIndex = preferredSeatIndex === undefined
      ? this.seatAssignments.findIndex(seat => seat === null)
      : Number.isInteger(preferredSeatIndex) && preferredSeatIndex >= 0
        && preferredSeatIndex < MAX_PLAYERS && this.seatAssignments[preferredSeatIndex] === null
        ? preferredSeatIndex : -1;
    if (seatIndex < 0) return -1;
    this.players.push({ id, name, level, socket, isAI });
    this.seatAssignments[seatIndex] = id;
    if (!this.state || this.state.phase === GamePhase.Waiting) {
      this.syncWaitingState();
    }
    return seatIndex;
  }

  removePlayer(id: string, expectedSocket?: any): boolean {
    const player = this.players.find(p => p.id === id);
    // An old connection may disconnect after the player has reconnected.
    if (!player || (expectedSocket && player.socket !== expectedSocket)) return false;
    const isWaiting = !this.state || this.state.phase === GamePhase.Waiting;
    if (!isWaiting) {
      // Seats, teams and finish rankings must remain stable throughout a match.
      player.socket = null;
      // The disconnected seat falls under AI trusteeship until the player
      // reconnects, so the table never stalls on the 90-second watchdog.
      this.broadcastState();
      this.handOverToTrustee(player.id);
      return true;
    }
    this.players = this.players.filter(p => p.id !== id);
    if (isWaiting) {
      const seatIndex = this.seatAssignments.indexOf(id);
      if (seatIndex >= 0) this.seatAssignments[seatIndex] = null;
      if (this.ownerId === id) {
        this.ownerId = this.players.find(player => !player.isAI)?.id || '';
      }
      this.syncWaitingState();
    }
    return true;
  }

  getConnectedHumanCount(): number {
    return this.players.filter(player => !player.isAI && player.socket).length;
  }

  /** A human seat without a live socket is temporarily played by the room AI. */
  private isTrusteed(player: { isAI: boolean; socket: any } | undefined): boolean {
    return !!player && !player.isAI && !player.socket;
  }

  /** Hand the disconnected player's pending action to the AI right away. */
  private handOverToTrustee(playerId: string) {
    if (!this.state) return;
    if (this.state.phase === GamePhase.Playing) {
      const playerIdx = this.players.findIndex(p => p.id === playerId);
      // Transfer the pending turn to the trustee immediately.
      if (playerIdx === this.state.currentPlayerIndex) this.startTurn();
    } else if (this.state.phase === GamePhase.ReturnTribute) {
      const exchange = this.state.tributeExchanges.find(item => item.returnCard === null);
      if (!exchange || exchange.toPlayerId !== playerId) return;
      if (this.turnTimer) { clearTimeout(this.turnTimer); this.turnTimer = null; }
      this.state.actionDeadline = null;
      this.broadcastState();
      this.turnTimer = setTimeout(() => this.autoReturnTribute(exchange), 350);
    }
  }

  /** Give a reconnected player back control of their seat and pending turn. */
  private resumeHumanControl(playerId: string) {
    if (!this.state) return;
    if (this.state.phase === GamePhase.Playing) {
      const playerIdx = this.players.findIndex(p => p.id === playerId);
      if (playerIdx === this.state.currentPlayerIndex) {
        this.startTurn();
        this.emitHandToPlayer(playerId);
        return;
      }
    } else if (this.state.phase === GamePhase.ReturnTribute) {
      const exchange = this.state.tributeExchanges.find(item => item.returnCard === null);
      if (exchange && exchange.toPlayerId === playerId) {
        if (this.turnTimer) { clearTimeout(this.turnTimer); this.turnTimer = null; }
        this.state.actionDeadline = Date.now() + RETURN_TRIBUTE_TIMEOUT;
        this.broadcastState();
        this.emitHandToPlayer(playerId);
        this.turnTimer = setTimeout(() => this.autoReturnTribute(exchange), RETURN_TRIBUTE_TIMEOUT);
        return;
      }
    }
    this.broadcastState();
    this.emitHandToPlayer(playerId);
  }

  getPlayerCount(): number {
    return this.players.length;
  }

  getHumanPlayerCount(): number {
    return this.players.filter(p => !p.isAI).length;
  }

  hasPlayer(id: string): boolean {
    return this.players.some(p => p.id === id);
  }

  hasSpectator(id: string): boolean {
    return this.spectators.has(id);
  }

  resolveInviteSeat(
    inviterId: string, relation: 'partner' | 'opponent',
  ): { success: boolean; seatIndex?: number; error?: string } {
    if (this.state && this.state.phase !== GamePhase.Waiting) {
      return { success: false, error: '牌局已经开始，不能选择阵营' };
    }
    const inviterSeat = this.seatAssignments.indexOf(inviterId);
    if (inviterSeat < 0) return { success: false, error: '邀请人已不在房间中' };
    const targets = relation === 'partner'
      ? [(inviterSeat + 2) % MAX_PLAYERS]
      : [(inviterSeat + 1) % MAX_PLAYERS, (inviterSeat + 3) % MAX_PLAYERS];
    const seatIndex = targets.find(index => this.seatAssignments[index] === null);
    if (seatIndex === undefined) {
      return { success: false, error: relation === 'partner'
        ? '邀请人的同队座位已被占用，请选择作为对手'
        : '邀请人的两个对手座位都已被占用，请选择同队' };
    }
    return { success: true, seatIndex };
  }

  addSpectator(id: string, name: string, socket: any): { success: boolean; error?: string } {
    if (!this.state || this.state.phase === GamePhase.Waiting) {
      return { success: false, error: '牌局尚未开始，不能观战' };
    }
    if (this.hasPlayer(id)) return { success: false, error: '你已在牌局中' };
    this.spectators.set(id, { id, name, socket });
    this.broadcastState();
    return { success: true };
  }

  removeSpectator(id: string) {
    if (!this.spectators.delete(id)) return;
    this.broadcastState();
  }

  removeAllSpectators(): any[] {
    const sockets = Array.from(this.spectators.values(), spectator => spectator.socket).filter(Boolean);
    this.spectators.clear();
    return sockets;
  }

  removeSpectatorByOwner(ownerId: string, spectatorId: string): { success: boolean; error?: string; socket?: any } {
    if (ownerId !== this.ownerId) return { success: false, error: '只有房主可以剔除观察者' };
    const spectator = this.spectators.get(spectatorId);
    if (!spectator) return { success: false, error: '观察者已离开' };
    this.spectators.delete(spectatorId);
    this.broadcastState();
    return { success: true, socket: spectator.socket };
  }

  clearPlayers() {
    this.players = [];
    this.seatAssignments = Array(MAX_PLAYERS).fill(null);
    this.spectators.clear();
    this.hands.clear();
    this.rankings = [];
    this.recentActions = [];
    this.publicActionHistory = [];
    this.replayHints = [];
    this.roundReplay = [];

    this.reportedCounts.clear();
    if (this.turnTimer) {
      clearTimeout(this.turnTimer);
      this.turnTimer = null;
    }
    if (this.emptyRoomCleanupTimer) {
      clearTimeout(this.emptyRoomCleanupTimer);
      this.emptyRoomCleanupTimer = null;
    }
    this.state = null;
  }

  canStart(): boolean {
    return this.players.length === MAX_PLAYERS;
  }

  movePlayerToSeat(ownerId: string, playerId: string, targetSeatIndex: number): { success: boolean; error?: string } {
    if (!this.state || this.state.phase !== GamePhase.Waiting) {
      return { success: false, error: '牌局已开始，不能调整座位' };
    }
    if (ownerId !== this.ownerId) return { success: false, error: '只有房主可以排座' };
    if (!Number.isInteger(targetSeatIndex) || targetSeatIndex < 0 || targetSeatIndex >= MAX_PLAYERS) {
      return { success: false, error: '无效座位' };
    }
    const sourceSeatIndex = this.seatAssignments.indexOf(playerId);
    if (sourceSeatIndex < 0) return { success: false, error: '玩家不在房间中' };
    const targetPlayerId = this.seatAssignments[targetSeatIndex];
    this.seatAssignments[targetSeatIndex] = playerId;
    this.seatAssignments[sourceSeatIndex] = targetPlayerId;
    this.syncWaitingState();
    return { success: true };
  }

  startByOwner(ownerId: string): { success: boolean; error?: string } {
    if (!this.state || this.state.phase !== GamePhase.Waiting) {
      return { success: false, error: '牌局已经开始' };
    }
    if (ownerId !== this.ownerId) return { success: false, error: '只有房主可以开始牌局' };
    this.fillWithAI();
    if (!this.canStart()) return { success: false, error: '人数不足，无法开始牌局' };
    this.lockSeatsForGame();
    this.startGame();
    return { success: true };
  }

  fillWithAI() {
    const needed = MAX_PLAYERS - this.players.length;
    const aiNames = ['AI小明', 'AI小红', 'AI小刚', 'AI小亮'];
    for (let i = 0; i < needed; i++) {
      const aiId = `ai_${this.id}_${i}`;
      this.addPlayer(aiId, aiNames[i] || `AI${i+1}`, this.currentLevel, null, true);
    }
    if (!this.state || this.state.phase === GamePhase.Waiting) {
      this.syncWaitingState();
    }
  }

  getArrangedHand(playerId: string): CardPattern[] | null {
    if (!this.state || this.state.phase !== GamePhase.Playing || !this.hasPlayer(playerId)) return null;
    return arrangeHand(this.hands.get(playerId) || [], this.state.currentLevel);
  }

  requestHint(playerId: string, currentCardIds: number[] = []): { cards: Card[] } | null {
    if (!this.state || this.state.phase !== GamePhase.Playing) return null;
    const playerIdx = this.players.findIndex(player => player.id === playerId);
    if (playerIdx < 0 || playerIdx !== this.state.currentPlayerIndex) return null;
    const cards = this.getHintCards(playerId, currentCardIds);
    // One bounded record per turn. The corresponding replay action contains
    // the actual play/pass. Never feed private suggestions to other seats.
    const actionNumber = this.publicActionHistory.length + 1;
    const ids = cards.map(c => c.id);
    const prior = this.replayHints.at(-1);
    if (prior?.actionNumber === actionNumber && prior.seatIndex === playerIdx) {
      prior.requests++;
      prior.last = ids;
    } else {
      this.replayHints.push({ actionNumber, seatIndex: playerIdx, requests: 1, first: ids, last: ids });
    }
    return { cards };
  }

  getHintCards(playerId: string, currentCardIds: number[] = []): Card[] {
    if (!this.state || this.state.phase !== GamePhase.Playing) return [];
    const playerIdx = this.players.findIndex(p => p.id === playerId);
    if (playerIdx !== this.state.currentPlayerIndex) return [];
    const hand = this.hands.get(playerId) || [];
    const isFreePlay = canFreePlay(this.state.lastPlay, this.state.passCount);
    const { currentLevel, lastPlay } = this.state;
    const key = [playerId, currentLevel, hintKey(hand.map(c => c.id)),
      isFreePlay, lastPlay?.type, lastPlay?.rank, lastPlay?.length, this.state.lastPlayPlayerIndex].join('|');
    // Freeze one ordering per turn. Re-running a time-bounded partition search
    // on every click could skip a choice or return a selection twice.
    if (this.hintCycle?.key !== key) {
      const all = generateLegalPlays(hand, currentLevel);
      const legal = isFreePlay ? all : all.filter(p => canBeat(p, lastPlay, currentLevel));
      const groups = legal.length > 1 ? arrangeHand(hand, currentLevel, all) : [];
      const cards = orderHintPlays(legal, hand, currentLevel, isFreePlay, all, groups,
        this.getAiDecisionContext(playerIdx), lastPlay).map(p => p.cards);
      const indices = new Map(cards.map((set, i) => [hintKey(set.map(c => c.id)), i]));
      this.hintCycle = { key, cards, indices };
    }
    const { cards, indices } = this.hintCycle;
    const index = indices.get(hintKey(currentCardIds)) ?? -1;
    return cards.length ? cards[(index + 1) % cards.length] : [];
  }

  startGame() {
    this.lockSeatsForGame();
    const previousRankings = this.roundNumber > 0 ? [...this.rankings] : [];
    this.roundNumber++;
    this.aiStrategyMemory.clear();
    if (!this.matchStartedAt) this.matchStartedAt = Date.now();
    this.reportedCounts.clear();
    const deck = shuffleDeck(createDeck());
    this.roundReplay = [];
    const dealt = dealCards(deck, MAX_PLAYERS);
    this.hands.clear();
    this.rankings = [];
    this.recentActions = [];
    this.publicActionHistory = [];
    this.replayHints = [];

    for (let i = 0; i < MAX_PLAYERS; i++) {
      const player = this.players[i];
      this.hands.set(player.id, sortCards(dealt[i], this.currentLevel));
    }

    this.state = {
      roomId: this.id,
      ownerId: this.ownerId,
      spectators: this.getSpectatorList(),
      phase: GamePhase.Waiting,
      currentLevel: this.currentLevel,
      teamLevels: [...this.teamLevels],
      leadingTeam: this.leadingTeam,
      players: this.players.map((p, i) => ({
        id: p.id,
        name: p.name,
        level: p.level,
        seatIndex: i,
        cardCount: this.hands.get(p.id)?.length || 0,
        isAI: p.isAI,
        isReady: p.isAI,
        isOnline: true,
      })),
      currentPlayerIndex: 0,
      actionDeadline: null,
      lastPlay: null,
      lastPlayPlayerIndex: -1,
      passCount: 0,
      tributeTo: null,
      tributeCard: null,
      returnTributeCards: null,
      tributeExchanges: [],
      tributeResisted: false,
      tributeLeadPlayerId: null,
      redHeartIndex: -1,
      roundNumber: this.roundNumber,
    };

    this.emitHands();
    if (previousRankings.length === MAX_PLAYERS) {
      this.startTributePhase(previousRankings);
    } else {
      this.startPlayingPhase(Math.floor(Math.random() * MAX_PLAYERS));
    }
  }

  getHand(playerId: string): Card[] {
    return [...(this.hands.get(playerId) || [])];
  }

  syncWaitingState() {
    this.state = {
      roomId: this.id,
      ownerId: this.ownerId,
      spectators: this.getSpectatorList(),
      phase: GamePhase.Waiting,
      currentLevel: this.currentLevel,
      teamLevels: [...this.teamLevels],
      leadingTeam: this.leadingTeam,
      players: this.players.map(p => ({
        id: p.id,
        name: p.name,
        level: p.level,
        seatIndex: this.seatAssignments.indexOf(p.id),
        cardCount: this.hands.get(p.id)?.length || 0,
        isAI: p.isAI,
        isReady: p.isAI,
        isOnline: true,
      })),
      currentPlayerIndex: 0,
      actionDeadline: null,
      lastPlay: null,
      lastPlayPlayerIndex: -1,
      passCount: 0,
      tributeTo: null,
      tributeCard: null,
      returnTributeCards: null,
      tributeExchanges: [],
      tributeResisted: false,
      tributeLeadPlayerId: null,
      redHeartIndex: -1,
      roundNumber: this.roundNumber,
    };

    this.broadcastState();
  }

  private lockSeatsForGame() {
    const orderedPlayers = this.seatAssignments
      .map(playerId => this.players.find(player => player.id === playerId) || null)
      .filter((player): player is { id: string; name: string; level: number; socket: any; isAI: boolean } => player !== null);
    if (orderedPlayers.length === MAX_PLAYERS) this.players = orderedPlayers;
  }

  private startPlayingPhase(leadPlayerIndex: number = 0) {
    if (!this.state) return;
    this.roundReplay = [
      `本局级牌：${this.replayRank(this.currentLevel)}`,
      '起始手牌（进贡、还贡完成后）',
      ...this.players.map(player => `${player.name}：${sortCards(
        this.hands.get(player.id) || [], this.currentLevel,
      ).map(card => this.replayCard(card)).join(' ')}`),
      '',
      '出牌记录',
    ];
    this.state.phase = GamePhase.Playing;
    this.state.currentPlayerIndex = leadPlayerIndex;
    this.broadcastState();
    this.startTurn();
  }

  private startTributePhase(previousRankings: { playerId: string; rank: number }[]) {
    if (!this.state) return;
    const first = previousRankings.find(item => item.rank === 1);
    const second = previousRankings.find(item => item.rank === 2);
    const last = previousRankings.find(item => item.rank === 4);
    if (!first || !second || !last) {
      this.startPlayingPhase(0);
      return;
    }

    const firstSeat = this.players.findIndex(player => player.id === first.playerId);
    const firstTeam = getTeam(firstSeat);
    const isDoubleDown = getTeam(this.players.findIndex(player => player.id === second.playerId)) === firstTeam;
    // Double-down losers are tied, so there is no third-place player.
    const contributors = isDoubleDown
      ? previousRankings.filter(item => item.playerId !== first.playerId && item.playerId !== second.playerId)
      : [last];
    const contributorHands = contributors.flatMap(item => this.hands.get(item.playerId) || []);

    this.state.phase = GamePhase.Tribute;
    this.state.tributeResisted = canResistTribute(contributorHands);
    this.state.tributeLeadPlayerId = this.state.tributeResisted ? first.playerId : null;

    if (this.state.tributeResisted) {
      this.state.currentPlayerIndex = firstSeat;
      this.broadcastEvent('tribute_resisted', {
        playerIds: contributors.map(item => item.playerId),
        leadPlayerId: first.playerId,
      });
      this.startPlayingPhase(firstSeat);
      return;
    }

    const tributeCards = contributors.map(contributor => ({
      contributor,
      card: selectTributeCard(this.hands.get(contributor.playerId) || [], this.currentLevel),
    }));
    if (tributeCards.some(item => !item.card)) {
      this.startPlayingPhase(firstSeat);
      return;
    }

    let pairings: Array<{ fromPlayerId: string; toPlayerId: string; card: Card }>;
    if (!isDoubleDown) {
      pairings = [{ fromPlayerId: last.playerId, toPlayerId: first.playerId, card: tributeCards[0].card! }];
    } else {
      const [left, right] = tributeCards as [
        { contributor: { playerId: string; rank: number }; card: Card },
        { contributor: { playerId: string; rank: number }; card: Card },
      ];
      const leftRank = effectiveRank(left.card.rank, this.currentLevel);
      const rightRank = effectiveRank(right.card.rank, this.currentLevel);
      let larger = left;
      let smaller = right;
      if (rightRank > leftRank) {
        larger = right;
        smaller = left;
      } else if (rightRank === leftRank) {
        // When both tribute cards have the same point, the upper winner's next seat
        // contributes to the upper winner; the other contributor goes to second place.
        const preferredSeat = (firstSeat + 1) % MAX_PLAYERS;
        if (this.players.findIndex(player => player.id === right.contributor.playerId) === preferredSeat) {
          larger = right;
          smaller = left;
        }
      }
      pairings = [
        { fromPlayerId: larger.contributor.playerId, toPlayerId: first.playerId, card: larger.card },
        { fromPlayerId: smaller.contributor.playerId, toPlayerId: second.playerId, card: smaller.card },
      ];
    }

    this.state.tributeLeadPlayerId = pairings[0].fromPlayerId;
    this.state.tributeExchanges = pairings.map(pairing => ({
      fromPlayerId: pairing.fromPlayerId,
      toPlayerId: pairing.toPlayerId,
      tributeCard: pairing.card,
      returnCard: null,
    }));
    this.state.tributeTo = this.players.findIndex(player => player.id === pairings[0].toPlayerId);
    this.state.tributeCard = pairings[0].card;

    for (const exchange of this.state.tributeExchanges) {
      this.transferCard(exchange.fromPlayerId, exchange.toPlayerId, exchange.tributeCard);
    }
    this.state.phase = GamePhase.ReturnTribute;
    this.updatePlayerCardCount();
    this.emitHands();
    this.broadcastEvent('tribute_given', { exchanges: this.state.tributeExchanges });
    this.advanceReturnTribute();
  }

  returnTribute(playerId: string, card: Card): { success: boolean; error?: string } {
    if (!this.state || this.state.phase !== GamePhase.ReturnTribute) {
      return { success: false, error: '当前不在还贡阶段' };
    }
    const exchange = this.state.tributeExchanges.find(item => item.returnCard === null);
    if (!exchange || exchange.toPlayerId !== playerId) {
      return { success: false, error: '还没有轮到你还贡' };
    }
    const hand = this.hands.get(playerId) || [];
    const actualCard = hand.find(item => item.id === card?.id);
    if (!actualCard) return { success: false, error: '手牌中没有这张牌' };
    if (!isValidReturnTributeCard(actualCard, this.currentLevel)) {
      return { success: false, error: '还贡只能选择牌点不超过10的牌' };
    }

    if (this.turnTimer) {
      clearTimeout(this.turnTimer);
      this.turnTimer = null;
    }
    this.finishReturnTribute(exchange, actualCard);
    return { success: true };
  }

  private advanceReturnTribute() {
    if (!this.state || this.state.phase !== GamePhase.ReturnTribute) return;
    const exchange = this.state.tributeExchanges.find(item => item.returnCard === null);
    if (!exchange) {
      this.completeTribute();
      return;
    }

    const recipientIndex = this.players.findIndex(player => player.id === exchange.toPlayerId);
    const recipient = this.players[recipientIndex];
    const trusteed = this.isTrusteed(recipient);
    this.state.currentPlayerIndex = recipientIndex;
    this.state.actionDeadline = recipient.isAI || trusteed ? null : Date.now() + RETURN_TRIBUTE_TIMEOUT;
    this.broadcastState();
    if (recipient.isAI) {
      setTimeout(() => this.autoReturnTribute(exchange), 350);
    } else if (trusteed) {
      // Route through turnTimer so a reconnect can cancel the auto-return.
      this.turnTimer = setTimeout(() => this.autoReturnTribute(exchange), 350);
    } else {
      this.turnTimer = setTimeout(() => this.autoReturnTribute(exchange), RETURN_TRIBUTE_TIMEOUT);
    }
  }

  private autoReturnTribute(exchange: TributeExchange) {
    if (!this.state || this.state.phase !== GamePhase.ReturnTribute || exchange.returnCard !== null) return;
    const card = selectReturnTributeCard(this.hands.get(exchange.toPlayerId) || [], this.currentLevel);
    if (!card) {
      this.broadcastEvent('error', { message: '没有符合≤10条件的还贡牌，无法继续还贡；请退出并重新创建房间' });
      return;
    }
    this.finishReturnTribute(exchange, card);
  }

  private finishReturnTribute(exchange: TributeExchange, card: Card) {
    if (!this.state) return;
    exchange.returnCard = card;
    this.transferCard(exchange.toPlayerId, exchange.fromPlayerId, card);
    this.state.returnTributeCards = this.state.tributeExchanges
      .map(item => item.returnCard)
      .filter((item): item is Card => item !== null);
    this.updatePlayerCardCount();
    this.emitHands();
    this.broadcastEvent('tribute_returned', {
      fromPlayerId: exchange.toPlayerId,
      toPlayerId: exchange.fromPlayerId,
      card,
    });
    this.advanceReturnTribute();
  }

  private completeTribute() {
    if (!this.state) return;
    if (this.turnTimer) {
      clearTimeout(this.turnTimer);
      this.turnTimer = null;
    }
    const leadIndex = Math.max(0, this.players.findIndex(player => player.id === this.state!.tributeLeadPlayerId));
    this.emitHands();
    this.startPlayingPhase(leadIndex);
  }

  private transferCard(fromPlayerId: string, toPlayerId: string, card: Card) {
    const fromHand = this.hands.get(fromPlayerId) || [];
    const cardIndex = fromHand.findIndex(item => item.id === card.id);
    if (cardIndex < 0) return;
    const [transferred] = fromHand.splice(cardIndex, 1);
    this.hands.set(fromPlayerId, sortCards(fromHand, this.currentLevel));
    this.hands.set(toPlayerId, sortCards([...(this.hands.get(toPlayerId) || []), transferred], this.currentLevel));
  }

  private startTurn() {
    if (!this.state) return;
    const generation = ++this.turnGeneration;
    this.hintCycle = undefined;
    this.preparedPlay = undefined;
    if (this.turnTimer) clearTimeout(this.turnTimer);
    this.turnTimer = null;

    const currentPlayer = this.players[this.state.currentPlayerIndex];
    this.state.actionDeadline = null;
    this.broadcastState();
    // A disconnected human's seat is temporarily played by the room AI.
    if (currentPlayer.isAI || this.isTrusteed(currentPlayer)) {
      // Only automated seats need a fallback when a model stalls.
      this.turnTimer = setTimeout(() => this.handleTimeout(), TURN_TIMEOUT);
      setTimeout(() => { if (this.turnGeneration === generation) void this.aiPlay(); }, 500);
    }
  }

  getPlayDeclarations(playerId: string, cards: Card[]): CardPattern[] {
    if (!this.state || this.state.phase !== GamePhase.Playing || this.players[this.state.currentPlayerIndex]?.id !== playerId) return [];
    if (!Array.isArray(cards) || new Set(cards.map(card => card.id)).size !== cards.length) return [];
    const hand = this.hands.get(playerId) || [];
    const actual = cards.map(card => hand.find(item => item.id === card.id));
    if (actual.some(card => !card)) return [];
    return declarePatterns(actual as Card[], this.currentLevel).filter(pattern => canBeat(pattern, this.state!.lastPlay, this.currentLevel));
  }

  playCards(playerId: string, cards: Card[], declaration?: { type: PatternType; rank: Rank }): { success: boolean; error?: string } {
    if (!this.state || this.state.phase !== GamePhase.Playing) {
      return { success: false, error: '游戏未在进行中' };
    }

    const playerIdx = this.players.findIndex(p => p.id === playerId);
    if (playerIdx !== this.state.currentPlayerIndex) {
      return { success: false, error: '不是你的回合' };
    }

    const hand = this.hands.get(playerId) || [];
    if (!Array.isArray(cards) || cards.length === 0) return { success: false, error: '请先选牌' };

    if (new Set(cards.map(card => card.id)).size !== cards.length) return { success: false, error: '不能重复选择同一张牌' };
    const handCardIds = new Set(hand.map(c => c.id));
    for (const c of cards) {
      if (!handCardIds.has(c.id)) {
        return { success: false, error: '手牌中没有这张牌' };
      }
    }

    cards = cards.map(card => hand.find(item => item.id === card.id)!);
    const pattern = declaration
      ? this.getPlayDeclarations(playerId, cards).find(item => item.type === declaration.type && item.rank === declaration.rank)
      : identifyPattern(cards, this.state.currentLevel);
    if (!pattern) {
      return { success: false, error: '无效的牌型' };
    }

    const isFreePlay = canFreePlay(this.state.lastPlay, this.state.passCount);
    if (!isFreePlay && this.state.lastPlay) {
      if (!canBeat(pattern, this.state.lastPlay, this.state.currentLevel)) {
        return { success: false, error: '打不过上家的牌' };
      }
    }

    if (this.turnTimer) { clearTimeout(this.turnTimer); this.turnTimer = null; }
    for (const c of cards) {
      const idx = hand.findIndex(h => h.id === c.id);
      if (idx >= 0) hand.splice(idx, 1);
    }
    this.hands.set(playerId, hand);

    this.state.lastPlay = pattern;
    this.state.lastPlayPlayerIndex = playerIdx;
    this.state.passCount = 0;
    this.recordAiAction({
      seatIndex: playerIdx,
      action: 'play',
      pattern,
    });

    this.updatePlayerCardCount();
    this.broadcastEvent('player_played', {
      playerId,
      playerName: this.players[playerIdx].name,
      pattern,
    });
    this.emitHandToPlayer(playerId);

    const previousReport = this.reportedCounts.get(playerId);
    if (hand.length > 0 && hand.length <= 10
      && (previousReport === undefined || (hand.length <= 6 && previousReport > 6))) {
      this.reportedCounts.set(playerId, hand.length);
      this.broadcastEvent('card_count_report', { playerId, count: hand.length });
    }

    if (hand.length === 0) {
      const rank = this.rankings.length + 1;
      this.rankings.push({ playerId, rank });
      this.broadcastEvent('player_finish', { playerId, playerName: this.players[playerIdx].name, rank });

      const doubleWin = this.rankings.length === 2
        && getTeam(this.players.findIndex(p => p.id === this.rankings[0].playerId))
          === getTeam(this.players.findIndex(p => p.id === this.rankings[1].playerId));
      if (doubleWin || this.rankings.length >= MAX_PLAYERS - 1) {
        this.endRound();
        return { success: true };
      }

      // Keep the finishing play on the table. If nobody can beat it, the
      // finishing player's partner catches the trick and leads next.
      this.advanceTurn();
      this.broadcastState();
      this.startTurn();
      return { success: true };
    }

    this.advanceTurn();
    this.broadcastState();
    this.startTurn();
    return { success: true };
  }

  handlePass(playerId: string): { success: boolean; error?: string } {
    if (!this.state || this.state.phase !== GamePhase.Playing) return { success: false, error: '游戏未在进行中' };
    if (this.players[this.state.currentPlayerIndex]?.id !== playerId) return { success: false, error: '不是你的回合' };

    if (!this.state.lastPlay) {
      return { success: false, error: '首轮必须出牌' };
    }

    if (this.turnTimer) { clearTimeout(this.turnTimer); this.turnTimer = null; }

    this.state.passCount++;
    const playerIdx = this.players.findIndex(player => player.id === playerId);
    this.recordAiAction({
      seatIndex: playerIdx,
      action: 'pass',
    });
    this.broadcastEvent('player_pass', { playerId });

    const trickWinnerIndex = this.state.lastPlayPlayerIndex;
    const trickWinnerFinished = this.hasPlayerFinished(trickWinnerIndex);
    const trickCleared = this.state.passCount >= this.getPassesNeededToClearTrick();
    if (trickCleared) {
      this.clearCurrentTrick();
    }

    if (trickCleared && trickWinnerFinished) {
      this.state.currentPlayerIndex = this.getCatchWindPlayerIndex(trickWinnerIndex);
    } else {
      this.advanceTurn();
    }
    this.broadcastState();
    this.startTurn();
    return { success: true };
  }

  private advanceTurn() {
    if (!this.state) return;
    for (let offset = 1; offset <= MAX_PLAYERS; offset++) {
      const next = (this.state.currentPlayerIndex + offset) % MAX_PLAYERS;
      const player = this.players[next];
      if (player && !this.rankings.some(r => r.playerId === player.id)) {
        this.state.currentPlayerIndex = next;
        return;
      }
    }
  }

  private getActivePlayerCount(): number {
    return MAX_PLAYERS - this.rankings.length;
  }

  private getPassesNeededToClearTrick(): number {
    const lastPlayerFinished = this.hasPlayerFinished(this.state?.lastPlayPlayerIndex ?? -1);
    return Math.max(1, this.getActivePlayerCount() - (lastPlayerFinished ? 0 : 1));
  }

  private hasPlayerFinished(playerIndex: number): boolean {
    if (playerIndex < 0 || playerIndex >= this.players.length) return false;
    return this.rankings.some(ranking => ranking.playerId === this.players[playerIndex].id);
  }

  private getCatchWindPlayerIndex(finishedPlayerIndex: number): number {
    const partnerIndex = (finishedPlayerIndex + 2) % MAX_PLAYERS;
    if (!this.hasPlayerFinished(partnerIndex)) return partnerIndex;

    // The partner may already have gone out. In that case continue clockwise
    // from the partner to the first player who is still in the round.
    let next = (partnerIndex + 1) % MAX_PLAYERS;
    while (this.hasPlayerFinished(next)) {
      next = (next + 1) % MAX_PLAYERS;
    }
    return next;
  }

  private clearCurrentTrick() {
    if (!this.state) return;
    this.state.lastPlay = null;
    this.state.lastPlayPlayerIndex = -1;
    this.state.passCount = 0;
  }

  private replayRank(rank: number): string {
    const labels: Record<number, string> = {
      [Rank.Jack]: 'J', [Rank.Queen]: 'Q', [Rank.King]: 'K', [Rank.Ace]: 'A',
      [Rank.SmallJoker]: '小王', [Rank.BigJoker]: '大王',
    };
    return labels[rank] || String(rank);
  }

  private replayCard(card: Card): string {
    if (isJoker(card)) return this.replayRank(card.rank);
    const suits: Record<Suit, string> = {
      [Suit.Spade]: '♠️', [Suit.Heart]: '♥️', [Suit.Club]: '♣️', [Suit.Diamond]: '♦️',
    };
    const level = card.rank === this.currentLevel
      ? card.suit === Suit.Heart ? '（级牌·逢人配）' : '（级牌）'
      : '';
    return `${suits[card.suit]}${this.replayRank(card.rank)}${level}`;
  }

  private recordAiAction(action: AiRecentAction) {
    this.recentActions = [...this.recentActions.slice(-11), action];
    this.publicActionHistory.push(action);
    // Any actual action invalidates the previous plan; aiPlay installs a new
    // one only after a successful, unchanged model decision.
    this.aiStrategyMemory.delete(this.players[action.seatIndex]?.id);
    const playerName = this.players[action.seatIndex]?.name || '未知玩家';
    if (action.action === 'pass') {
      this.roundReplay.push(`${playerName}：不出`);
      return;
    }
    if (!action.pattern) return;
    const pattern = action.pattern;
    const resolvedRank = (card: Card) =>
      pattern.substitutions?.find(item => item.id === card.id)?.rank ?? card.rank;
    // Show the triple first in a full house (555KK), sequences from low to high.
    const ordered = [...pattern.cards].sort((a, b) => pattern.type === PatternType.TriplePair
      ? Number(resolvedRank(b) === pattern.rank) - Number(resolvedRank(a) === pattern.rank)
        || resolvedRank(a) - resolvedRank(b)
      : resolvedRank(a) - resolvedRank(b));
    const text = ordered.map(card => {
      const substitution = pattern.substitutions?.find(item => item.id === card.id);
      return this.replayCard(card) + (substitution
        ? `→${this.replayCard(substitution)}` : '');
    }).join(' ');
    this.roundReplay.push(`${playerName}：${text}`);
  }

  private getAiDecisionContext(playerIdx: number): AiDecisionContext {
    const partnerSeatIndex = (playerIdx + 2) % MAX_PLAYERS;
    return {
      strategyMemory: this.aiStrategyMemory.get(this.players[playerIdx]?.id),
      selfSeatIndex: playerIdx,
      partnerSeatIndex,
      lastPlayPlayerIndex: this.state?.lastPlayPlayerIndex ?? -1,
      roundNumber: this.roundNumber,
      teamLevels: [...this.teamLevels] as [number, number],
      leadingTeam: this.leadingTeam,
      players: this.players.map((player, seatIndex) => ({
        seatIndex,
        // Every player starts play with 27 cards after tribute. Counts can be
        // inferred from public plays even before a count announcement.
        cardCount: 27 - this.publicActionHistory.reduce((count, action) =>
          count + (action.seatIndex === seatIndex && action.action === 'play'
            ? action.pattern?.cards.length || 0 : 0), 0),
        finishRank: this.rankings.find(item => item.playerId === player.id)?.rank || null,
        relation: seatIndex === playerIdx
          ? 'self'
          : seatIndex === partnerSeatIndex
            ? 'partner'
            : 'opponent',
      })),
      recentActions: [...this.recentActions],
      actionHistory: [...this.publicActionHistory],
      passCount: this.state?.passCount || 0,
      publicTransfers: [
        ...(this.state?.tributeExchanges || []).map(exchange => ({
          fromSeat: this.players.findIndex(player => player.id === exchange.fromPlayerId),
          toSeat: this.players.findIndex(player => player.id === exchange.toPlayerId),
          card: exchange.tributeCard,
        })),
        ...(this.state?.tributeExchanges || []).flatMap(exchange => exchange.returnCard ? [{
          fromSeat: this.players.findIndex(player => player.id === exchange.toPlayerId),
          toSeat: this.players.findIndex(player => player.id === exchange.fromPlayerId),
          card: exchange.returnCard,
        }] : []),
      ],
    };
  }

  private endRound() {
    if (!this.state) return;
    this.aiStrategyMemory.clear();
    const playedLevel = this.currentLevel;

    if (this.turnTimer) clearTimeout(this.turnTimer);
    this.turnTimer = null;
    const unranked = this.players.filter(p => !this.rankings.some(r => r.playerId === p.id));
    for (const player of unranked) {
      this.rankings.push({ playerId: player.id, rank: MAX_PLAYERS });
    }

    const winner = this.rankings.find(r => r.rank === 1)!;
    const winnerTeam = getTeam(this.players.findIndex(p => p.id === winner.playerId));
    const partner = this.players.find((p, i) =>
      getTeam(i) === winnerTeam && p.id !== winner.playerId
    )!;
    const partnerRank = this.rankings.find(r => r.playerId === partner.id)!.rank;
    const delta = getLevelDelta(partnerRank);

    const result: RoundResult = {
      replay: [...this.roundReplay],
      rankings: this.rankings,
      winnerTeam,
      loserTeam: winnerTeam === 0 ? 1 : 0,
      winnerLevelDelta: delta,
    };

    const passedAce = this.teamLevels[winnerTeam] === Rank.Ace
      && this.currentLevel === Rank.Ace && this.leadingTeam === winnerTeam && partnerRank === 2;
    this.teamLevels[winnerTeam] = Math.min(Rank.Ace, this.teamLevels[winnerTeam] + delta) as Rank;
    this.leadingTeam = winnerTeam as 0 | 1;
    this.currentLevel = this.teamLevels[winnerTeam];
    this.state.currentLevel = this.currentLevel;

    this.state.phase = passedAce ? GamePhase.GameOver : GamePhase.RoundEnd;
    this.consecutiveDoubles[winnerTeam] = partnerRank === 2 ? this.consecutiveDoubles[winnerTeam] + 1 : 0;
    this.consecutiveDoubles[1 - winnerTeam] = 0;
    if (this.competition.tripleDoublePenalty && this.consecutiveDoubles[winnerTeam] === 3 && !passedAce) {
      this.teamLevels[winnerTeam] = Math.max(Rank.Two, this.teamLevels[winnerTeam] - 2);
      this.currentLevel = this.teamLevels[winnerTeam];
      this.state.currentLevel = this.currentLevel;
      result.levelPenalty = 2;
      this.consecutiveDoubles[winnerTeam] = 0;
    }
    const limitReached = (this.competition.maxRounds > 0 && this.roundNumber >= this.competition.maxRounds)
      || (this.competition.maxMinutes > 0 && Date.now() - this.matchStartedAt >= this.competition.maxMinutes * 60000);
    if (passedAce) {
      result.matchWinnerTeam = winnerTeam;
      result.endReason = 'A级双上通关';
    } else if (limitReached && this.teamLevels[0] !== this.teamLevels[1]) {
      result.matchWinnerTeam = this.teamLevels[0] > this.teamLevels[1] ? 0 : 1;
      result.endReason = '达到比赛限制，按级数决胜';
      this.state.phase = GamePhase.GameOver;
    } else if (limitReached) {
      result.endReason = '达到比赛限制，级数相同，下一副加赛';
    }
    try {
      saveRoundReplay({
        roomId: this.id, roundNumber: this.roundNumber, level: playedLevel,
        players: this.players.map((player, seatIndex) => ({ id: player.id, name: player.name, seatIndex })),
        actions: this.publicActionHistory, result, hints: this.replayHints,
      });
    } catch (error) {
      console.error('Failed to save round replay:', error);
    }
    this.broadcastEvent('round_end', result);
    this.state.roundResult = result;
    this.broadcastState();
  }

  startNextRound(requesterId: string): { success: boolean; error?: string } {
    if (!this.state || this.state.phase !== GamePhase.RoundEnd) {
      return { success: false, error: '当前不能开始下一局' };
    }
    if (!this.hasPlayer(requesterId)) {
      return { success: false, error: '只有牌局中的玩家可以开始下一局' };
    }
    this.startGame();
    return { success: true };
  }

  private async aiPlay(useModel = this.aiUseLLM) {
    if (!this.state) return;
    const generation = this.turnGeneration;
    const decisionStarted = performance.now();
    let decisionFailed = false;
    try {
      const expectedState = this.state;
      const expectedRound = this.roundNumber;
      let plan: AiStrategyPlan | undefined;
      let executed = false;
      let trace: AiDecisionTrace | undefined;
      const actionIndex = this.publicActionHistory.length;
      const playerIdx = this.state.currentPlayerIndex;
      const player = this.players[playerIdx];
      const hand = this.hands.get(player.id) || [];

      const isFreePlay = canFreePlay(this.state.lastPlay, this.state.passCount);
      const context = this.getAiDecisionContext(playerIdx);
      // Smart rooms analyze every non-forced decision, including follow vs PASS.
      // Rooms may explicitly opt out for deterministic rule-based play.
      const pattern = await findSmartPlay(
            hand,
            this.state.lastPlay,
            isFreePlay,
            this.state.currentLevel,
            context,
            this.aiModelSelection,
            value => { plan = value; },
            value => { trace = value; },
            { useModel, onLocalReady: action => {
              if (this.turnGeneration === generation) this.preparedPlay = action;
            } },
          );
      // Ignore a delayed model response if the round or active player changed.
      if (
        !this.state ||
        this.state !== expectedState ||
        this.turnGeneration !== generation ||
        this.state.phase !== GamePhase.Playing ||
        this.state.currentPlayerIndex !== playerIdx ||
        this.players[playerIdx]?.id !== player.id
      ) {
        return;
      }

      executed = pattern
        ? this.playCards(player.id, pattern.cards, { type: pattern.type, rank: pattern.rank }).success
        : this.handlePass(player.id).success;
      if (!executed) throw new Error('Decision could not be applied to the current trick');
      if (executed && trace) console.info('[AI decision]', JSON.stringify({
        room: this.id, round: expectedRound, seat: playerIdx, action: actionIndex + 1,
        ...trace, played: pattern ? `${pattern.type}:${pattern.rank}` : 'PASS',
      }));
      if (executed && plan && this.roundNumber === expectedRound && this.state?.phase === GamePhase.Playing) {
        this.aiStrategyMemory.set(player.id, {
          ...plan, afterAction: this.publicActionHistory.length,
          executed: pattern ? `${pattern.type}:${pattern.rank}:${pattern.cards.length}` : 'PASS',
        });
      }
    } catch (e) {
      decisionFailed = true;
      console.error('aiPlay error:', e);
      if (generation !== this.turnGeneration || this.state?.phase !== GamePhase.Playing) return;
      if (this.executePreparedPlay()) return;
      // Only reached if the shared evaluator itself failed before providing
      // a usable move. Preserve turn liveness with a legal emergency action.
      this.executeEmergencyPlay();
    } finally {
      recordAiDecision(this.aiUseLLM, performance.now() - decisionStarted, decisionFailed);
    }
  }

  private handleTimeout() {
    if (!this.state || this.state.phase !== GamePhase.Playing) return;
    const player = this.players[this.state.currentPlayerIndex];
    if (!player.isAI && !this.isTrusteed(player)) return;
    ++this.turnGeneration;
    if (!this.executePreparedPlay()) this.executeEmergencyPlay();
  }

  private executeEmergencyPlay() {
    if (!this.state) return;
    const player = this.players[this.state.currentPlayerIndex];
    if (this.state.lastPlay) {
      this.handlePass(player.id);
      return;
    }
    const hand = this.hands.get(player.id) || [];
    const smallest = sortCards(hand, this.currentLevel).at(-1);
    if (smallest) this.playCards(player.id, [smallest]);
  }

  private executePreparedPlay(): boolean {
    if (!this.state || this.preparedPlay === undefined) return false;
    const player = this.players[this.state.currentPlayerIndex];
    const play = this.preparedPlay;
    return play ? this.playCards(player.id, play.cards, { type: play.type, rank: play.rank }).success
      : this.handlePass(player.id).success;
  }

  private updatePlayerCardCount() {
    if (!this.state) return;
    for (const p of this.state.players) {
      p.cardCount = this.hands.get(p.id)?.length || 0;
    }
  }

  broadcastState() {
    if (!this.state) return;
    this.state.spectators = this.getSpectatorList();
    this.state.teamLevels = [...this.teamLevels];
    this.state.leadingTeam = this.leadingTeam;
    const publicState = { ...this.state, players: this.state.players.map(player => {
      const live = this.players.find(p => p.id === player.id);
      return {
        ...player,
        isOnline: live ? live.isAI || !!live.socket : player.isOnline,
        isTrustee: live ? this.isTrusteed(live) : false,
        cardCount: this.reportedCounts.has(player.id) || this.rankings.some(rank => rank.playerId === player.id)
          ? (this.hands.get(player.id)?.length || 0) : -1,
        reportedCardCount: this.reportedCounts.get(player.id),
      };
    }) };
    this.emitToAll('game_state', publicState);
    this.emitSpectatorHands();
  }

  private broadcastEvent(event: string, data: any) {
    this.emitToAll(event, data);
  }

  private emitToAll(event: string, data: any) {
    for (const p of this.players) {
      if (!p.isAI && p.socket) {
        try { p.socket.emit(event, data); } catch (e) {}
      }
    }
    for (const spectator of this.spectators.values()) {
      if (spectator.socket) {
        try { spectator.socket.emit(event, data); } catch (e) {}
      }
    }
  }

  private emitHands() {
    for (const p of this.players) {
      if (!p.isAI) {
        this.emitHandToPlayer(p.id);
      }
    }
  }

  private emitSpectatorHands() {
    if (this.spectators.size === 0) return;
    const hands: SpectatorHands = {};
    for (const player of this.players) {
      hands[player.id] = this.getHand(player.id);
    }
    for (const spectator of this.spectators.values()) {
      if (!spectator.socket) continue;
      try { spectator.socket.emit('spectator_hands', hands); } catch (e) {}
    }
  }

  private emitHandToPlayer(playerId: string) {
    const player = this.players.find(p => p.id === playerId);
    if (!player || player.isAI || !player.socket) return;
    try {
      player.socket.emit('your_cards', this.getHand(playerId));
    } catch (e) {}
  }

  toRoomInfo() {
    return {
      id: this.id,
      name: this.name,
      ownerId: this.ownerId,
      roomCode: this.id.slice(0, 8).toUpperCase(),
      phase: this.state?.phase || GamePhase.Waiting,
      spectatorCount: this.spectators.size,
      playerCount: this.players.filter(p => !p.isAI).length,
      maxPlayers: MAX_PLAYERS,
      level: this.currentLevel,
      hasPassword: !!this.password,
      aiCount: this.players.filter(p => p.isAI).length,
      aiProvider: this.aiModelSelection.provider,
      aiModel: this.aiModelSelection.model,
    };
  }

  private getSpectatorList(): SpectatorInfo[] {
    return Array.from(this.spectators.values(), spectator => ({
      id: spectator.id,
      name: spectator.name,
    }));
  }
}
