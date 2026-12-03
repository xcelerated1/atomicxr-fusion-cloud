/** Media uploads to atomicxr.com's planned targets: signed PUT (photos/docs) or Bunny Stream TUS (videos). */
import { closeSync, createReadStream, openSync, readSync } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { uploadType } from "./meta.mjs";
import { sleep } from "./util.mjs";

export async function put(url, body, size, type) {
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(url, { method: "PUT", body: typeof body === "string" ? Readable.toWeb(createReadStream(body)) : body, duplex: "half", headers: { "content-length": String(size), "content-type": type } });
      if (!r.ok) throw new Error(`upload ${r.status} ${(await r.text()).slice(0, 120)}`);
      return;
    } catch (e) {
      if (i >= 4) throw e;
      await sleep(2000 * 2 ** i);
    }
  }
}

/** Bunny Stream TUS upload in 50 MB chunks (the plan carries a short-lived signature from atomicxr.com). */
export async function tus(plan, file, size, onPct = () => {}) {
  const head = { "Tus-Resumable": "1.0.0", AuthorizationSignature: plan.signature, AuthorizationExpire: String(plan.expire), VideoId: plan.videoId, LibraryId: String(plan.libraryId) };
  const meta = `filetype ${Buffer.from(uploadType(file)).toString("base64")},title ${Buffer.from(path.basename(file)).toString("base64")}`;
  const c = await fetch("https://video.bunnycdn.com/tusupload", { method: "POST", headers: { ...head, "Upload-Length": String(size), "Upload-Metadata": meta } });
  if (c.status !== 201) throw new Error(`Bunny Stream create ${c.status}`);
  const loc = new URL(c.headers.get("location"), "https://video.bunnycdn.com").toString();
  const fd = openSync(file, "r");
  const CH = 50 * 1024 ** 2;
  try {
    for (let off = 0; off < size; ) {
      const len = Math.min(CH, size - off);
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, off);
      const r = await fetch(loc, { method: "PATCH", headers: { ...head, "Upload-Offset": String(off), "Content-Type": "application/offset+octet-stream" }, body: buf });
      if (r.status !== 204) throw new Error(`Bunny Stream upload ${r.status}`);
      off = Number(r.headers.get("upload-offset") ?? off + len);
      onPct(Math.round((off / size) * 100));
    }
  } finally {
    closeSync(fd);
  }
}
