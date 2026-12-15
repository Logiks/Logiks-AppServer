"use strict";
// Stand-in worker for workerLog tests: installs the relay, logs, then reports a job result like a real worker does
const { parentPort } = require("worker_threads");
const WL = require("../../../api/helpers/workerLog");

const send = (m) => (parentPort ? parentPort.postMessage(m) : process.send(m));
WL.install(send, "testworker");

const onMessage = (h) => (parentPort ? parentPort.on("message", h) : process.on("message", h));
onMessage((job) => {
	log_system("job received", { id: job.id, nested: { a: [1, 2, 3] } });
	log_boot("worker booted");
	send({ ok: true, result: job.id });
});
