import { describe, expect, it } from 'vitest';
import type { Api } from '../src/api';
import { Sync } from '../src/sync';
import type { Agent, QuestionSummary, Snapshot, StateEvent, Stats } from '../src/types';

const T = '2026-12-04T08:00:00Z';
const a = { id: 'a', name: 'alpha' };
const b = { id: 'b', name: 'beta' };

const stats = {
  serverTime: T,
  seq: 0,
  runId: 'run-1',
  startedAt: T,
  eviction: { agentIdleTimeoutSeconds: 180 },
} as unknown as Stats;

function agent(ref: { id: string; name: string }): Agent {
  return { ...ref, role: 'r', lastActivity: T, evictsAt: T };
}

function snapshot<T>(seq: number, items: T[]): Snapshot<T> {
  return { serverTime: T, seq, items };
}

const asked = (seq: number, questionId: string): StateEvent => ({
  type: 'question-asked',
  seq,
  timestamp: '2026-12-04T08:01:00Z',
  questionId,
  from: a,
  to: b,
  textLength: 3,
  excerpt: 'hi?',
  truncated: false,
  expiresAt: '2026-12-04T08:03:00Z',
});

function newSync() {
  const sync = new Sync({} as Api);
  sync.onHello({ type: 'hello', seq: 0, timestamp: T, runId: 'run-1' });
  return sync;
}

describe('Sync', () => {
  it('replays buffered events newer than the snapshot and skips older ones', () => {
    const sync = newSync();
    sync.onEvent(asked(1, 'q1')); // already in the snapshot
    sync.onEvent(asked(2, 'q2')); // happened after the snapshot was taken
    const q1: QuestionSummary = {
      id: 'q1', status: 'pending', from: a, to: b, createdAt: T, expiresAt: T,
      textLength: 3, excerpt: 'snap', truncated: false, answer: null,
    };
    sync.applySnapshots(stats, snapshot(1, [agent(a), agent(b)]), snapshot(1, [q1]));

    expect([...sync.questions.keys()].sort()).toEqual(['q1', 'q2']);
    expect(sync.questions.get('q1')!.excerpt).toBe('snap');
    expect(sync.agents.get('a')!.lastActivity).toBe('2026-12-04T08:01:00Z');
    expect(sync.agents.get('a')!.evictsAt).toBe('2026-12-04T08:04:00.000Z');
  });

  it('applies live events once ready', () => {
    const sync = newSync();
    sync.applySnapshots(stats, snapshot(0, [agent(a), agent(b)]), snapshot(0, []));
    sync.onEvent(asked(1, 'q1'));
    sync.onEvent({
      type: 'question-answered', seq: 2, timestamp: '2026-12-04T08:02:00Z', questionId: 'q1',
      from: a, to: b, textLength: 2, excerpt: 'ok', truncated: false, retainedUntil: '2026-12-04T08:05:00Z',
    });
    const q = sync.questions.get('q1')!;
    expect(q.status).toBe('answered');
    expect(q.answer?.excerpt).toBe('ok');
    expect(sync.agents.get('b')!.lastActivity).toBe('2026-12-04T08:02:00Z');

    sync.onEvent({ type: 'question-expired', seq: 3, timestamp: T, questionId: 'q1', from: a, to: b, status: 'answered' });
    expect(sync.questions.size).toBe(0);
  });

  it('drops an agent and its questions when it is removed', () => {
    const sync = newSync();
    sync.applySnapshots(stats, snapshot(0, [agent(a), agent(b)]), snapshot(0, []));
    sync.onEvent(asked(1, 'q1'));
    sync.onEvent({
      type: 'agent-unregistered', seq: 2, timestamp: T, agent: { ...b, role: 'r' }, removedQuestions: 1, by: 'admin',
    });
    expect([...sync.agents.keys()]).toEqual(['a']);
    expect(sync.questions.size).toBe(0);
  });

  it('does not touch the sender when an admin cancels', () => {
    const sync = newSync();
    sync.applySnapshots(stats, snapshot(1, [agent(a), agent(b)]), snapshot(1, []));
    sync.onEvent({ type: 'question-cancelled', seq: 2, timestamp: '2026-12-04T08:09:00Z', questionId: 'x', from: a, to: b, by: 'admin' });
    expect(sync.agents.get('a')!.lastActivity).toBe(T);
  });

  it('resets state when the run id changes', () => {
    const sync = newSync();
    sync.applySnapshots(stats, snapshot(0, [agent(a)]), snapshot(0, []));
    sync.onHello({ type: 'hello', seq: 0, timestamp: T, runId: 'run-2' });
    expect(sync.agents.size).toBe(0);
    expect(sync.ready).toBe(false);
    expect(sync.runId).toBe('run-2');
  });

  it('replaces a periodic agents snapshot without losing newer events', () => {
    const sync = newSync();
    sync.applySnapshots(stats, snapshot(0, [agent(a), agent(b)]), snapshot(0, []));
    sync.onEvent({ type: 'agent-registered', seq: 1, timestamp: T, agent: { id: 'c', name: 'gamma', role: 'r' } });
    sync.replaceAgents(snapshot(0, [agent(a), agent(b)])); // response taken before seq 1
    expect([...sync.agents.keys()]).toEqual(['a', 'b', 'c']);
  });
});
