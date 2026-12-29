import { getDeliveryKind, getImageMime } from '../artifact-kinds.js';
import { checkedArtifactPath, type ArtifactScope } from '../artifact-paths.js';
import { artifactReportLines } from '../artifact-reports.js';
import { readArtifactBytes } from '../artifact-reader.js';
import { isCredentialPath } from '../workspace-paths.js';
import type { Platform } from '../../platform/contract.js';
import type { ChatMessage } from '../../ui/state.js';

export function remoteArtifactKind(path: string) {
  const kind = getDeliveryKind(path);
  return kind === 'image' || kind === 'markdown' || kind === 'html' || kind === 'text' ? kind : null;
}

export async function readRemoteArtifact(
  platform: Platform, message: ChatMessage, path: string, scope: ArtifactScope,
): Promise<Uint8Array<ArrayBuffer> | null> {
  if (message.role !== 'assistant' || !path || /[\\\x00-\x1f]/.test(path) || path.split('/').includes('..') || isCredentialPath(path)) {
    throw new Error('Path artefak tidak valid.');
  }
  // New turns register accepted deliveries as output steps. Older turns can use their answer's delivery list.
  const known = message.steps?.some(step => step.kind === 'file' && step.output && step.detail === path)
    || (!message.managedArtifacts && artifactReportLines(message.text ?? '').some(report => report.path === path));
  if (!known) throw new Error('Artefak tidak tercatat di pesan ini.');
  const checked = await checkedArtifactPath(platform, path, scope, { file: true });
  if (isCredentialPath(checked)) throw new Error('Path artefak tidak valid.');
  if (!remoteArtifactKind(path)) return null;
  return readArtifactBytes(platform, checked, getImageMime(path));
}
