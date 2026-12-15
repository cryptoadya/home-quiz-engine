import { useCallback, useEffect, useRef, useState } from 'react';
import { request, withDeadline } from './request';
import { io } from 'socket.io-client';

export type Tiebreak = { initialIds: string[]; contenderIds: string[]; questionPlayerIds: string[]; completed: boolean };
export type Room = { tiebreak?: Tiebreak; id: string; code: string; quizTitle: string; themeId?: string | null; state: 'LOBBY' | 'ROUND_INTRO' | 'QUESTION' | 'ANSWERING' | 'ANSWER_REVEAL' | 'ROUND_END' | 'LEADERBOARD' | 'FINAL_RESULTS' | 'WINNER_SCREEN' | 'PAUSED'; closedAt: string | null };
export type RoundIntro = { artUrl?: string; state: 'ROUND_INTRO'; roundNumber: number; questionCount: number; titleRu: string; titleEn: string; descriptionRu: string; descriptionEn: string };
export type AnswerTimer = { serverNow: string; deadlineAt: string; durationSeconds: number; remainingMs: number; expired: boolean };
export type Mapping = { leftId: string; rightId: string }[];
export type MatchingItem = { id: string } & ({ kind: 'text'; textRu: string; textEn: string } | { kind: 'image'; mediaId: string; mediaUrl?: string });
export type PlayerMatchingItem = { id: string } & ({ kind: 'text'; text: string } | { kind: 'image'; mediaId: string; mediaUrl?: string });
export type MatchingContent<T = MatchingItem> = { leftItems?: T[]; rightItems?: T[]; correctMapping?: Mapping };
export type Submission = { submitted: false } | { submitted: true; optionId: string } | { submitted: true; optionIds: string[] } | { submitted: true; mapping: Mapping };
export type PlayerQuestion = MatchingContent<PlayerMatchingItem> & { state: 'ANSWERING'; type?: 'multiple_choice' | 'matching'; requiredCorrectCount?: number; excluded?: boolean; questionId: string; submission: Submission; text: string; options: { id: string; text: string }[]; timer: AnswerTimer };
export type PlayerReveal = Omit<PlayerQuestion, 'state' | 'timer'> & { state: 'ANSWER_REVEAL'; correctOptionId?: string; correctOptionIds?: string[]; result: { outcome: 'correct' | 'wrong' | 'unanswered'; points: number } };
export type NavigationAction = 'next' | 'show-leaderboard' | 'next-round' | 'final-results' | 'show-winner' | 'start-tiebreak';
export type GameBoundary = { isTiebreak?: boolean; canStartTiebreak?: boolean; state: 'ROUND_END' | 'LEADERBOARD' | 'FINAL_RESULTS' | 'WINNER_SCREEN'; roundNumber: number; questionCount: number; titleRu: string; titleEn: string; nextAction?: NavigationAction | null; leaderboard?: { playerId: string; displayName: string; totalPoints: number; rank: number }[] };
export type MediaAction = 'play' | 'pause' | 'restart' | 'fullscreen' | 'inline';
export type QuestionMedia = { mediaId: string; name: string; mediaUrl: string; kind?: 'image' | 'audio' | 'video'; playBeforeTimer?: boolean; playback?: { playing: boolean; positionSeconds: number; serverNow: number; revision: number } };
export type CurrentQuestion = MatchingContent & { fullscreenMediaId?: string; isTiebreak?: boolean; type?: 'single_choice' | 'multiple_choice' | 'yes_no' | 'matching'; explanationRu?: string; explanationEn?: string; preTimer?: { mediaId: string; number: number; total: number }; questionId?: string; media?: QuestionMedia[]; nextAction?: NavigationAction | null; state: 'QUESTION' | 'ANSWERING' | 'ANSWER_REVEAL'; timer?: AnswerTimer; statistics?: { correct: number; wrong: number; unanswered: number }; answers?: { answered: number; expected: number }; roundNumber: number; questionNumber: number; questionCount: number; textRu: string; textEn: string; points?: number; answerTimeSeconds?: number; options?: { textRu: string; textEn: string; isCorrect?: boolean }[] };
export type PausedGame = { content?: RoundIntro | CurrentQuestion | GameBoundary | null; state: 'PAUSED'; pausedFromState: Exclude<Room['state'], 'LOBBY' | 'WINNER_SCREEN' | 'PAUSED'>; remainingMs: number | null; reason?: 'manual' | 'player_disconnect'; pauseTarget?: { playerId: string; questionId: string; revision: number }; disconnectedPlayer?: { id: string; name: string; present: boolean } | null };
export type LobbyState = { room: Room; game?: RoundIntro | CurrentQuestion | GameBoundary | PausedGame | null; players?: { id: string; name: string; language: 'ru' | 'en'; joinedAt: string; present?: boolean }[] };
type Audience = 'host' | 'screen' | 'player';
export const lobbyTransport = { connect: () => io({ autoConnect: false }) };

type MediaCompletion = { roomId: string; questionId: string; mediaId: string; revision: number; duration: number };
// Survives a Screen component remount while this browser page is open.
const pendingMediaCompletions = new Map<string, MediaCompletion>();
const completionKey = ({ roomId, questionId, mediaId, revision }: MediaCompletion) => `${roomId}:${questionId}:${mediaId}:${revision}`;
function completionIsCurrent(completion: MediaCompletion, snapshot: LobbyState) {
  if (snapshot.room.closedAt) return false;
  const paused = snapshot.game?.state === 'PAUSED';
  const game = snapshot.game?.state === 'PAUSED' ? snapshot.game.content : snapshot.game;
  if (!game || !('questionId' in game) || game.questionId !== completion.questionId) return false;
  const media = game.media?.find(item => item.mediaId === completion.mediaId);
  return media?.playback?.revision === completion.revision
    && (paused ? game.state === 'QUESTION' && game.preTimer?.mediaId === completion.mediaId : media.playback.playing);
}

export function useLobby(roomId: string | undefined, audience: Audience, token?: string | null) {
  const [state, setState] = useState<LobbyState | null>(null);
  const [error, setError] = useState('');
  const [removed, setRemoved] = useState(false);
  const [connected, setConnected] = useState(false);
  const revision = useRef(0);
  const socketRef = useRef<ReturnType<typeof io> | null>(null);
  const subscribed = useRef(false);
  const inFlight = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const clearInFlight = useCallback(() => {
    for (const timeout of inFlight.current.values()) clearTimeout(timeout);
    inFlight.current.clear();
  }, []);
  const sendPending = useCallback(() => {
    const socket = socketRef.current;
    if (audience !== 'screen' || !subscribed.current || !socket?.connected) return;
    for (const [key, completion] of pendingMediaCompletions) {
      if (completion.roomId !== roomId || inFlight.current.has(key)) continue;
      const timeout = setTimeout(() => {
        if (inFlight.current.get(key) !== timeout) return;
        inFlight.current.delete(key);
        sendPending();
      }, 3000);
      inFlight.current.set(key, timeout);
      socket.emit('media:ended', completion, (result: { accepted: boolean }) => {
        if (inFlight.current.get(key) !== timeout) return;
        // Pause can reject an otherwise current completion. Keep it until acceptance
        // or an authoritative snapshot invalidates the playback attempt.
        if (!result.accepted) return;
        clearTimeout(timeout);
        inFlight.current.delete(key);
        pendingMediaCompletions.delete(key);
      });
    }
  }, [roomId, audience]);
  const reportMediaEnded = useCallback((questionId: string, mediaId: string, playbackRevision: number, duration: number) => {
    if (audience !== 'screen' || !roomId) return;
    const completion = { roomId, questionId, mediaId, revision: playbackRevision, duration };
    if (!pendingMediaCompletions.has(completionKey(completion))) pendingMediaCompletions.set(completionKey(completion), completion);
    sendPending();
  }, [roomId, audience, sendPending]);
  const pendingRefresh = useRef<AbortController | null>(null);
  const lastSnapshot = useRef<LobbyState | null>(null);
  const refresh = useCallback(async (confirmed?: Room) => {
    // The Socket.IO update can arrive before the POST response or during the GET.
    const latest = lastSnapshot.current;
    if (confirmed && latest && latest !== state && latest.room.id === confirmed.id
      && latest.room.state === confirmed.state && latest.room.closedAt === confirmed.closedAt) return;
    const expected = ++revision.current;
    pendingRefresh.current?.abort();
    const controller = new AbortController();
    pendingRefresh.current = controller;
    try {
      const body = await withDeadline(2000, signal => request<LobbyState>(
        `/api/rooms/${encodeURIComponent(roomId!)}/game/${audience}`, { cache: 'no-store', signal }), controller);
      if (expected === revision.current) {
        lastSnapshot.current = null;
        setState(body);
      }
    } catch (cause) {
      if (expected === revision.current) throw cause;
    } finally {
      if (pendingRefresh.current === controller) pendingRefresh.current = null;
    }
  }, [roomId, audience, state]);
  useEffect(() => {
    setState(null); setError(''); setConnected(false); setRemoved(false);
    subscribed.current = false;
    if (!roomId || (audience === 'player' && !token)) return;
    const initialRevision = ++revision.current;
    let active = true;
    let receivedSnapshot = false;
    // HTTP provides initial/reload state even before the realtime connection is ready.
    // A socket snapshot always supersedes any earlier, slower HTTP response.
    if (audience !== 'player') {
      void fetch(`/api/rooms/${encodeURIComponent(roomId)}/game/${audience}`, { cache: 'no-store' })
        .then(async response => {
          const body = await response.json();
          if (!response.ok) throw new Error(body.error || 'Could not load room.');
          if (active && !receivedSnapshot && initialRevision === revision.current) setState(body);
        }).catch((cause: Error) => { if (active && !receivedSnapshot && initialRevision === revision.current) setError(cause.message); });
    }
    const socket = lobbyTransport.connect();
    socketRef.current = socket;
    const subscribe = () => {
      subscribed.current = false;
      // The subscription returns a fresh SQLite snapshot on EVERY connection;
      // no event history or client cache is used for recovery.
      socket.emit('lobby:subscribe', { roomId, audience, ...(audience === 'player' ? { token } : {}) });
    };
    socket.on('connect', subscribe);
    let revoked = false;
    let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
    const reconnect = () => {
      // Reset Socket.IO's pending backoff before requesting a fresh connection.
      socket.disconnect();
      socket.connect();
    };
    const restoreVisible = () => {
      if (document.hidden || revoked) return;
      clearTimeout(recoveryTimer);
      if (!socket.connected) return reconnect();
      // A suspended phone may still report a dead transport as connected.
      recoveryTimer = setTimeout(() => {
        if (active && !revoked && !document.hidden) reconnect();
      }, 1500);
      subscribe();
    };
    document.addEventListener('visibilitychange', restoreVisible);
    window.addEventListener('online', restoreVisible);
    socket.on('lobby:state', (snapshot: LobbyState) => {
      if (!active || snapshot.room.id !== roomId) return;
      clearTimeout(recoveryTimer);
      if (audience === 'screen') {
        for (const [key, completion] of pendingMediaCompletions) {
          if (completion.roomId === roomId && !completionIsCurrent(completion, snapshot)) {
            pendingMediaCompletions.delete(key);
            const timeout = inFlight.current.get(key);
            if (timeout) clearTimeout(timeout);
            inFlight.current.delete(key);
          }
        }
        if (snapshot.room.state === 'PAUSED') clearInFlight();
        subscribed.current = snapshot.room.state !== 'PAUSED';
        sendPending();
      }
      revision.current++;
      receivedSnapshot = true;
      lastSnapshot.current = snapshot;
      pendingRefresh.current?.abort();
      setState(snapshot); setError(''); setConnected(true);
    });
    socket.on('player:removed', (body: { roomId: string }) => {
      if (body.roomId !== roomId) return;
      revoked = true;
      clearTimeout(recoveryTimer);
      revision.current++; setRemoved(true); setState(null);
    });
    socket.on('lobby:error', (body: { error: string }) => { clearTimeout(recoveryTimer); revision.current++; subscribed.current = false; clearInFlight(); setState(null); setError(body.error); setConnected(false); });
    socket.on('disconnect', () => { subscribed.current = false; clearInFlight(); setConnected(false); });
    socket.on('connect_error', () => { subscribed.current = false; clearInFlight(); setConnected(false); });
    socket.connect();
    return () => {
      revision.current++; active = false; subscribed.current = false;
      pendingRefresh.current?.abort(); lastSnapshot.current = null;
      clearInFlight(); clearTimeout(recoveryTimer);
      document.removeEventListener('visibilitychange', restoreVisible);
      window.removeEventListener('online', restoreVisible);
      socket.removeAllListeners(); socket.disconnect(); socketRef.current = null;
    };
  }, [roomId, audience, token, clearInFlight, sendPending]);
  return { state, refresh, error, connected, removed, reportMediaEnded };
}
