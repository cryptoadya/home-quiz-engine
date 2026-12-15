export class RequestError extends Error {
  constructor(message: string, readonly status?: number) { super(message); }
}

export async function request<T = void>(path: string, options?: RequestInit): Promise<T> {
  let response: Response;
  try { response = await fetch(path, options); }
  catch { throw new RequestError('Не удалось связаться с сервером. Проверьте соединение и повторите действие.'); }
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new RequestError(typeof body?.error === 'string' ? body.error : `Ошибка запроса (${response.status}). Повторите действие.`, response.status);
  }
  if (response.status === 204) return undefined as T;
  try { return await response.json() as T; }
  catch { throw new RequestError('Сервер вернул некорректный ответ. Повторите действие.', response.status); }
}

// Bound the entire read, including the response body. Ignore late results even
// if the transport does not immediately honor cancellation.
export async function withDeadline<T>(ms: number, run: (signal: AbortSignal) => Promise<T>, controller = new AbortController()): Promise<T> {
  const { signal } = controller;
  const timer = setTimeout(() => controller.abort(), ms);
  let onAbort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    onAbort = () => reject(new RequestError('Нет ответа от сервера. Проверьте соединение и текущее состояние игры.'));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try { return await Promise.race([cancelled, run(signal)]); }
  finally { clearTimeout(timer); signal.removeEventListener('abort', onAbort); }
}
