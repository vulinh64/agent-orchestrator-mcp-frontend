// Server-sent events over fetch(), so the admin token travels in the Authorization header
// (EventSource cannot send headers).

import type { Api } from './api';
import type { ServerEvent } from './types';

const IDLE_TIMEOUT_MS = 45_000; // the server sends a heartbeat every 15 s

/**
 * Incremental parser for the text/event-stream format. Feed it decoded text chunks; it calls
 * onMessage with the event name and joined data of each complete message.
 */
export function createSseParser(onMessage: (event: string, data: string) => void) {
  let buffer = '';
  let data: string[] = [];
  let eventName = '';

  return (chunk: string) => {
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (let line of lines) {
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (line === '') {
        if (data.length) onMessage(eventName || 'message', data.join('\n'));
        data = [];
        eventName = '';
        continue;
      }
      if (line.startsWith(':')) continue;
      const colon = line.indexOf(':');
      const field = colon < 0 ? line : line.slice(0, colon);
      let value = colon < 0 ? '' : line.slice(colon + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'data') data.push(value);
      else if (field === 'event') eventName = value;
    }
  };
}

/**
 * Reads /api/admin/events and calls onEvent with each parsed payload.
 * Never resolves: it rejects when the stream ends, goes silent, fails or is aborted.
 */
export async function streamEvents(
  api: Api,
  signal: AbortSignal,
  onEvent: (event: ServerEvent) => void,
  idleTimeoutMs = IDLE_TIMEOUT_MS,
): Promise<never> {
  const response = await api.raw('/events', { signal, headers: { Accept: 'text/event-stream' } });
  if (!response.body) throw new Error('the event stream has no body');
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();

  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timedOut = true;
      reader.cancel().catch(() => {});
    }, idleTimeoutMs);
  };

  const parse = createSseParser((eventName, data) => {
    let payload: ServerEvent;
    try {
      payload = JSON.parse(data) as ServerEvent;
    } catch (error) {
      console.warn('Ignoring malformed SSE data', data, error);
      return;
    }
    (payload as { type: string }).type ??= eventName;
    try {
      onEvent(payload);
    } catch (error) {
      console.error('SSE handler failed', payload, error);
    }
  });

  try {
    arm();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      arm();
      parse(value);
    }
  } finally {
    clearTimeout(timer);
  }
  throw new Error(
    timedOut ? `no data from the server for ${idleTimeoutMs / 1000} s.` : 'the server closed the event stream.',
  );
}
