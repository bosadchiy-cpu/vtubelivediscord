// Live2D archives keep only what the model uses. Clients before 1.3.0 zipped the whole folder of the
// model3.json with every subfolder (json and pictures), so a model kept in Downloads or on the Desktop
// could carry the user's own photos. This trims such archives in place: the first .model3.json (the one
// the renderer opens, client/src/render/live2d.js) and the files its FileReferences name, nothing else.
// Entries are copied byte for byte (no recompression); no dependencies.
import fs from 'node:fs';
import zlib from 'node:zlib';

const EOCD = 0x06054b50, CEN = 0x02014b50, LOC = 0x04034b50, DESC = 0x08074b50;
const MAX_JSON = 4 * 1024 * 1024; // real model3.json files are a few KB; a crafted one must not fill the memory

/** Central directory entries of a zip, or null when it is not a plain (non-zip64) archive. */
function entries(buf) {
  let e = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === EOCD) { e = i; break; }
  if (e < 0) return null;
  const count = buf.readUInt16LE(e + 10), start = buf.readUInt32LE(e + 16);
  if (count === 0xffff || start === 0xffffffff) return null;
  const out = [];
  for (let i = 0, p = start; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== CEN) return null;
    const n = buf.readUInt16LE(p + 28), x = buf.readUInt16LE(p + 30), c = buf.readUInt16LE(p + 32);
    const size = buf.readUInt32LE(p + 20), local = buf.readUInt32LE(p + 42);
    if (size === 0xffffffff || local === 0xffffffff) return null;
    out.push({ cen: buf.subarray(p, p + 46 + n + x + c), name: buf.toString('utf8', p + 46, p + 46 + n), flags: buf.readUInt16LE(p + 8), method: buf.readUInt16LE(p + 10), size, local });
    p += 46 + n + x + c;
  }
  return out;
}

/** The whole local record of an entry: header, data and the optional data descriptor. */
function record(buf, en) {
  const p = en.local;
  if (buf.readUInt32LE(p) !== LOC) throw new Error('bad local header');
  let end = p + 30 + buf.readUInt16LE(p + 26) + buf.readUInt16LE(p + 28) + en.size;
  if (en.flags & 8) end += buf.readUInt32LE(end) === DESC ? 16 : 12;
  return buf.subarray(p, end);
}

function content(buf, en) {
  if (en.size > MAX_JSON) throw new Error('model3.json too big');
  const r = record(buf, en), data = r.subarray(30 + r.readUInt16LE(26) + r.readUInt16LE(28), 30 + r.readUInt16LE(26) + r.readUInt16LE(28) + en.size);
  return en.method === 8 ? zlib.inflateRawSync(data, { maxOutputLength: MAX_JSON }) : data;
}

/** Every string under FileReferences, as the renderer swaps them (any key, any depth). */
function refs(v, out = new Set()) {
  if (typeof v === 'string') out.add(v);
  else if (Array.isArray(v)) v.forEach((x) => refs(x, out));
  else if (v && typeof v === 'object') Object.values(v).forEach((x) => refs(x, out));
  return out;
}

/** Trimmed archive bytes, or null when nothing needs to go (or the archive is not one we can read). */
export { entries };
export function trimLive2d(buf) {
  const list = entries(buf);
  if (!list) return null;
  const json = list.find((en) => en.name.toLowerCase().endsWith('.model3.json'));
  if (!json) return null;
  const dir = json.name.slice(0, json.name.lastIndexOf('/') + 1);
  const keep = new Set([json.name, ...[...refs(JSON.parse(content(buf, json).toString('utf8')).FileReferences)].map((r) => dir + r)]);
  const kept = list.filter((en) => keep.has(en.name));
  if (kept.length === list.length) return null;
  const parts = [], cen = [];
  let offset = 0;
  for (const en of kept) {
    const r = record(buf, en), c = Buffer.from(en.cen);
    c.writeUInt32LE(offset, 42);
    parts.push(r); cen.push(c);
    offset += r.length;
    if (offset > buf.length) throw new Error('overlapping entries'); // many entries on the same bytes: 5 MB would become 300
  }
  const cd = Buffer.concat(cen), end = Buffer.alloc(22);
  end.writeUInt32LE(EOCD, 0);
  end.writeUInt16LE(kept.length, 8); end.writeUInt16LE(kept.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cd, end]);
}

/** Trims every stored Live2D archive in place (same file name, so models, friends and streams keep
 *  working) and records the new size. Returns { trimmed, failed }. */
export function trimStoredLive2d(db, modelsDir) {
  let trimmed = 0, failed = 0;
  for (const { hash } of db.prepare("SELECT DISTINCT hash FROM models WHERE kind = 'live2d'").all()) {
    const file = `${modelsDir}/${hash}`;
    try {
      const out = trimLive2d(fs.readFileSync(file));
      if (!out) continue;
      fs.writeFileSync(file + '.trim', out);
      fs.renameSync(file + '.trim', file);
      db.prepare('UPDATE models SET size = ? WHERE hash = ?').run(out.length, hash);
      trimmed++;
    } catch (e) {
      failed++;
      fs.rmSync(file + '.trim', { force: true });
      console.error('live2d trim', hash, e.message);
    }
  }
  return { trimmed, failed };
}
