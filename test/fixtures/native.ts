import { randomUUID } from 'node:crypto';

/**
 * Builders for the two native session formats, shaped from the real files on disk rather
 * than from documentation. Every field that appears here was observed in a live session;
 * the field *names* are the contract baton depends on, so a fixture that invents one is
 * worse than no fixture at all.
 *
 * Claude: `~/.claude/projects/<cwd with non-alphanumerics dashed>/<uuid>.jsonl`
 * Codex:  `~/.codex/sessions/YYYY/MM/DD/rollout-<stamp>-<uuid>.jsonl`
 */

export const CWD = '/proj/app';

// ------------------------------------------------------------------ Claude

interface ClaudeOpts {
  cwd?: string;
  sessionId?: string;
  parentUuid?: string | null;
  uuid?: string;
  at?: string;
  sidechain?: boolean;
  meta?: boolean;
}

function envelope(o: ClaudeOpts) {
  return {
    uuid: o.uuid ?? randomUUID(),
    parentUuid: o.parentUuid ?? null,
    sessionId: o.sessionId ?? 'sess-1',
    cwd: o.cwd ?? CWD,
    gitBranch: 'main',
    version: '2.1.266',
    timestamp: o.at ?? '2026-12-02T10:00:00.000Z',
    userType: 'external',
    isSidechain: o.sidechain ?? false,
  };
}

export const cUser = (text: string, o: ClaudeOpts = {}) => ({
  type: 'user',
  ...envelope(o),
  ...(o.meta ? { isMeta: true } : {}),
  message: { role: 'user', content: text },
});

export const cAssistant = (text: string, o: ClaudeOpts = {}) => ({
  type: 'assistant',
  ...envelope(o),
  message: { role: 'assistant', content: [{ type: 'text', text }] },
});

export const cThinking = (text: string, o: ClaudeOpts = {}) => ({
  type: 'assistant',
  ...envelope(o),
  message: { role: 'assistant', content: [{ type: 'thinking', thinking: text, signature: 'sig' }] },
});

export const cCall = (name: string, input: unknown, id: string, o: ClaudeOpts = {}) => ({
  type: 'assistant',
  ...envelope(o),
  message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
});

export const cResult = (id: string, content: unknown, o: ClaudeOpts & { error?: boolean } = {}) => ({
  type: 'user',
  ...envelope(o),
  toolUseResult: content,
  message: {
    role: 'user',
    content: [{ type: 'tool_result', tool_use_id: id, content, ...(o.error ? { is_error: true } : {}) }],
  },
});

/**
 * The pair Claude writes when it compacts: a boundary record whose `parentUuid` is
 * deliberately null, immediately followed by the summary as a user turn.
 *
 * The numbers default to the ones measured on this machine — 1,000,879 tokens in,
 * 16,682 out. That history is gone from the file for good.
 */
export const cCompaction = (summary: string, o: ClaudeOpts & { pre?: number; post?: number } = {}) => [
  {
    type: 'system',
    subtype: 'compact_boundary',
    ...envelope({ ...o, parentUuid: null }),
    logicalParentUuid: o.parentUuid ?? null,
    content: 'Conversation compacted',
    level: 'info',
    compactMetadata: {
      trigger: 'auto',
      preTokens: o.pre ?? 1_000_879,
      postTokens: o.post ?? 16_682,
      cumulativeDroppedTokens: (o.pre ?? 1_000_879) - (o.post ?? 16_682),
    },
  },
  {
    type: 'user',
    ...envelope(o),
    isCompactSummary: true,
    isVisibleInTranscriptOnly: true,
    message: { role: 'user', content: summary },
  },
];

// ------------------------------------------------------------------ Codex

export const xMeta = (sessionId: string, cwd = CWD) => ({
  type: 'session_meta',
  ordinal: 0,
  timestamp: '2026-12-02T10:00:00.000Z',
  payload: {
    id: sessionId,
    session_id: sessionId,
    timestamp: '2026-12-02T10:00:00.000Z',
    cwd,
    cli_version: '0.60.0',
    model_provider: 'openai',
    originator: 'codex_cli_rs',
    source: 'cli',
    thread_source: 'cli',
    git: { branch: 'main' },
    history_mode: 'full',
  },
});

const xItem = (payload: Record<string, unknown>, ordinal: number) => ({
  type: 'response_item',
  ordinal,
  timestamp: '2026-12-02T10:01:00.000Z',
  payload,
});

export const xMessage = (role: 'user' | 'assistant' | 'developer', text: string, ordinal: number) =>
  xItem(
    {
      type: 'message',
      role,
      id: `msg_${ordinal}`,
      content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }],
    },
    ordinal,
  );

export const xCall = (name: string, input: string, callId: string, ordinal: number) =>
  xItem({ type: 'custom_tool_call', call_id: callId, name, input, status: 'completed', id: `c_${ordinal}` }, ordinal);

export const xOutput = (callId: string, output: string, ordinal: number) =>
  xItem({ type: 'custom_tool_call_output', call_id: callId, output, id: `o_${ordinal}` }, ordinal);

/** Opaque reasoning: `encrypted_content` only, `summary` empty, exactly as observed. */
export const xReasoning = (ordinal: number) =>
  xItem({ type: 'reasoning', id: `r_${ordinal}`, summary: [], encrypted_content: 'gAAAAAB-opaque' }, ordinal);

/**
 * A UI event. Codex writes one of these for the same content it writes as a
 * `response_item`, so an importer that reads both doubles every turn in the session.
 */
export const xEvent = (ordinal: number, text = 'duplicated') =>
  ({
    type: 'event_msg',
    ordinal,
    timestamp: '2026-12-02T10:01:00.000Z',
    payload: {
      type: 'item_completed',
      item: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] },
      turn_id: 't1',
      thread_id: 'th1',
    },
  }) as const;

export const jsonl = (records: readonly unknown[]): string => records.map((r) => `${JSON.stringify(r)}\n`).join('');
