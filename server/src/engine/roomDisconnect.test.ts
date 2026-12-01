import assert from 'node:assert/strict';
import test from 'node:test';
import { GameRoom } from '../services/GameRoom';
import { RoomManager } from '../services/RoomManager';
import { GamePhase } from '../../../shared/types';
import { createDeck } from './card';
import { identifyPattern } from './patterns';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function setup() {
  const room = new GameRoom('disconnect-test', 'p0');
  const sockets = Array.from({ length: 4 }, () => ({ emit() {} }));
  sockets.forEach((socket, i) => room.addPlayer(`p${i}`, `P${i}`, 2, socket));
  room.startGame();
  return { room, sockets };
}

/** Local-only AI so trusteeship tests never touch the LLM network path. */
function setupTrusteeRoom(name: string) {
  const room = new GameRoom(name, 'p0', '', { provider: 'local', model: 'test' }, false);
  const sockets = Array.from({ length: 4 }, () => {
    const events: Array<{ event: string; data: any }> = [];
    return { events, emit(event: string, data: any) { events.push({ event, data }); } };
  });
  sockets.forEach((socket, i) => room.addPlayer(`p${i}`, `P${i}`, 2, socket));
  room.startGame();
  return { room, sockets };
}

function lastGameState(socket: { events: Array<{ event: string; data: any }> }) {
  const states = socket.events.filter(entry => entry.event === 'game_state');
  return states[states.length - 1].data;
}

test('finished player disconnect preserves seats and catch wind, then rejoining restores socket', () => {
  const { room, sockets } = setup();
  try {
    const card = createDeck()[0];
    room.rankings = [{ playerId: 'p0', rank: 1 }];
    room.hands.set('p0', []);
    room.state!.lastPlay = identifyPattern([card], 2)!;
    room.state!.lastPlayPlayerIndex = 0;
    room.state!.currentPlayerIndex = 1;
    assert.equal(room.removePlayer('p0', sockets[0]), true);
    assert.deepEqual(room.players.map(p => p.id), ['p0', 'p1', 'p2', 'p3']);
    const timer = room.turnTimer;
    assert.equal(room.playCards('p1', []).success, false);
    assert.equal(room.handlePass('p2').success, false);
    assert.equal(room.turnTimer, timer);
    assert.equal(room.state!.passCount, 0);
    for (const id of ['p1', 'p2', 'p3']) assert.equal(room.handlePass(id).success, true);
    assert.equal(room.state!.currentPlayerIndex, 2);
    assert.equal(room.state!.lastPlay, null);
    assert.equal(room.turnTimer, null);
    const replacement = { emit() {} };
    room.addPlayer('p0', 'P0', 2, replacement);
    assert.equal(room.removePlayer('p0', sockets[0]), false);
    assert.equal(room.players[0].socket, replacement);
    assert.equal(room.rankings[0].playerId, 'p0');
  } finally { room.clearPlayers(); }
});

test('connected humans wait indefinitely on both a lead and a follow', () => {
  const { room } = setup();
  try {
    const player = room.players[room.state!.currentPlayerIndex];
    assert.equal(room.turnTimer, null);
    assert.equal(room.state!.actionDeadline, null);
    assert.equal(room.playCards(player.id, []).success, false);
    const card = room.getHand(player.id)[0];
    assert.equal(room.playCards(player.id, [card, card]).success, false);
    assert.equal(room.playCards(player.id, [card]).success, true);
    assert.equal(room.turnTimer, null);
    assert.equal(room.state!.actionDeadline, null);
    const follower = room.players[room.state!.currentPlayerIndex];
    assert.equal(room.handlePass(follower.id).success, true);
  } finally { room.clearPlayers(); }
});

test('AI watchdog executes the prepared interception and clears it for the next turn', () => {
  const { room } = setup();
  try {
    const deck = createDeck();
    const self = room.state!.currentPlayerIndex, player = room.players[self];
    player.isAI = true;
    room.hands.set(player.id, [deck[4], deck[5]]);
    room.state!.lastPlay = identifyPattern([deck[2]], 2)!;
    room.state!.lastPlayPlayerIndex = (self + 3) % 4;
    const internals = room as unknown as {
      preparedPlay: ReturnType<typeof identifyPattern> | undefined;
      handleTimeout(): void;
    };
    internals.preparedPlay = identifyPattern([deck[4]], 2);
    internals.handleTimeout();
    assert.equal(room.state!.lastPlayPlayerIndex, self);
    assert.deepEqual(room.getHand(player.id).map(c => c.id), [deck[5].id]);
    assert.equal(internals.preparedPlay, undefined);
  } finally { room.clearPlayers(); }
});

test('waiting room departure still frees the seat', () => {
  const room = new GameRoom('waiting-test', 'p0');
  room.addPlayer('p0', 'P0', 2, null);
  room.removePlayer('p0');
  assert.equal(room.getPlayerCount(), 0);
});

test('invited players can choose the inviter partner or either opponent seat', () => {
  const room = new GameRoom('invite-seat-test', 'owner');
  room.addPlayer('owner', 'Owner', 2, null);
  const partner = room.resolveInviteSeat('owner', 'partner');
  assert.deepEqual(partner, { success: true, seatIndex: 2 });
  assert.equal(room.addPlayer('friend', 'Friend', 2, null, false, partner.seatIndex), 2);
  assert.match(room.resolveInviteSeat('owner', 'partner').error || '', /同队座位已被占用/);

  const firstOpponent = room.resolveInviteSeat('owner', 'opponent');
  assert.deepEqual(firstOpponent, { success: true, seatIndex: 1 });
  assert.equal(room.addPlayer('opponent-1', 'Opponent 1', 2, null, false, firstOpponent.seatIndex), 1);
  const secondOpponent = room.resolveInviteSeat('owner', 'opponent');
  assert.deepEqual(secondOpponent, { success: true, seatIndex: 3 });
  assert.equal(room.addPlayer('opponent-2', 'Opponent 2', 2, null, false, secondOpponent.seatIndex), 3);
  assert.match(room.resolveInviteSeat('owner', 'opponent').error || '', /两个对手座位都已被占用/);
  room.clearPlayers();
});

test('LLM is default and AI turns retain the 90-second watchdog', () => {
  const room = new GameRoom('ai-timeout-test', 'p0');
  assert.equal(room.aiUseLLM, true);
  room.addPlayer('p0', 'P0', 2, null);
  room.fillWithAI();
  room.startGame();
  try {
    if (room.turnTimer) clearTimeout(room.turnTimer);
    const aiIndex = room.players.findIndex(player => player.isAI);
    room.state!.currentPlayerIndex = aiIndex;
    (room as unknown as { startTurn(): void }).startTurn();
    assert.ok(room.turnTimer);
    assert.equal(room.state!.actionDeadline, null);
  } finally { room.clearPlayers(); }
});

test('disconnecting on your turn hands the seat to AI trusteeship', async () => {
  const { room, sockets } = setupTrusteeRoom('trustee-play-test');
  try {
    const current = room.state!.currentPlayerIndex;
    const playerId = room.players[current].id;
    const handBefore = room.getHand(playerId).length;
    assert.equal(room.removePlayer(playerId, sockets[current]), true);
    assert.equal(lastGameState(sockets[(current + 1) % 4]).players[current].isTrustee, true);
    // The scheduled AI decision fires well before the 90-second watchdog.
    await sleep(900);
    const acted = room.state!.currentPlayerIndex !== current
      || room.getHand(playerId).length !== handBefore;
    assert.ok(acted, 'the trusteed AI should have acted for the disconnected player');
  } finally { room.clearPlayers(); }
});

test('rejoining before the AI acts returns control to the human', async () => {
  const { room, sockets } = setupTrusteeRoom('trustee-rejoin-test');
  try {
    const current = room.state!.currentPlayerIndex;
    const playerId = room.players[current].id;
    const handBefore = room.getHand(playerId).length;
    assert.equal(room.removePlayer(playerId, sockets[current]), true);
    // Reconnect immediately, before the 500ms trusteeship decision fires.
    room.addPlayer(playerId, 'PX', 2, { emit() {} });
    assert.equal(lastGameState(sockets[(current + 1) % 4]).players[current].isTrustee, false);
    await sleep(900);
    assert.equal(room.state!.currentPlayerIndex, current, 'the turn should still wait for the human');
    assert.equal(room.getHand(playerId).length, handBefore);
    assert.equal(room.turnTimer, null);
    assert.equal(room.state!.actionDeadline, null);
  } finally { room.clearPlayers(); }
});

test('a trusteed recipient auto-returns the tribute', async () => {
  const { room, sockets } = setupTrusteeRoom('trustee-tribute-test');
  try {
    const recipient = room.players[0];
    const contributor = room.players[1];
    room.state!.phase = GamePhase.ReturnTribute;
    room.state!.tributeExchanges = [{
      fromPlayerId: contributor.id,
      toPlayerId: recipient.id,
      tributeCard: createDeck()[0],
      returnCard: null,
    }];
    assert.equal(room.removePlayer(recipient.id, sockets[0]), true);
    await sleep(600);
    assert.ok(room.state!.tributeExchanges[0].returnCard, 'the trustee should have auto-returned the tribute');
  } finally { room.clearPlayers(); }
});

test('an empty in-progress room survives the grace window', async () => {
  const manager = new RoomManager({ emit() {} } as any);
  const room = manager.createRoom('grace-test', 'p0', '', { provider: 'local', model: 'test' }, false);
  const socket = { emit() {} };
  room.addPlayer('p0', 'P0', 2, socket);
  room.fillWithAI();
  room.startGame();
  try {
    room.removePlayer('p0', socket);
    manager.scheduleEmptyRoomCleanup(room, 60);
    assert.equal(manager.getRoom(room.id), room, 'the room should stay alive during the grace window');
    await sleep(150);
    assert.equal(manager.getRoom(room.id), undefined, 'the empty room should be destroyed after the grace window');
  } finally {
    manager.destroyRoom(room);
  }
});

test('a rejoin within the grace window cancels the scheduled cleanup', async () => {
  const manager = new RoomManager({ emit() {} } as any);
  const room = manager.createRoom('grace-cancel-test', 'p0', '', { provider: 'local', model: 'test' }, false);
  const socket = { emit() {} };
  room.addPlayer('p0', 'P0', 2, socket);
  room.fillWithAI();
  room.startGame();
  try {
    room.removePlayer('p0', socket);
    manager.scheduleEmptyRoomCleanup(room, 60);
    manager.cancelEmptyRoomCleanup(room);
    await sleep(150);
    assert.equal(manager.getRoom(room.id), room, 'the room should survive when the cleanup is cancelled');
  } finally {
    manager.destroyRoom(room);
  }
});
