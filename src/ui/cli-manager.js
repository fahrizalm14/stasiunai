import { cliActions, commandArgs, runManagement } from '../core/cli-manager.js';
import { skillStore } from '../core/cli-skills.js';
import { AGENTS } from './agents.js';

function el(tag, text = '', className = '') {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

function field(label, control) {
  const wrapper = el('label', '', 'form-field');
  wrapper.append(el('span', label, 'form-label'), control);
  return wrapper;
}

function select(items) {
  const node = el('select', '', 'form-select');
  for (const [value, label] of items) {
    const option = el('option', label);
    option.value = value;
    node.append(option);
  }
  node.value = items[0][0];
  return node;
}

function input(placeholder) {
  const node = el('input', '', 'form-input');
  node.placeholder = placeholder;
  node.autocomplete = 'off';
  return node;
}

const labels = {
  list: 'Muat daftar', get: 'Cek koneksi', available: 'Marketplace', details: 'Detail', install: 'Pasang', update: 'Perbarui',
  enable: 'Aktifkan', disable: 'Nonaktifkan', uninstall: 'Copot', remove: 'Hapus', add: 'Tambah',
};

export function createCliManager({ platform, projectRoot, activeAgent }) {
  const panel = el('details', '', 'cli-manager');
  const agent = select(AGENTS.map(item => [item.id, item.label]));
  if (AGENTS.some(item => item.id === activeAgent)) agent.value = activeAgent;
  const section = select([['permissions', 'Izin'], ['mcp', 'MCP'], ['skills', 'Skill'], ['plugin', 'Plugin']]);
  const body = el('div', '', 'cli-stack');
  const status = el('pre', '', 'cli-output');
  status.setAttribute('role', 'status');
  const controls = el('fieldset', '', 'cli-stack');
  const row = el('div', '', 'cli-row');
  row.append(field('Agen', agent), field('Kelola', section));
  controls.append(row, body);
  panel.append(el('summary', 'Pengelolaan CLI'), controls, status);

  function button(label, task) {
    const node = el('button', label, 'btn-secondary');
    node.type = 'button';
    node.addEventListener('click', async () => {
      if (controls.disabled) return;
      controls.disabled = true;
      status.textContent = 'Memproses…';
      try {
        status.textContent = await task();
      } catch (error) {
        status.textContent = error.message || 'Operasi gagal.';
      } finally {
        controls.disabled = false;
      }
    });
    return node;
  }

  function renderSkills(id) {
    const scope = select([...(projectRoot ? [['project', 'Proyek']] : []), ['global', 'Global']]);
    const name = input('contoh-skill');
    const editor = el('textarea', '', 'form-input');
    editor.rows = 10;
    editor.spellcheck = false;
    const actions = el('div', '', 'cli-row');
    let original = null;
    const store = () => skillStore(platform, id, scope.value === 'project' ? projectRoot : '');
    const save = button('Simpan ke proyek', async () => {
      const target = await skillStore(platform, id, projectRoot);
      await target.save(name.value, editor.value, original?.name === name.value ? original.text : null);
      original = { name: name.value, text: editor.value };
      return 'Tersimpan di ' + target.base + '/' + name.value + '/SKILL.md';
    });
    save.disabled = !projectRoot;
    actions.append(button('Muat daftar', async () => {
      const source = await store();
      const items = await source.list();
      return [source.base, ...(items.length ? items : ['Belum ada skill.'])].join('\n');
    }), button('Buka', async () => {
      const text = await (await store()).read(name.value);
      if (text === null) throw new Error('SKILL.md tidak ditemukan.');
      editor.value = text;
      original = scope.value === 'project' ? { name: name.value, text } : null;
      return scope.value === 'project' ? 'Skill proyek dibuka.' : 'Salinan global dibuka. Hanya SKILL.md yang disalin.';
    }), button('Baru', () => {
      original = null;
      editor.value = '---\nname: ' + name.value + '\ndescription: Jelaskan kapan skill digunakan\n---\n\n';
      return 'Lengkapi deskripsi dan instruksi.';
    }));
    scope.addEventListener('change', () => { original = null; status.textContent = ''; });
    if (id !== 'codex') body.append(el('small', 'Ekspansi perintah garis miring dinonaktifkan di chat StasiunAI.'));
    body.append(field('Sumber', scope), field('Nama skill', name), actions, field('SKILL.md · tulis atau tempel isi file', editor),
      el('small', projectRoot ? 'Tujuan penyimpanan ' + projectRoot : 'Buka chat proyek untuk memasang skill.'), save);
  }

  function renderCommands(id, kind) {
    const mcp = kind === 'mcp';
    const scope = select([['global', 'Pengguna'], ...(mcp && id === 'claude' && projectRoot ? [['project', 'Proyek']] : [])]);
    const name = input(mcp ? 'nama-server' : 'plugin@marketplace');
    const target = input('https://contoh.id/mcp atau /path/program');
    const args = input('["--opsi", "nilai"]');
    const actions = el('div', '', 'cli-row');
    const confirm = el('div', '', 'cli-stack');
    const reset = () => { confirm.replaceChildren(); status.textContent = ''; };
    for (const node of [scope, name, target, args]) node.addEventListener('input', reset);
    body.append(field('Cakupan', scope), field(mcp ? 'Nama server' : 'ID plugin', name));
    if (mcp) body.append(field('URL atau program tanpa kredensial', target), field('Argumen program (JSON, opsional)', args));
    body.append(el('small', mcp
      ? 'Daftar dapat menjalankan pemeriksaan koneksi. ' + (id === 'claude' ? 'Chat Claude memakai konfigurasi MCP terisolasi.' : 'Status mengikuti keluaran CLI.')
      : 'Pasang hanya plugin tepercaya. Perubahan berlaku di CLI pengguna.'), actions, confirm);
    for (const action of cliActions(id, kind)) {
      const label = action === 'add' && id === 'agy' ? 'Tambah / ubah' : labels[action];
      actions.append(button(label, async () => {
        reset();
        const request = { agent: id, section: kind, action, name: name.value.trim(), project: scope.value === 'project',
          target: target.value.trim(), args: [] };
        if (action === 'add' && args.value.trim()) {
          try { request.args = JSON.parse(args.value); } catch { throw new Error('Argumen harus berupa daftar JSON.'); }
        }
        const argv = commandArgs(request);
        const run = () => runManagement(platform, request, projectRoot);
        if (['list', 'get', 'available', 'details'].includes(action)) return run();
        if (mcp && action === 'remove') confirm.append(el('small', 'Penghapusan server dapat menghapus akses tersimpan. Pastikan nama dan cakupan benar.'));
        if (mcp && action === 'add' && id !== 'claude') confirm.append(el('small', 'Nama yang sama dapat menimpa konfigurasi server, termasuk opsi autentikasi.'));
        confirm.append(el('small', 'Periksa perubahan pada ' + (request.project ? projectRoot : 'konfigurasi pengguna')),
          el('code', id + ' ' + argv.map(arg => JSON.stringify(arg)).join(' ')),
          button('Konfirmasi ' + label.toLowerCase(), () => { reset(); return run(); }),
          button('Batal', () => { reset(); return ''; }));
        return '';
      }));
    }
  }

  function render() {
    body.replaceChildren();
    status.textContent = '';
    const id = agent.value;
    if (section.value === 'permissions') {
      body.append(el('small', 'Pilih preset di kolom pesan atau pengaturan default. Plan hanya membaca. ' +
        (id === 'claude' ? 'Tanya menampilkan kartu Izinkan atau Tolak sebelum tindakan yang memerlukan izin.'
          : 'Tanya memakai mode terbatas tanpa kartu per aksi.') +
        ' Auto dapat menjalankan tindakan tanpa konfirmasi. Batas akses mengikuti agen dan folder kerja.'));
    } else if (section.value === 'skills') renderSkills(id);
    else renderCommands(id, section.value);
  }
  agent.addEventListener('change', render);
  section.addEventListener('change', render);
  render();
  return panel;
}
