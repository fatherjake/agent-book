/**
 * What is on screen: the open session, its tab and the selected item. It lives in the URL hash
 * (`#/session/<id>/<tab>/<kind>:<key>`) so a reload or a shared link opens the same view, and it is
 * described in words for the page chat.
 */
import type { Item, SessionDetail, Turn } from '../../server/src/session-detail';
import type { SessionSummary } from '../../server/src/sessions';
import { compare, finished, type LabState } from './lab';
import { firstLine, formatMs, formatTokens, formatUsd } from './format';

export const TABS = [
  { id: 'convo', label: 'Convo' },
  { id: 'sessions', label: 'Sessions' },
  { id: 'usage', label: 'Usage' },
  { id: 'suggestions', label: 'Suggestions' },
] as const;
export type Tab = (typeof TABS)[number]['id'];

export type Selection =
  | { kind: 'turn'; key: string }
  | { kind: 'tool'; key: string }
  | { kind: 'child'; key: string }
  /** A lab suggestion by id, or "baseline". */
  | { kind: 'suggestion'; key: string };

export interface View {
  id: string | null;
  tab: Tab;
  sel: Selection | null;
}

const KINDS = new Set(['turn', 'tool', 'child', 'suggestion']);

export function parseHash(hash: string): View {
  const m = hash.match(/^#\/session\/([0-9a-f-]{36})(?:\/([a-z]+))?(?:\/([a-z]+):(.+))?$/);
  if (!m) return { id: null, tab: 'convo', sel: null };
  // time and cost were merged into usage (old links land there); changes was dropped (falls to convo).
  const name = m[2] === 'time' || m[2] === 'cost' ? 'usage' : m[2];
  const tab = (TABS.some((t) => t.id === name) ? name : 'convo') as Tab;
  const sel = m[3] && KINDS.has(m[3]) ? ({ kind: m[3], key: decodeURIComponent(m[4]) } as Selection) : null;
  return { id: m[1], tab, sel };
}

export function toHash(v: View): string {
  if (!v.id) return '#/';
  return `#/session/${v.id}/${v.tab}${v.sel ? `/${v.sel.kind}:${encodeURIComponent(v.sel.key)}` : ''}`;
}

export const sameSel = (a: Selection | null, kind: Selection['kind'], key: string) => a?.kind === kind && a.key === key;

export const titleOf = (s: SessionSummary) => s.title ?? firstLine(s.firstPrompt) ?? 'Untitled session';

/** A turn in one line: the prompt, or what woke Claude up. */
export function turnLabel(t: { promptKind: Turn['promptKind']; promptLabel: string | null }): string {
  if (t.promptKind === 'task') return t.promptLabel?.startsWith('Background') ? t.promptLabel : `Background task: ${t.promptLabel ?? ''}`;
  if (t.promptKind === 'message') return `Message: ${t.promptLabel ?? ''}`;
  return t.promptLabel ?? '(no prompt)';
}

type ToolItem = Extract<Item, { kind: 'tool' }>;

/** A tool call by its id, wherever it sits (subagents included), with the turn it belongs to. */
export function findTool(d: SessionDetail, id: string): { tool: ToolItem; turn: Turn; n: number } | null {
  const walk = (items: Item[]): ToolItem | null => {
    for (const i of items) {
      if (i.kind === 'tool' && i.id === id) return i;
      if (i.kind === 'subagent' || i.kind === 'workflow') {
        const hit = walk(i.items);
        if (hit) return hit;
      }
    }
    return null;
  };
  for (let n = 0; n < d.turns.length; n++) {
    const tool = walk(d.turns[n].items);
    if (tool) return { tool, turn: d.turns[n], n: n + 1 };
  }
  return null;
}

export const findTurn = (d: SessionDetail, promptId: string) => {
  const n = d.turns.findIndex((t) => t.promptId === promptId);
  return n < 0 ? null : { turn: d.turns[n], n: n + 1 };
};

const cut = (s: string | null | undefined, n: number) => (!s ? '' : s.length > n ? `${s.slice(0, n)}…` : s);

/** What the user is looking at, in words, sent with each chat message. */
export function describeView(d: SessionDetail | null, v: View, lab: LabState | null = null): string {
  if (!d || !v.id) return 'The session list; no session is open.';
  const tab = TABS.find((t) => t.id === v.tab)?.label ?? v.tab;
  const lines = [`Session "${titleOf(d.session)}" (${d.session.id}), ${tab} tab.`];
  const s = v.sel;
  if (!s) lines.push('Nothing is selected.');
  else if (s.kind === 'turn') {
    const hit = findTurn(d, s.key);
    if (hit) {
      const t = hit.turn;
      lines.push(`Selected: turn #${hit.n} at ${t.ts} (${formatMs(t.durationMs)}, ${formatUsd(t.costUsd)}, ${t.toolCalls} tool calls).`);
      lines.push(`Prompt (${t.promptKind}): ${cut(t.prompt, 3000)}`);
      for (const i of t.items) {
        if (i.kind === 'response') lines.push(`Claude: ${cut(i.text, 1500)}`);
        else if (i.kind === 'tool') lines.push(`Tool ${i.name}: ${cut(i.label, 200)} (${formatMs(i.durationMs)}${i.success ? '' : ', failed'})`);
        else if (i.kind === 'subagent') lines.push(`Subagent ${i.label ?? i.agentType ?? ''}: ${i.items.length} steps, ${formatMs(i.durationMs)}, ${formatUsd(i.costUsd)}`);
        else if (i.kind === 'workflow')
          lines.push(`Workflow ${i.name ?? i.runId}: ${i.items.length} subagents (${i.items.map((g) => (g.kind === 'subagent' ? (g.label ?? g.agentId) : '')).join('; ')}), ${formatMs(i.durationMs)}, ${formatUsd(i.costUsd)}`);
        else if (i.kind === 'error') lines.push(`API error: ${i.text}`);
      }
    }
  } else if (s.kind === 'tool') {
    const hit = findTool(d, s.key);
    if (hit) {
      lines.push(`Selected: a ${hit.tool.name} call in turn #${hit.n} at ${hit.tool.ts}, ${formatMs(hit.tool.durationMs)}${hit.tool.success ? '' : ', failed'} (tool_use_id ${s.key}; its output is in spans.output).`);
      lines.push(`Input: ${cut(hit.tool.input, 4000)}`);
    }
  } else if (s.kind === 'child') {
    const c = d.children.find((x) => x.id === s.key);
    if (c) lines.push(`Selected: launched session ${c.id} "${titleOf(c)}" in ${c.folder ?? '?'}, ${formatUsd(c.costUsd)}, ${formatTokens(c.tokens)} tokens.${c.summary ? ` Recap: ${c.summary}` : ''}`);
  } else if (s.kind === 'suggestion' && lab?.brief) {
    const v2 = lab.brief.version;
    lines.push(`Suggestions lab. Brief (v${v2}): ${cut(lab.brief.task, 1500)}\nChecks: ${lab.brief.checks.join(' | ')}`);
    const base = finished(lab.baseline, v2);
    const x = lab.suggestions.find((y) => y.id === s.key);
    if (s.key === 'baseline') lines.push(`Selected: the baseline (${base.length} finished runs).`);
    else if (x) {
      lines.push(`Selected: suggestion #${x.rank} "${x.title}" (${x.kind})${x.decision ? `, ${x.decision} by the user` : ', not yet accepted or rejected'}. ${x.description}\nExpected: ${x.expected}\nEvidence: ${x.evidence}\nThe change:\n${cut(x.diff, 4000)}`);
      const c = compare(base, finished(x.runs, v2));
      if (c) lines.push(`Results (medians, ${base.length} baseline vs ${finished(x.runs, v2).length} with change): ${Object.entries(c).map(([k, m]) => `${k} ${Number.isFinite(m.base) ? m.base.toFixed(3) : '—'} → ${Number.isFinite(m.cand) ? m.cand.toFixed(3) : '—'}${m.noise ? ' (noise)' : ''}`).join('; ')}`);
      else lines.push('No finished runs yet.');
    }
  }
  return lines.join('\n');
}
