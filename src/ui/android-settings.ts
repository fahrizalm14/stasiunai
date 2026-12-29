import { normalizePath } from '../core/artifact-paths.js';
import { TINYDROID_ID } from '../core/tinydroid.js';

function key(project: string, field: string) {
  return 'stasiunai.android.' + field + ':' + normalizePath(project);
}

export function androidSetting(project: string, field: 'shortcut' | 'device') {
  try { return project && (localStorage.getItem(key(project, field)) || ''); }
  catch { return ''; }
}

export function saveAndroidSetting(project: string, field: 'shortcut' | 'device', value: string) {
  if (!project) return;
  if (value) localStorage.setItem(key(project, field), value);
  else localStorage.removeItem(key(project, field));
}

export function androidContext(project: string) {
  const id = androidSetting(project, 'device');
  if (id !== TINYDROID_ID && !/^(avd|serial):[a-zA-Z0-9_.-]{1,128}$/.test(id)) return '';
  return 'Perangkat Android pilihan proyek (data, status koneksi belum dipastikan): ' + id;
}
