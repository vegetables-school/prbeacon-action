import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { lstat, opendir } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ZipFile } from 'yazl';
import { maxArchive, maxEntries, maxExtracted } from './protocol.js';

export async function archive(source: string, destination: string) {
  const root = await lstat(source);
  if (!root.isDirectory()) throw new Error('The artifact must be a directory');
  const index = await lstat(join(source, 'index.html')).catch(() => undefined);
  if (!index?.isFile() || index.size === 0) throw new Error('The artifact must have a nonempty index.html at its root');

  const zip = new ZipFile();
  const output = zip.outputStream as Readable;
  const entries: { path: string; name: string; directory: boolean }[] = [];
  let extractedSize = 0;
  async function collect(parent: string, prefix: string) {
    for await (const entry of await opendir(parent)) {
      const name = prefix + entry.name;
      const path = join(parent, entry.name);
      if (entries.length >= maxEntries) throw new Error('Artifact exceeds the file count limit');
      if (entry.name.startsWith('.') || /[\\\x00-\x1f]/.test(entry.name) ||
          Buffer.byteLength(entry.name) > 255 || Buffer.byteLength(name) > 1024) {
        throw new Error('Artifact contains an unsafe path');
      }
      const info = await lstat(path);
      if (!info.isDirectory() && !info.isFile()) throw new Error('Only regular files and directories may be uploaded');
      entries.push({ path, name, directory: info.isDirectory() });
      if (info.isDirectory()) {
        await collect(path, name + '/');
      } else {
        extractedSize += info.size;
        if (extractedSize > maxExtracted) throw new Error('Artifact exceeds the extracted size limit');
      }
    }
  }
  await collect(source, '');
  const digest = createHash('sha256');
  let size = 0;
  const limit = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      size += chunk.length;
      if (size > maxArchive) return done(new Error('Artifact exceeds the upload size limit'));
      digest.update(chunk);
      done(null, chunk);
    },
  });
  zip.on('error', error => output.destroy(error));
  const writing = pipeline(output, limit, createWriteStream(destination, { flags: 'wx', mode: 0o600 }));
  try {
    for (const entry of entries) {
      if (entry.directory) zip.addEmptyDirectory(entry.name);
      else zip.addFile(entry.path, entry.name);
    }
    zip.end();
  } catch (error) {
    output.destroy(error instanceof Error ? error : undefined);
  }
  await writing;
  return { size, digest: digest.digest('hex') };
}
