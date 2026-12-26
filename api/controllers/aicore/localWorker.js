//The "local_worker" execution lane: an agent whose execution_mode is local_worker runs its turn in a worker thread
//(or forked process, see WORKER_MODE in api/helpers/workers.js) of this machine, so a long or CPU-heavy turn does not
//hold up the event loop of the process that serves requests. The caller still gets the same result as an inline run.
//
//Two sides, one protocol:
//  main process   run()      sends the job (agent, message, session, identity and the tool list the caller may use)
//                            and answers the worker's tool calls
//  worker         handleJob() runs the turn through AGENT_LOOP, with tool calls forwarded to the main process
//
//Why tools are forwarded: plugin tools are broker actions, and the broker exists only in the main process. The
//worker therefore never executes a tool itself: it asks, the main process runs it with the caller's own context
//(RBAC and audit apply as for an inline run) and sends the result back.
//
//Not available in the worker: anything that needs the full app (file storage for ingestion, events). Engines,
//personas, agents, history, knowledge search and tasks work, since they only need the database, cache and config.

const WORKER_NAME = "aiagent";
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;

//Main process: runs one agent turn in the worker and returns the turn's result.
//tools: the tool definitions the caller may use (sent with the job); runTool(name, args, ctx): how a tool call the
//worker forwards is carried out here.
async function run(agentCode, message, sessId, ctx, { tools, runTool, timeoutMs } = {}) {
    const user = _.pick(ctx?.meta?.user || {}, ["guid", "userId", "username", "tenantId", "roles", "scopes", "privilege"]);

    return await WORKERS.request(WORKER_NAME, { agentCode, message, sessId, user, tools }, {
        timeoutMs: timeoutMs || DEFAULT_TIMEOUT_MS,
        onMessage: async (msg, reply) => {
            if (msg.type !== "tool") return;
            try {
                reply({ type: "toolResult", callId: msg.callId, ok: true, result: await runTool(msg.name, msg.args || {}, ctx) });
            } catch (err) {
                reply({ type: "toolResult", callId: msg.callId, ok: false, error: err.message || String(err), code: err.code });
            }
        }
    });
}

//Worker: `send(obj)` posts to the main process. Returns the message handler to attach to the worker's port.
function createHandler(send, runTurn, TOOLING) {
    const calls = new Map();   // callId -> { resolve, reject }
    let seq = 0;

    return async function onMessage(job) {
        if (job && job.type === "toolResult") {
            const call = calls.get(job.callId);
            if (!call) return;
            calls.delete(job.callId);
            if (job.ok) return call.resolve(job.result);
            const err = new Error(job.error || "Tool failed");
            err.code = job.code;
            return call.reject(err);
        }

        const jobId = job && job.jobId;
        try {
            // Jobs only arrive from the parent over its IPC channel, but they are still checked for shape and the
            // identity is cut down to the fields an agent run needs
            if (!job || typeof job.agentCode !== "string" || typeof job.message !== "string") throw new Error("Invalid agent job");
            const user = _.pick(job.user || {}, ["guid", "userId", "username", "tenantId", "roles", "scopes", "privilege"]);
            if (!user.guid) throw new Error("Agent job has no tenant");

            const remote = {
                tools: Array.isArray(job.tools) ? job.tools : [],
                call: (name, args) => new Promise((resolve, reject) => {
                    const callId = `${jobId}-${++seq}`;
                    calls.set(callId, { resolve, reject });
                    send({ jobId, type: "tool", callId, name, args });
                })
            };

            const ctx = { meta: { user } };
            const result = await TOOLING.withRemote(remote, () => runTurn(job.sessId, job.agentCode, job.message, ctx));
            send({ jobId, type: "done", ok: true, result });
        } catch (err) {
            send({ jobId, type: "done", ok: false, error: err.message || String(err) });
        }
    };
}

module.exports = { WORKER_NAME, run, createHandler };
