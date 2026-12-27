// Minimal ZIP writer that can also produce the broken and hostile archives a real packer refuses to make.
import { crc32, deflateRawSync } from 'node:zlib';

export interface ZipFile {
  name: string;
  data?: string | Uint8Array;
  /** Unix mode including the file type, e.g. 0o120777 for a symbolic link. */
  mode?: number;
  store?: boolean;
  flags?: number;
  /** Lies about the content. */
  crc?: number;
  size?: number;
  localName?: string;
}

export function zip(files: ZipFile[], comment = ''): Buffer {
  const parts: Buffer[] = [], directory: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const data = Buffer.from(file.data ?? ''), body = file.store ? data : deflateRawSync(data), name = Buffer.from(file.name);
    const localName = Buffer.from(file.localName ?? file.name);
    const shared = Buffer.alloc(26);
    shared.writeUInt16LE(20, 0);
    shared.writeUInt16LE(file.flags ?? 0x800, 2);
    shared.writeUInt16LE(file.store ? 0 : 8, 4);
    shared.writeUInt32LE(file.crc ?? crc32(data), 10);
    shared.writeUInt32LE(body.length, 14);
    shared.writeUInt32LE(file.size ?? data.length, 18);
    const local = Buffer.from(shared);
    local.writeUInt16LE(localName.length, 22);
    shared.writeUInt16LE(name.length, 22);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(((file.mode ?? (file.name.endsWith('/') ? 0o040755 : 0o100644)) * 65_536) >>> 0, 6);
    tail.writeUInt32LE(offset, 10);
    directory.push(Buffer.from([0x50, 0x4b, 1, 2, 20, 3]), shared, tail, name);
    parts.push(Buffer.from([0x50, 0x4b, 3, 4]), local, localName, body);
    offset += 30 + localName.length + body.length;
  }
  const central = Buffer.concat(directory), end = Buffer.alloc(22), note = Buffer.from(comment);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(note.length, 20);
  return Buffer.concat([...parts, central, end, note]);
}
