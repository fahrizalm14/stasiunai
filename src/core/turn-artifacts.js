import { normalizePath, snapshotDirectory } from './artifact-paths.js';
import { collectReportedArtifacts, safeArtifactName } from './artifacts.js';
import { realPath } from './scoped-files.js';
import { parseMemoryRequest, readChatAction } from './chat-actions.js';

/** Delivery lines in answer prose, with offsets for rendering the resulting links. */
export function artifactReportLines(text) {
  let fence;
  let offset = 0;
  const reports = [];
  for (const line of text.split('\n')) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line.trimEnd());
    if (marker && !fence) fence = marker[1];
    else if (marker && marker[1].startsWith(fence) && !marker[2].trim()) fence = undefined;
    else if (!fence) {
      const report = /^Artefak:[ \t]+(`?)(\/[^\r\0`]+)\1[ \t]*$/i.exec(line.trimEnd());
      if (report) reports.push({ path: report[2].trim(), start: offset, end: offset + line.length + 1 });
    }
    offset += line.length + 1;
  }
  return reports;
}

export async function chatOutputFolder(platform, id) {
  const home = normalizePath(await platform.fs.home());
  return snapshotDirectory(platform, home, safeArtifactName(id), 'output');
}

async function savePlanDocument(platform, folder, body) {
  if (!body || new TextEncoder().encode(body).length > 65536) throw new Error('Dokumen rencana kosong atau terlalu panjang.');
  if (await realPath(platform, folder) !== folder) throw new Error('Folder keluaran tidak valid.');
  // Write then replace the directory entry. An existing symlink is never followed.
  const target = `${folder}/plan.md`;
  const temporary = `${folder}/.${crypto.randomUUID()}.tmp`;
  await platform.fs.writeText(temporary, `${body}\n`);
  try { await platform.fs.rename(temporary, target); }
  catch (error) {
    await platform.fs.trash(temporary).catch(() => {});
    throw error;
  }
  return target;
}

async function turnDeliveries(platform, outputRoot, reports) {
  if (!outputRoot || !reports.length) return [];
  const home = normalizePath(await platform.fs.home());
  const lines = reports.map(item => `Artefak: ${item.path}`).join('\n');
  return (await collectReportedArtifacts(platform, lines, { home, outputRoot })).map(item => item.path);
}

/** Translate successful assistant output into app actions and verified delivery paths. */
export async function finishChatOutputs(platform, message, { outputRoot, plan, prepareMemory }) {
  if (message.status !== 'done') return [];
  const action = readChatAction(message.text);
  const paths = new Set();
  if (action) {
    try {
      if (action.kind === 'stasiunai-memory' && prepareMemory) {
        message.memoryAction = await prepareMemory(parseMemoryRequest(action.body));
      } else if (action.kind === 'stasiunai-plan-document' && plan && outputRoot) {
        paths.add(await savePlanDocument(platform, outputRoot, action.body));
      } else throw new Error('Aksi StasiunAI tidak tersedia pada giliran ini.');
      // Only an accepted action leaves the answer; a rejected block stays readable next to its error.
      message.appActionStart = action.start;
    } catch (error) { message.appActionError = error?.message || 'Aksi StasiunAI gagal.'; }
  }
  const answer = message.text.slice(message.answerOffset ?? 0, action?.start ?? message.text.length);
  const reported = artifactReportLines(answer);
  if (!reported.length) return [...paths];
  for (const path of await turnDeliveries(platform, outputRoot, reported).catch(() => [])) paths.add(path);
  if (reported.some(report => !paths.has(report.path))) {
    message.appActionError ??= 'Ada file yang belum bisa didaftarkan sebagai artefak. Periksa folder keluaran chat.';
  }
  return [...paths];
}
