import { getSubmission, isQuestionExcluded } from './answers.js';
import { currentContent } from './snapshot.js';
import { registerScreenCheck } from './screen-check.js';
import { completeMedia } from './media-playback.js';
import { createDeadlineManager } from './deadlines.js';
import { createServer } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { Server } from 'socket.io';
import { createApp } from './app.js';
import { listPlayers, reconnectPlayer } from './players.js';
import { autoPauseForDisconnectedPlayer } from './pause.js';
import { getRoom } from './rooms.js';
import { getSurfaceState, type Audience } from './game.js';

const channel = (roomId: string, audience: Audience) => `lobby:${roomId}:${audience}`;

function scheduleDisconnect(callback: () => void, delay: number) {
  const timer = setTimeout(callback, delay);
  timer.unref();
  return () => clearTimeout(timer);
}

export function createQuizServer(db: DatabaseSync, schedule = scheduleDisconnect) {
  const pending = new Map<string, { questionId: string; cancel: () => void }>();
  const presence = new Map<string, Set<string>>();
  const isPlayerPresent = (roomId: string, playerId: string) => (presence.get(`${roomId}:${playerId}`)?.size ?? 0) > 0;
  // The Host and Wait action always see actual connectivity. Only the search
  // for the next missing responder skips players still within their grace.
  isPlayerPresent.inGrace = (roomId: string, playerId: string, questionId: string) =>
    pending.get(`${roomId}:${playerId}`)?.questionId === questionId;

  function broadcastPresence(roomId: string) {
    const state = getSurfaceState(db, roomId, 'host', Date.now(), isPlayerPresent);
    if (state) {
      io.to(channel(roomId, 'host')).emit('lobby:state', state);
    }
  }
  function broadcast(roomId: string, submittingPlayerId?: string) {
    const active = new Set(listPlayers(db, roomId).map(player => player.id));
    for (const socket of io.sockets.sockets.values()) {
      const identity = socket.data.playerIdentity as { roomId: string; playerId: string } | undefined;
      if (identity?.roomId === roomId && !active.has(identity.playerId)) {
        socket.emit('player:removed', { roomId });
        socket.disconnect(true);
      }
    }
    for (const audience of ['host', 'screen', 'player'] as const) {
      const state = getSurfaceState(db, roomId, audience, Date.now(), isPlayerPresent);
      if (state && audience === 'player' && submittingPlayerId && state.room.state === 'ANSWERING') {
        // Other players' private projections did not change. Keep all submitter tabs in sync.
        for (const id of presence.get(`${roomId}:${submittingPlayerId}`) ?? []) {
          io.sockets.sockets.get(id)?.emit('lobby:state', state);
        }
      } else if (state) io.to(channel(roomId, audience)).emit('lobby:state', state);
      else io.to(channel(roomId, audience)).emit('lobby:error', { error: 'Room no longer exists. The quiz was deleted.' });
    }
  }
  const deadlines = createDeadlineManager(db, broadcast);
  const app = createApp(db, (roomId, submittingPlayerId) => {
    deadlines.sync(roomId);
    broadcast(roomId, submittingPlayerId);
  }, isPlayerPresent, roomId => {
    const questionId = activeQuestion(roomId);
    if (!questionId) return;
    for (const player of listPlayers(db, roomId)) {
      if (!isPlayerPresent(roomId, player.id)) deferPause(roomId, player.id, questionId);
    }
  });
  const server = createServer(app);
  const io = new Server(server);
  registerScreenCheck(io, db);
  function activeQuestion(roomId: string) {
    const active = db.prepare(`SELECT 1 FROM game_sessions WHERE id = ? AND closed_at IS NULL
      AND (state = 'ANSWERING' OR (state = 'QUESTION' AND pre_timer_media_id IS NOT NULL)
        OR (state = 'PAUSED' AND pause_reason = 'player_disconnect'))`).get(roomId);
    if (!active) return;
    const { round, questionIndex } = currentContent(db, roomId);
    return round.questions[questionIndex!].id;
  }

  // A new question gets its own grace even if the previous loss was very recent.
  function deferPause(roomId: string, playerId: string, questionId = activeQuestion(roomId)) {
    if (!questionId || isQuestionExcluded(db, roomId, questionId, playerId)
      || getSubmission(db, roomId, questionId, playerId).submitted) return;
    const key = `${roomId}:${playerId}`;
    pending.get(key)?.cancel();
    const cancel = schedule(() => {
      if (pending.get(key)?.cancel !== cancel) return;
      pending.delete(key);
      if (isPlayerPresent(roomId, playerId) || activeQuestion(roomId) !== questionId) return;
      if (autoPauseForDisconnectedPlayer(db, roomId, playerId)) {
        deadlines.sync(roomId);
        broadcast(roomId);
      }
    }, 3000);
    pending.set(key, { questionId, cancel });
  }

  io.on('connection', socket => {
    let screenRoom: string | undefined;
    socket.on('media:ended', (input: unknown, acknowledge?: (result: { accepted: boolean }) => void) => {
      const event = input as { roomId?: unknown; questionId?: unknown; mediaId?: unknown; revision?: unknown; duration?: unknown } | null;
      const accepted = !!screenRoom && event?.roomId === screenRoom && completeMedia(db, screenRoom, event.questionId, event.mediaId, event.revision, event.duration);
      if (accepted) { deadlines.sync(screenRoom!); broadcast(screenRoom!); }
      if (typeof acknowledge === 'function') acknowledge({ accepted });
    });
    let identity: { roomId: string; playerId: string } | undefined;
    function replacePresence(next?: typeof identity) {
      if (identity?.roomId === next?.roomId && identity?.playerId === next?.playerId) return;
      const previous = identity;
      identity = next;
      socket.data.playerIdentity = next;
      if (previous) {
        const key = `${previous.roomId}:${previous.playerId}`;
        const sockets = presence.get(key)!;
        sockets.delete(socket.id);
        if (sockets.size === 0) {
          presence.delete(key);
          deferPause(previous.roomId, previous.playerId);
          broadcastPresence(previous.roomId);
        }
      }
      if (next) {
        const key = `${next.roomId}:${next.playerId}`;
        pending.get(key)?.cancel();
        pending.delete(key);
        const sockets = presence.get(key) ?? new Set<string>();
        const wasAbsent = sockets.size === 0;
        sockets.add(socket.id);
        presence.set(key, sockets);
        if (wasAbsent) broadcastPresence(next.roomId);
      }
    }
    socket.on('disconnect', () => replacePresence());
    socket.on('lobby:subscribe', (input: unknown) => {
      screenRoom = undefined;
      // A socket watches one room/surface at a time, including after invalid requests.
      for (const name of socket.rooms) if (name !== socket.id) void socket.leave(name);
      const request = input as { roomId?: unknown; audience?: unknown; token?: unknown } | null;
      if (typeof request?.roomId !== 'string' || !/^[a-zA-Z0-9-]{1,64}$/.test(request.roomId)
        || typeof request.audience !== 'string' || !['host', 'screen', 'player'].includes(request.audience)) {
        replacePresence();
        socket.emit('lobby:error', { error: 'Invalid lobby subscription.' });
        return;
      }
      const room = getRoom(db, request.roomId);
      if (!room) { replacePresence(); socket.emit('lobby:error', { error: 'Room not found.' }); return; }
      const audience = request.audience as Audience;
      let next: typeof identity;
      if (audience === 'player') {
        const restored = reconnectPlayer(db, room.id, request.token);
        if ('status' in restored) {
          replacePresence();
          socket.emit('lobby:error', { error: restored.error });
          return;
        }
        next = { roomId: room.id, playerId: restored.player.id };
      }
      screenRoom = audience === 'screen' && !room.closedAt ? room.id : undefined;
      replacePresence(next);
      // SQLite reads and the local adapter are synchronous: no mutation can interleave
      // this fresh snapshot and subscription. Every reconnect repeats this operation.
      const state = getSurfaceState(db, room.id, audience, Date.now(), isPlayerPresent);
      void socket.join(channel(room.id, audience));
      socket.emit('lobby:state', state);
    });
  });
  deadlines.recover();
  server.on('close', () => {
    deadlines.stop();
    for (const { cancel } of pending.values()) cancel();
    pending.clear();
  });
  return { app, server, io, deadlines };
}
