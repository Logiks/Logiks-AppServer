"use strict";

// A small cluster for testing the admin services: in-process brokers on the "Fake" transporter (no Redis),
// the real admin services on the gateway, and a fake worker which only records what it was asked to do.
// Files go to a temporary folder, which is CONFIG.ROOT_PATH while the cluster is up.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { ServiceBroker } = require("moleculer");
const { fakeCache } = require("./fakes");

const ADMIN = path.resolve(__dirname, "../../../api/services/admin");

// What the helpers and controllers of the real app expose as globals
function setGlobals(root) {
	const cache = fakeCache();
	// storeDataEx of the real cache honours "only if missing" as its fourth argument
	cache.storeDataEx = async (key, value, ttl, onlyIfMissing) => {
		if (onlyIfMissing && cache.redis.data.has(key)) return null;
		return cache.redis.set(key, typeof value === "object" ? JSON.stringify(value) : value);
	};

	global.CONFIG = { ...global.CONFIG, ROOT_PATH: root, VERSION: "test", storage: { ...(global.CONFIG.storage || {}) } };
	cache.extendKey = async key => cache.redis.expire(key);
	global._CACHE = cache;
	global._WORKERS = require("../../../api/helpers/_workers");
	global.SAFEPATH = require("../../../api/helpers/admin/safepath");
	global.UPLOADS = require("../../../api/controllers/uploads");
	global.BASEAPP = { listApplications: () => global.__apps || [], saveApplication: e => { global.__apps = [...(global.__apps || []).filter(a => a.appid !== e.appid), e]; }, removeApplication: id => { const n = (global.__apps || []).length; global.__apps = (global.__apps || []).filter(a => a.appid !== id); return global.__apps.length < n; }, getAppInfo: async id => (global.__apps || []).find(a => a.appid === id) || false };
	// lgks_domains as a list
	global.__domains = [];
	global.MISC = { generateDefaultDBRecord: () => ({ guid: "g" }) };
	global._DB = {
		db_selectQ: async (db, table, cols, where) => ({ results: global.__domains.filter(d => Object.entries(where || {}).every(([k, v]) => d[k] === v)) }),
		db_insertQ1: async (db, table, row) => { global.__domains.push(row); return { status: "success" }; },
		db_deleteQ: async (db, table, where) => { global.__domains = global.__domains.filter(d => d.domain_host !== where.domain_host); return { status: "success" }; }
	};
	global.EVENTTAP = require("../../../api/helpers/eventtap");
	global.APPLICATION = require("../../../api/controllers/application");
	require("../../../api/commons");
}

// users as the gateway puts them in ctx.meta
const users = {
	platform: { username: "root", privilege: "root", roles: [] },
	tenant: { username: "tenantadmin", privilege: "user", roles: ["admin"] },
	plain: { username: "someone", privilege: "user", roles: ["user"] }
};
const as = (who, extra = {}) => ({ meta: { user: users[who], appInfo: { appid: "demo" }, ...extra } });

// services: names of files in api/services/admin, without ".service.js"
async function startCluster({ services, workers = [], gateways = ["gateway-test-1"] }) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "admin-test-"));
	process.env.ENABLE_FILE_EDIT = "true";
	setGlobals(root);

	const make = nodeID => new ServiceBroker({ nodeID, logger: false, transporter: "Fake" });
	const gatewayBrokers = gateways.map(make);
	const workerBrokers = workers.map(make);
	const calls = [];   // what the fake workers were asked: { nodeID, action, params }

	gatewayBrokers.forEach(b => ["admin", ...services].forEach(name => b.loadService(`${ADMIN}/${name}.service.js`)));
	workerBrokers.forEach(b => fakeWorkerServices(b, calls).forEach(s => b.createService(s)));

	await Promise.all([...gatewayBrokers, ...workerBrokers].map(b => b.start()));

	// The brokers find each other
	const expected = gateways.length + workers.length;
	for (let i = 0; i < 100; i++) {
		const nodes = await gatewayBrokers[0].call("$node.list", { onlyAvailable: true });
		if (nodes.length >= expected) break;
		await new Promise(resolve => setTimeout(resolve, 100));
	}
	if (workers.length) await gatewayBrokers[0].waitForServices(["worker.node"], 10000);

	return {
		root, calls,
		gateway: gatewayBrokers[0],
		gateways: gatewayBrokers,
		workers: workerBrokers,
		async stop() {
			await Promise.all([...gatewayBrokers, ...workerBrokers].map(b => b.stop()));
			fs.rmSync(root, { recursive: true, force: true });
		}
	};
}

// The worker.* services the gateway calls. They answer with something simple and remember the call.
function fakeWorkerServices(broker, calls) {
	const record = (name, answer = ctx => ({ ok: true })) => ctx => {
		calls.push({ nodeID: broker.nodeID, action: name, params: ctx.params });
		return answer(ctx);
	};
	const service = (name, actions) => ({
		name,
		actions: Object.fromEntries(Object.entries(actions).map(([action, answer]) => [action, { handler: record(`${name}.${action}`, answer) }]))
	});

	return [
		service("worker.node", {
			info: () => ({ nodeID: broker.nodeID }),
			stats: () => ({ uptimeSeconds: 1 }),
			healthCheck: () => ({ status: "ok" }),
			processInfo: () => ({ pid: 1 }),
			restart: () => ({ message: "Restart initiated" }),
			listPlugins: () => ({ plugins: [{ name: "demo", version: "1.0", description: "Demo plugin", problem: null, routes: [] }] })
		}),
		service("worker.jobs", { list: () => ({ total: 0, jobs: [] }), get: ctx => ({ job: { id: ctx.params.id } }), start: ctx => ({ job: { id: "j9", type: ctx.params.type } }), cancel: () => ({ job: {} }), pause: () => ({ job: {} }), resume: () => ({ job: {} }), retry: () => ({ job: {} }) }),
		service("worker.tasks", { list: () => ({ total: 0, tasks: [] }), get: ctx => ({ task: { name: ctx.params.name } }), schedule: ctx => ({ task: { name: ctx.params.name } }), unschedule: ctx => ({ removed: ctx.params.name }), runNow: () => ({ task: {} }), enable: () => ({ task: {} }), disable: () => ({ task: {} }) }),
		service("worker.files", { listFiles: () => ({ files: [] }), getFile: () => ({ content: "x" }), putFile: () => ({ status: "success" }), deleteFile: () => ({ status: "success" }), getVers: () => ({ versions: [] }), revertFile: () => ({ status: "success" }) }),
		service("worker.plugins", { info: () => ({}), dbTables: () => ({ tables: [] }), copy: () => ({ status: "success" }), move: () => ({ status: "success" }), delete: () => ({ status: "success" }), listDeleted: () => ({ plugins: [] }), restore: () => ({ status: "success" }) }),
		service("worker.dev", { validatePlugin: ctx => ({ pluginid: ctx.params.plugin, status: "pass" }), validateAll: () => ({ status: "pass", plugins: [] }), analyseQueries: () => ({ total: 0, flagged: [] }), logs: () => ({ available: true, out: [], error: [] }) })
	];
}

// The code of the error, whatever kind of error it is
async function errorOf(promise) {
	try {
		await promise;
		return null;
	} catch (err) {
		return err.type || err.data?.code || err.message;
	}
}

module.exports = { startCluster, as, errorOf };
