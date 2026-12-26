import type { Platform } from '../platform/contract.js';
import { normalizePath, snapshotDirectory } from './artifact-paths.js';
import { collectReportedArtifacts, safeArtifactName } from './artifacts.js';
import { realPath } from './scoped-files.js';
import { parseMemoryRequest, readChatAction, type ParsedMemoryRequest } from './chat-actions.js';

/** The assistant message fields that output handling reads and writes. */
export interface TurnOutputMessage {
  status?: string;
  text?: string;
  answerOffset?: number;
  memoryAction?: unknown;
  appActionStart?: number;
  appActionError?: string;
}

export interface TurnOutputOptions {
  outputRoot?: string;
  plan?: unknown;
  prepareMemory?: ((request: ParsedMemoryRequest) => unknown) | null;
}

export interface ArtifactReportLine {
  path: string;
  start: number;
  end: number;
}

/** Delivery lines in answer prose, with offsets for rendering the resulting links. */
export function artifactReportLines(text: string): ArtifactReportLine[] {
  let fence: string | undefined;
  let offset = 0;
  const reports: ArtifactReportLine[] = [];
  for (const line of text.split('\n')) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line.trimEnd());
    if (marker && !fence) fence = marker[1];
    else if (marker && fence && marker[1].startsWith(fence) && !marker[2].trim()) fence = undefined;
    else if (!fence) {
      const report = /^Artefak:[ \t]+(`?)(\/[^\r\0`]+)\1[ \t]*$/i.exec(line.trimEnd());
      if (report) reports.push({ path: report[2].trim(), start: offset, end: offset + line.length + 1 });
    }
    offset += line.length + 1;
  }
  return reports;
}

export async function chatOutputFolder(platform: Platform, id: string | null | undefined): Promise<string> {
  const home = normalizePath(await platform.fs.home());
  return snapshotDirectory(platform, home, safeArtifactName(id), 'output');
}

async function savePlanDocument(platform: Platform, folder: string, body: string): Promise<string> {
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

async function turnDeliveries(platform: Platform, outputRoot: string | undefined, reports: ArtifactReportLine[]): Promise<string[]> {
  if (!outputRoot || !reports.length) return [];
  const home = normalizePath(await platform.fs.home());
  const lines = reports.map(item => `Artefak: ${item.path}`).join('\n');
  return (await collectReportedArtifacts(platform, lines, { home, outputRoot })).map(item => item.path);
}

/** Translate successful assistant output into app actions and verified delivery paths. */
export async function finishChatOutputs(platform: Platform, message: TurnOutputMessage, { outputRoot, plan, prepareMemory }: TurnOutputOptions): Promise<string[]> {
  if (message.status !== 'done') return [];
  const text = message.text ?? '';
  const action = readChatAction(text);
  const paths = new Set<string>();
  if (action) {
    try {
      if (action.kind === 'stasiunai-memory' && prepareMemory) {
        message.memoryAction = await prepareMemory(parseMemoryRequest(action.body));
      } else if (action.kind === 'stasiunai-plan-document' && plan && outputRoot) {
        paths.add(await savePlanDocument(platform, outputRoot, action.body));
      } else throw new Error('Aksi StasiunAI tidak tersedia pada giliran ini.');
      // Only an accepted action leaves the answer; a rejected block stays readable next to its error.
      message.appActionStart = action.start;
    } catch (error) {
      const reason = error instanceof Error ? error.message : '';
      message.appActionError = reason || 'Aksi StasiunAI gagal.';
    }
  }
  const answer = text.slice(message.answerOffset ?? 0, action?.start ?? text.length);
  const reported = artifactReportLines(answer);
  if (!reported.length) return [...paths];
  for (const path of await turnDeliveries(platform, outputRoot, reported).catch(() => [] as string[])) paths.add(path);
  if (reported.some(report => !paths.has(report.path))) {
    message.appActionError ??= 'Ada file yang belum bisa didaftarkan sebagai artefak. Periksa folder keluaran chat.';
  }
  return [...paths];
}
