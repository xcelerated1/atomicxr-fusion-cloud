// Selected DNG metadata only, with bounded seeks; never reads/changes raster pixels.
// DNG 1.7.1: primary RAW IFD (NewSubFileType=0), SubIFD trees, CFA/LinearRaw; TIFF/BigTIFF byte orders.
// https://helpx.adobe.com/camera-raw/desktop/dng-and-file-formats/digital-negative.html
import { open } from "node:fs/promises";

// Dimension tags describe RAW coordinates before DefaultScale or geometric opcodes.
function usableDimensions(tags, rawWidth, rawHeight) {
  const tuple = (value, count) => Array.isArray(value) && value.length === count && value.every(Number.isFinite);
  let left = 0, top = 0, right = rawWidth, bottom = rawHeight, source = "raw-raster";
  const active = tags.get(50829);
  if (tuple(active, 4) && active.every(Number.isInteger) && active[0] < active[2] && active[1] < active[3]) {
    const [t, l, b, r] = active, clipped = [Math.max(0, t), Math.max(0, l), Math.min(rawHeight, b), Math.min(rawWidth, r)];
    if (clipped[0] < clipped[2] && clipped[1] < clipped[3]) {
      [top, left, bottom, right] = clipped; source = "active-area";
    }
  }
  const activeWidth = right - left, activeHeight = bottom - top;
  const cropSize = tags.get(50720), cropOrigin = tags.has(50719) ? tags.get(50719) : [0, 0];
  // Crop origin is RELATIVE to ActiveArea, not the TIFF storage origin. Missing
  // crop size defaults to the stored image size; intersection keeps it in ActiveArea.
  if ((tags.has(50720) || tags.has(50719)) && tuple(cropOrigin, 2) && cropOrigin.every(n => n >= 0) &&
      (!tags.has(50720) || tuple(cropSize, 2) && cropSize.every(n => n > 0))) {
    const size = cropSize ?? [rawWidth, rawHeight];
    const width = Math.min(activeWidth, cropOrigin[0] + size[0]) - cropOrigin[0];
    const height = Math.min(activeHeight, cropOrigin[1] + size[1]) - cropOrigin[1];
    if (Math.round(width) > 0 && Math.round(height) > 0) return { width: Math.round(width), height: Math.round(height), rawWidth, rawHeight, dimensionSource: "default-crop" };
  }
  return { width: activeWidth, height: activeHeight, rawWidth, rawHeight, dimensionSource: source };
}

export async function dngMeta(filename) {
  const file = await open(filename, "r");
  try {
    const size = (await file.stat()).size; let budget = 4 * 1024 ** 2;
    const read = async (offset, length) => {
      if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || length > 262144 || offset + length > size || (budget -= length) < 0) throw Error("Invalid or excessive RAW metadata range");
      const bytes = Buffer.alloc(length), result = await file.read(bytes, 0, length, offset);
      if (result.bytesRead !== length) throw Error("Truncated RAW metadata"); return bytes;
    };
    const header = await read(0, Math.min(size, 16)), order = header.toString("ascii", 0, 2), little = order === "II";
    if (header.length < 8 || !["II", "MM"].includes(order)) throw Error("Not a TIFF DNG header");
    const u16 = (b, n) => little ? b.readUInt16LE(n) : b.readUInt16BE(n), u32 = (b, n) => little ? b.readUInt32LE(n) : b.readUInt32BE(n);
    const u64 = (b, n) => { const value = little ? b.readBigUInt64LE(n) : b.readBigUInt64BE(n); if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw Error("RAW metadata offset exceeds the safe range"); return Number(value); };
    const big = u16(header, 2) === 43;
    if ((!big && u16(header, 2) !== 42) || big && (header.length < 16 || u16(header, 4) !== 8 || u16(header, 6) !== 0)) throw Error("Unsupported TIFF DNG header");
    const unit = big ? 8 : 4, countSize = big ? 8 : 2, entrySize = big ? 20 : 12, integer = big ? u64 : u32;
    const queue = [{ offset: integer(header, big ? 8 : 4), role: "image" }], seen = new Set(), info = new Map(), gps = new Map(), images = [];
    const wanted = new Set([254, 256, 257, 262, 271, 272, 274, 306, 330, 33434, 33437, 34665, 34853, 34855, 36867, 36881, 37386, 37521, 41989, 50719, 50720, 50829]);
    while (queue.length) {
      const { offset, role } = queue.pop(); if (!offset || seen.has(offset)) continue; seen.add(offset);
      if (seen.size > 64) throw Error("Too many RAW metadata directories");
      const countBytes = await read(offset, countSize), count = big ? u64(countBytes, 0) : u16(countBytes, 0);
      if (count > 8192) throw Error("Invalid RAW metadata directory size");
      const entries = await read(offset + countSize, count * entrySize + unit), tags = new Map();
      const next = integer(entries, count * entrySize); if (next) queue.push({ offset: next, role });
      for (let i = 0; i < count; i++) {
        const entry = entries.subarray(i * entrySize, (i + 1) * entrySize), tag = u16(entry, 0), type = u16(entry, 2);
        if (role === "gps" ? ![1, 2, 3, 4, 5, 6, 7, 29].includes(tag) : !wanted.has(tag)) continue;
        const amount = big ? u64(entry, 4) : u32(entry, 4);
        if ([50719, 50720, 50829].includes(tag) && (!([3, 4].includes(type) || type === 5 && tag !== 50829) || amount !== (tag === 50829 ? 4 : 2))) { tags.set(tag, null); continue; }
        const width = ({ 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8, 13: 4, 16: 8, 18: 8 })[type];
        if (!width || !amount) continue;
        if (amount > (type === 2 ? 1024 : tag === 330 ? 64 : 8)) throw Error("Excessive RAW metadata value count");
        const length = amount * width, slot = big ? 12 : 8, bytes = length <= unit ? entry.subarray(slot, slot + length) : await read(integer(entry, slot), length);
        let value;
        if (type === 2) value = bytes.toString("ascii").replace(/\0.*$/s, "").trim();
        else {
          const values = [];
          for (let n = 0; n < amount; n++) {
            const at = n * width, signed = type === 9 || type === 10, i32 = (b, p) => signed ? little ? b.readInt32LE(p) : b.readInt32BE(p) : u32(b, p);
            values.push(width === 1 ? bytes[at] : type === 3 ? u16(bytes, at) : [4, 9, 13].includes(type) ? i32(bytes, at) : [16, 18].includes(type) ? u64(bytes, at) : i32(bytes, at + 4) ? i32(bytes, at) / i32(bytes, at + 4) : null);
          }
          value = amount === 1 ? values[0] : values;
        }
        tags.set(tag, value);
        if (role === "gps") gps.set(tag, value);
        else {
          if (!info.has(tag)) info.set(tag, value);
          if ([330, 34665, 34853].includes(tag)) for (const pointer of Array.isArray(value) ? value : [value]) queue.push({ offset: pointer, role: tag === 34853 ? "gps" : tag === 34665 ? "exif" : "image" });
        }
      }
      const width = tags.get(256), height = tags.get(257);
      if (role === "image" && [32803, 34892].includes(tags.get(262)) && (tags.get(254) ?? 0) === 0 && Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0 && width <= 100000 && height <= 100000 && width * height <= 2e9) images.push(usableDimensions(tags, width, height));
    }
    const dimensions = images.sort((a, b) => b.rawWidth * b.rawHeight - a.rawWidth * a.rawHeight)[0];
    const coordinate = (tag, ref, valid, max) => {
      const parts = gps.get(tag), direction = gps.get(ref);
      if (!Array.isArray(parts) || parts.length !== 3 || !parts.every(Number.isFinite) || !valid.includes(direction)) return null;
      const value = parts[0] + parts[1] / 60 + parts[2] / 3600; return value >= 0 && value <= max ? value * (["S", "W"].includes(direction) ? -1 : 1) : null;
    };
    let takenAt = null;
    const day = gps.get(29), time = gps.get(7);
    if (typeof day === "string" && /^\d{4}:\d\d:\d\d$/.test(day) && Array.isArray(time) && time.length === 3 && time.every(Number.isFinite) && time[0] < 24 && time[1] < 60 && time[2] < 61) {
      const date = new Date(day.replaceAll(":", "-") + "T00:00:00Z"); if (!Number.isNaN(date.getTime())) takenAt = new Date(date.getTime() + (time[0] * 3600 + time[1] * 60 + time[2]) * 1000).toISOString();
    }
    if (!takenAt && typeof info.get(36867) === "string") {
      const value = info.get(36867), zone = /^[+-]\d\d:\d\d$/.test(info.get(36881) ?? "") ? info.get(36881) : "";
      const sub = /^\d{1,9}$/.test(info.get(37521) ?? "") ? "." + info.get(37521).padEnd(3, "0").slice(0, 3) : "";
      if (/^\d{4}:\d\d:\d\d \d\d:\d\d:\d\d$/.test(value)) { const date = new Date(value.slice(0, 10).replaceAll(":", "-") + "T" + value.slice(11) + sub + zone); if (!Number.isNaN(date.getTime())) takenAt = date.toISOString(); }
    }
    return { ...dimensions, takenAt, lat: coordinate(2, 1, ["N", "S"], 90), lng: coordinate(4, 3, ["E", "W"], 180),
      altitudeAbs: Number.isFinite(gps.get(6)) ? gps.get(6) * (gps.get(5) === 1 ? -1 : 1) : null,
      make: info.get(271), cameraModel: info.get(272), orientation: info.get(274), iso: info.get(34855), shutter: info.get(33434), fnumber: info.get(33437), focal: info.get(37386), focal35: info.get(41989) };
  } finally { await file.close(); }
}
