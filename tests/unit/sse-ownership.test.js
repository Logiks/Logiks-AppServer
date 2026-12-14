"use strict";

// SSE: an event stream id belongs to the user who opened it. A stream is opened with a single-use ticket
// (see the "ticket" action), which names the user and the stream id.

const crypto = require("crypto");
const { EventEmitter } = require("events");

// The tickets live in Redis; a map stands in for it
const tickets = new Map();
const counters = new Map();
global.LogiksError = global.LogiksError || class extends Error { constructor(m, c, t) { super(m); this.code = c; this.type = t; } };
global._CACHE = {
	...global._CACHE,
	getRedisInstance: () => ({
		on: () => {},
		set: async (key, value) => { tickets.set(key, value); },
		incr: async (key) => { const n = (counters.get(key) || 0) + 1; counters.set(key, n); return n; },
		expire: async () => 1,
		getdel: async (key) => { const value = tickets.get(key); tickets.delete(key); return value ?? null; }
	})
};

const sse = require("../../api/services/sse.service");

const opened = [];

const newTicket = (eventId, userId) => {
	const ticket = crypto.randomBytes(32).toString("hex");
	tickets.set(`sse:ticket:${ticket}`, JSON.stringify({ userId, eventId }));
	return ticket;
};

const connect = async (eventId, userId, ticket = newTicket(eventId, userId)) => {
	const req = new EventEmitter();
	const res = new EventEmitter();
	res.written = [];
	res.writeHead = jest.fn();
	res.write = (chunk) => { res.written.push(chunk); return true; };
	res.end = jest.fn();
	const ctx = { params: { eventId, ticket }, meta: { $req: req, $res: res } };
	const done = sse.actions.recieveEvents.handler.call({}, ctx);
	done.catch(() => {});   // a rejected ticket is checked by the test through done, later
	opened.push(req);
	await new Promise(resolve => setImmediate(resolve));   // the handler checks the ticket before it registers the stream
	return { req, res, done };
};

const service = { sendEvent: sse.methods.sendEvent, sendToUser: sse.methods.sendToUser };

describe("SSE streams", () => {
	beforeEach(() => jest.spyOn(console, "log").mockImplementation(() => {}));
	afterEach(() => {
		// closing every stream clears its heartbeat timer, so a failing test cannot leave jest hanging
		opened.splice(0).forEach(req => req.emit("close"));
		jest.restoreAllMocks();
	});

	test("the owner receives pushed events", async () => {
		const a = await connect("s1", "alice");
		expect(service.sendEvent("s1", "note", { n: 1 })).toBe(true);
		expect(a.res.written.join("")).toContain("event: note");
		a.req.emit("close");
		await a.done;
	});

	test("another user cannot take over an id that is in use", async () => {
		const alice = await connect("s2", "alice");
		const mallory = await connect("s2", "mallory");

		expect(await mallory.done).toMatchObject({ status: "error" });
		expect(alice.res.end).not.toHaveBeenCalled();

		service.sendEvent("s2", "secret", { for: "alice" });
		expect(alice.res.written.join("")).toContain("secret");

		alice.req.emit("close");
		await alice.done;
	});

	test("the same user reconnecting replaces the old stream, and the old stream closing does not drop the new one", async () => {
		const first = await connect("s3", "alice");
		const second = await connect("s3", "alice");
		expect(first.res.end).toHaveBeenCalled();

		first.req.emit("close");
		await first.done;

		expect(service.sendEvent("s3", "still-here", {})).toBe(true);
		expect(second.res.written.join("")).toContain("still-here");

		second.req.emit("close");
		await second.done;
		expect(service.sendEvent("s3", "gone", {})).toBe(false);
	});

	test("a stream cannot be opened without a valid ticket", async () => {
		await expect(connect("s5", "alice", "not-a-ticket").then(c => c.done)).rejects.toMatchObject({ type: "INVALID_TICKET" });
		await expect(connect("s5", "alice", "a".repeat(64)).then(c => c.done)).rejects.toMatchObject({ type: "INVALID_TICKET" });
	});

	test("a ticket works once, and only for the stream id it was issued for", async () => {
		const ticket = newTicket("s6", "alice");

		const first = await connect("s6", "alice", ticket);
		expect(first.res.written.join("")).toContain("connected");
		first.req.emit("close");
		await first.done;

		await expect(connect("s6", "alice", ticket).then(c => c.done)).rejects.toMatchObject({ type: "INVALID_TICKET" });
		await expect(connect("other-id", "alice", newTicket("s6", "alice")).then(c => c.done)).rejects.toMatchObject({ type: "INVALID_TICKET" });
	});

	test("newlines in an event name cannot inject extra SSE fields", async () => {
		const a = await connect("s4", "alice");
		service.sendEvent("s4", "x\ndata: forged", { n: 1 });
		const out = a.res.written.join("");
		expect(out).toContain("event: x data: forged\n");
		expect(out.split("\n").filter(l => l.startsWith("data: forged"))).toHaveLength(0);
		a.req.emit("close");
		await a.done;
	});

	test("sendToUser reaches only that user's streams", async () => {
		const a = await connect("u1", "alice");
		const b = await connect("u2", "bob");
		expect(service.sendToUser("alice", "note", { n: 1 })).toBe(1);
		expect(a.res.written.join("")).toContain("event: note");
		expect(b.res.written.join("")).not.toContain("event: note");
	});

	test("disconnectUser ends that user's streams only", async () => {
		const a = await connect("d1", "alice");
		const b = await connect("d2", "bob");
		sse.events["sse.disconnectUser"].call({}, { params: { userId: "alice", reason: "logout" } });
		expect(a.res.end).toHaveBeenCalled();
		expect(a.res.written.join("")).toContain("logout");
		expect(b.res.end).not.toHaveBeenCalled();
		expect(service.sendEvent("d1", "x", {})).toBe(false);
	});

	test("a stream is closed once its lifetime is over", async () => {
		jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick"] });
		try {
			const a = await connect("l1", "alice");
			jest.advanceTimersByTime(31 * 60 * 1000);
			expect(a.res.written.join("")).toContain("event: expired");
			expect(a.res.end).toHaveBeenCalled();
			await a.done;
			expect(service.sendEvent("l1", "x", {})).toBe(false);
		} finally {
			jest.useRealTimers();
		}
	});

	test("a client that does not read is dropped", async () => {
		const a = await connect("b1", "alice");
		a.res.writableLength = 10 * 1024 * 1024;
		a.res.destroy = jest.fn();
		expect(service.sendEvent("b1", "x", {})).toBe(false);
		expect(a.res.destroy).toHaveBeenCalled();
	});

	test("ticket requests are rate limited per user", async () => {
		const ctx = { meta: { user: { userId: "carol" } } };
		for (let i = 0; i < 20; i++) await sse.actions.ticket.handler.call({}, ctx);
		await expect(sse.actions.ticket.handler.call({}, ctx)).rejects.toMatchObject({ type: "TOO_MANY_TICKETS" });
	});
});
