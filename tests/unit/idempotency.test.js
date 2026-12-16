// Idempotency-Key handling, run through a real moleculer-web gateway with an in-memory Redis stand-in
const { ServiceBroker, Errors } = require("moleculer");
const ApiService = require("moleculer-web");
const idempotency = require("../../api/lib/idempotency");

const store = new Map();
let redisDown = false;
const redis = {
	async set(key, value, ex, ttl, nx) {
		if(redisDown) throw new Error("down");
		if(nx && store.has(key)) return null;
		store.set(key, value);
		return "OK";
	},
	async get(key) { return store.get(key) ?? null; },
	async del(key) { store.delete(key); }
};

let broker, url, runs = 0, release;

beforeAll(async () => {
	broker = new ServiceBroker({ logger: false, requestTimeout: 200 });
	broker.createService({
		name: "orders",
		actions: {
			create(ctx) { ctx.meta.$statusCode = 201; return { id: ++runs, item: ctx.params.item }; },
			async hold() { runs++; await new Promise(r => release = r); return "held"; },
			async slow() { runs++; await new Promise(r => setTimeout(r, 400)); },
			invalid() { runs++; throw new Errors.MoleculerClientError("bad", 422, "BAD"); }
		}
	});
	const gateway = broker.createService({
		name: "gw",
		mixins: [ApiService],
		methods: {
			...idempotency(ApiService, () => redis),
			async authenticate(ctx, route, req) { return { userId: req.headers["x-user"] || "u1", tenantId: "t1" }; }
		},
		settings: {
			port: 0, ip: "127.0.0.1",
			routes: [{
				path: "/api", autoAliases: false, bodyParsers: { json: true }, authentication: true,
				aliases: { "POST create": "orders.create", "POST hold": "orders.hold", "POST slow": "orders.slow", "POST invalid": "orders.invalid" }
			}]
		}
	});
	await broker.start();
	url = `http://127.0.0.1:${gateway.server.address().port}/api/`;
});
afterAll(() => broker.stop());
beforeEach(() => { store.clear(); runs = 0; redisDown = false; });

async function post(path, key, body = { item: "a" }, headers = {}) {
	const res = await fetch(url + path, {
		method: "POST",
		headers: { "Content-Type": "application/json", ...(key === undefined ? {} : { "Idempotency-Key": key }), ...headers },
		body: JSON.stringify(body)
	});
	const text = await res.text();
	return { status: res.status, replayed: res.headers.get("idempotent-replayed"), body: text ? JSON.parse(text) : null };
}

test("a repeated key returns the first response without running again", async () => {
	const first = await post("create", "k1");
	const second = await post("create", "k1");
	expect(runs).toBe(1);
	expect(second).toEqual({ ...first, replayed: "true" });
	expect(second.status).toBe(201);
});

test("without a key every request runs", async () => {
	await post("create");
	await post("create");
	expect(runs).toBe(2);
});

test("keys are separate per user", async () => {
	await post("create", "k1");
	const other = await post("create", "k1", { item: "a" }, { "x-user": "u2" });
	expect(runs).toBe(2);
	expect(other.replayed).toBeNull();
});

test("a key cannot be reused for another payload", async () => {
	await post("create", "k1");
	const res = await post("create", "k1", { item: "b" });
	expect(res.status).toBe(422);
	expect(res.body.type).toBe("IDEMPOTENCY_KEY_REUSED");
	expect(runs).toBe(1);
});

test("a duplicate sent while the first is running is refused", async () => {
	const first = post("hold", "k1");
	while(!release) await new Promise(r => setTimeout(r, 5));
	const dup = await post("hold", "k1");
	release();
	await first;
	expect(dup.body.type).toBe("IDEMPOTENCY_IN_PROGRESS");
	expect(runs).toBe(1);
});

test("a timed out request keeps its key locked", async () => {
	expect((await post("slow", "k1")).body.type).toBe("REQUEST_TIMEOUT");
	expect((await post("slow", "k1")).body.type).toBe("IDEMPOTENCY_OUTCOME_UNKNOWN");
	expect(runs).toBe(1);
});

test("a rejected request frees its key", async () => {
	await post("invalid", "k1");
	expect((await post("invalid", "k1")).body.type).toBe("BAD");
	expect(runs).toBe(2);
});

test("does not run when Redis cannot take the lock", async () => {
	redisDown = true;
	expect((await post("create", "k1")).status).toBe(503);
	expect(runs).toBe(0);
});
