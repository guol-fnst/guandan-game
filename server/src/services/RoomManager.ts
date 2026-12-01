import type { Server } from 'socket.io';
import { GameRoom } from './GameRoom';
import { AiModelSelection, RoomInfo } from '../../../shared/types';
import { DEFAULT_AI_SELECTION } from '../engine/llmAi';

/** How long an in-progress room stays alive after its last human disconnects. */
const EMPTY_ROOM_GRACE_MS = 5 * 60 * 1000;

export class RoomManager {
  private rooms: Map<string, GameRoom> = new Map();

  constructor(private io: Server) {}

  createRoom(
    name: string,
    ownerId: string,
    password: string = '',
    aiModelSelection: AiModelSelection = DEFAULT_AI_SELECTION,
    aiUseLLM: boolean = true,
  ): GameRoom {
    const room = new GameRoom(name, ownerId, password, aiModelSelection, aiUseLLM);
    this.rooms.set(room.id, room);
    return room;
  }

  getRoom(id: string): GameRoom | undefined {
    return this.rooms.get(id);
  }

  removeRoom(id: string) {
    this.rooms.delete(id);
  }

  getRoomList(): RoomInfo[] {
    return Array.from(this.rooms.values())
      .filter(r => r.getHumanPlayerCount() > 0)
      .map(r => r.toRoomInfo());
  }

  destroyRoom(room: GameRoom) {
    for (const spectatorSocket of room.removeAllSpectators()) {
      spectatorSocket.leave?.(room.id);
      spectatorSocket.currentRoomId = undefined;
      spectatorSocket.emit('spectator_removed');
    }
    room.clearPlayers();
    this.rooms.delete(room.id);
    this.io.emit('room_list', this.getRoomList());
  }

  /** Keep an empty room alive briefly so a dropped player can rejoin their AI-trusteed seat. */
  scheduleEmptyRoomCleanup(room: GameRoom, delayMs: number = EMPTY_ROOM_GRACE_MS) {
    this.cancelEmptyRoomCleanup(room);
    room.emptyRoomCleanupTimer = setTimeout(() => {
      room.emptyRoomCleanupTimer = null;
      if (room.getConnectedHumanCount() === 0 && this.rooms.get(room.id) === room) {
        this.destroyRoom(room);
      }
    }, delayMs);
  }

  cancelEmptyRoomCleanup(room: GameRoom) {
    if (room.emptyRoomCleanupTimer) {
      clearTimeout(room.emptyRoomCleanupTimer);
      room.emptyRoomCleanupTimer = null;
    }
  }
}
