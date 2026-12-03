// FUSION launcher for the unmodified official NodeODM 3.6.2 source tree.
// Persist task mutations before returning to its scheduler/API, rather than waiting for an hourly dump.
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const engineRoot = process.env.FUSION_NODEODM_ROOT || "/var/www";
if (require(path.join(engineRoot, "package.json")).version !== "3.6.2") throw new Error("Durable NodeODM launcher requires validated engine version 3.6.2");
const data = path.resolve("data"), dump = path.join(data, "tasks.json");
fs.mkdirSync(data, { recursive: true });
const submissions = require("./nodeodm-submission.cjs")({ engineRoot });
// Refuse a corrupt/missing index with existing task directories: upstream startup otherwise removes them as orphans.
const indexed = fs.existsSync(dump) ? JSON.parse(fs.readFileSync(dump, "utf8")) : [];
if (!Array.isArray(indexed) || indexed.some(task => typeof task.uuid !== "string" || !/^[a-f\d-]{36}$/i.test(task.uuid) || ![10, 20, 30, 40, 50].includes(task.status?.code) || !Array.isArray(task.options))) throw new Error("Invalid saved NodeODM task index; existing files retained");
const ids = new Set(indexed.map(task => task.uuid));
if (ids.size !== indexed.length) throw new Error("Duplicate saved NodeODM task identity; existing files retained");
for (const entry of fs.readdirSync(data, { withFileTypes: true })) if (entry.isDirectory() && /^[a-f\d-]{36}$/i.test(entry.name) && !ids.has(entry.name) && !submissions.recoverUnindexed(entry.name)) throw new Error("Unindexed NodeODM task files found; refusing destructive orphan cleanup");
const managerModule = require(path.join(engineRoot, "libs/TaskManager"));
submissions.install(managerModule);
const initialize = managerModule.initialize;
managerModule.initialize = function(done) {
  initialize(error => {
    if (error) return done(error);
    const manager = managerModule.singleton();
    submissions.attachManager(manager);
    manager.dumpTaskList = function(callback) {
      let temp;
      try {
        const serialized = JSON.stringify(Object.values(this.tasks).map(task => task.serialize()));
        temp = path.join(data, `tasks-${randomUUID()}.tmp`);
        const fd = fs.openSync(temp, "wx");
        try { fs.writeFileSync(fd, serialized); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
        const deadline = Date.now() + 5000;
        for (;;) {
          try { fs.renameSync(temp, dump); break; }
          catch (error) {
            if (process.platform !== "win32" || !["EPERM", "EACCES", "EBUSY"].includes(error.code) || Date.now() >= deadline) throw error;
            // The scheduler/API must not advance before persistence; this bounded wait preserves that ordering.
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
          }
        }
        if (process.platform !== "win32") {
          const directory = fs.openSync(data, "r");
          try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
        }
        callback?.();
      } catch (failure) { if (callback) callback(failure); else throw failure; }
    };
    const next = manager.processNextTask;
    manager.processNextTask = function() { this.dumpTaskList(); return next.apply(this, arguments); };
    manager.dumpTaskList(done);
  });
};
require(path.join(engineRoot, "index.js"));
