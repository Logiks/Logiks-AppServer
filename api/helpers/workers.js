/*
 * Worker Manager Controller
 * Features:
 * - Auto Respawn
 * - Max Concurrency
 * - Job Queue
 * - Graceful Shutdown
 * - Hybrid Execution (threads / processes)
 * 
 * Manages worker threads: load, unload, send messages, broadcast, restart, list.
 * Workers are located in app/workers directory.
 * 
 * Environment variable WORKER_MODE can be set to "threads" or "process" (default: "threads").
 *  threads → uses worker_threads
 *  process → uses child_process.fork()
 * */

const { Worker: ThreadWorker } = require("worker_threads");
const WORKERLOG = require("./workerLog");
const { fork: ProcessWorker } = require("child_process");

const WORKER_MODE = process.env.WORKER_MODE || "threads";  // "threads" | "process"
const MAX_CONCURRENCY_PER_WORKER = parseInt(process.env.MAX_CONCURRENCY || "5");
const AUTO_RESPAWN = process.env.AUTO_RESPAWN !== "false";

const WORKER_DIR = path.join(CONFIG.ROOT_PATH+'/api/workers');
const workers = new Map(); // name → worker instance
const workerMeta = new Map(); // name → status, file, pid, uptime
const jobQueues = new Map();     // name → job queue (FIFO)
const pendingRequests = new Map(); // jobId → { worker, resolve, reject, timer, onMessage } for request() calls
let requestSeq = 0;

module.exports = {

    initialize : function() {
        setupGracefulShutdown();

        log_boot("\x1b[36m%s\x1b[0m", `Worker Manager Initialized  [Mode: ${WORKER_MODE}], MaxConcurrency=${MAX_CONCURRENCY_PER_WORKER}, AutoRespawn=${AUTO_RESPAWN}`);// With-"+Object.keys(ACTIVE_JOBS).length+" Active Jobs
    },

    // ------------------------
    // LOAD WORKER
    // ------------------------
    loadWorker : function (workerName) {
        if (workers.has(workerName)) return { status: "already_loaded" };

        const filePath = path.join(WORKER_DIR, `${workerName}.worker.js`);
        if (!fs.existsSync(filePath)) throw new Error(`Worker not found: ${filePath}`);

        const worker = spawnWorker(workerName, filePath);

        workers.set(workerName, worker);
        jobQueues.set(workerName, []);

        workerMeta.set(workerName, {
            name: workerName,
            file: filePath,
            mode: WORKER_MODE,
            pid: worker.pid || worker.threadId,
            status: "running",
            startedAt: Date.now(),
            runningJobs: 0,
            processedJobs: 0,
            crashes: 0
        });

        // MESSAGE HANDLER
        worker.on("message", (msg) => {
            //Log lines pushed by the worker (log_system etc.) go to the console and are not job results
            if (WORKERLOG.handle(workerName, msg)) return;

            //A reply to request(): messages of the job go to its handler, its final message settles the promise
            const pending = msg && msg.jobId && pendingRequests.get(msg.jobId);
            if (pending && pending.worker === workerName) {
                if (msg.type !== "done") {
                    if (pending.onMessage) Promise.resolve(pending.onMessage(msg, (reply) => sendRaw(workers.get(workerName), { ...reply, jobId: msg.jobId }))).catch(() => {});
                    return;     //not a finished job: it stays counted as running
                }
                pendingRequests.delete(msg.jobId);
                clearTimeout(pending.timer);
                if (msg.ok) pending.resolve(msg.result);
                else pending.reject(new Error(msg.error || "Worker job failed"));
            }

            const meta = workerMeta.get(workerName);
            meta.runningJobs = Math.max(0, meta.runningJobs - 1);
            meta.processedJobs++;

            processQueue(workerName);
        });

        // AUTO RESPAWN LOGIC
        worker.on("exit", (code) => {
            console.warn(`Worker exited [${workerName}] Code=${code}`);

            const meta = workerMeta.get(workerName);
            meta.status = "stopped";

            workers.delete(workerName);
            failPending(workerName, new Error(`Worker '${workerName}' exited (code ${code}) before the job finished`));

            if (AUTO_RESPAWN && code !== 0) {
                meta.crashes++;
                console.warn(`Auto-respawning ${workerName}`);
                module.exports.loadWorker(workerName);
            }
        });

        worker.on("error", (err) => {
            console.error(`Worker crashed [${workerName}]`, err);
            workerMeta.get(workerName).status = "crashed";
        });

        return { status: "loaded", worker: workerName };
    },

    // ------------------------
    // UNLOAD WORKER
    // ------------------------
    unloadWorker : function (workerName) {
        const worker = workers.get(workerName);
        if (!worker) return { status: "not_running" };

        WORKER_MODE === "threads"
            ? worker.terminate()
            : worker.kill("SIGTERM");

        workers.delete(workerName);
        workerMeta.get(workerName).status = "terminated";

        return { status: "unloaded", worker: workerName };
    },

    // ------------------------
    // RESTART WORKER
    // ------------------------
    restartWorker : function (workerName) {
        module.exports.unloadWorker(workerName);
        return module.exports.loadWorker(workerName);
    },

    // ------------------------
    // QUEUE JOB (CONCURRENCY SAFE)
    // ------------------------
    enqueueJob : function (workerName, payload) {
        const meta = workerMeta.get(workerName);
        if (!meta) throw new Error("Worker not loaded");

        jobQueues.get(workerName).push({ payload });
        processQueue(workerName);

        return {
            status: "queued",
            worker: workerName,
            queueLength: jobQueues.get(workerName).length,
            running: meta.runningJobs
        };
    },

    // ------------------------
    // REQUEST (a job whose result comes back)
    // ------------------------
    // Loads the worker if it is not running, queues the payload with a jobId, and resolves with the result the worker
    // sends back as { jobId, type: "done", ok, result | error }. The worker may send other messages tagged with the
    // jobId first (a tool call, for instance): they go to opts.onMessage(msg, reply), and reply(obj) sends obj back to
    // the worker. The job is given up after opts.timeoutMs (default 120 s), but a worker cannot be told to stop, so it
    // may still finish it.
    request : function (workerName, payload, opts = {}) {
        if (!workerMeta.has(workerName) || !workers.has(workerName)) module.exports.loadWorker(workerName);

        const jobId = `${workerName}-${Date.now()}-${++requestSeq}`;
        const timeoutMs = opts.timeoutMs || 120000;

        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                pendingRequests.delete(jobId);
                reject(new Error(`Worker '${workerName}' did not answer within ${timeoutMs} ms`));
            }, timeoutMs);
            timer.unref?.();

            pendingRequests.set(jobId, { worker: workerName, resolve, reject, timer, onMessage: opts.onMessage });
            try {
                module.exports.enqueueJob(workerName, { ...payload, jobId });
            } catch (err) {
                pendingRequests.delete(jobId);
                clearTimeout(timer);
                reject(err);
            }
        });
    },

    // ------------------------
    // BROADCAST
    // ------------------------
    broadcast : function (payload) {
        for (const [name] of workers.entries()) {
            module.exports.enqueueJob(name, payload);
        }

        return { status: "broadcast_queued", count: workers.size };
    },

    // ------------------------
    // LIST WORKERS
    // ------------------------
    listWorkers : function () {
        return Array.from(workerMeta.values()).map(meta => ({
            ...meta,
            uptime: Date.now() - meta.startedAt,
            queueLength: jobQueues.get(meta.name)?.length || 0
        }));
    },

    // ------------------------
    // AUTOLOAD
    // ------------------------
    autoload : function () {
        fs.readdirSync(WORKER_DIR).forEach(file => {
            if (file.endsWith(".worker.js")) {
                module.exports.loadWorker(file.replace(".worker.js", ""));
            }
        });
    }
}

// A worker that died takes its unanswered request() jobs with it
function failPending(workerName, err) {
    for (const [jobId, pending] of pendingRequests) {
        if (pending.worker !== workerName) continue;
        pendingRequests.delete(jobId);
        clearTimeout(pending.timer);
        pending.reject(err);
    }
}

// ------------------------
// INTERNAL SPAWN
// ------------------------
function spawnWorker(name, filePath) {
    return WORKER_MODE === "threads"
        ? new ThreadWorker(filePath)
        : ProcessWorker(filePath);
}

// ------------------------
// PROCESS JOB QUEUE
// ------------------------
function processQueue(workerName) {
    const meta = workerMeta.get(workerName);
    const queue = jobQueues.get(workerName);
    const worker = workers.get(workerName);

    if (!worker || meta.runningJobs >= MAX_CONCURRENCY_PER_WORKER) return;
    if (!queue || queue.length === 0) return;

    const job = queue.shift();
    meta.runningJobs++;

    sendRaw(worker, job.payload);
}

// ------------------------
// RAW SEND (MODE SAFE)
// ------------------------
function sendRaw(worker, payload) {
    worker.send ? worker.send(payload) : worker.postMessage(payload);
}

// ------------------------
    // GRACEFUL SHUTDOWN
    // ------------------------
    function setupGracefulShutdown() {
        const shutdown = (signal) => {
            console.info(`Graceful shutdown triggered: ${signal}`);

            for (const [name, worker] of workers.entries()) {
                try {
                    WORKER_MODE === "threads"
                        ? worker.terminate()
                        : worker.kill("SIGTERM");
                } catch (e) {}
            }

            // Not exiting here: the server's own shutdown handler (server.js) stops the broker and then exits.
            // Exiting after 1 second would cut short the requests it is waiting for.
        };

        process.on("SIGINT", shutdown);
        process.on("SIGTERM", shutdown);
    }