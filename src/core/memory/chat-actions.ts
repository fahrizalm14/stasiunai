import { slugFor, type MemoryScopes, type SessionScope } from './scopes.js';
import type { MemoryStore } from './store.js';

/** The chat that owns the memory action. */
export interface MemoryConversation {
  id: string;
  projectId?: string | null;
}

/** A memory action requested for the chat (add, edit or remove one memory). */
export interface MemoryActionRequest {
  action: 'add' | 'edit' | 'remove';
  scope: 'session' | 'project' | 'global';
  text?: string;
  target?: string;
  previous?: string;
  status?: 'pending';
}

/** The fields of a stored memory or session item that the action needs. */
interface ActionItem {
  id?: string;
  name?: string;
  status?: string;
  text?: string;
  body?: string;
  description?: string;
}

const content = (item: ActionItem): string | undefined => item.text ?? (item.body || item.description);

function memoryStore(scopes: MemoryScopes, conversation: MemoryConversation, scope: MemoryActionRequest['scope']): SessionScope | MemoryStore {
  if (scope === 'session') return scopes.session(conversation.id);
  if (scope === 'global') return scopes.global;
  if (scope === 'project' && conversation.projectId) return scopes.project(conversation.projectId);
  throw new Error('Cakupan memori tidak tersedia untuk chat ini.');
}

/** The project or global store for a non-session scope. */
function sharedStore(scopes: MemoryScopes, conversation: MemoryConversation, scope: 'project' | 'global'): MemoryStore {
  if (scope === 'global') return scopes.global;
  if (conversation.projectId) return scopes.project(conversation.projectId);
  throw new Error('Cakupan memori tidak tersedia untuk chat ini.');
}

function assertCurrent(current: ActionItem | null | undefined, request: MemoryActionRequest): asserts current is ActionItem {
  if (!current || current.status === 'pending' || content(current) !== request.previous) {
    throw new Error('Catatan memori telah berubah. Buka panel Memori atau buat permintaan baru.');
  }
}

export async function prepareMemoryAction(scopes: MemoryScopes, conversation: MemoryConversation, request: MemoryActionRequest) {
  const store = memoryStore(scopes, conversation, request.scope);
  if (request.action === 'add') return { ...request, status: 'pending' as const };
  const items: ActionItem[] = await store.list();
  const matches = items.filter(item => item.status !== 'pending' &&
    [item.id, item.name, content(item)].includes(request.target));
  if (matches.length !== 1) throw new Error('Catatan memori belum teridentifikasi. Periksa namanya di panel Memori.');
  const [item] = matches;
  return { ...request, target: item.id ?? item.name, previous: content(item), status: 'pending' as const };
}

export async function applyMemoryAction(scopes: MemoryScopes, conversation: MemoryConversation, request: MemoryActionRequest) {
  const target = request.target ?? '';
  const text = request.text ?? '';
  if (request.scope === 'session') {
    const session = scopes.session(conversation.id);
    if (request.action === 'add') return session.add(text);
    const current = (await session.list()).find(item => item.id === target);
    assertCurrent(current, request);
    if (request.action === 'remove') return session.remove(target);
    return session.edit(target, text);
  }
  const store = sharedStore(scopes, conversation, request.scope);
  if (request.action === 'add') {
    return store.put({
      name: slugFor(text), type: request.scope === 'project' ? 'project' : 'user',
      description: text.slice(0, 140), body: text, source: conversation.id,
    }, { keepExisting: true });
  }
  const current = await store.get(target);
  assertCurrent(current, request);
  if (request.action === 'remove') return store.remove(target);
  return store.put({
    ...current, description: text.slice(0, 140), body: text,
  }, { matchNameOnly: true });
}
