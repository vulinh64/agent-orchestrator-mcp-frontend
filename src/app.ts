import { ApiError, createApi, describeError, type ApiConfig } from './api';
import { h, icon } from './dom';
import { fmtClock, fmtDuration, fmtSeconds, fmtSize, hue, initials } from './format';
import { Sync, type LogEntry, type SyncStatus } from './sync';
import type { Agent, QuestionDetail, QuestionStatus, QuestionSummary } from './types';

// ---------- configuration ----------

const STORAGE_KEY = 'agent-orchestrator-dashboard';
const DEFAULT_BASE_URL = 'http://127.0.0.1:9999';

interface Config extends ApiConfig {
  remember: boolean;
}

function loadConfig(): Config {
  const stored = localStorage.getItem(STORAGE_KEY) ?? sessionStorage.getItem(STORAGE_KEY);
  let parsed: Partial<ApiConfig> = {};
  try {
    parsed = stored ? (JSON.parse(stored) as Partial<ApiConfig>) : {};
  } catch {
    // Ignore a corrupt entry.
  }
  return {
    baseUrl: parsed.baseUrl || DEFAULT_BASE_URL,
    token: parsed.token ?? '',
    remember: localStorage.getItem(STORAGE_KEY) !== null,
  };
}

function saveConfig(): void {
  localStorage.removeItem(STORAGE_KEY);
  sessionStorage.removeItem(STORAGE_KEY);
  const storage = config.remember ? localStorage : sessionStorage;
  storage.setItem(STORAGE_KEY, JSON.stringify({ baseUrl: config.baseUrl, token: config.token }));
}

const config = loadConfig();
const api = createApi(() => config);
const sync = new Sync(api);

// ---------- UI state ----------

interface DetailState {
  id: string;
  loading: boolean;
  data: QuestionDetail | null;
  error: string | null;
  gone: boolean;
}

const ui = {
  from: '',
  to: '',
  status: 'all' as 'all' | QuestionStatus,
  search: '',
  detail: null as DetailState | null,
  drawerKey: '',
  agentOptionsKey: '',
  nextDeadline: Infinity,
  shownError: null as string | null,
};

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

// ---------- rendering ----------

let renderQueued = false;
function scheduleRender(): void {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    render();
  });
}

function render(): void {
  renderHeader();
  renderStats();
  renderAgents();
  renderFilters();
  renderQuestions();
  renderActivity();
  renderDrawer();
  tick();
}

const STATUS_LABELS: Record<SyncStatus, string> = {
  idle: 'Not connected',
  connecting: 'Connecting…',
  live: 'Live',
  reconnecting: 'Reconnecting…',
  error: 'Disconnected',
};

function renderHeader(): void {
  const status = $('status');
  status.className = `status status-${sync.status}`;
  status.title = sync.error ?? '';
  status.replaceChildren(h('span', { class: 'dot' }), STATUS_LABELS[sync.status]);

  $('run').replaceChildren(
    ...(sync.runId
      ? [
          'run ',
          h('code', { title: sync.runId }, sync.runId.slice(0, 8)),
          sync.stats ? ` · started ${fmtClock(sync.stats.startedAt)}` : '',
          sync.lastSeq != null ? ` · seq ${sync.lastSeq}` : '',
        ]
      : []),
  );
  $('server').textContent = config.baseUrl.replace(/^https?:\/\//, '');
  const problem = $('problem');
  problem.hidden = sync.status === 'live' || !sync.error;
  problem.textContent = sync.error ?? '';
}

function meter(count: number, max: number): HTMLElement {
  const ratio = max > 0 ? count / max : 0;
  const level = ratio > 0.9 ? 'danger' : ratio > 0.7 ? 'attention' : '';
  return h(
    'div',
    { class: 'meter', title: `${count} of ${max}` },
    h('span', { class: level, style: `width:${Math.min(100, ratio * 100).toFixed(1)}%` }),
  );
}

function tile(label: string, value: string | number, sub: string, bar?: HTMLElement): HTMLElement {
  return h(
    'div',
    { class: 'tile' },
    h('div', { class: 'tile-label' }, label),
    h('div', { class: 'tile-value' }, String(value)),
    h('div', { class: 'tile-sub' }, sub),
    bar,
  );
}

function renderStats(): void {
  const stats = sync.stats;
  if (!stats) {
    $('stats').replaceChildren();
    return;
  }
  const eviction = stats.eviction;
  $('stats').replaceChildren(
    tile('Agents', stats.agents.count, `of ${stats.agents.max}`, meter(stats.agents.count, stats.agents.max)),
    tile(
      'Questions',
      stats.questions.count,
      `${stats.questions.pending} pending · ${stats.questions.answered} answered · max ${stats.questions.max}`,
      meter(stats.questions.count, stats.questions.max),
    ),
    tile('Answers', stats.answers.count, `of ${stats.answers.max}`, meter(stats.answers.count, stats.answers.max)),
    tile(
      'Busiest sender',
      stats.perSender.highest,
      `of ${stats.perSender.max} per sender`,
      meter(stats.perSender.highest, stats.perSender.max),
    ),
    tile(
      'Lifetimes',
      eviction.enabled ? 'Eviction on' : 'Eviction off',
      `question ${fmtSeconds(eviction.questionTimeoutSeconds)} · answer ${fmtSeconds(
        eviction.answerRetentionSeconds,
      )} · idle agent ${fmtSeconds(eviction.agentIdleTimeoutSeconds)} · sweep ${fmtSeconds(
        eviction.intervalSeconds,
      )}`,
    ),
    tile('MCP', stats.mcp.protocol, `${stats.mcp.endpoint} · results as ${stats.mcp.toolResultFormat}`),
  );
}

function deadline(question: QuestionSummary): string {
  return question.answer ? question.answer.retainedUntil : question.expiresAt;
}

/** Questions the server still lists: entries past their deadline are hidden before cleanup. */
function visibleQuestions(): QuestionSummary[] {
  const now = sync.now();
  return [...sync.questions.values()].filter((question) => Date.parse(deadline(question)) > now);
}

function since(iso: string): HTMLElement {
  return h('time', { datetime: iso, 'data-since': iso, title: new Date(iso).toLocaleString() });
}

function until(iso: string, doneText = 'now'): HTMLElement {
  return h('time', {
    datetime: iso,
    'data-until': iso,
    'data-done': doneText,
    title: new Date(iso).toLocaleString(),
  });
}

function iconButton(name: 'trash' | 'x', label: string, onClick: () => void, extraClass = ''): HTMLElement {
  return h(
    'button',
    { type: 'button', class: `btn-octicon ${extraClass}`, title: label, 'aria-label': label, onclick: onClick },
    icon(name),
  );
}

function renderAgents(): void {
  const agents = [...sync.agents.values()];
  $('agents-count').textContent = String(agents.length);
  const container = $('agents');
  if (!agents.length) {
    container.replaceChildren(blankslate(sync.ready ? 'No agents registered' : 'Waiting for data…'));
    return;
  }

  const incoming = new Map<string, number>();
  const outgoing = new Map<string, number>();
  for (const question of visibleQuestions()) {
    if (question.status !== 'pending') continue;
    incoming.set(question.to.id, (incoming.get(question.to.id) ?? 0) + 1);
    outgoing.set(question.from.id, (outgoing.get(question.from.id) ?? 0) + 1);
  }

  container.replaceChildren(
    ...agents.map((agent) => {
      const selected = ui.from === agent.id || ui.to === agent.id;
      return h(
        'article',
        { class: `agent${selected ? ' selected' : ''}` },
        h(
          'div',
          { class: 'agent-head' },
          h('span', { class: 'avatar', style: `--hue:${hue(agent.name)}` }, initials(agent.name)),
          h(
            'div',
            { class: 'agent-title' },
            h('span', { class: 'agent-name' }, agent.name),
            h('code', { class: 'agent-id', title: agent.id }, agent.id.slice(0, 8)),
          ),
          iconButton('trash', `Remove agent ${agent.name}`, () => void removeAgent(agent), 'danger'),
        ),
        h('p', { class: 'agent-role', title: agent.role }, agent.role),
        h(
          'div',
          { class: 'agent-links' },
          h(
            'button',
            { type: 'button', class: 'link', onclick: () => setFilter({ from: '', to: agent.id }) },
            h('strong', null, String(incoming.get(agent.id) ?? 0)),
            ' incoming',
          ),
          h(
            'button',
            { type: 'button', class: 'link', onclick: () => setFilter({ from: agent.id, to: '' }) },
            h('strong', null, String(outgoing.get(agent.id) ?? 0)),
            ' outgoing',
          ),
          h('span', { class: 'muted' }, 'active ', since(agent.lastActivity)),
        ),
        h(
          'div',
          { class: 'idle' },
          h(
            'div',
            { class: 'idle-bar' },
            h('span', { 'data-bar-until': agent.evictsAt, 'data-bar-total': sync.idleMs }),
          ),
          h('span', { class: 'idle-label' }, 'evicted in ', until(agent.evictsAt, 'any moment')),
        ),
      );
    }),
  );
}

// Filters are built once; only the agent options are refreshed, so open dropdowns stay open.
const fromSelect = h('select', { 'aria-label': 'From agent', onchange: () => setFilter({ from: fromSelect.value }) });
const toSelect = h('select', { 'aria-label': 'To agent', onchange: () => setFilter({ to: toSelect.value }) });
const searchInput = h('input', {
  type: 'search',
  placeholder: 'Filter text…',
  'aria-label': 'Filter by text',
  oninput: () => {
    ui.search = searchInput.value;
    scheduleRender();
  },
});
const statusButtons = (['all', 'pending', 'answered'] as const).map((status) =>
  h(
    'button',
    { type: 'button', class: 'segment', onclick: () => setFilter({ status }) },
    status[0]!.toUpperCase() + status.slice(1),
  ),
);
const clearButton = h(
  'button',
  {
    type: 'button',
    class: 'btn-link',
    onclick: () => {
      searchInput.value = '';
      setFilter({ from: '', to: '', status: 'all', search: '' });
    },
  },
  'Clear',
);

function initFilters(): void {
  $('filters').replaceChildren(
    h('label', { class: 'select' }, h('span', null, 'From'), fromSelect),
    h('label', { class: 'select' }, h('span', null, 'To'), toSelect),
    h('div', { class: 'segmented', role: 'group', 'aria-label': 'Status' }, statusButtons),
    searchInput,
    clearButton,
  );
}

function setFilter(change: Partial<Pick<typeof ui, 'from' | 'to' | 'status' | 'search'>>): void {
  Object.assign(ui, change);
  scheduleRender();
}

function renderFilters(): void {
  const agents = [...sync.agents.values()];
  if (ui.from && !sync.agents.has(ui.from)) ui.from = '';
  if (ui.to && !sync.agents.has(ui.to)) ui.to = '';
  const key = agents.map((agent) => `${agent.id}:${agent.name}`).join('|');
  if (key !== ui.agentOptionsKey) {
    ui.agentOptionsKey = key;
    for (const select of [fromSelect, toSelect]) {
      select.replaceChildren(
        h('option', { value: '' }, 'Any agent'),
        ...agents.map((agent) => h('option', { value: agent.id }, agent.name)),
      );
    }
  }
  fromSelect.value = ui.from;
  toSelect.value = ui.to;
  statusButtons.forEach((button, index) => {
    const selected = ['all', 'pending', 'answered'][index] === ui.status;
    button.classList.toggle('selected', selected);
    button.setAttribute('aria-pressed', String(selected));
  });
  clearButton.hidden = !(ui.from || ui.to || ui.status !== 'all' || ui.search);
}

function matches(question: QuestionSummary): boolean {
  if (ui.from && question.from.id !== ui.from) return false;
  if (ui.to && question.to.id !== ui.to) return false;
  if (ui.status !== 'all' && question.status !== ui.status) return false;
  const needle = ui.search.trim().toLowerCase();
  if (!needle) return true;
  return [question.excerpt, question.answer?.excerpt, question.from.name, question.to.name, question.id].some(
    (text) => text?.toLowerCase().includes(needle),
  );
}

function stateLabel(status: QuestionStatus): HTMLElement {
  return h('span', { class: `state state-${status}` }, status === 'pending' ? 'Pending' : 'Answered');
}

function route(from: { name: string }, to: { name: string }): HTMLElement {
  return h(
    'span',
    { class: 'route' },
    h('span', { class: 'agent-ref' }, from.name),
    icon('arrow'),
    h('span', { class: 'agent-ref' }, to.name),
  );
}

function renderQuestions(): void {
  const all = visibleQuestions().sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const shown = all.filter(matches);
  ui.nextDeadline = Math.min(Infinity, ...all.map((question) => Date.parse(deadline(question))));
  $('questions-count').textContent =
    shown.length === all.length ? String(all.length) : `${shown.length} / ${all.length}`;

  const container = $('questions');
  const scrollTop = container.scrollTop;
  if (!shown.length) {
    container.replaceChildren(
      blankslate(
        !sync.ready ? 'Waiting for data…' : all.length ? 'No questions match the filters' : 'No conversations yet',
      ),
    );
    return;
  }
  container.replaceChildren(
    h(
      'table',
      { class: 'table' },
      h(
        'thead',
        null,
        h(
          'tr',
          null,
          h('th', null, 'Status'),
          h('th', null, 'Route'),
          h('th', null, 'Message'),
          h('th', { class: 'num' }, 'Chars'),
          h('th', null, 'Asked'),
          h('th', null, 'Removed in'),
        ),
      ),
      h(
        'tbody',
        null,
        shown.map((question) =>
          h(
            'tr',
            {
              class: ui.detail?.id === question.id ? 'selected' : null,
              tabindex: 0,
              onclick: () => openDetail(question.id),
              onkeydown: (event: Event) => {
                if ((event as KeyboardEvent).key === 'Enter') openDetail(question.id);
              },
            },
            h('td', null, stateLabel(question.status)),
            h('td', null, route(question.from, question.to)),
            h(
              'td',
              { class: 'message' },
              h('div', { class: 'excerpt' }, question.excerpt),
              question.answer &&
                h('div', { class: 'excerpt answer-excerpt' }, h('span', { class: 'reply' }, '↳ '), question.answer.excerpt),
            ),
            h(
              'td',
              { class: 'num muted' },
              fmtSize(question.textLength),
              question.answer ? h('div', null, fmtSize(question.answer.textLength)) : null,
            ),
            h('td', { class: 'muted nowrap' }, since(question.createdAt)),
            h('td', { class: 'nowrap' }, until(deadline(question))),
          ),
        ),
      ),
    ),
  );
  container.scrollTop = scrollTop;
}

function describeEntry(entry: LogEntry): { label: string; tone: string; text: (string | Node)[] } {
  const admin = 'by' in entry && entry.by === 'admin' ? ' by admin' : '';
  switch (entry.type) {
    case 'system':
      return { label: 'system', tone: entry.level === 'info' ? 'neutral' : entry.level, text: [entry.text] };
    case 'agent-registered':
      return { label: 'registered', tone: 'success', text: [h('strong', null, entry.agent.name), ` (${entry.agent.role})`] };
    case 'agent-unregistered':
      return {
        label: 'unregistered',
        tone: admin ? 'danger' : 'neutral',
        text: [h('strong', null, entry.agent.name), ` left${admin}`, removed(entry.removedQuestions)],
      };
    case 'agent-evicted':
      return {
        label: 'evicted',
        tone: 'attention',
        text: [h('strong', null, entry.agent.name), ' was idle too long', removed(entry.removedQuestions)],
      };
    case 'question-asked':
      return { label: 'asked', tone: 'accent', text: [route(entry.from, entry.to), ' ', entry.excerpt ?? ''] };
    case 'question-answered':
      return { label: 'answered', tone: 'success', text: [route(entry.to, entry.from), ' ', entry.excerpt ?? ''] };
    case 'question-cancelled':
      return { label: 'cancelled', tone: admin ? 'danger' : 'neutral', text: [route(entry.from, entry.to), ` cancelled${admin}`] };
    case 'question-expired':
      return {
        label: 'expired',
        tone: 'neutral',
        text: [route(entry.from, entry.to), entry.status === 'pending' ? ' expired unanswered' : ' answer retention ended'],
      };
  }
}

function removed(count: number): string {
  return count ? `; ${count} question${count === 1 ? '' : 's'} removed` : '';
}

function renderActivity(): void {
  const container = $('activity');
  const scrollTop = container.scrollTop;
  if (!sync.log.length) {
    container.replaceChildren(h('li', { class: 'blankslate' }, 'No activity yet'));
    return;
  }
  container.replaceChildren(
    ...[...sync.log].reverse().map((entry) => {
      const { label, tone, text } = describeEntry(entry);
      const questionId = 'questionId' in entry ? entry.questionId : null;
      const clickable = questionId != null && sync.questions.has(questionId);
      return h(
        'li',
        {
          class: `timeline-item${clickable ? ' clickable' : ''}`,
          onclick: clickable ? () => openDetail(questionId) : null,
        },
        h('time', { class: 'muted', datetime: entry.timestamp }, fmtClock(entry.timestamp)),
        h('span', { class: `label label-${tone}` }, label),
        h('span', { class: 'timeline-text' }, text),
      );
    }),
  );
  container.scrollTop = scrollTop;
}

function blankslate(text: string): HTMLElement {
  return h('div', { class: 'blankslate' }, text);
}

// ---------- question detail drawer ----------

function openDetail(id: string): void {
  ui.detail = { id, loading: true, data: null, error: null, gone: false };
  scheduleRender();
  void loadDetail(id);
}

function closeDetail(): void {
  ui.detail = null;
  scheduleRender();
}

async function loadDetail(id: string): Promise<void> {
  try {
    const data = await api.question(id);
    if (ui.detail?.id !== id) return;
    Object.assign(ui.detail, { data, loading: false, error: null, gone: false });
  } catch (error) {
    if (ui.detail?.id !== id) return;
    ui.detail.loading = false;
    if (error instanceof ApiError && error.status === 404) ui.detail.gone = true;
    else ui.detail.error = describeError(error);
  }
  scheduleRender();
}

function onSyncChange(): void {
  const detail = ui.detail;
  if (detail?.data && sync.ready) {
    const live = sync.questions.get(detail.id);
    if (!live) detail.gone = true;
    else if (live.status === 'answered' && !detail.data.answer && !detail.loading) {
      detail.loading = true;
      void loadDetail(detail.id);
    }
  }
  // Fatal errors, and failures before the first successful connection, open the dialog once.
  const failedToConnect = sync.status === 'reconnecting' && !sync.everLive;
  if ((sync.status === 'error' || failedToConnect) && sync.error && sync.error !== ui.shownError) {
    ui.shownError = sync.error;
    openSettings(sync.error);
  }
}

function participant(label: string, agent: { id: string; name: string; role: string }): HTMLElement {
  return h(
    'div',
    { class: 'participant' },
    h('dt', null, label),
    h('dd', null, h('strong', null, agent.name), ' ', h('code', { title: agent.id }, agent.id.slice(0, 8)), h('div', { class: 'muted' }, agent.role)),
  );
}

function renderDrawer(): void {
  const drawer = $('drawer');
  const detail = ui.detail;
  const live = detail ? sync.questions.get(detail.id) : undefined;
  const key = detail
    ? [detail.id, detail.loading, detail.error, detail.gone, Boolean(detail.data), Boolean(detail.data?.answer), live?.status].join()
    : '';
  if (key === ui.drawerKey) return; // unchanged: keep scroll position and text selection
  ui.drawerKey = key;

  if (!detail) {
    drawer.hidden = true;
    drawer.replaceChildren();
    return;
  }
  drawer.hidden = false;
  const question = detail.data;
  const status = live?.status ?? question?.status;

  drawer.replaceChildren(
    h(
      'header',
      { class: 'drawer-header' },
      h('h2', null, 'Question'),
      status ? stateLabel(status) : null,
      h('code', { class: 'muted', title: detail.id }, detail.id.slice(0, 8)),
      h('span', { class: 'spacer' }),
      iconButton('x', 'Close', closeDetail),
    ),
    h(
      'div',
      { class: 'drawer-body' },
      detail.gone &&
        h(
          'p',
          { class: 'flash flash-warn' },
          question
            ? 'This question is gone: it expired, was cancelled, or its agent was removed. This is the last loaded copy.'
            : 'This question no longer exists.',
        ),
      detail.error && h('p', { class: 'flash flash-error' }, detail.error),
      detail.loading && !question && h('p', { class: 'muted' }, 'Loading…'),
      question && [
        h(
          'dl',
          { class: 'meta' },
          participant('From', question.from),
          participant('To', question.to),
          h(
            'div',
            null,
            h('dt', null, 'Asked'),
            h('dd', null, fmtClock(question.createdAt), ' · ', since(question.createdAt)),
          ),
          h(
            'div',
            null,
            h('dt', null, question.answer ? 'Retained until' : 'Expires'),
            h(
              'dd',
              null,
              fmtClock(question.answer ? question.answer.retainedUntil : question.expiresAt),
              ' · in ',
              until(question.answer ? question.answer.retainedUntil : question.expiresAt),
            ),
          ),
        ),
        h(
          'section',
          { class: 'message-box' },
          h('header', null, h('strong', null, question.from.name), ' asked', h('span', { class: 'muted' }, ` · ${question.textLength} chars`)),
          h('pre', { class: 'message-text' }, question.text),
        ),
        question.answer
          ? h(
              'section',
              { class: 'message-box answer' },
              h(
                'header',
                null,
                h('strong', null, question.to.name),
                ' answered',
                h('span', { class: 'muted' }, ` · ${fmtClock(question.answer.createdAt)} · ${question.answer.textLength} chars`),
              ),
              h('pre', { class: 'message-text' }, question.answer.text),
            )
          : h('p', { class: 'waiting muted' }, detail.loading ? 'Loading the answer…' : 'Waiting for an answer…'),
      ],
    ),
    h(
      'footer',
      { class: 'drawer-footer' },
      h(
        'button',
        {
          type: 'button',
          class: 'btn btn-danger',
          disabled: detail.gone,
          onclick: () => void removeQuestion(detail.id),
        },
        icon('trash'),
        ' Delete question',
      ),
    ),
  );
}

// ---------- actions ----------

async function removeAgent(agent: Agent): Promise<void> {
  const count = visibleQuestions().filter((q) => q.from.id === agent.id || q.to.id === agent.id).length;
  const message =
    `Remove agent "${agent.name}"?\n\n` +
    (count ? `${count} question${count === 1 ? '' : 's'} involving it will be deleted. ` : '') +
    'The agent must register again to continue.';
  if (!confirm(message)) return;
  try {
    await api.deleteAgent(agent.id);
  } catch (error) {
    alert(`Could not remove ${agent.name}: ${describeError(error)}`);
  }
}

async function removeQuestion(id: string): Promise<void> {
  if (!confirm('Delete this question and its answer? The agents are not notified.')) return;
  try {
    await api.deleteQuestion(id);
    closeDetail();
  } catch (error) {
    alert(`Could not delete the question: ${describeError(error)}`);
  }
}

// ---------- connection settings ----------

const settingsDialog = $<HTMLDialogElement>('settings');
const settingsForm = $<HTMLFormElement>('settings-form');

function openSettings(error?: string): void {
  const fields = settingsForm.elements as HTMLFormControlsCollection & {
    baseUrl: HTMLInputElement;
    token: HTMLInputElement;
    remember: HTMLInputElement;
  };
  fields.baseUrl.value = config.baseUrl;
  fields.token.value = config.token;
  fields.remember.checked = config.remember;
  const errorBox = $('settings-error');
  errorBox.hidden = !error;
  errorBox.textContent = error ?? '';
  if (!settingsDialog.open) settingsDialog.showModal();
}

settingsDialog.addEventListener('close', () => {
  if (settingsDialog.returnValue !== 'save') return;
  const data = new FormData(settingsForm);
  const baseUrl = String(data.get('baseUrl')).trim().replace(/\/+$/, '');
  if (baseUrl !== config.baseUrl) sync.forget();
  config.baseUrl = baseUrl;
  config.token = String(data.get('token')).trim();
  config.remember = data.get('remember') === 'on';
  saveConfig();
  ui.shownError = null;
  sync.start();
});

// ---------- clock ----------

/** Updates countdowns and idle bars every second without rebuilding the DOM. */
function tick(): void {
  const now = sync.now();
  if (now >= ui.nextDeadline) scheduleRender();
  for (const element of document.querySelectorAll<HTMLElement>('[data-since]')) {
    element.textContent = `${fmtDuration(now - Date.parse(element.dataset.since!))} ago`;
  }
  for (const element of document.querySelectorAll<HTMLElement>('[data-until]')) {
    const remaining = Date.parse(element.dataset.until!) - now;
    element.textContent = remaining > 0 ? fmtDuration(remaining) : element.dataset.done ?? 'now';
    element.classList.toggle('urgent', remaining < 30_000);
  }
  for (const element of document.querySelectorAll<HTMLElement>('[data-bar-until]')) {
    const remaining = Date.parse(element.dataset.barUntil!) - now;
    const ratio = Math.max(0, Math.min(1, remaining / Number(element.dataset.barTotal)));
    element.style.width = `${(ratio * 100).toFixed(1)}%`;
    element.classList.toggle('urgent', remaining < 30_000);
  }
}

// ---------- start ----------

initFilters();
sync.addEventListener('change', () => {
  onSyncChange();
  scheduleRender();
});
$('settings-button').addEventListener('click', () => openSettings(sync.error ?? undefined));
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && ui.detail && !settingsDialog.open) closeDetail();
});
setInterval(tick, 1000);
render();

if (config.token) sync.start();
else openSettings();
