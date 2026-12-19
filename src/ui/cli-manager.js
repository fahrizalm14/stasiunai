import { serverStore, skillLibrary, validateServer } from '../core/chat-extensions.js';
import { probeMcp } from '../core/mcp-probe.js';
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

export function createCliManager({ platform, projectRoot, activeAgent, repo, cwd }) {
  const panel = el('details', '', 'cli-manager');
  const agent = select(AGENTS.map(item => [item.id, item.label]));
  if (AGENTS.some(item => item.id === activeAgent)) agent.value = activeAgent;
  const section = select([['permissions', 'Izin'], ['mcp', 'MCP'], ['skills', 'Skill'], ['plugin', 'Plugin'], ['marketplace', 'Marketplace']]);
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
    const scope = select([...(projectRoot ? [['project', 'Proyek']] : []), ['global', 'Global CLI'], ...(repo ? [['library', 'Pustaka StasiunAI']] : [])]);
    const name = input('contoh-skill');
    const editor = el('textarea', '', 'form-input');
    editor.rows = 10;
    editor.spellcheck = false;
    const actions = el('div', '', 'cli-row');
    let original = null;
    const store = () => scope.value === 'library' ? skillLibrary(repo) : skillStore(platform, id, scope.value === 'project' ? projectRoot : '');
    const save = button('Simpan ke proyek', async () => {
      const target = await skillStore(platform, id, projectRoot);
      await target.save(name.value, editor.value, original?.scope === 'project' && original.name === name.value ? original.text : null);
      scope.value = 'project';
      original = { scope: 'project', name: name.value, text: editor.value };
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
      original = { scope: scope.value, name: name.value, text };
      if (scope.value === 'library') return 'Gunakan /skill ' + name.value + ' di awal pesan baru.';
      return scope.value === 'project' ? 'Skill proyek dibuka.' : 'Salinan global dibuka. Hanya SKILL.md yang disalin.';
    }), button('Baru', () => {
      original = null;
      editor.value = '---\nname: ' + name.value + '\ndescription: Jelaskan kapan skill digunakan\n---\n\n';
      return 'Lengkapi deskripsi dan instruksi.';
    }));
    scope.addEventListener('change', () => { original = null; status.textContent = ''; });

    body.append(field('Sumber', scope), field('Nama skill', name), actions, field('SKILL.md · tulis atau tempel isi file', editor),
      el('small', projectRoot ? 'Tujuan penyimpanan ' + projectRoot : 'Buka chat proyek untuk memasang skill.'), save);
    if (repo) {
      const remove = el('div', '', 'cli-stack');
      const library = skillLibrary(repo);
      body.append(el('small', 'Pustaka global StasiunAI · maksimal 32 KiB. Awali pesan dengan /skill nama-skill untuk menyertakan instruksi di chat lokal ketiga agen.'),
        button('Simpan ke pustaka', async () => {
          const before = original?.scope === 'library' && original.name === name.value ? original.text : null;
          await library.save(name.value, editor.value, before);
          original = { scope: 'library', name: name.value, text: editor.value };
          scope.value = 'library';
          return 'Tersimpan. Gunakan /skill ' + name.value;
        }), remove);
      actions.append(button('Hapus dari pustaka', () => {
        const item = original;
        if (item?.scope !== 'library' || item.name !== name.value) throw new Error('Buka skill pustaka dahulu.');
        remove.replaceChildren(button('Konfirmasi hapus ' + item.name, async () => {
          await library.save(item.name, null, item.text);
          original = null;
          remove.replaceChildren();
          return 'Skill dihapus dari pustaka.';
        }), button('Batal', () => { remove.replaceChildren(); return ''; }));
        return '';
      }));
      for (const node of [name, scope, editor]) node.addEventListener('input', () => remove.replaceChildren());
    }
  }

  function renderCommands(id, kind) {
    const mcp = kind === 'mcp';
    const market = kind === 'marketplace';
    if (market && id === 'agy') {
      body.append(el('small', 'CLI Antigravity tidak menyediakan daftar sumber marketplace. Untuk memasang plugin yang dikenal, pilih Plugin dan isi nama@marketplace.'));
      return;
    }
    const canConfigure = repo && cwd?.startsWith('/');
    const scope = select([['global', 'Pengguna'], ...(mcp && canConfigure ? [['chat', 'Chat di folder ini']] : []), ...(mcp && id === 'claude' && projectRoot ? [['project', 'Proyek']] : [])]);
    const name = input(mcp ? 'nama-server' : market ? 'pemilik/repositori atau nama' : 'plugin@marketplace');
    const target = input('https://contoh.id/mcp atau /path/program');
    const args = input('["--opsi", "nilai"]');
    const actions = el('div', '', 'cli-row');
    const confirm = el('div', '', 'cli-stack');
    const reset = () => { confirm.replaceChildren(); status.textContent = ''; };
    for (const node of [scope, name, target, args]) node.addEventListener('input', reset);
    body.append(field('Cakupan', scope), field(mcp ? 'Nama server' : market ? 'Sumber atau nama marketplace' : 'ID plugin', name));
    if (mcp) body.append(field('URL atau program tanpa kredensial', target), field('Argumen program (JSON, opsional)', args));
    const native = el('div', '', 'cli-row');
    const app = el('div', '', 'cli-row');
    const hint = el('small');
    const nativeHelp = mcp
      ? 'Daftar dapat menjalankan pemeriksaan koneksi. ' + (canConfigure ? 'Pilih cakupan Chat di folder ini untuk konfigurasi khusus StasiunAI.' : 'Status mengikuti keluaran CLI.')
      : market ? 'Untuk menambah, isi pemilik/repositori GitHub tepercaya. Untuk memperbarui katalog atau menghapus, isi nama marketplace.'
      : 'Pasang hanya plugin tepercaya. Perubahan berlaku di CLI pengguna.';
    body.append(hint, native, app, actions, confirm);
    const update = () => {
      reset();
      const local = scope.value === 'chat';
      native.hidden = local;
      app.hidden = !local;
      hint.textContent = local ? 'Berlaku di ' + cwd + ' untuk ' + (id === 'agy' ? 'Tanya lokal (ACP)' : 'Auto dan Tanya') +
        '. Server tepercaya dapat menjalankan program dan mengakses jaringan. Tidak aktif di worktree terproteksi. Jangan masukkan rahasia.' : nativeHelp;
    };
    scope.addEventListener('change', update);
    update();
    if (mcp && cwd?.startsWith('/')) {
      const config = () => {
        let values;
        try { values = JSON.parse(args.value.trim() || '[]'); } catch { throw new Error('Argumen harus berupa daftar JSON.'); }
        return validateServer({ name: name.value.trim(), target: target.value.trim(), args: values });
      };
      const review = (label, item, callback) => {
        reset();
        confirm.append(el('code', JSON.stringify([item.target, ...item.args])),
          button('Konfirmasi ' + label + ' ' + item.name, () => { reset(); return callback(); }),
          button('Batal', () => { reset(); return ''; }));
        return '';
      };
      actions.append(button('Uji alamat dan lihat alat', () => {
        const item = config();
        return review('jalankan pemeriksaan di ' + cwd + ' untuk', item, async () => {
          const tools = await probeMcp(platform, item, cwd);
          return ['Terhubung · ' + tools.length + ' alat', ...tools].join('\n');
        });
      }));
      if (canConfigure) {
        const servers = serverStore(repo, id, cwd);
        const find = async () => {
          const item = (await servers.list()).find(entry => entry.name === name.value.trim());
          if (!item) throw new Error('Isi nama server yang tersimpan.');
          return item;
        };
        app.append(button('Muat daftar', async () => {
          reset();
          return (await servers.list()).map(item => item.name + (item.enabled ? ' · aktif' : ' · nonaktif')).join('\n') || 'Belum ada server.';
        }), button('Buka', async () => {
          reset();
          const item = await find();
          target.value = item.target;
          args.value = JSON.stringify(item.args);
          return item.enabled ? 'Aktif' : 'Nonaktif';
        }), button('Simpan', async () => {
          const item = config();
          const old = (await servers.list()).find(entry => entry.name === item.name) ?? null;
          return review(old ? 'ubah dan nonaktifkan' : 'simpan', item, async () => {
            await servers.save(item.name, item, old);
            return 'Tersimpan. Aktifkan untuk giliran berikutnya.';
          });
        }));
        for (const action of ['toggle', 'delete']) app.append(button(action === 'toggle' ? 'Aktif / nonaktif' : 'Hapus', async () => {
          const old = await find();
          const next = action === 'delete' ? null : { ...old, enabled: !old.enabled };
          return review(!next ? 'hapus' : next.enabled ? 'aktifkan' : 'nonaktifkan', old, async () => {
            await servers.save(old.name, next, old);
            return !next ? 'Server dihapus.' : next.enabled ? 'Server aktif.' : 'Server nonaktif.';
          });
        }));
      }
    }
    for (const action of cliActions(id, kind)) {
      const label = action === 'add' && id === 'agy' ? 'Tambah / ubah' : labels[action];
      native.append(button(label, async () => {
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
      body.append(el('small', 'Pilih preset di kolom pesan atau pengaturan default. Plan StasiunAI membaca dan menyusun rencana di chat. ' +
        (id === 'claude' ? 'Tanya menampilkan kartu Izinkan atau Tolak sebelum tindakan yang memerlukan izin.'
          : 'Tanya menampilkan permintaan izin agen lokal untuk satu tindakan. Di worktree terproteksi atau sesi remote, mode terbatas tetap berlaku.') +
        ' Auto dapat menjalankan tindakan tanpa konfirmasi. Batas akses mengikuti agen dan folder kerja.'));
    } else if (section.value === 'skills') renderSkills(id);
    else renderCommands(id, section.value);
  }
  agent.addEventListener('change', render);
  section.addEventListener('change', render);
  render();
  return panel;
}
