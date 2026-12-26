// Decide whether permission refusals blocked a turn, where the restriction comes from, and which recovery fits.

import { permissionPreset } from './agents/common.js';

export interface Denial {
  tool: string;
  path?: string;
  write: boolean;
  key?: string;
}

export type BlockSource = 'preset' | 'desktop' | 'host';
export type RecoveryAction = 'change-permission' | 'manage-desktop' | 'open-settings';

export interface PermissionBlock {
  state: 'blocked' | 'noted' | 'resolved';
  source: BlockSource;
  agent: string;
  permission: string;
  tool: string;
  path: string | null;
  write: boolean;
  message: string;
  actions: RecoveryAction[];
  suggestedPermission?: 'edit';
  folder?: string;
}

/** The parts of a chat step this module reads. Steps come from adapters and may carry more fields. */
export interface PermissionStep {
  key?: string;
  kind?: string;
  state?: string;
  detail?: string | null;
  info?: {
    op?: string;
    path?: string;
    files?: { path?: string }[];
  } | null;
}

export interface PermissionBlockInput {
  agent: string;
  permission: string;
  denials: Denial[];
  steps?: PermissionStep[];
  status: string;
  cwd?: string;
  platformKind?: string;
  accessState?: string;
  requested?: boolean;
}

const AGENT_NAMES: Record<string, string> = { claude: 'Claude Code', codex: 'Codex', agy: 'Antigravity' };
const WRITE_OPS = new Set(['edit', 'create', 'delete']);
const PLAN_PERMISSION_REQUEST = /(?:^|\n)(`{3,}|~{3,})stasiunai-permission[ \t]*\r?\n[ \t]*(auto|edit|mcp|network)[ \t]*\r?\n\1[ \t]*(?=\r?\n|$)/gi;
const TRAILING_PLAN_BLOCKS = /^(?:(`{3,}|~{3,})stasiunai-plan(?:-document)?[ \t]*\r?\n[\s\S]*?\r?\n\1[ \t]*(?:\r?\n|$)\s*)+$/;

export const PLAN_PERMISSION_INSTRUCTION = 'Plan mode is read-only. If asked to edit files/run commands (use `auto`) or search/fetch the web (use `network`), '
  + 'end with the exact final block below (no trailing text). If the request only asks for such work and not for a plan or analysis, '
  + 'send the block right away instead of investigating first:\n\n'
  + '\x60\x60\x60stasiunai-permission\nauto\n\x60\x60\x60';

interface PlanPermissionRequest {
  kind: string;
  range: [number, number];
}

/** Range of the trailing Plan permission block (`auto`/`edit` raise the preset, `mcp` asks for MCP). */
export function planPermissionRange(text: string): [number, number] | null {
  return planPermissionRequest(text)?.range ?? null;
}

export function planPermissionKind(text: string): 'auto' | 'mcp' | 'network' | null {
  const kind = planPermissionRequest(text)?.kind;
  if (kind === 'mcp' || kind === 'network') return kind;
  return kind ? 'auto' : null;
}

function planPermissionRequest(text: string): PlanPermissionRequest | null {
  let match: RegExpExecArray | null = null;
  for (const candidate of text.matchAll(PLAN_PERMISSION_REQUEST)) match = candidate;
  if (!match) return null;
  const end = match.index + match[0].length;
  const trailing = text.slice(end).trim();
  if (trailing && !TRAILING_PLAN_BLOCKS.test(trailing)) return null;
  // The trailing protocol block has to open outside any fenced Markdown example.
  let openFence = '';
  for (const line of text.slice(0, match.index).split(/\r?\n/)) {
    const fence = /^ {0,3}(\x60{3,}(?!\x60)|~{3,})(.*)$/.exec(line);
    if (!fence) continue;
    const [, marker, suffix] = fence;
    if (openFence) {
      if (marker[0] === openFence[0] && marker.length >= openFence.length && !suffix.trim()) openFence = '';
    } else if (marker[0] === '~' || !suffix.includes('\x60')) {
      openFence = marker;
    }
  }
  return openFence ? null : {
    kind: match[2].toLowerCase(), range: [match.index, text.length],
  };
}

// Claude Code's own removal guard stays on in every permission mode; its refusal says so in the step output.
const SHELL_GUARD = /rule out a dangerous removal/i;

// The answer the app sends when the user presses the deny button (see turns.answerApproval).
const USER_REFUSAL = /Ditolak dari StasiunAI\./;

function allRefusedWith(denials: Denial[], steps: PermissionStep[], reason: RegExp): boolean {
  return denials.length > 0 && denials.every(denial => denial.key
    && steps.some(step => step.key === denial.key && reason.test(step.detail ?? '')));
}

function writtenPaths(step: PermissionStep | null | undefined): string[] {
  const info = step?.info;
  if (step?.kind !== 'file' || step.state !== 'done' || !info || !WRITE_OPS.has(info.op ?? '')) return [];
  const paths = [info.path, ...(info.files ?? []).map(file => file.path)];
  return paths.filter((path): path is string => Boolean(path));
}

/**
 * True when a later successful write covers the refused action, so the requested result exists anyway.
 */
export function reachedByOtherStep(denials: Denial[], steps: PermissionStep[]): boolean {
  const written = new Set(steps.flatMap(writtenPaths));
  if (!written.size) return false;
  return denials.filter(item => item.write).every(item => !item.path || written.has(item.path))
    && denials.some(item => item.write);
}

export function classifyPermissionBlock({
  agent, permission, denials = [], steps = [], status, cwd = '', platformKind = '', accessState = 'granted', requested = false,
}: PermissionBlockInput): PermissionBlock | null {
  // The user's own answer needs no explanation card.
  if (status === 'stopped' || allRefusedWith(denials, steps, USER_REFUSAL)) return null;
  let preset: 'read' | 'edit' | 'ask' = 'edit';
  try { preset = permissionPreset(permission); } catch { /* Unknown presets are treated as editable. */ }
  const requestsAuto = requested && preset === 'read';
  const first: Denial | null = denials.find(item => item.write) ?? denials[0]
    ?? (requestsAuto ? { tool: 'Plan', write: true } : null);
  if (!first) return null;
  const name = AGENT_NAMES[agent] ?? agent;
  if (allRefusedWith(denials, steps, SHELL_GUARD)) {
    // Not a preset or host setting, so there is nothing to change. A finished answer only needs a note.
    return {
      agent, permission, tool: first.tool, path: first.path ?? null, write: first.write, source: 'host',
      state: status === 'done' ? 'noted' : 'blocked', actions: [],
      message: `Pengaman ${name} menahan perintah yang tidak bisa dipastikan aman. Ini berlaku juga pada izin Auto. `
        + 'Minta agen mengulang dengan sintaks shell biasa.',
    };
  }
  const target = first.path ? `file ${first.path.split('/').pop()}` : first.write ? 'file ini' : `${first.tool}`;
  const desktopLocked = platformKind === 'desktop' && accessState !== 'granted';
  const presetBlocked = preset === 'read' || (preset === 'edit' && !first.write);
  const source: BlockSource = desktopLocked ? 'desktop' : presetBlocked ? 'preset' : 'host';
  const base = {
    agent, permission, tool: first.tool, path: first.path ?? null, write: first.write, source,
  };
  if (!requestsAuto && reachedByOtherStep(denials, steps)) {
    return { ...base, state: 'noted', actions: [], message: `${name} memakai langkah lain setelah ${first.tool} ditolak.` };
  }
  const verb = first.write ? 'menyimpan' : 'menjalankan';
  if (source === 'preset') {
    // The app can grant elevated rights itself only when the platform can access the project folder.
    // Only Plan can be escalated (to Auto); Auto is the highest preset the app offers.
    const canWrite = platformKind === 'tauri' || platformKind === 'bridge' || platformKind === 'node' || platformKind === 'fake'
      || (platformKind === 'desktop' && accessState === 'granted');
    const canEscalate = canWrite && preset === 'read';
    const exitPlan = preset === 'read' && (requestsAuto || first.tool === 'ExitPlanMode');
    return {
      ...base, state: 'blocked',
      message: exitPlan ? `${name} meminta persetujuan untuk keluar dari Plan dan menjalankan rencana.`
        : preset === 'read'
        ? `${name} tidak bisa ${verb} ${target} karena izin Plan hanya membaca. Ubah ke Auto untuk mengizinkannya.`
        : `${name} tidak bisa ${verb} ${target} dengan izin Auto karena perintah ini tidak termasuk yang diizinkan Auto.`,
      actions: canEscalate ? ['change-permission'] : [],
      ...(canEscalate ? { suggestedPermission: 'edit' as const, folder: cwd } : {}),
    };
  }
  if (source === 'desktop') {
    return {
      ...base, state: 'blocked', actions: ['manage-desktop'],
      message: `${name} tidak bisa ${verb} ${target} karena izin akses desktop StasiunAI belum aktif.`,
    };
  }
  return {
    // Session/host policy is managed outside StasiunAI; the platform contract cannot open its settings.
    ...base, state: 'blocked', actions: [],
    message: `${name} tidak bisa ${verb} ${target} karena kebijakan sesi atau host memblokirnya.`,
  };
}
