// Decide whether permission refusals blocked a turn, where the restriction comes from, and which recovery fits.

import { permissionPreset } from './agents/common.js';

/**
 * @typedef {{tool: string, path?: string, write: boolean, key?: string}} Denial
 * @typedef {'preset'|'desktop'|'host'} BlockSource
 * @typedef {'change-permission'|'manage-desktop'|'open-settings'} RecoveryAction
 * @typedef {{
 *   state: 'blocked'|'noted', source: BlockSource, agent: string, permission: string,
 *   tool: string, path: string | null, write: boolean, message: string,
 *   actions: RecoveryAction[], suggestedPermission?: 'edit'|'full', folder?: string,
 * }} PermissionBlock
 */

const AGENT_NAMES = { claude: 'Claude Code', codex: 'Codex', agy: 'Antigravity' };
const WRITE_OPS = new Set(['edit', 'create', 'delete']);

/** @param {any} step */
function writtenPaths(step) {
  if (step?.kind !== 'file' || step.state !== 'done' || !WRITE_OPS.has(step.info?.op)) return [];
  return [step.info.path, ...(step.info.files ?? []).map(file => file.path)].filter(Boolean);
}

/**
 * True when a later successful write covers the refused action, so the requested result exists anyway.
 * @param {Denial[]} denials @param {any[]} steps
 */
export function reachedByOtherStep(denials, steps) {
  const written = new Set(steps.flatMap(writtenPaths));
  if (!written.size) return false;
  return denials.filter(item => item.write).every(item => !item.path || written.has(item.path))
    && denials.some(item => item.write);
}

/**
 * @param {{
 *   agent: string, permission: string, denials: Denial[], steps?: any[], status: string,
 *   cwd?: string, platformKind?: string, accessState?: string,
 * }} input
 * @returns {PermissionBlock | null}
 */
export function classifyPermissionBlock({
  agent, permission, denials, steps = [], status, cwd = '', platformKind = '', accessState = 'granted',
}) {
  if (!denials?.length || status === 'stopped') return null;
  const first = denials.find(item => item.write) ?? denials[0];
  const name = AGENT_NAMES[agent] ?? agent;
  const target = first.path ? `file ${first.path.split('/').pop()}` : first.write ? 'file ini' : `${first.tool}`;
  let preset = 'edit';
  try { preset = permissionPreset(permission); } catch { /* Unknown presets are treated as editable. */ }
  const desktopLocked = platformKind === 'desktop' && accessState !== 'granted';
  const presetBlocked = preset === 'read' || (preset === 'edit' && !first.write);
  /** @type {BlockSource} */
  const source = desktopLocked ? 'desktop' : presetBlocked ? 'preset' : 'host';
  const base = {
    agent, permission, tool: first.tool, path: first.path ?? null, write: first.write, source,
  };
  if (reachedByOtherStep(denials, steps)) {
    return { ...base, state: 'noted', actions: [], message: `${name} memakai langkah lain setelah ${first.tool} ditolak.` };
  }
  const verb = first.write ? 'menyimpan' : 'menjalankan';
  if (source === 'preset') {
    // The app can grant elevated rights itself only when the platform can access the project folder.
    const canWrite = platformKind === 'bridge' || platformKind === 'node' || platformKind === 'fake'
      || (platformKind === 'desktop' && accessState === 'granted');
    const suggestedPermission = first.write ? 'edit' : 'full';
    const currentLabel = preset === 'read' ? 'Hanya baca' : 'Edit di folder';
    return {
      ...base, state: 'blocked',
      message: first.write
        ? `${name} tidak bisa ${verb} ${target} karena folder proyek hanya bisa dibaca dengan izin Hanya baca.`
        : `${name} tidak bisa ${verb} ${target} dengan izin ${currentLabel}. Ubah ke Akses penuh untuk mengizinkan perintah ini.`,
      actions: canWrite ? ['change-permission'] : [],
      ...(canWrite ? { suggestedPermission, folder: cwd } : {}),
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
    message: preset === 'full'
      ? `${name} tidak bisa ${verb} ${target} karena dibatasi kebijakan keamanan CLI (misalnya akses di luar folder proyek).`
      : `${name} tidak bisa ${verb} ${target} karena kebijakan sesi atau host memblokirnya.`,
  };
}
