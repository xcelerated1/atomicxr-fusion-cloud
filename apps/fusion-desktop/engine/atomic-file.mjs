import { rename } from "node:fs/promises";

// Windows scanners can briefly deny atomic replacement after close. Keep the old file intact while retrying.
export async function renameWithRetry(from, to) {
  const deadline = Date.now() + 5000;
  for (;;) {
    try { await rename(from, to); return; }
    catch (error) {
      if (process.platform !== "win32" || !["EPERM", "EACCES", "EBUSY"].includes(error.code) || Date.now() >= deadline) throw error;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }
}
