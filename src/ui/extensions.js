import { catalog, httpServer, parseSkill } from '../core/extensions.js';
import { probeMcp } from '../core/mcp-probe.js';
import { lineDiff } from '../core/step-info.js';
import { createIcon } from './icons.js';

function el(tag, text = '', cls = '') {
  const node = document.createElement(tag);
  node.className = cls;
  node.textContent = text;
  return node;
}
function button(label, run, cls = 'ext-btn') {
  const node = el('button', label, cls);
  node.type = 'button';
  node.onclick = run;
  return node;
}
function input(parent, title, value = '', type = 'text') {
  const label = el('label', title);
  const field = el(type === 'area' ? 'textarea' : 'input', '', 'form-input');
  if (type !== 'area') field.type = type;
  field.value = value;
  label.append(field);
  parent.append(label);
  return field;
}

export function skillCard() {
  const node = el('section', '', 'ext-card');
  node.hidden = true;
  return { node, update(text) {
    const match = text.match(/(?:^|\n)`{3}stasiunai-skill\r?\n([\s\S]*?)\r?\n`{3}\s*$/);
    node.hidden = true;
    if (!match) return text;
    try {
      const skill = parseSkill(match[1]);
      node.replaceChildren(el('strong', skill.name), el('p', skill.description),
        button('Tinjau skill', () => node.dispatchEvent(new CustomEvent('review-skill', { bubbles: true, detail: skill }))));
      node.hidden = false;
      return text.slice(0, match.index);
    } catch { return text; }
  } };
}

export function mountExtensions({ main, sidebar, composer, context, start, closeDrawer, notify, persist }) {
  const page = el('section', '', 'ext-page');
  const menu = el('div', '', 'ext-menu');
  const editor = el('dialog', '', 'ext-editor');
  const textarea = composer.querySelector('.composer-textarea');
  main.append(page, editor, menu);
  const chips = el('div', '', 'ext-chips');
  const controls = composer.querySelector('.composer-draft-controls');
  function positionMenu() {
    if (menu.hidden) return;
    const box = main.getBoundingClientRect();
    const anchor = textarea.getBoundingClientRect();
    menu.style.left = Math.max(0, anchor.left - box.left) + 'px';
    menu.style.width = Math.min(380, anchor.width) + 'px';
    menu.style.bottom = Math.max(0, box.bottom - anchor.top + 12) + 'px';
    menu.style.maxHeight = Math.max(90, anchor.top - box.top - 24) + 'px';
  }
  if (typeof ResizeObserver === 'function') new ResizeObserver(positionMenu).observe(main);
  main.addEventListener('pointerdown', e => {
    if (!menu.hidden && !menu.contains(e.target) && !editor.open) menu.hidden = true;
  });
  controls.insertBefore(chips, textarea);
  function refreshChips() {
    chips.replaceChildren();
    for (const match of textarea.value.matchAll(/(?:^|\s)([$/][a-z0-9_-]+)(?=\s|$)/g)) {
      if (!selected.has(match[1])) continue;
      chips.append(button(match[1] + ' ×', () => {
        const end = match.index + match[0].length;
        textarea.setRangeText('', end - match[1].length, end);
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
        textarea.focus();
      }));
    }
  }
  const selected = new Set();
  textarea.addEventListener('draft-change', () => {
    if (!textarea.value) selected.clear();
    menu.hidden = true;
    generation++;
    refreshChips();
  });
  let generation = 0, owner;
  function close() {
    generation++;
    page.hidden = menu.hidden = true;
    if (editor.open) editor.close();
  }
  close();
  function confirmAction(message) {
    return new Promise(resolve => {
      const dialog = el('dialog', '', 'ext-editor');
      dialog.append(el('p', message), button('Batal', () => dialog.close()),
        button('Lanjutkan', () => dialog.close('yes')));
      dialog.onclose = () => { dialog.remove(); resolve(dialog.returnValue === 'yes'); };
      main.append(dialog);
      dialog.showModal();
    });
  }
  function guard(fn) {
    return async () => {
      try { await fn(); } catch (e) { notify(e.message); }
    };
  }
  const load = async (kind, chat = false) => {
    const { platform, repo, folder, conv } = context();
    if (!platform || !repo) throw Error('Penyimpanan belum siap.');
    owner = conv;
    return { platform, repo, conv, ...(await catalog(platform, repo, folder, chat ? conv.id : null, kind)) };
  };

  function edit(data, kind, group, item, draft) {
    const skill = kind === 'Skills';
    const locked = item?.scope === 'Bawaan';
    const form = el('div', '', 'ext-form');
    const error = el('div');
    error.setAttribute('role', 'alert');
    const actions = el('div', '', 'ext-row');
    editor.replaceChildren(form, error, actions);
    editor.onclose = () => { if (!editor.open) editor.replaceChildren(); };
    form.append(el('h2', (locked ? 'Lihat ' : item ? 'Edit ' : 'Tambah ') + (skill ? 'skill' : 'MCP')));
    const run = fn => async () => {
      error.textContent = '';
      try { await fn(); } catch (e) { error.textContent = e.message; }
    };
    const scope = el('select', '', 'form-select');
    scope.setAttribute('aria-label', 'Cakupan');
    for (const g of data.scopes) {
      const option = el('option', g.scope + (g.root ? ' · ' + g.root : ''));
      option.value = g.scope;
      scope.append(option);
    }
    scope.value = group?.scope || 'Global';
    scope.disabled = Boolean(item);
    if (!locked) form.append(scope);
    const current = () => data.scopes.find(g => g.scope === scope.value);
    const name = input(form, 'Nama', item?.name ?? draft?.name ?? '');
    name.disabled = Boolean(item || draft?.text && draft.review);
    const finish = async () => {
      editor.close();
      if (!page.hidden) await show(kind, false, scope.value);
      else if (!menu.hidden) await show(kind, true);
      notify('Perubahan tersimpan.');
    };
    actions.append(button('Tutup', () => editor.close()));
    if (skill) {
      const content = input(form, 'SKILL.md', draft?.text ?? item?.text ?? '---\nname: \ndescription: \n---\n\n', 'area');
      content.readOnly = locked;
      const preview = el('pre');
      form.append(preview);
      let previous;
      const save = button('Simpan skill', run(async () => {
        const parsed = parseSkill(content.value);
        if (parsed.name !== name.value || parsed.name === 'create_skills') throw Error('Nama harus sesuai metadata dan bukan nama bawaan.');
        await current().skills.save(name.value, content.value, previous?.text ?? null);
        await finish();
      }), 'ext-btn primary');
      function refresh() {
        previous = item ?? (draft?.review && data.items.find(i => i.scope === scope.value && i.name === name.value));
        save.textContent = previous ? 'Perbarui skill' : 'Simpan skill';
        preview.textContent = previous && previous.text !== content.value
          ? lineDiff(previous.text, content.value).diff.join('\n') : '';
      }
      name.oninput = () => { content.value = content.value.replace(/^name:.*$/m, 'name: ' + name.value); };
      scope.onchange = content.oninput = refresh;
      refresh();
      if (!locked) actions.append(save);
    } else {
      const url = input(form, 'URL HTTP', item?.target, 'url');
      const bearer = input(form, 'Bearer token (opsional)', '', 'password');
      bearer.autocomplete = 'off';
      const pairs = (title, entries) => {
        const list = el('div');
        const rows = new Set();
        function add(key = '', value = '') {
          const row = el('div', '', 'ext-row');
          const k = input(row, 'Kunci', key), v = input(row, 'Nilai', value, 'password');
          const pair = [k, v];
          rows.add(pair);
          row.append(button('Hapus', () => { rows.delete(pair); row.remove(); }));
          list.append(row);
        }
        for (const [k, v] of Object.entries(entries ?? {})) add(k, v);
        form.append(list, button('+ ' + title, () => add()));
        return () => Object.fromEntries([...rows].map(([k, v]) => [k.value.trim(), v.value]));
      };
      const auth = item?.auth ?? {};
      bearer.value = auth.bearer ?? '';
      const headers = pairs('Header', auth.headers), query = pairs('Parameter URL', auth.query);
      const values = () => ({ bearer: bearer.value, headers: headers(), query: query() });
      const server = () => {
        if (item && url.value !== item.target && (bearer.value || Object.keys(headers()).length || Object.keys(query()).length)) {
          throw Error('Untuk mengganti alamat, hapus autentikasi lama dahulu atau buat MCP baru.');
        }
        return httpServer(name.value, url.value, values());
      };
      const tools = el('pre');
      form.append(el('small', 'Rahasia disimpan di SQLite lokal. Parameter URL dapat tercatat di log server.'), tools);
      actions.append(button('Tes koneksi', run(async () => {
        const cfg = server();
        tools.textContent = 'Memeriksa…';
        try {
          const names = await probeMcp(data.platform, cfg, current().root || await data.platform.fs.home(), { details: true });
          tools.textContent = names.length + ' alat tersedia\n' + names.map(tool =>
            tool.name + (tool.description ? ' · ' + tool.description : '')).join('\n');
        } catch { tools.textContent = 'Koneksi gagal. Periksa URL dan autentikasi.'; }
      })), button('Simpan MCP', run(async () => {
        const cfg = server(), g = current();
        if (!item && g.mcp.items.some(i => i.name === cfg.name)) throw Error('Nama MCP sudah dipakai.');
        const key = JSON.stringify([g.base, 'MCP', cfg.name, cfg.target]);
        await data.repo.setSetting('ext.trust.' + key, false);
        await g.mcp.save(cfg.name, cfg.target);
        await data.repo.setSetting('ext.default.' + key, false);
        await data.repo.setSetting('ext.auth.' + key, values());
        if (item && item.target !== cfg.target) await data.repo.setSetting(item.authKey, {});
        await finish();
      }), 'ext-btn primary'));
    }
    if (item && !locked) actions.prepend(button('Hapus', run(async () => {
      if (!await confirmAction('Hapus ' + item.name + '?')) return;
      if (skill) await group.skills.save(item.name, null, item.text);
      else {
        await group.mcp.save(item.name, null);
        await data.repo.setSetting(item.authKey, {});
      }
      await finish();
    })));
    editor.showModal();
  }

  async function show(kind, chat = false, scope = 'Global') {
    const id = ++generation;
    const data = await load(kind, chat);
    if (generation !== id) return;
    const target = chat ? menu : page;
    menu.hidden = !chat;
    page.hidden = chat;
    const group = data.scopes.find(g => g.scope === scope);
    const top = el('div', '', 'ext-row');
    top.append(el('h2', kind), button('Tutup', close));
    const controls = el('div', '', 'ext-row');
    if (chat) {
      controls.append(button('Kelola ' + kind, guard(() => show(kind))));
      if (kind === 'MCP') {
        const c = data.conv;
        if (c.worktree || c.activePermission === 'read' || c.activePermission === 'read-only' || c.remote) {
          controls.append(el('small', 'MCP tidak dimuat dalam mode ini.'));
        } else if (c.activeAgent === 'agy' && c.activePermission !== 'ask') {
          controls.append(el('small', 'MCP Antigravity tersedia dalam mode Tanya.'));
        }
      }
    }
    else {
      for (const g of data.scopes) {
        const tab = button(g.scope, guard(() => show(kind, false, g.scope)));
        tab.setAttribute('aria-pressed', String(g === group));
        controls.append(tab);
      }
      if (group && (kind === 'Skills' || group.mcp)) {
        controls.append(button(kind === 'Skills' ? '+ Tulis skill' : '+ Tambah MCP', () => edit(data, kind, group)));
      }
      if (kind === 'Skills') controls.append(button('Buat dengan AI', guard(async () => { close(); await start(); }), 'ext-btn primary'));
    }
    const list = el('div', '', 'ext-list');
    target.replaceChildren(top, controls, el('small', chat ? 'Pilihan untuk chat ini' : group?.root || 'Berlaku di semua proyek'));
    const search = input(target, 'Cari ' + kind, '', 'search');
    target.append(list, el('small', data.errors.join('\n')));
    function render() {
      list.replaceChildren();
      for (const item of data.items) {
        if (!chat && item.scope !== scope && !(item.scope === 'Bawaan' && scope === 'Global')) continue;
        if (!item.name.toLowerCase().includes(search.value.toLowerCase())) continue;
        const card = el('div', '', 'ext-card'), row = el('div', '', 'ext-row');
        const toggle = el('input');
        toggle.type = 'checkbox';
        toggle.setAttribute('role', 'switch');
        toggle.setAttribute('aria-label', 'Aktifkan ' + item.name);
        toggle.checked = item.enabled;
        toggle.onchange = guard(async () => {
          if (toggle.checked && !item.trusted && !await confirmAction('Izinkan koneksi ke ' + item.target + '?')) {
            toggle.checked = false;
            return;
          }
          try {
            if (chat && !data.conv.persisted) await persist(data.conv);
            await item.toggle(toggle.checked, chat ? data.conv.id : null);
          } catch (error) { toggle.checked = item.enabled; throw error; }
        });
        row.append(el('strong', item.name), el('small', item.scope), toggle);
        card.append(row, el('p', item.description || item.target));
        if (!chat) {
          card.append(button(item.scope === 'Bawaan' ? 'Lihat' : 'Edit', guard(async () => {
            if (kind === 'MCP') item.auth = await data.repo.getSetting(item.authKey, {});
            edit(data, kind, group, item);
          })));
          if (kind === 'Skills') card.append(button('Duplikat', () => edit(data, kind, group, null, {
            name: item.name + '-salinan', text: item.text.replace(/^name:.*$/m, 'name: ' + item.name + '-salinan'),
          })));
        }
        list.append(card);
      }
      if (!list.children.length) list.append(el('p', 'Belum ada hasil.'));
    }
    search.oninput = render;
    render();
    target.hidden = false;
    positionMenu();
    search.focus();
  }

  for (const kind of ['Skills', 'MCP']) {
    const nav = button('', guard(() => { closeDrawer(); return show(kind); }), 'sidebar-nav-btn');
    const lead = el('span', '', 'sidebar-nav-lead');
    lead.append(createIcon(kind === 'Skills' ? 'layers' : 'code', { size: 16 }), el('span', kind));
    nav.append(lead);
    sidebar.querySelector('.sidebar-actions').append(nav);
    composer.querySelector('.composer-context').append(button(kind, guard(() => show(kind, true)), 'composer-pill'));
  }
  main.addEventListener('review-skill', event => guard(async () => {
    const data = await load('Skills');
    if (context().conv !== data.conv) return;
    const draft = event.detail;
    const old = data.items.findLast(i => i.name === draft.name && i.base);
    edit(data, 'Skills', data.scopes.find(g => g.scope === old?.scope), null, { ...draft, review: true });
  })());
  textarea.addEventListener('input', guard(async () => {
    const id = ++generation;
    menu.hidden = true;
    refreshChips();
    const end = textarea.selectionStart;
    const match = textarea.value.slice(0, end).match(/(?:^|\s)([$/])([a-z0-9_-]*)$/);
    if (!match) return;
    const data = await load('Skills', true);
    if (id !== generation) return;
    menu.replaceChildren();
    const names = new Set();
    for (const i of data.items.reverse()) {
      if (names.has(i.name) || !i.name.startsWith(match[2])) continue;
      names.add(i.name);
      if (!i.enabled) continue;
      menu.append(button(i.name + ' · ' + i.scope, () => {
        selected.add(match[1] + i.name);
        textarea.setRangeText(i.name + ' ', end - match[2].length, end, 'end');
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
        textarea.focus();
      }));
    }
    menu.hidden = !names.size;
    positionMenu();
  }));
  textarea.addEventListener('keydown', event => {
    if (menu.hidden || !menu.firstElementChild?.matches('button')) return;
    if (event.key === 'Tab' || event.key === 'ArrowDown') {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.key === 'Tab') menu.firstElementChild.click();
      else menu.firstElementChild.focus();
    }
  }, true);
  main.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !editor.open) close();
  });
  return conv => {
    if (owner && conv !== owner) { close(); selected.clear(); chips.replaceChildren(); owner = conv; }
  };
}
