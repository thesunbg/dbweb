import { Readable } from "node:stream";
import { createDeflateRaw } from "node:zlib";

/**
 * Streaming ZIP writer (deflate, no zip64).
 *
 * Hand-rolled on purpose: `node:zlib` provides the only hard part, and an
 * `archiver` dependency would buy nothing we don't have here. The point of
 * streaming is memory — an export of a 4 GB database used to be held whole,
 * twice over (every table's rows, then the finished archive), before a single
 * byte reached the client.
 *
 * Sizes and CRC of an entry are not known until its data has gone out, so the
 * local header writes zeros and sets general-purpose bit 3; the real values
 * follow in a data descriptor. That is the standard way to write a zip to a
 * pipe (`zip -`, archiver and every browser's own writer do the same) and has
 * been readable since PKZIP 2.0.
 *
 * Still no zip64: >4 GB of output or >65535 entries throws, now mid-stream.
 */
export interface ZipSource {
  /** Path inside the archive. Forward slashes only. */
  name: string;
  /** Entry contents. Strings are encoded UTF-8. */
  data: AsyncIterable<Buffer | string>;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

/** Rolling CRC-32. Seed with `CRC_INIT`, finish with `crc32Final`. */
const CRC_INIT = 0xffffffff;
function crc32Update(crc: number, buf: Buffer): number {
  let c = crc;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return c;
}
const crc32Final = (crc: number): number => (crc ^ 0xffffffff) >>> 0;

/** MS-DOS timestamp pair used by the local/central headers. */
function dosStamp(d: Date): { time: number; date: number } {
  const time =
    ((d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2)) & 0xffff;
  const date = (((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()) & 0xffff;
  return { time, date };
}

const SIG_LOCAL = 0x04034b50;
const SIG_DESCRIPTOR = 0x08074b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
/** Bit 3: sizes live in the data descriptor. Bit 11: the name is UTF-8. */
const FLAGS = 0x0808;
const METHOD_DEFLATE = 8;

/**
 * Yields a complete zip archive as it is produced. Nothing larger than one
 * deflate chunk is held: entries are consumed lazily, so the caller controls
 * when each table is read out of the database.
 */
export async function* zipStream(entries: AsyncIterable<ZipSource>): AsyncGenerator<Buffer> {
  const { time, date } = dosStamp(new Date());
  const central: Buffer[] = [];
  let offset = 0;
  let count = 0;

  for await (const entry of entries) {
    if (++count > 0xffff) throw new Error("Too many files for a non-zip64 archive (max 65535)");
    const name = Buffer.from(entry.name, "utf8");

    const local = Buffer.alloc(30);
    local.writeUInt32LE(SIG_LOCAL, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(FLAGS, 6);
    local.writeUInt16LE(METHOD_DEFLATE, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    // crc32 / compressed / uncompressed stay zero — see the data descriptor.
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28); // extra field length
    yield local;
    yield name;

    let raw = 0;
    let crc = CRC_INIT;
    let compressed = 0;

    // The CRC and the uncompressed length have to be measured on the way
    // past, so the source is wrapped rather than read twice.
    async function* counted(): AsyncGenerator<Buffer> {
      for await (const chunk of entry.data) {
        const b = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
        if (b.length === 0) continue;
        raw += b.length;
        crc = crc32Update(crc, b);
        yield b;
      }
    }

    // pipe() + for-await gives real backpressure in both directions: the
    // deflater stops pulling while the consumer is slow, and so does the
    // database read behind `counted()`.
    const deflate = createDeflateRaw({ level: 6 });
    Readable.from(counted()).pipe(deflate);
    for await (const chunk of deflate) {
      const b = chunk as Buffer;
      compressed += b.length;
      yield b;
    }

    const finalCrc = crc32Final(crc);
    const descriptor = Buffer.alloc(16);
    descriptor.writeUInt32LE(SIG_DESCRIPTOR, 0);
    descriptor.writeUInt32LE(finalCrc, 4);
    descriptor.writeUInt32LE(compressed, 8);
    descriptor.writeUInt32LE(raw, 12);
    yield descriptor;

    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(SIG_CENTRAL, 0);
    dir.writeUInt16LE(20, 4); // version made by
    dir.writeUInt16LE(20, 6); // version needed
    dir.writeUInt16LE(FLAGS, 8);
    dir.writeUInt16LE(METHOD_DEFLATE, 10);
    dir.writeUInt16LE(time, 12);
    dir.writeUInt16LE(date, 14);
    dir.writeUInt32LE(finalCrc, 16);
    dir.writeUInt32LE(compressed, 20);
    dir.writeUInt32LE(raw, 24);
    dir.writeUInt16LE(name.length, 28);
    dir.writeUInt16LE(0, 30); // extra
    dir.writeUInt16LE(0, 32); // comment
    dir.writeUInt16LE(0, 34); // disk number
    dir.writeUInt16LE(0, 36); // internal attributes
    dir.writeUInt32LE(0, 38); // external attributes
    dir.writeUInt32LE(offset, 42);
    central.push(dir, name);

    offset += local.length + name.length + compressed + descriptor.length;
    // Without zip64 the central directory can only point at a 32-bit offset.
    // Caught here rather than silently writing an archive that unzips wrong.
    if (offset > 0xffffffff) {
      throw new Error("Bundle exceeds 4 GB — export fewer tables, set a row limit, or use Backups");
    }
  }

  const cd = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(SIG_EOCD, 0);
  eocd.writeUInt16LE(0, 4); // this disk
  eocd.writeUInt16LE(0, 6); // disk with central directory
  eocd.writeUInt16LE(count, 8);
  eocd.writeUInt16LE(count, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment length

  yield cd;
  yield eocd;
}
