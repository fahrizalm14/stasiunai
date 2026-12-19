import { normalizePath, snapshotDirectory } from './artifact-paths.js';
import { collectReportedArtifacts, safeArtifactName } from './artifacts.js';
import { realPath } from './scoped-files.js';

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

export async function savePlanDocument(platform, folder, body) {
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

export async function turnDeliveries(platform, outputRoot, text) {
  if (!outputRoot || !/^Artefak:[ \t]+/im.test(text)) return [];
  const home = normalizePath(await platform.fs.home());
  const reports = artifactReportLines(text).map(item => `Artefak: ${item.path}`).join('\n');
  return (await collectReportedArtifacts(platform, reports, { home, outputRoot })).map(item => item.path);
}
