import assert from 'node:assert/strict';

// Advance only disconnect grace periods. Socket.IO and the answer timer use real time.
export function disconnectClock() {
  const waiting = new Set<() => void>();
  return {
    schedule(callback: () => void, delay: number) {
      assert.equal(delay, 3000);
      waiting.add(callback);
      return () => { waiting.delete(callback); };
    },
    expire() {
      for (const callback of [...waiting]) {
        waiting.delete(callback);
        callback();
      }
    },
  };
}
