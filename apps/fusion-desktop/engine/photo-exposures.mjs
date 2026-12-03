import path from "node:path";

export const isDng = name => /\.dng$/i.test(name);
const isJpeg = name => /\.jpe?g$/i.test(name);
export function photoMegapixels(file) {
  // Unknown RAW dimensions are never the small embedded preview. Use a conservative current-kit planning estimate.
  if (isDng(file.name ?? file.rel) && file.meta?.extra?.rawDimensionsVerified !== true) return 48;
  const pixels = (file.meta?.width ?? 0) * (file.meta?.height ?? 0);
  return Number.isFinite(pixels) && pixels > 0 ? pixels / 1e6 : null;
}

// Pair camera RAW/JPEG within the same original directory and capture identity. Byte aliases remain one exposure.
export function photoExposures(files) {
  const byKey = new Map(), byHash = new Map(), groups = [];
  for (const file of files.filter(file => file.kind === "photo")) {
    const name = file.name ?? path.posix.basename(file.rel.replaceAll("\\", "/"));
    const directory = file.exposureDir && file.meta?.takenAt ? file.exposureDir : path.posix.dirname(file.rel.replaceAll("\\", "/"));
    const stem = name.replace(/\.(dng|jpe?g)$/i, "").toLowerCase();
    const key = isDng(name) || isJpeg(name) ? JSON.stringify([directory.toLowerCase(), stem, file.meta?.takenAt ?? null, file.meta?.cameraModel ?? null]) : file.rel;
    let group = byKey.get(key) ?? (file.sha256 ? byHash.get(file.sha256) : null);
    if (!group) { group = { photo: file, raws: [], files: [] }; groups.push(group); }
    byKey.set(key, group);
    if (file.sha256) byHash.set(file.sha256, group);
    group.files.push(file);
    if (isDng(name)) group.raws.push(file);
    if (isJpeg(name) && isDng(group.photo.name ?? group.photo.rel)) group.photo = file;
  }
  return groups;
}
