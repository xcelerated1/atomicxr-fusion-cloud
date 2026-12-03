// A known task can survive a short NodeODM restart. Retrying reads must not create another task.
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const stopped = () => Object.assign(new Error("Mapping-engine request stopped"), { name: "AbortError", retryable: false, nodeodm: true, transient: false });

export async function nodeodmRequest(base, pathname, init = {}, { timeoutMs = 30_000, retryForMs = 120_000, retryDelayMs = 2_000, onWait, shouldStop = () => false } = {}) {
  const read = (init.method ?? "GET").toUpperCase() === "GET", deadline = Date.now() + retryForMs;
  for (;;) {
    if (shouldStop() || init.signal?.aborted) throw stopped();
    const controller = new AbortController();
    const abort = () => controller.abort();
    init.signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(abort, read && retryForMs > 0 ? Math.min(timeoutMs, Math.max(1, deadline - Date.now())) : timeoutMs);
    let failure;
    try {
      const response = await fetch(`${base.replace(/\/+$/, "")}${pathname}`, { ...init, signal: controller.signal });
      const text = await response.text();
      let json;
      try { json = JSON.parse(text); } catch {}
      if (!response.ok || !json || typeof json !== "object" || json.error) {
        const error = new Error(`NodeODM ${pathname}: ${json?.error ?? (response.ok ? "invalid JSON response" : response.status)}`);
        error.transient = response.status === 408 || response.status === 429 || response.status >= 500 || (response.ok && (!json || typeof json !== "object"));
        error.status = response.status;
        const taskId = pathname.match(/^\/task\/([^/?]+)\/info$/)?.[1];
        error.notFound = response.status === 404 || (typeof json?.error === "string" && (/task.*not found|cannot find task/i.test(json.error) || (taskId && json.error === `${decodeURIComponent(taskId)} not found`)));
        error.nodeodm = true; error.readOnly = read; error.retryable = error.transient;
        throw error;
      }
      return json;
    } catch (error) {
      failure = error.nodeodm ? error : Object.assign(new Error(`NodeODM ${pathname}: ${error.message}`, { cause: error }), { nodeodm: true, transient: true, retryable: true, readOnly: read });
    }
    finally { clearTimeout(timer); init.signal?.removeEventListener("abort", abort); }
    if (shouldStop() || init.signal?.aborted) throw stopped();
    // POST init/upload/commit may have succeeded despite a lost reply. Never replay them automatically.
    if (!read || failure.transient === false || Date.now() >= deadline) throw failure;
    if (onWait && await onWait(failure) === false) throw stopped();
    if (shouldStop()) throw stopped();
    await sleep(Math.min(retryDelayMs, Math.max(0, deadline - Date.now())));
  }
}
