/**
 * Photo/video metadata exactly like the website's browser uploader reads it (exifr), and the same SHA-256
 * (whole file up to 256 MB, else "size:" + first and last 16 MB) so duplicates match across all upload paths.
 */
import { createHash } from "node:crypto";
import { closeSync, createReadStream, openSync, readSync } from "node:fs";
import exifr from "exifr";
import { dngMeta } from "./dng-meta.mjs";

export const IMG = /\.(jpe?g|dng|tiff?)$/i;
export const JPG = /\.jpe?g$/i;
export const VID = /\.(mp4|mov|m4v)$/i;
export const MEDIA = /\.(jpe?g|dng|tiff?|mp4|mov|m4v|srt|pdf|kmz|kml|tif|las|laz|obj|glb|zip)$/i;

export function fullSha256(file) {
  const h = createHash("sha256");
  return new Promise((resolve, reject) => createReadStream(file).on("data", chunk => h.update(chunk)).on("end", () => resolve(h.digest("hex"))).on("error", reject));
}

export function sha256(file, size) {
  const h = createHash("sha256");
  if (size <= 256 * 1024 ** 2) return fullSha256(file);
  const fd = openSync(file, "r");
  const chunk = 16 * 1024 ** 2;
  const a = Buffer.alloc(chunk);
  const b = Buffer.alloc(chunk);
  readSync(fd, a, 0, chunk, 0);
  readSync(fd, b, 0, chunk, size - chunk);
  closeSync(fd);
  h.update(`${size}:`).update(a).update(b);
  return Promise.resolve(h.digest("hex"));
}

const n = (v) => (v == null || v === "" ? null : Number.isFinite(Number(v)) ? Number(v) : null);

export async function photoMeta(file, importedFrom = "pc") {
  const raw = /\.dng$/i.test(file), x = await exifr.parse(file, { tiff: true, exif: true, gps: true, xmp: true, mergeOutput: true }).catch(() => null);
  let dng = null;
  if (raw) dng = await dngMeta(file).catch(() => null);
  if (!x && !raw) return {};
  const metadata = x ?? {};
  return photoFields(metadata, dng, raw, importedFrom);
}

function photoFields(x, dng, raw, importedFrom) {
  let takenAt = null;
  if (x.GPSDateStamp && x.GPSTimeStamp) {
    const [hh, mm, ss] = Array.isArray(x.GPSTimeStamp) ? x.GPSTimeStamp : String(x.GPSTimeStamp).split(":").map(Number);
    const d = new Date(`${String(x.GPSDateStamp).replace(/:/g, "-")}T00:00:00Z`);
    if (!Number.isNaN(d.getTime())) takenAt = new Date(d.getTime() + ((hh ?? 0) * 3600 + (mm ?? 0) * 60 + (ss ?? 0)) * 1000).toISOString();
  }
  if (!takenAt && x.DateTimeOriginal instanceof Date) {
    const date = new Date(x.DateTimeOriginal), offset = x.OffsetTimeOriginal ?? x[36881], sub = String(x.SubSecTimeOriginal ?? x[37521] ?? "");
    if (/^\d{1,9}$/.test(sub)) date.setMilliseconds(Number(sub.padEnd(3, "0").slice(0, 3)));
    if (/^[+-]\d\d:\d\d$/.test(offset ?? "")) {
      const pad = value => String(value).padStart(2, "0");
      const clock = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${String(date.getMilliseconds()).padStart(3, "0")}${offset}`;
      const absolute = new Date(clock); if (!Number.isNaN(absolute.getTime())) takenAt = absolute.toISOString();
    }
    takenAt ??= date.toISOString();
  }
  return {
    takenAt: dng?.takenAt ?? takenAt,
    lat: n(dng?.lat ?? x.latitude),
    lng: n(dng?.lng ?? x.longitude),
    altitudeAbs: n(x.AbsoluteAltitude ?? dng?.altitudeAbs ?? x.GPSAltitude),
    altitudeRel: n(x.RelativeAltitude),
    gimbalPitch: n(x.GimbalPitchDegree),
    gimbalYaw: n(x.GimbalYawDegree),
    cameraModel: dng?.cameraModel ?? x.Model ?? null,
    width: n(raw ? dng?.width : x.ExifImageWidth ?? x.ImageWidth),
    height: n(raw ? dng?.height : x.ExifImageHeight ?? x.ImageHeight),
    extra: { make: dng?.make ?? x.Make ?? null, flightYaw: n(x.FlightYawDegree), flightPitch: n(x.FlightPitchDegree), flightRoll: n(x.FlightRollDegree), gimbalRoll: n(x.GimbalRollDegree), focal: n(dng?.focal ?? x.FocalLength), focal35: n(dng?.focal35 ?? x.FocalLengthIn35mmFormat), iso: n(dng?.iso ?? x.ISO), shutter: n(dng?.shutter ?? x.ExposureTime), fnumber: n(dng?.fnumber ?? x.FNumber), rtk: x.RtkFlag ?? null, orientation: n(dng?.orientation ?? x.Orientation), importedFrom,
      ...(raw ? { rawMetadataVersion: 2, rawDimensionsVerified: Boolean(dng?.width && dng?.height) } : {}) },
  };
}

export const thumbnailOf = (file) => exifr.thumbnail(file).catch(() => null);

export function djiNameDate(name) {
  const m = name.match(/DJI_(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/i);
  return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).toISOString() : null;
}

export const uploadType = (f) => (/\.jpe?g$/i.test(f) ? "image/jpeg" : /\.dng$/i.test(f) ? "image/x-adobe-dng" : /\.mp4$/i.test(f) ? "video/mp4" : /\.mov$/i.test(f) ? "video/quicktime" : /\.srt$/i.test(f) ? "text/plain" : /\.pdf$/i.test(f) ? "application/pdf" : /\.tiff?$/i.test(f) ? "image/tiff" : "application/octet-stream");
