// Artifact discovery, path validation, version snapshotting, and safe image loading.

import type { DirEntry, Platform } from '../platform/contract.js';
import { BRAIN_DIR, CODEX_IMAGES_DIR, LEGACY_BRAIN_DIR, SNAPSHOT_DIR, UPLOADS_DIR, checkedArtifactPath, isAllowedArtifactPath, normalizePath, resolveArtifactPath, snapshotDirectory, type ArtifactScope } from './artifact-paths.js';
import { artifactReportLines } from './artifact-reports.js';
import { copyBinaryVersion } from './artifact-binary.js';
import { hideDuplicateImageCopies } from './artifact-copies.js';
import { documentKindForPath } from './documents/document-kinds.js';
import { isInsidePath, realPath } from './scoped-files.js';
import { splitUploadedImages } from './uploaded-images.js';
import { isRecord } from './untrusted.js';
import {
  basename, getArtifactKind, getDeliveryKind, isArtifactPath, isTextArtifactKind, safeArtifactName, versionedFilename,
  type ArtifactItem, type ArtifactKind,
} from './artifact-kinds.js';
import { readArtifactText, readImageDataUrl } from './artifact-reader.js';

export { checkedArtifactPath, isAllowedArtifactPath, normalizePath, resolveArtifactPath } from './artifact-paths.js';
export type { ArtifactScope } from './artifact-paths.js';
export {
  ARTIFACT_EXTENSIONS, artifactTypeLabel, getArtifactKind, getDeliveryKind, getImageMime, isArtifactPath, isTextArtifactKind, safeArtifactName, versionedFilename,
} from './artifact-kinds.js';
export type { ArtifactItem, ArtifactKind, ArtifactSource } from './artifact-kinds.js';
export { ArtifactTooLargeError, LARGE_TEXT_BYTES, PREVIEW_HEAD_BYTES, readArtifactTextPreview } from './artifact-reader.js';
export { MAX_IMAGE_BYTES, readArtifactText, readImageDataUrl, readRasterImageDataUrl } from './artifact-reader.js';

/** The step fields artifact discovery reads. Chat steps carry more; only these are inspected. */
export interface ArtifactStep {
  kind?: string;
  detail?: unknown;
  title?: unknown;
  output?: unknown;
  info?: { path?: string; files?: { path: string }[] };
}

/** The message fields artifact discovery reads from a chat turn. */
export interface ArtifactMessage {
  role?: string;
  status?: string;
  text?: string | null;
  answerOffset?: number;
  steps?: ArtifactStep[] | null;
  managedArtifacts?: boolean;
}

/** The conversation fields artifact discovery reads. */
export interface ArtifactConversation {
  id?: string;
  cwd?: string;
  messages?: ArtifactMessage[] | null;
  sessions?: { agy?: string | null; codex?: string | null };
}

export interface ArtifactSnapshot {
  version: number;
  snapshotPath: string | null;
  binary: boolean;
  content?: string;
  digest?: string;
}


const PATH_IN_TEXT = /(?:~\/|\/|[a-zA-Z0-9._-]+\/)?[a-zA-Z0-9._\/-]+\.(?:html|htm|md|svg|png|jpe?g|gif|webp|pdf|csv|tsv|xlsx|xls|docx|pptx)\b/gi;
const STRUCTURED_PATH_KEYS = ['file_path', 'path', 'TargetFile', 'AbsolutePath', 'Path', 'file'];

/** Extract candidate file paths from an agent step's detail/title. */
function extractPathsFromDetail(detail: unknown): string[] {
  const out: string[] = [];
  const visit = (val: unknown): void => {
    if (!val) return;
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (!trimmed) return;
      if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
        try {
          visit(JSON.parse(trimmed));
          return;
        } catch {
          // Fall through to plain text extraction
        }
      }
      if (!trimmed.includes('\n') && isArtifactPath(trimmed)) {
        out.push(trimmed);
      } else {
        const matches = trimmed.match(PATH_IN_TEXT);
        if (matches) out.push(...matches);
      }
      return;
    }
    if (Array.isArray(val)) {
      for (const item of val) visit(item);
      return;
    }
    if (isRecord(val)) {
      for (const key of STRUCTURED_PATH_KEYS) {
        const value = val[key];
        if (typeof value === 'string') out.push(value);
      }
      const changes = val.changes;
      if (Array.isArray(changes)) visit(changes);
    }
  };
  visit(detail);
  return out;
}

/** Absolute path of the artifact a single file step refers to (first allowed one), or ''. */
export function artifactPathForStep(step: ArtifactStep, scope: ArtifactScope): string {
  return extractStepArtifacts([{ steps: [step] }], scope)[0]?.path ?? '';
}

/** Extract allowed artifact items from `kind: 'file'` steps in conversation messages. */
export function extractStepArtifacts(messages: ArtifactMessage[] | null | undefined, { cwd = '', home = '', projectRoot = '' }: ArtifactScope = {}): ArtifactItem[] {
  const seen = new Set<string>();
  const items: ArtifactItem[] = [];

  for (const msg of messages || []) {
    for (const step of msg.steps || []) {
      if (step?.kind !== 'file') continue;
      const kindOf = step.output ? getDeliveryKind : getArtifactKind;
      const candidates: unknown[] = [
        ...(step.output ? [step.detail] : []),
        step.info?.path,
        ...(step.info?.files ?? []).map(file => file.path),
        ...extractPathsFromDetail(step.detail),
        ...extractPathsFromDetail(step.title),
      ];
      for (const raw of candidates) {
        const abs = resolveArtifactPath(raw, cwd, home);
        if (!abs || seen.has(abs)) continue;
        const kind = kindOf(abs);
        if (!kind || !isAllowedArtifactPath(abs, { cwd, home, projectRoot })) continue;
        seen.add(abs);
        items.push({ path: abs, name: basename(abs), kind, source: 'step' });
      }
    }
  }
  return items;
}

/** Only an explicit delivery line can register a file mentioned in assistant text. */
function reportedArtifactPaths(text: unknown): string[] {
  return [...String(text ?? '').matchAll(/^Artefak:[ \t]+(`?)(\/[^\r\n\0`]+)\1[ \t]*$/gim)]
    .map(match => match[2].trim());
}

/**
 * List top-level files of one agent-owned folder (dot-entries, scratch and symlinks are skipped).
 * `dir` is an absolute folder under an allowed root.
 */
async function listAgentFolder(platform: Platform, dir: string, home: string, source: 'antigravity' | 'codex', { imagesOnly = false }: { imagesOnly?: boolean } = {}): Promise<ArtifactItem[]> {
  let entries: DirEntry[];
  try {
    entries = await platform.fs.list(await checkedArtifactPath(platform, dir, { home }));
  } catch {
    return [];
  }
  const items: ArtifactItem[] = [];
  for (const entry of entries || []) {
    if (!entry?.isFile || entry.isSymbolicLink) continue;
    if (!entry.name || entry.name.startsWith('.') || /[/\0\r\n]/.test(entry.name) || entry.name === 'scratch') continue;
    const kind = getArtifactKind(entry.name);
    if (!kind || kind === 'text' || (imagesOnly && kind !== 'image')) continue;
    items.push({ path: `${dir}/${entry.name}`, name: entry.name, kind, source });
  }
  return items;
}

const SESSION_ID = /^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/;

function isUsableSessionId(sessionId: unknown): sessionId is string {
  return typeof sessionId === 'string' && SESSION_ID.test(sessionId);
}

/** List top-level artifact files in the Antigravity brain folder for one conversation. */
export async function listAntigravityArtifacts(platform: Platform, { sessionId, home }: { sessionId: string | null | undefined; home: string }): Promise<ArtifactItem[]> {
  if (!sessionId || !home || !isUsableSessionId(sessionId)) return [];
  const root = normalizePath(home);
  for (const base of [BRAIN_DIR, LEGACY_BRAIN_DIR]) {
    const items = await listAgentFolder(platform, `${root}/${base}/${sessionId}`, root, 'antigravity');
    if (items.length) return items;
  }
  return [];
}

/** List images generated by Codex's built-in image tool for one thread. */
export async function listCodexImages(platform: Platform, { sessionId, home }: { sessionId: string | null | undefined; home: string }): Promise<ArtifactItem[]> {
  if (!sessionId || !home || !isUsableSessionId(sessionId)) return [];
  const root = normalizePath(home);
  return listAgentFolder(platform, `${root}/${CODEX_IMAGES_DIR}/${sessionId}`, root, 'codex', { imagesOnly: true });
}

/** Images an agent session has produced in its own output folder (empty for agents without one). */
export async function listSessionImages(platform: Platform, { agent, sessionId, home }: { agent: string; sessionId?: string | null; home: string }): Promise<ArtifactItem[]> {
  if (!sessionId) return [];
  const items = agent === 'codex' ? await listCodexImages(platform, { sessionId, home })
    : agent === 'agy' ? await listAntigravityArtifacts(platform, { sessionId, home }) : [];
  return items.filter(item => item.kind === 'image');
}

/** Files the agent named in `Artefak:` lines that exist inside an allowed folder. */
export async function collectReportedArtifacts(
  platform: Platform,
  text: unknown,
  { cwd, home, projectRoot = '', outputRoot = '' }: ArtifactScope & { outputRoot?: string },
): Promise<ArtifactItem[]> {
  const reported: ArtifactItem[] = [];
  const scope = { cwd, home, projectRoot };
  for (const path of new Set(reportedArtifactPaths(text).slice(-100))) {
    const kind = getDeliveryKind(path);
    if (!kind || !isAllowedArtifactPath(path, scope)
      || (outputRoot && !isInsidePath(outputRoot, normalizePath(path)))) continue;
    try {
      if (!await platform.fs.exists(path)) continue;
      const canonical = await checkedArtifactPath(platform, path, scope, { file: true });
      if (outputRoot && canonical !== normalizePath(path)) continue;
      if (getDeliveryKind(canonical) === kind) {
        reported.push({ path: normalizePath(path), name: basename(path), kind, source: 'step' });
      }
    } catch { /* A report is a hint until the filesystem confirms it. */ }
  }
  return reported;
}

/**
 * Documents the agent reported anywhere on disk. They are only listed here: opening one outside the chat's
 * folders asks the user first.
 */
async function collectReportedDocuments(platform: Platform, messages: ArtifactMessage[]): Promise<ArtifactItem[]> {
  const text = messages.filter(message => message.role === 'assistant' && message.status === 'done')
    .map(message => String(message.text ?? '').slice(message.answerOffset ?? 0)).join('\n');
  const found: ArtifactItem[] = [];
  for (const raw of new Set(reportedArtifactPaths(text).slice(-100))) {
    const path = normalizePath(raw);
    const kind = getArtifactKind(path);
    if (!kind || !documentKindForPath(path)) continue;
    const canonical = await realPath(platform, path, { file: true }).catch(() => '');
    if (getArtifactKind(canonical) === kind) found.push({ path, name: basename(path), kind, source: 'step' });
  }
  return found;
}

/**
 * Collect artifacts from file steps, attachments, and agent output folders.
 * `projectRoot` is the absolute project folder of the conversation, if any.
 */
export async function collectConversationArtifacts(
  platform: Platform,
  conv: ArtifactConversation | null | undefined,
  { projectRoot = '' }: { projectRoot?: string } = {},
): Promise<{ home: string; cwd: string; items: ArtifactItem[] }> {
  const home = normalizePath(await platform.fs.home());
  const cwd = normalizePath(conv?.cwd || home, home);
  const project = normalizePath(projectRoot, home);
  const messages = conv?.messages || [];
  const legacy = messages.filter(message => !message.managedArtifacts);
  const hasManagedTurns = legacy.length !== messages.length;
  const stepItems = extractStepArtifacts(legacy, { cwd, home, projectRoot: project });
  const outputRoot = `${home}/${SNAPSHOT_DIR}/${safeArtifactName(conv?.id)}/output`;
  // Finished answers are read again so files reported before their type was supported still appear.
  const outputs = messages.filter(message => message.managedArtifacts).flatMap(message => [
    ...(message.steps ?? []).filter(step => step.output && step.kind === 'file' && typeof step.detail === 'string')
      .map(step => `Artefak: ${String(step.detail)}`),
    ...(message.role === 'assistant' && message.status === 'done'
      ? artifactReportLines(String(message.text ?? '').slice(message.answerOffset ?? 0)).map(({ path }) => `Artefak: ${path}`) : []),
  ]).join('\n');
  const managed = outputs ? await collectReportedArtifacts(platform, outputs, { home, outputRoot }) : [];
  const reported = await collectReportedArtifacts(platform,
    legacy.filter(message => message.role === 'assistant').map(message => message.text).join('\n'), { cwd, home, projectRoot: project });
  const documents = await collectReportedDocuments(platform, messages);
  const uploadsRoot = `${home}/${UPLOADS_DIR}`;
  const uploads = messages.filter(message => message.role === 'user')
    .flatMap(message => splitUploadedImages(message.text).paths)
    .filter(path => normalizePath(path) === path && isInsidePath(uploadsRoot, path))
    .map((path): ArtifactItem => ({ path, name: basename(path), kind: 'image', source: 'upload' }));
  const agySession = hasManagedTurns ? undefined : conv?.sessions?.agy;
  const agyItems = agySession
    ? await listAntigravityArtifacts(platform, { sessionId: agySession, home })
    : [];
  const codexSession = hasManagedTurns ? undefined : conv?.sessions?.codex;
  const codexItems = codexSession ? await listCodexImages(platform, { sessionId: codexSession, home }) : [];

  const seen = new Set<string>();
  const items: ArtifactItem[] = [];
  for (const item of [...managed, ...stepItems, ...reported, ...documents, ...uploads, ...agyItems, ...codexItems]) {
    if (seen.has(item.path)) continue;
    seen.add(item.path);
    items.push(item);
  }
  const scope = { cwd, home, projectRoot: project };
  const copyRoots = [`${home}/${CODEX_IMAGES_DIR}`, `${home}/${SNAPSHOT_DIR}`];
  return { home, cwd, items: await hideDuplicateImageCopies(items, { copyRoots, digestOf: path => imageDigest(platform, path, scope) }) };
}

/** SHA-256 of a supported image's base64 bytes; '' when the file is not a readable image. */
async function imageDigest(platform: Platform, filePath: string, scope: ArtifactScope): Promise<string> {
  try {
    const url = await readImageDataUrl(platform, filePath, scope);
    const base64 = url.slice(url.indexOf(',') + 1);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(base64));
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  } catch {
    return '';
  }
}

/**
 * Snapshot a text artifact to ~/.stasiunai/artifacts/<conversationId>/<version>-<safe-name>.
 * Binary artifacts are copied only with `copyBinary`; otherwise they return snapshotPath: null.
 */
export async function snapshotArtifactVersion(platform: Platform, {
  conversationId, filePath, version, cwd, home, projectRoot = '', previousContent, previousDigest, copyBinary = false,
}: {
  conversationId: string | null | undefined;
  filePath: string;
  version: number;
  cwd: string;
  home: string;
  projectRoot?: string;
  previousContent?: string;
  previousDigest?: string;
  copyBinary?: boolean;
}): Promise<ArtifactSnapshot | null> {
  const scope = { cwd, home, projectRoot };
  if (!isTextArtifactKind(getDeliveryKind(filePath))) {
    const source = await checkedArtifactPath(platform, filePath, scope, { file: true });
    if (!copyBinary) return { version, snapshotPath: null, binary: true };
    const copy = await copyBinaryVersion(platform, source, {
      directory: () => snapshotDirectory(platform, home, safeArtifactName(conversationId)),
      filename: versionedFilename(version, filePath),
      previousDigest,
    });
    return copy && { version, binary: true, ...copy };
  }
  const filename = versionedFilename(version, filePath);
  const content = await readArtifactText(platform, filePath, scope);
  if (content === previousContent) return null;
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(content));
  const digest = Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
  if (digest === previousDigest) return null;
  const dir = await snapshotDirectory(platform, home, safeArtifactName(conversationId));
  const snapshotPath = `${dir}/${crypto.randomUUID()}-${filename}`;
  // Rename replaces the directory entry even if an old snapshot is a link.
  const tmp = `${dir}/.${crypto.randomUUID()}.tmp`;
  await platform.fs.writeText(tmp, content);
  await platform.fs.rename(tmp, snapshotPath);
  return { version, snapshotPath, binary: false, content, digest };
}

