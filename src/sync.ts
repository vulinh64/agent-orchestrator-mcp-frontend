// Keeps a local copy of the server state: REST snapshots plus live events, lined up by `seq`.
//
// Per connection: open the event stream, wait for `hello` (reset everything if runId changed),
// load the snapshots, then apply only events with seq > the snapshot's seq. Every event is kept
// in `recent`, so a later snapshot (periodic refresh) can replace the state and the newer
// events are replayed on top of it.

import { describeError, isFatal, type Api } from './api';
import { streamEvents } from './sse';
import type {
  Agent,
  HelloEvent,
  QuestionSummary,
  ServerEvent,
  Snapshot,
  StateEvent,
  Stats,
} from './types';

const RECENT_LIMIT = 2000;
const LOG_LIMIT = 300;
const REFRESH_MS = 30_000;
const STATS_DEBOUNCE_MS = 1000;

export type SyncStatus = 'idle' | 'connecting' | 'live' | 'reconnecting' | 'error';

export interface SystemLogEntry {
  type: 'system';
  level: 'info' | 'warn' | 'error';
  text: string;
  timestamp: string;
}

export type LogEntry = StateEvent | SystemLogEntry;

type StreamFn = typeof streamEvents;

export class Sync extends EventTarget {
  status: SyncStatus = 'idle';
  /** True once a connection reached `live` since the last start(). */
  everLive = false;
  error: string | null = null;
  private lastFailure: string | null = null;
  runId: string | null = null;
  lastSeq: number | null = null;
  clockOffset = 0;
  log: LogEntry[] = [];

  agents = new Map<string, Agent>();
  questions = new Map<string, QuestionSummary>();
  stats: Stats | null = null;
  ready = false;

  private seq = { agents: -1, questions: -1 };
  private recent: StateEvent[] = [];
  private generation = 0;
  private controller: AbortController | null = null;
  private refreshTimer: ReturnType<typeof setInterval> | undefined;
  private statsTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly api: Api,
    private readonly stream: StreamFn = streamEvents,
  ) {
    super();
  }

  /** Server clock estimate, in epoch milliseconds. */
  now(): number {
    return Date.now() + this.clockOffset;
  }

  get idleMs(): number {
    return (this.stats?.eviction.agentIdleTimeoutSeconds ?? 600) * 1000;
  }

  start(): void {
    this.stop();
    this.everLive = false;
    const controller = new AbortController();
    this.controller = controller;
    void this.run(controller.signal);
    this.refreshTimer = setInterval(() => void this.refresh(), REFRESH_MS);
  }

  stop(): void {
    this.controller?.abort();
    this.controller = null;
    clearInterval(this.refreshTimer);
    clearTimeout(this.statsTimer);
    this.ready = false;
  }

  /** Forget everything, including the run id (used when the server URL changes). */
  forget(): void {
    this.stop();
    this.clear();
    this.runId = null;
    this.lastSeq = null;
    this.log = [];
    this.setStatus('idle');
  }

  private clear(): void {
    this.agents = new Map();
    this.questions = new Map();
    this.stats = null;
    this.seq = { agents: -1, questions: -1 };
    this.recent = [];
    this.ready = false;
  }

  private async run(signal: AbortSignal): Promise<void> {
    let delay = 1000;
    while (!signal.aborted) {
      const generation = ++this.generation;
      this.setStatus(this.runId ? 'reconnecting' : 'connecting');
      const attempt = new AbortController();
      const abort = () => attempt.abort();
      signal.addEventListener('abort', abort);
      try {
        this.ready = false;
        this.recent = [];
        let helloReceived!: () => void;
        const hello = new Promise<void>((resolve) => (helloReceived = resolve));
        const stream = this.stream(this.api, attempt.signal, (event: ServerEvent) => {
          if (event.type === 'hello') {
            this.onHello(event);
            helloReceived();
          } else if (event.type !== 'heartbeat') {
            this.onEvent(event);
          }
        });
        await Promise.race([hello, stream]);
        await this.loadSnapshots(generation, attempt.signal);
        delay = 1000;
        this.everLive = true;
        this.setStatus('live');
        await stream; // always rejects when the connection ends
      } catch (error) {
        if (signal.aborted) return;
        if (isFatal(error)) {
          this.note(describeError(error), 'error');
          this.setStatus('error', describeError(error));
          return;
        }
        const reason = describeError(error);
        const prefix = this.everLive ? 'Connection lost' : 'Cannot connect';
        this.note(`${prefix}: ${reason} Retrying in ${delay / 1000} s.`, 'warn');
        this.lastFailure = reason;
      } finally {
        attempt.abort();
        signal.removeEventListener('abort', abort);
      }
      this.setStatus('reconnecting', this.lastFailure);
      await sleep(delay, signal);
      delay = Math.min(delay * 2, 30_000);
    }
  }

  onHello(event: HelloEvent): void {
    if (this.runId && event.runId !== this.runId) {
      this.clear();
      this.note('Server restarted (new run). Local state was reset.', 'warn');
    } else {
      this.note(this.runId ? 'Reconnected.' : 'Connected.');
    }
    this.runId = event.runId;
    this.lastSeq = event.seq;
    this.changed();
  }

  onEvent(event: StateEvent): void {
    this.lastSeq = event.seq;
    this.recent.push(event);
    if (this.recent.length > RECENT_LIMIT) this.recent.shift();
    this.pushLog(event);
    if (this.ready) {
      this.apply(event);
      this.scheduleStats();
    }
    this.changed();
  }

  private async loadSnapshots(generation: number, signal: AbortSignal): Promise<void> {
    const [stats, agents, questions] = await Promise.all([
      this.api.stats(signal),
      this.api.agents(signal),
      this.api.questions(signal),
    ]);
    if (generation !== this.generation) return;
    this.applySnapshots(stats, agents, questions);
  }

  /** Install fresh snapshots and replay newer buffered events. Public for tests. */
  applySnapshots(stats: Stats, agents: Snapshot<Agent>, questions: Snapshot<QuestionSummary>): void {
    this.stats = stats;
    this.syncClock(stats.serverTime);
    this.replaceAgents(agents);
    this.replaceQuestions(questions);
    this.ready = true; // set synchronously after the replay, so no event slips in between
    this.changed();
  }

  private async refresh(): Promise<void> {
    if (!this.ready) return;
    const generation = this.generation;
    try {
      const [stats, agents] = await Promise.all([this.api.stats(), this.api.agents()]);
      if (!this.ready || generation !== this.generation) return;
      this.stats = stats;
      this.syncClock(agents.serverTime);
      this.replaceAgents(agents);
      this.changed();
    } catch {
      // The event stream reports connection problems; a failed refresh is retried next time.
    }
  }

  private scheduleStats(): void {
    clearTimeout(this.statsTimer);
    this.statsTimer = setTimeout(async () => {
      const generation = this.generation;
      try {
        const stats = await this.api.stats();
        if (generation !== this.generation) return;
        this.stats = stats;
        this.changed();
      } catch {
        // Ignored; see refresh().
      }
    }, STATS_DEBOUNCE_MS);
  }

  replaceAgents(snapshot: Snapshot<Agent>): void {
    this.agents = new Map(snapshot.items.map((agent) => [agent.id, agent]));
    this.seq.agents = snapshot.seq;
    for (const event of this.recent) if (event.seq > snapshot.seq) this.applyToAgents(event);
  }

  replaceQuestions(snapshot: Snapshot<QuestionSummary>): void {
    this.questions = new Map(snapshot.items.map((question) => [question.id, question]));
    this.seq.questions = snapshot.seq;
    for (const event of this.recent) if (event.seq > snapshot.seq) this.applyToQuestions(event);
  }

  private apply(event: StateEvent): void {
    if (event.seq > this.seq.agents) this.applyToAgents(event);
    if (event.seq > this.seq.questions) this.applyToQuestions(event);
  }

  private applyToAgents(event: StateEvent): void {
    const evictsAt = (timestamp: string) =>
      new Date(Date.parse(timestamp) + this.idleMs).toISOString();
    const touch = (id: string) => {
      const agent = this.agents.get(id);
      if (agent) {
        agent.lastActivity = event.timestamp;
        agent.evictsAt = evictsAt(event.timestamp);
      }
    };
    switch (event.type) {
      case 'agent-registered':
        this.agents.set(event.agent.id, {
          ...event.agent,
          lastActivity: event.timestamp,
          evictsAt: evictsAt(event.timestamp),
        });
        break;
      case 'agent-unregistered':
      case 'agent-evicted':
        this.agents.delete(event.agent.id);
        break;
      case 'question-asked':
        touch(event.from.id);
        break;
      case 'question-answered':
        touch(event.to.id);
        break;
      case 'question-cancelled':
        if (!event.by) touch(event.from.id);
        break;
    }
  }

  private applyToQuestions(event: StateEvent): void {
    switch (event.type) {
      case 'question-asked':
        this.questions.set(event.questionId, {
          id: event.questionId,
          status: 'pending',
          from: event.from,
          to: event.to,
          createdAt: event.timestamp,
          expiresAt: event.expiresAt,
          textLength: event.textLength,
          excerpt: event.excerpt ?? '',
          truncated: Boolean(event.truncated),
          answer: null,
        });
        break;
      case 'question-answered': {
        const question = this.questions.get(event.questionId);
        if (question) {
          question.status = 'answered';
          question.answer = {
            createdAt: event.timestamp,
            retainedUntil: event.retainedUntil,
            textLength: event.textLength,
            excerpt: event.excerpt ?? '',
            truncated: Boolean(event.truncated),
          };
        }
        break;
      }
      case 'question-cancelled':
      case 'question-expired':
        this.questions.delete(event.questionId);
        break;
      case 'agent-unregistered':
      case 'agent-evicted':
        for (const [id, question] of this.questions) {
          if (question.from.id === event.agent.id || question.to.id === event.agent.id) {
            this.questions.delete(id);
          }
        }
        break;
    }
  }

  private syncClock(serverTime: string): void {
    const parsed = Date.parse(serverTime);
    if (!Number.isNaN(parsed)) this.clockOffset = parsed - Date.now();
  }

  private setStatus(status: SyncStatus, error: string | null = null): void {
    this.status = status;
    this.error = error;
    this.changed();
  }

  private note(text: string, level: SystemLogEntry['level'] = 'info'): void {
    this.pushLog({ type: 'system', level, text, timestamp: new Date(this.now()).toISOString() });
  }

  private pushLog(entry: LogEntry): void {
    this.log.push(entry);
    if (this.log.length > LOG_LIMIT) this.log.shift();
  }

  private changed(): void {
    this.dispatchEvent(new Event('change'));
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}
