// Submission state for FUSION's private, pinned NodeODM source engine. Vendor source stays unchanged.
const fs = require("node:fs"), path = require("node:path"), http = require("node:http");
const { randomUUID } = require("node:crypto");
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-7][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
module.exports = function submissionJournal({ engineRoot }) {
  const root = path.resolve("fusion-submissions"), epoch = randomUUID();
  const supported = fs.existsSync(path.join(engineRoot, "libs/taskNew.js"));
  const file = uuid => { if (!UUID.test(uuid)) throw Error("Invalid submission identity"); return path.join(root, `${uuid}.json`); };
  const read = uuid => {
    try {
      const record = JSON.parse(fs.readFileSync(file(uuid), "utf8"));
      if (record.uuid !== uuid || !UUID.test(record.epoch) || !/^[a-f0-9]{64}$/.test(record.fingerprint) || !/^atomicxr-[\w-]{1,120}$/.test(record.name) || !["initializing", "uploading", "committing", "task", "failed", "interrupted"].includes(record.phase)) throw Error("Invalid submission receipt; files retained");
      return record;
    } catch (error) { if (error.code === "ENOENT") return null; throw error; }
  };
  function save(record) {
    fs.mkdirSync(root, { recursive: true });
    const destination = file(record.uuid), temp = `${destination}.${randomUUID()}.tmp`, fd = fs.openSync(temp, "wx");
    try { fs.writeFileSync(fd, JSON.stringify(record)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    move(temp, destination);
    if (process.platform !== "win32") { const directory = fs.openSync(root, "r"); try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); } }
  }
  function move(source, destination) {
    const deadline = Date.now() + 5000;
    for (;;) {
      try { fs.renameSync(source, destination); return; }
      catch (error) { if (process.platform !== "win32" || !["EPERM", "EACCES", "EBUSY"].includes(error.code) || Date.now() >= deadline) throw error; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25); }
    }
  }
  function records() { return fs.existsSync(root) ? fs.readdirSync(root).filter(name => UUID.test(name.slice(0, -5)) && name.endsWith(".json")).map(name => read(name.slice(0, -5))) : []; }
  function releaseRecovered(proof) {
    const recoveryRoot = path.join(root, "recovered");
    if (!fs.existsSync(recoveryRoot)) return;
    for (const record of records().filter(record => record.phase === "interrupted" && !record.releasedAt && record.name === proof.name && record.fingerprint === proof.fingerprint)) {
      for (const folder of fs.readdirSync(recoveryRoot).filter(name => name.startsWith(record.uuid + "-") && UUID.test(name.slice(record.uuid.length + 1)))) {
        const target = path.resolve(recoveryRoot, folder), entry = fs.lstatSync(target);
        // Recovered engine/upload copies only; never FUSION project Originals or unknown native tasks.
        if (!target.startsWith(path.resolve(recoveryRoot) + path.sep) || entry.isSymbolicLink() || !entry.isDirectory()) throw Error("Invalid recovered submission cleanup path; copies retained");
        fs.rmSync(target, { recursive: true, maxRetries: 5, retryDelay: 100 });
      }
      save({ ...record, releasedAt: new Date().toISOString(), releasedBy: proof.uuid });
    }
  }
  if (supported) for (const proof of records().filter(record => record.releaseRecovery === true && record.phase === "task")) {
    try { releaseRecovered(proof); } catch { console.error("Recovered mapping copies retained; cleanup will retry after completed task removal"); }
  }
  return {
    attachManager(manager) {
      const remove = manager.remove;
      manager.remove = function(uuid, callback) {
        const record = UUID.test(uuid) ? read(uuid) : null, task = this.find(uuid);
        if (record && task?.status?.code === 40 && task.name === record.name) {
          // The colocated worker calls native removal only after sealing its CRC-verified result archive.
          const proof = { ...record, releaseRecovery: true }; save(proof);
          try { releaseRecovered(proof); } catch { console.error("Recovered mapping copies retained; cleanup will retry at engine startup"); }
        }
        return remove.call(this, uuid, callback);
      };
    },
    recoverUnindexed(uuid) {
      if (!supported || !UUID.test(uuid)) return false;
      const record = read(uuid);
      if (!record || record.phase !== "committing") return false;
      const recovery = path.join(root, "recovered", `${uuid}-${randomUUID()}`); fs.mkdirSync(recovery, { recursive: true });
      // Only this journal's interrupted submission copies move. Unknown/legacy task files remain a startup blocker.
      for (const [folder, name] of [["data", "data"], ["tmp", "upload"]]) {
        const source = path.resolve(folder, uuid), destination = path.join(recovery, name);
        if (!source.startsWith(path.resolve(folder) + path.sep) || !destination.startsWith(root + path.sep)) throw Error("Submission recovery escaped the owned directory");
        if (fs.existsSync(source)) move(source, destination);
      }
      save({ ...record, phase: "interrupted", recoveredAt: new Date().toISOString() });
      return true;
    },
    install(managerModule) {
      if (!supported) return;
      const taskNew = require(path.join(engineRoot, "libs/taskNew"));
      const tagged = req => /^[a-f0-9]{64}$/.test(String(req.headers["x-fusion-submission"] ?? ""));
      const respond = (req, res, record) => {
        const original = res.json;
        res.json = function(result) {
          save({ ...record, phase: result?.error ? "failed" : result?.uuid ? record.phase === "initializing" ? "uploading" : "task" : record.phase, epoch });
          return original.call(this, result);
        };
      };
      const initialize = taskNew.handleInit;
      taskNew.handleInit = function(req, res) {
        if (!tagged(req)) return initialize.apply(this, arguments);
        if (!UUID.test(req.id) || !/^atomicxr-[\w-]{1,120}$/.test(req.body?.name ?? "")) return res.json({ error: "Invalid FUSION submission identity" });
        if (read(req.id)) return res.json({ error: "FUSION submission identity already exists; reconcile before continuing" });
        const record = { uuid: req.id, name: req.body.name, fingerprint: req.headers["x-fusion-submission"], phase: "initializing", epoch };
        save(record); respond(req, res, record); return initialize.apply(this, arguments);
      };
      const commit = taskNew.handleCommit;
      taskNew.handleCommit = function(req, res) {
        if (!tagged(req)) return commit.apply(this, arguments);
        const record = read(req.id);
        if (!record || record.fingerprint !== req.headers["x-fusion-submission"] || record.phase !== "uploading") return res.json({ error: "FUSION submission cannot be committed in its current state" });
        const pending = { ...record, phase: "committing", epoch }; save(pending); respond(req, res, pending); return commit.apply(this, arguments);
      };
      const emit = http.Server.prototype.emit;
      http.Server.prototype.emit = function(event, req, res, ...args) {
        const match = event === "request" && req.method === "GET" && req.url?.match(/^\/fusion\/submission\/([a-f0-9-]{36})(?:\?.*)?$/i);
        if (!match) return emit.call(this, event, req, res, ...args);
        // This status extension is available only to the colocated worker, even if native NodeODM exposes other routes.
        if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress)) { res.writeHead(403); res.end(); return true; }
        try {
          const uuid = match[1], record = read(uuid), task = managerModule.singleton()?.find(uuid);
          const phase = task ? "task" : !record ? "missing" : record.phase === "task" || record.epoch !== epoch && ["initializing", "committing"].includes(record.phase) || record.phase === "uploading" && !fs.existsSync(path.resolve("tmp", uuid, "body.json")) ? "interrupted" : record.phase;
          res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ protocol: 1, epoch, uuid, phase, name: record?.name ?? task?.name, fingerprint: record?.fingerprint ?? null }));
        } catch { res.writeHead(500); res.end(JSON.stringify({ error: "Submission state cannot be verified; files retained" })); }
        return true;
      };
    },
  };
};
