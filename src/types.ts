// Types for the agent-orchestrator-mcp admin REST API. Source of truth: docs/admin-api-contract.md.

export interface AgentRef {
  id: string;
  name: string;
}

export interface AgentRefWithRole extends AgentRef {
  role: string;
}

export interface Agent {
  id: string;
  name: string;
  role: string;
  lastActivity: string;
  evictsAt: string;
  pendingIncoming?: number;
  pendingOutgoing?: number;
}

export type QuestionStatus = 'pending' | 'answered';

export interface AnswerSummary {
  createdAt: string;
  retainedUntil: string;
  textLength: number;
  excerpt: string;
  truncated: boolean;
}

export interface QuestionSummary {
  id: string;
  status: QuestionStatus;
  from: AgentRef;
  to: AgentRef;
  createdAt: string;
  expiresAt: string;
  textLength: number;
  excerpt: string;
  truncated: boolean;
  answer: AnswerSummary | null;
}

export interface QuestionDetail {
  id: string;
  status: QuestionStatus;
  from: AgentRefWithRole;
  to: AgentRefWithRole;
  createdAt: string;
  expiresAt: string;
  textLength: number;
  text: string;
  answer: { createdAt: string; retainedUntil: string; textLength: number; text: string } | null;
}

export interface Snapshot<T> {
  serverTime: string;
  seq: number;
  items: T[];
}

export interface Stats {
  serverTime: string;
  seq: number;
  runId: string;
  startedAt: string;
  agents: { count: number; max: number };
  questions: { count: number; pending: number; answered: number; max: number };
  answers: { count: number; max: number };
  perSender: { max: number; highest: number };
  limits: { maxTextLength: number; excerptLength: number; maxNameLength: number };
  eviction: {
    enabled: boolean;
    intervalSeconds: number;
    questionTimeoutSeconds: number;
    answerRetentionSeconds: number;
    agentIdleTimeoutSeconds: number;
  };
  mcp: { protocol: string; endpoint: string; toolResultFormat: string };
}

export interface ApiErrorBody {
  error: 'bad_request' | 'unauthorized' | 'not_found' | string;
  message: string;
}

// ---- Server-sent events ----

interface EventBase {
  seq: number;
  timestamp: string;
}

export interface HelloEvent {
  type: 'hello';
  seq: number;
  timestamp: string;
  runId: string;
}

export interface HeartbeatEvent {
  type: 'heartbeat';
  timestamp: string;
}

export interface AgentRegisteredEvent extends EventBase {
  type: 'agent-registered';
  agent: AgentRefWithRole;
}

export interface AgentRemovedEvent extends EventBase {
  type: 'agent-unregistered' | 'agent-evicted';
  agent: AgentRefWithRole;
  removedQuestions: number;
  by?: 'admin';
}

export interface QuestionAskedEvent extends EventBase {
  type: 'question-asked';
  questionId: string;
  from: AgentRef;
  to: AgentRef;
  textLength: number;
  excerpt?: string;
  truncated?: boolean;
  expiresAt: string;
}

export interface QuestionAnsweredEvent extends EventBase {
  type: 'question-answered';
  questionId: string;
  from: AgentRef;
  to: AgentRef;
  textLength: number;
  excerpt?: string;
  truncated?: boolean;
  retainedUntil: string;
}

export interface QuestionCancelledEvent extends EventBase {
  type: 'question-cancelled';
  questionId: string;
  from: AgentRef;
  to: AgentRef;
  by?: 'admin';
}

export interface QuestionExpiredEvent extends EventBase {
  type: 'question-expired';
  questionId: string;
  from: AgentRef;
  to: AgentRef;
  status: QuestionStatus;
}

/** Events that change state; all carry a global `seq`. */
export type StateEvent =
  | AgentRegisteredEvent
  | AgentRemovedEvent
  | QuestionAskedEvent
  | QuestionAnsweredEvent
  | QuestionCancelledEvent
  | QuestionExpiredEvent;

export type ServerEvent = HelloEvent | HeartbeatEvent | StateEvent;
