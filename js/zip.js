// A small zip reader that only fetches the bytes it needs.
//
// A jar can be 20+ MB, but the enchantment data inside is a few KB. Zip files keep their
// table of contents at the end, so we read that first (one range request), then fetch just
// the entries we want, merging nearby entries into a single request.

const SIG_EOCD = 0x06054b50;
const SIG_EOCD64 = 0x06064b50;
const SIG_LOC64 = 0x07064b50;
const SIG_CEN = 0x02014b50;
const TAIL = 128 * 1024; // usually covers the whole table of contents in one request
const MERGE_GAP = 64 * 1024;
const WHOLE_FILE = 4 * 1024 * 1024;

/** Bytes from a URL, using HTTP range requests. */
export class UrlSource {
  constructor(url, size) {
    this.url = url;
    this.size = size;
  }
  async init() {
    if (this.size) return this;
    const res = await fetch(this.url, { headers: { Range: "bytes=0-0" } });
    const total = /\/(\d+)$/.exec(res.headers.get("content-range") ?? "")?.[1];
    if (!total) throw new Error("Server doesn't support partial downloads");
    this.size = Number(total);
    return this;
  }
  async read(start, end) {
    const res = await fetch(this.url, { headers: { Range: `bytes=${start}-${end - 1}` } });
    if (!res.ok) throw new Error(`Download failed (${res.status})`);
    const buf = new Uint8Array(await res.arrayBuffer());
    // A server that ignores Range sends everything: cut out the part we asked for
    return res.status === 206 ? buf : buf.subarray(start, end);
  }
}

/** Bytes from a local Blob/File or an in-memory buffer. */
export class BlobSource {
  constructor(blob) {
    this.blob = blob instanceof Blob ? blob : new Blob([blob]);
    this.size = this.blob.size;
  }
  async init() {
    return this;
  }
  async read(start, end) {
    return new Uint8Array(await this.blob.slice(start, end).arrayBuffer());
  }
}

/** A window into another source, for jars stored uncompressed inside jars. */
class SliceSource {
  constructor(parent, offset, size) {
    this.parent = parent;
    this.offset = offset;
    this.size = size;
  }
  async init() {
    return this;
  }
  read(start, end) {
    return this.parent.read(this.offset + start, this.offset + end);
  }
}

const u16 = (b, o) => b[o] | (b[o + 1] << 8);
const u32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
const u64 = (b, o) => u32(b, o) + u32(b, o + 4) * 2 ** 32;
const utf8 = new TextDecoder();

export class Zip {
  static async open(source) {
    await source.init();
    // Small zips: one request for everything beats several small ones. Partial reads only
    // pay off for big files (Create is 19 MB but its enchantment data is a few KB).
    const whole = source instanceof UrlSource ? WHOLE_FILE : 2 * TAIL;
    if (!(source instanceof BlobSource) && source.size <= whole) {
      source = new BlobSource(await source.read(0, source.size));
    }
    const zip = new Zip(source);
    await zip._readDirectory();
    return zip;
  }

  constructor(source) {
    this.source = source;
    this.entries = new Map(); // name -> {method, compSize, size, offset}
  }

  async _readDirectory() {
    const size = this.source.size;
    const tailStart = Math.max(0, size - TAIL);
    const tail = await this.source.read(tailStart, size);

    let e = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (u32(tail, i) === SIG_EOCD) { e = i; break; }
    }
    if (e < 0) throw new Error("Not a zip file");
    let count = u16(tail, e + 10);
    let cdSize = u32(tail, e + 12);
    let cdOffset = u32(tail, e + 16);

    if (cdOffset === 0xffffffff || cdSize === 0xffffffff || count === 0xffff) {
      const loc = e - 20;
      if (loc >= 0 && u32(tail, loc) === SIG_LOC64) {
        const z64 = u64(tail, loc + 8);
        const rec = z64 >= tailStart ? tail.subarray(z64 - tailStart) : await this.source.read(z64, z64 + 56);
        if (u32(rec, 0) === SIG_EOCD64) {
          count = u64(rec, 32);
          cdSize = u64(rec, 40);
          cdOffset = u64(rec, 48);
        }
      }
    }

    const cd = cdOffset >= tailStart
      ? tail.subarray(cdOffset - tailStart, cdOffset - tailStart + cdSize)
      : await this.source.read(cdOffset, cdOffset + cdSize);

    let p = 0;
    for (let n = 0; n < count && p + 46 <= cd.length; n++) {
      if (u32(cd, p) !== SIG_CEN) break;
      const method = u16(cd, p + 10);
      let compSize = u32(cd, p + 20);
      let size = u32(cd, p + 24);
      const nameLen = u16(cd, p + 28);
      const extraLen = u16(cd, p + 30);
      const commentLen = u16(cd, p + 32);
      let offset = u32(cd, p + 42);
      const name = utf8.decode(cd.subarray(p + 46, p + 46 + nameLen));

      // Zip64 sizes and offsets live in an extra field
      if (size === 0xffffffff || compSize === 0xffffffff || offset === 0xffffffff) {
        let x = p + 46 + nameLen;
        const xEnd = x + extraLen;
        while (x + 4 <= xEnd) {
          const id = u16(cd, x);
          const len = u16(cd, x + 2);
          if (id === 1) {
            let q = x + 4;
            if (size === 0xffffffff) { size = u64(cd, q); q += 8; }
            if (compSize === 0xffffffff) { compSize = u64(cd, q); q += 8; }
            if (offset === 0xffffffff) { offset = u64(cd, q); }
            break;
          }
          x += 4 + len;
        }
      }
      if (!name.endsWith("/")) this.entries.set(name, { name, method, compSize, size, offset, nameLen });
      p += 46 + nameLen + extraLen + commentLen;
    }
  }

  names() {
    return [...this.entries.keys()];
  }

  /** Reads many entries, merging close ones into shared requests. Returns name -> Uint8Array. */
  async readMany(names) {
    const wanted = names.map((n) => this.entries.get(n)).filter(Boolean).sort((a, b) => a.offset - b.offset);
    const out = new Map();
    // Each entry: local header (30 bytes + name + extra, extra up to ~1 KB is plenty) + data
    const span = (en) => [en.offset, en.offset + 30 + en.nameLen + 1024 + en.compSize];
    const groups = [];
    for (const en of wanted) {
      const [s, t] = span(en);
      const g = groups[groups.length - 1];
      if (g && s - g.end <= MERGE_GAP) {
        g.end = Math.max(g.end, t);
        g.items.push(en);
      } else {
        groups.push({ start: s, end: t, items: [en] });
      }
    }
    await Promise.all(groups.map(async (g) => {
      const end = Math.min(g.end, this.source.size);
      const buf = await this.source.read(g.start, end);
      for (const en of g.items) {
        const at = en.offset - g.start;
        const dataStart = at + 30 + u16(buf, at + 26) + u16(buf, at + 28);
        let raw = buf.subarray(dataStart, dataStart + en.compSize);
        if (raw.length < en.compSize) {
          // The local extra field was unusually large: fetch this one exactly
          const a = en.offset + dataStart - at;
          raw = await this.source.read(a, a + en.compSize);
        }
        out.set(en.name, await inflate(raw, en.method));
      }
    }));
    return out;
  }

  async readText(name) {
    const m = await this.readMany([name]);
    return m.has(name) ? utf8.decode(m.get(name)) : null;
  }

  /** Opens a zip stored inside this one. Uncompressed entries are read lazily in place. */
  async openNested(name) {
    const en = this.entries.get(name);
    if (!en) return null;
    if (en.method === 0) {
      const head = await this.source.read(en.offset, en.offset + 30);
      const dataStart = en.offset + 30 + u16(head, 26) + u16(head, 28);
      return Zip.open(new SliceSource(this.source, dataStart, en.compSize));
    }
    const bytes = (await this.readMany([name])).get(name);
    return Zip.open(new BlobSource(bytes));
  }
}

async function inflate(raw, method) {
  if (method === 0) return raw;
  if (method !== 8) throw new Error(`Unsupported zip compression (${method})`);
  const stream = new Blob([raw]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export const decodeText = (bytes) => utf8.decode(bytes);
