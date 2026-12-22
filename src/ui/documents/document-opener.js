// Opens an artifact document in the editor window of the right folder. Files outside the chat's own folders
// need the user's permission first; a permission covers one folder and lasts until the app closes.

import { locateDocument, locateOutsideDocument } from '../../core/documents/document-location.js';

/**
 * @param {{
 *   getPlatform: () => import('../../platform/contract.js').Platform | null,
 *   getConversation: () => { id: string, cwd?: string } | null | undefined,
 *   openFile: (relPath: string, cwd: string) => Promise<boolean>,
 *   askAccess: (request: { name: string, folder: string }) => Promise<boolean>,
 * }} deps
 */
export function createDocumentOpener({ getPlatform, getConversation, openFile, askAccess }) {
  /** @type {Set<string>} */
  const granted = new Set();

  return {
    /**
     * @param {string} absPath
     * @returns {Promise<boolean | 'denied'>} 'denied' when the user refused access to the folder.
     */
    async open(absPath) {
      const platform = getPlatform();
      const conv = getConversation();
      if (!platform || !conv) return false;
      const place = await locateDocument(platform, absPath, { cwd: conv.cwd || '~', conversationId: conv.id });
      if (place) return openFile(place.relPath, place.cwd);

      const outside = await locateOutsideDocument(platform, absPath);
      if (!outside) return false;
      if (!granted.has(outside.cwd)) {
        if (!await askAccess({ name: outside.relPath, folder: outside.cwd })) return 'denied';
        granted.add(outside.cwd);
      }
      return openFile(outside.relPath, outside.cwd);
    },
    /** Folders opened by permission; finished turns refresh their windows too. */
    isGranted: folder => granted.has(folder),
  };
}
