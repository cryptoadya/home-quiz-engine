import { preTimerMediaId, freezeMediaPlayback, resumeMediaPlayback } from './media-playback.js';
import type { DatabaseSync } from 'node:sqlite';
import { getRoom, type Room } from './rooms.js';
import { currentContent } from './snapshot.js';
import { listPlayers } from './players.js';
import { getSubmission, isQuestionExcluded } from './answers.js';
import { completeQuestionInTransaction } from './reveal.js';

const pausableStates = ['ROUND_INTRO', 'QUESTION', 'ANSWERING', 'ANSWER_REVEAL', 'ROUND_END', 'LEADERBOARD', 'FINAL_RESULTS'];
type Result = { room: Room } | { status: 404 | 409; error: string; changed?: boolean };

export function pauseGame(db: DatabaseSync, roomId: string, clock: () => number = Date.now): Result {
  return pause(db, roomId, clock);
}

export function autoPauseForDisconnectedPlayer(db: DatabaseSync, roomId: string, playerId: string, clock: () => number = Date.now): boolean {
  const result = pause(db, roomId, clock, playerId);
  return 'room' in result || result.changed === true;
}

function pause(db: DatabaseSync, roomId: string, clock: () => number, playerId?: string): Result {
  db.exec('BEGIN IMMEDIATE');
  let committed = false;
  try {
    const room = getRoom(db, roomId);
    if (!room) return { status: 404, error: 'Room not found.' };
    if (room.closedAt || !pausableStates.includes(room.state)) return { status: 409, error: 'Room cannot be paused in this state.' };
    if (playerId !== undefined) {
      if ((room.state !== 'ANSWERING' && !(room.state === 'QUESTION' && preTimerMediaId(db, roomId))) || !db.prepare('SELECT 1 FROM session_players WHERE session_id = ? AND id = ? AND in_roster = 1 AND removed_at IS NULL').get(roomId, playerId)) {
        return { status: 409, error: 'Disconnected player is not answering in the fixed roster.' };
      }
    }
    if (playerId !== undefined && room.state === 'QUESTION') {
      const { round, questionIndex } = currentContent(db, roomId);
      if (isQuestionExcluded(db, roomId, round.questions[questionIndex!].id, playerId)) return { status: 409, error: 'Player is excluded.' };
    }
    const row = db.prepare('SELECT answer_deadline_at FROM game_sessions WHERE id = ?').get(roomId)!;
    const now = clock();
    let remaining: number | null = null;
    if (room.state === 'ANSWERING') {
      // Same completion/scoring transaction as Submit and the deadline wakeup.
      if (completeQuestionInTransaction(db, roomId, now)) {
        db.exec('COMMIT'); committed = true;
        return { status: 409, error: 'Question has completed.', changed: true };
      }
      if (playerId !== undefined) {
        const { round, questionIndex } = currentContent(db, roomId);
        if (isQuestionExcluded(db, roomId, round.questions[questionIndex!].id, playerId)) return { status: 409, error: 'Disconnected player is excluded from this question.' };
        if (getSubmission(db, roomId, round.questions[questionIndex!].id, playerId).submitted) {
          return { status: 409, error: 'Disconnected player already submitted.' };
        }
      }
      remaining = Math.max(0, Date.parse(String(row.answer_deadline_at)) - now);
      if (!(remaining > 0)) return { status: 409, error: 'Invalid answer deadline.' };
    }
    freezeMediaPlayback(db, roomId, now);
    db.prepare(`UPDATE game_sessions SET state = 'PAUSED', paused_from_state = ?, paused_at = ?, paused_remaining_ms = ?,
      pause_reason = ?, paused_player_id = ?, pause_revision = pause_revision + ?,
      answer_started_at = CASE WHEN state = 'ANSWERING' THEN NULL ELSE answer_started_at END,
      answer_deadline_at = CASE WHEN state = 'ANSWERING' THEN NULL ELSE answer_deadline_at END WHERE id = ?`)
      .run(room.state, new Date(now).toISOString(), remaining, playerId === undefined ? 'manual' : 'player_disconnect', playerId ?? null, Number(playerId !== undefined), roomId);
    db.exec('COMMIT'); committed = true;
    return { room: getRoom(db, roomId)! };
  } finally { if (!committed) db.exec('ROLLBACK'); }
}

function missingResponder(db: DatabaseSync, roomId: string, questionId: string, presence: PlayerPresenceChecker) {
  return listPlayers(db, roomId).find(player =>
    !isQuestionExcluded(db, roomId, questionId, player.id)
    && !getSubmission(db, roomId, questionId, player.id).submitted
    && !presence(roomId, player.id) && !presence.inGrace?.(roomId, player.id, questionId));
}

function targetDisconnectedPlayer(db: DatabaseSync, roomId: string, playerId: string) {
  db.prepare(`UPDATE game_sessions SET pause_reason = 'player_disconnect', paused_player_id = ?,
    pause_revision = pause_revision + 1 WHERE id = ?`).run(playerId, roomId);
}

export function resumeGame(db: DatabaseSync, roomId: string, clock: () => number = Date.now, presence?: PlayerPresenceChecker): Result {
  db.exec('BEGIN IMMEDIATE');
  let committed = false;
  try {
    const room = getRoom(db, roomId);
    if (!room) return { status: 404, error: 'Room not found.' };
    if (room.closedAt || room.state !== 'PAUSED') return { status: 409, error: 'Room is not actively paused.' };
    const row = db.prepare('SELECT paused_from_state, paused_remaining_ms, answer_started_at, answer_deadline_at, pause_reason FROM game_sessions WHERE id = ?').get(roomId)!;
    if (row.pause_reason !== 'manual') return { status: 409, error: 'Use Wait for Player or Continue Without Player to resolve this pause.' };
    const state = String(row.paused_from_state);
    if (!pausableStates.includes(state)) return { status: 409, error: 'Invalid paused state.' };
    if (presence && (state === 'ANSWERING' || (state === 'QUESTION' && preTimerMediaId(db, roomId)))) {
      const { round, questionIndex } = currentContent(db, roomId);
      const missing = missingResponder(db, roomId, round.questions[questionIndex!].id, presence);
      if (missing) {
        targetDisconnectedPlayer(db, roomId, missing.id);
        db.exec('COMMIT'); committed = true;
        return { room: getRoom(db, roomId)! };
      }
    }
    const now = clock();
    let startedAt = row.answer_started_at;
    let deadlineAt = row.answer_deadline_at;
    if (state === 'ANSWERING') {
      const remaining = Number(row.paused_remaining_ms);
      if (!Number.isSafeInteger(remaining) || remaining <= 0) return { status: 409, error: 'Invalid frozen answer time.' };
      startedAt = new Date(now).toISOString();
      deadlineAt = new Date(now + remaining).toISOString();
    }
    db.prepare(`UPDATE game_sessions SET state = ?, answer_started_at = ?, answer_deadline_at = ?,
      paused_from_state = NULL, paused_at = NULL, paused_remaining_ms = NULL, pause_reason = NULL, paused_player_id = NULL WHERE id = ?`)
      .run(state, startedAt, deadlineAt, roomId);
    completeQuestionInTransaction(db, roomId, now);
    resumeMediaPlayback(db, roomId, now);
    db.exec('COMMIT'); committed = true;
    return { room: getRoom(db, roomId)! };
  } finally { if (!committed) db.exec('ROLLBACK'); }
}

export type PlayerPresenceChecker = {
  (roomId: string, playerId: string): boolean;
  inGrace?: (roomId: string, playerId: string, questionId: string) => boolean;
};
export const absentPlayerPresence: PlayerPresenceChecker = () => false;

export function waitForPlayer(db: DatabaseSync, roomId: string, presence: PlayerPresenceChecker = absentPlayerPresence, clock: () => number = Date.now): Result {
  return resolveDisconnectPause(db, roomId, false, presence, clock);
}

export function continueWithoutPlayer(db: DatabaseSync, roomId: string, clock: () => number = Date.now, presence: PlayerPresenceChecker = absentPlayerPresence): Result {
  return resolveDisconnectPause(db, roomId, true, presence, clock);
}

type PauseTarget = { playerId?: unknown; questionId?: unknown; revision?: unknown };

export function resolveDisconnectPause(db: DatabaseSync, roomId: string, exclude: boolean, presence: PlayerPresenceChecker, clock: () => number, target?: PauseTarget | null): Result {
  db.exec('BEGIN IMMEDIATE');
  let committed = false;
  try {
    const result = resolveDisconnectPauseInTransaction(db, roomId, exclude, presence, clock, false, target);
    if ('status' in result) return result;
    db.exec('COMMIT'); committed = true;
    return { room: getRoom(db, roomId)! };
  } finally { if (!committed) db.exec('ROLLBACK'); }
}

// Shared by Continue and permanent roster removal; caller owns the transaction.
export function resolveDisconnectPauseInTransaction(db: DatabaseSync, roomId: string, exclude: boolean, presence: PlayerPresenceChecker, clock: () => number, removed = false, target?: PauseTarget | null): Result {
  const room = getRoom(db, roomId);
  if (!room) return { status: 404, error: 'Room not found.' };
  const row = db.prepare('SELECT pause_reason, paused_from_state, paused_player_id, paused_remaining_ms, pause_revision FROM game_sessions WHERE id = ?').get(roomId)!;
  if (room.closedAt || room.state !== 'PAUSED' || row.pause_reason !== 'player_disconnect' || !['QUESTION', 'ANSWERING'].includes(String(row.paused_from_state))) {
    return { status: 409, error: 'Room is not paused for a disconnected player.' };
  }
  const playerId = String(row.paused_player_id);
  if (!removed && !db.prepare('SELECT 1 FROM session_players WHERE session_id = ? AND id = ? AND in_roster = 1 AND removed_at IS NULL').get(roomId, playerId)) {
    return { status: 409, error: 'Paused player is not in the fixed roster.' };
  }
  let questionId: string;
  try {
    const { round, questionIndex } = currentContent(db, roomId);
    const question = questionIndex === null ? undefined : round.questions[questionIndex];
    if (!question) throw new Error('Missing question.');
    questionId = question.id;
  } catch { return { status: 409, error: 'Invalid current frozen question.' }; }
  if (target !== undefined && (target?.playerId !== playerId || target.questionId !== questionId || target.revision !== row.pause_revision)) {
    return { status: 409, error: 'Disconnect pause has changed.' };
  }
  const remaining = Number(row.paused_remaining_ms);
  if (row.paused_from_state === 'ANSWERING' && (!Number.isSafeInteger(remaining) || remaining <= 0)) return { status: 409, error: 'Invalid frozen answer time.' };
  if (!removed && (getSubmission(db, roomId, questionId, playerId).submitted || isQuestionExcluded(db, roomId, questionId, playerId))) {
    return { status: 409, error: 'Paused player has already submitted or is excluded.' };
  }
  if (!exclude && !presence(roomId, playerId)) return { status: 409, error: 'Player has not reconnected yet.' };
  if (exclude && !removed) db.prepare('INSERT INTO question_exclusions (session_id, question_id, player_id) VALUES (?, ?, ?)').run(roomId, questionId, playerId);
  const now = clock();
  // Complete directly from PAUSED before considering another target or timer.
  if (exclude && completeQuestionInTransaction(db, roomId, now, questionId, true)) {
    resumeMediaPlayback(db, roomId, now);
    return { room: getRoom(db, roomId)! };
  }
  // Presence already records losses while paused. Derive unresolved players from
  // the fixed roster, in its stable joined_at / id order, rather than socket order.
  const next = missingResponder(db, roomId, questionId, presence);
  if (next) {
    targetDisconnectedPlayer(db, roomId, next.id);
    return { room: getRoom(db, roomId)! };
  }
  if (row.paused_from_state === 'QUESTION') {
    db.prepare(`UPDATE game_sessions SET state = 'QUESTION', paused_from_state = NULL, paused_at = NULL, paused_remaining_ms = NULL, pause_reason = NULL, paused_player_id = NULL WHERE id = ?`).run(roomId);
  } else {
    db.prepare(`UPDATE game_sessions SET state = 'ANSWERING', answer_started_at = ?, answer_deadline_at = ?,
      paused_from_state = NULL, paused_at = NULL, paused_remaining_ms = NULL, pause_reason = NULL, paused_player_id = NULL WHERE id = ?`)
      .run(new Date(now).toISOString(), new Date(now + remaining).toISOString(), roomId);
  }
  resumeMediaPlayback(db, roomId, now);
  return { room: getRoom(db, roomId)! };
}
