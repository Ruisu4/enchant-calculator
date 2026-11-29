// Makes the site icon from a Minecraft player's skin: the face with the hat layer on top,
// scaled up with hard pixel edges. Run with: node scripts/make-face.mjs [username]
import { inflateSync, deflateSync } from "node:zlib";
import { mkdir, writeFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const USER = process.argv[2] ?? "Ruisu4";
const SIZES = [32, 64, 128];

async function getJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return res.json();
}

// Minimal PNG decoder: 8-bit greyscale/RGB/palette/RGBA, not interlaced. Returns RGBA pixels.
function decodePng(buf) {
  let p = 8;
  let width, height, colorType, depth, interlace;
  const idat = [];
  let palette = null;
  let trns = null;
  while (p < buf.length) {
    const len = buf.readUInt32BE(p);
    const type = buf.toString("ascii", p + 4, p + 8);
    const data = buf.subarray(p + 8, p + 8 + len);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      depth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === "PLTE") palette = data;
    else if (type === "tRNS") trns = data;
    else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
    p += 12 + len;
  }
  if (depth !== 8 || interlace) throw new Error("Unsupported PNG (needs 8-bit, non-interlaced)");
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const px = Buffer.alloc(width * height * channels);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? px[y * stride + x - channels] : 0;
      const b = y > 0 ? px[(y - 1) * stride + x] : 0;
      const c = x >= channels && y > 0 ? px[(y - 1) * stride + x - channels] : 0;
      let v = line[x];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      px[y * stride + x] = v & 255;
    }
  }
  const rgba = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const s = i * channels;
    let r, g, b, al = 255;
    if (colorType === 6) [r, g, b, al] = px.subarray(s, s + 4);
    else if (colorType === 2) [r, g, b] = px.subarray(s, s + 3);
    else if (colorType === 3) {
      const idx = px[s];
      [r, g, b] = palette.subarray(idx * 3, idx * 3 + 3);
      al = trns && idx < trns.length ? trns[idx] : 255;
    } else if (colorType === 4) { r = g = b = px[s]; al = px[s + 1]; }
    else r = g = b = px[s];
    rgba.set([r, g, b, al], i * 4);
  }
  return { width, height, rgba };
}

function crc32(buf) {
  let c = ~0;
  for (const byte of buf) {
    c ^= byte;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

function encodePng(width, height, rgba) {
  const chunk = (type, data) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, "ascii");
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  const rows = Buffer.alloc(height * (width * 4 + 1));
  for (let y = 0; y < height; y++) rgba.copy(rows, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(rows, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const profile = await getJson(`https://api.mojang.com/users/profiles/minecraft/${encodeURIComponent(USER)}`);
const session = await getJson(`https://sessionserver.mojang.com/session/minecraft/profile/${profile.id}`);
const textures = JSON.parse(Buffer.from(session.properties[0].value, "base64").toString());
const skinUrl = textures.textures.SKIN.url.replace(/^http:/, "https:");
const skin = decodePng(Buffer.from(await (await fetch(skinUrl)).arrayBuffer()));

// Face is at (8,8) and the hat layer at (40,8), both 8x8
const face = Buffer.alloc(8 * 8 * 4);
for (let y = 0; y < 8; y++) {
  for (let x = 0; x < 8; x++) {
    const at = (sx, sy) => ((sy * skin.width) + sx) * 4;
    const base = skin.rgba.subarray(at(8 + x, 8 + y), at(8 + x, 8 + y) + 4);
    const hat = skin.rgba.subarray(at(40 + x, 8 + y), at(40 + x, 8 + y) + 4);
    const a = hat[3] / 255;
    const o = (y * 8 + x) * 4;
    for (let k = 0; k < 3; k++) face[o + k] = Math.round(hat[k] * a + base[k] * (1 - a));
    face[o + 3] = 255;
  }
}

await mkdir(join(ROOT, "img"), { recursive: true });
for (const size of SIZES) {
  const scale = size / 8;
  const out = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const s = ((Math.floor(y / scale) * 8) + Math.floor(x / scale)) * 4;
      face.copy(out, (y * size + x) * 4, s, s + 4);
    }
  }
  await writeFile(join(ROOT, "img", `face-${size}.png`), encodePng(size, size, out));
}
console.log(`made img/face-{${SIZES.join(",")}}.png from ${profile.name}'s skin`);
