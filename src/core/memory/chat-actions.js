import { slugFor } from './scopes.js';

function memoryStore(scopes, conversation, scope) {
  if (scope === 'session') return scopes.session(conversation.id);
  if (scope === 'global') return scopes.global;
  if (scope === 'project' && conversation.projectId) return scopes.project(conversation.projectId);
  throw new Error('Cakupan memori tidak tersedia untuk chat ini.');
}

const content = item => item.text ?? (item.body || item.description);

export async function prepareMemoryAction(scopes, conversation, request) {
  const store = memoryStore(scopes, conversation, request.scope);
  if (request.action === 'add') return { ...request, status: 'pending' };
  const matches = (await store.list()).filter(item => item.status !== 'pending' &&
    [item.id, item.name, content(item)].includes(request.target));
  if (matches.length !== 1) throw new Error('Catatan memori belum teridentifikasi. Periksa namanya di panel Memori.');
  const [item] = matches;
  return { ...request, target: item.id ?? item.name, previous: content(item), status: 'pending' };
}

export async function applyMemoryAction(scopes, conversation, request) {
  const store = memoryStore(scopes, conversation, request.scope);
  const session = request.scope === 'session';
  if (request.action === 'add') {
    return session ? store.add(request.text) : store.put({
      name: slugFor(request.text), type: request.scope === 'project' ? 'project' : 'user',
      description: request.text.slice(0, 140), body: request.text, source: conversation.id,
    }, { keepExisting: true });
  }
  const current = session ? (await store.list()).find(item => item.id === request.target) : await store.get(request.target);
  if (!current || current.status === 'pending' || content(current) !== request.previous) {
    throw new Error('Catatan memori telah berubah. Buka panel Memori atau buat permintaan baru.');
  }
  if (request.action === 'remove') return store.remove(request.target);
  return session ? store.edit(request.target, request.text) : store.put({
    ...current, description: request.text.slice(0, 140), body: request.text,
  }, { matchNameOnly: true });
}
