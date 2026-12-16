import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { crc32 } from 'node:zlib';

/**
 * Compute CRC32 of a file on disk using streaming chunks (constant RAM for huge files).
 */
async function fileCrc32AndSize(filePath) {
  const st = await fsp.stat(filePath);
  let crc = 0;
  for await (const chunk of fs.createReadStream(filePath)) {
    crc = crc32(chunk, crc);
  }
  return { crc: crc >>> 0, size: st.size };
}

/**
 * Stream a valid STORE (uncompressed) ZIP archive of `entries` ([{ filePath, name }])
 * directly to an HTTP response or Writable stream. Supports UTF-8 filenames and large files.
 */
export async function streamZipArchive(entries, outStream) {
  const usedNames = new Set();
  const centralRecords = [];
  let offset = 0;

  for (const entry of entries) {
    let safeName = path.basename(entry.name || entry.filePath);
    if (usedNames.has(safeName)) {
      const ext = path.extname(safeName);
      const base = path.basename(safeName, ext);
      let n = 2;
      while (usedNames.has(`${base}_${n}${ext}`)) n++;
      safeName = `${base}_${n}${ext}`;
    }
    usedNames.add(safeName);

    const nameBuf = Buffer.from(safeName, 'utf8');
    const { crc, size } = await fileCrc32AndSize(entry.filePath);

    // Local File Header (30 bytes + filename)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0); // signature
    lfh.writeUInt16LE(20, 4);         // version needed (2.0)
    lfh.writeUInt16LE(0x0800, 6);     // flags: UTF-8 filename
    lfh.writeUInt16LE(0, 8);          // compression: STORE (0)
    lfh.writeUInt16LE(0, 10);         // mod time
    lfh.writeUInt16LE(0x5421, 12);    // mod date
    lfh.writeUInt32LE(crc, 14);       // crc32
    lfh.writeUInt32LE(size, 18);      // compressed size
    lfh.writeUInt32LE(size, 22);      // uncompressed size
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);         // extra len

    const localOffset = offset;
    outStream.write(lfh);
    outStream.write(nameBuf);
    offset += 30 + nameBuf.length;

    await new Promise((resolve, reject) => {
      const rs = fs.createReadStream(entry.filePath);
      rs.on('data', (chunk) => {
        if (!outStream.write(chunk)) {
          rs.pause();
          outStream.once('drain', () => rs.resume());
        }
      });
      rs.on('end', resolve);
      rs.on('error', reject);
    });
    offset += size;

    // Central Directory Header (46 bytes + filename)
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0); // signature
    cdh.writeUInt16LE(20, 4);         // version made by
    cdh.writeUInt16LE(20, 6);         // version needed
    cdh.writeUInt16LE(0x0800, 8);     // flags: UTF-8
    cdh.writeUInt16LE(0, 10);         // compression: STORE
    cdh.writeUInt16LE(0, 12);         // mod time
    cdh.writeUInt16LE(0x5421, 14);    // mod date
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(size, 20);
    cdh.writeUInt32LE(size, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);         // extra len
    cdh.writeUInt16LE(0, 32);         // comment len
    cdh.writeUInt16LE(0, 34);         // disk start
    cdh.writeUInt16LE(0, 36);         // internal attrs
    cdh.writeUInt32LE(0, 38);         // external attrs
    cdh.writeUInt32LE(localOffset, 42);

    centralRecords.push(cdh, nameBuf);
  }

  const cdSize = centralRecords.reduce((acc, b) => acc + b.length, 0);
  for (const buf of centralRecords) {
    outStream.write(buf);
  }

  // End of Central Directory (22 bytes)
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  outStream.write(eocd);
  outStream.end();
}
