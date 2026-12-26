import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createNodePlatform } from '../../src/platform/node.js';
import { ArtifactTooLargeError, readArtifactTextPreview, readImageDataUrl } from '../../src/core/artifacts.js';

describe('reading large artifacts', () => {
  test('returns full text under the limit and only the beginning above it', async () => {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'stasiun-large-')));
    try {
      const platform = createNodePlatform();
      const scope = { home: dir, projectRoot: dir };
      const small = path.join(dir, 'small.md');
      const huge = path.join(dir, 'huge.md');
      const image = path.join(dir, 'huge.png');
      await fs.writeFile(small, 'halo');
      await fs.writeFile(huge, 'a'.repeat(10 * 1024 * 1024 + 1));
      await fs.writeFile(image, 'a'.repeat(10 * 1024 * 1024 + 1));
      expect(await readArtifactTextPreview(platform, small, scope)).toEqual({ oversize: false, text: 'halo', bytes: 4 });
      const preview = await readArtifactTextPreview(platform, huge, scope);
      expect(preview.oversize).toBe(true);
      if (preview.oversize) expect(preview.head.length).toBe(100 * 1024);
      await expect(readImageDataUrl(platform, image, scope)).rejects.toBeInstanceOf(ArtifactTooLargeError);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
