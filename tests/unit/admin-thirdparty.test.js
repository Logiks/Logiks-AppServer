"use strict";

// admin.thirdparty: the list of outside servers and their checks. The server fetches a URL an admin typed,
// so most of this is about what it refuses to fetch. Redis is "down" here, so the registry is kept in memory.

const http = require("http");
const { startCluster, as, errorOf } = require("./helpers/adminCluster");
const { install } = require("./helpers/adminRedis");

describe("admin.thirdparty", () => {
	let cluster, target, port, answer = 200, audits = [];

	beforeAll(async () => {
		cluster = await startCluster({ services: ["thirdparty"] });
		install("down");
		target = http.createServer((req, res) => { res.statusCode = answer; res.end("x"); });
		await new Promise(resolve => target.listen(0, "127.0.0.1", resolve));
		port = target.address().port;
		cluster.gateway.createService({ name: "audit-tap", events: { "logs.audit": ctx => { audits.push(ctx.params); } } });
	});
	afterAll(async () => { delete process.env.ALLOW_PRIVATE_PROBES; target.close(); await cluster.stop(); });
	afterEach(() => { delete process.env.ALLOW_PRIVATE_PROBES; answer = 200; audits = []; });

	const call = (action, params, who = "platform") => cluster.gateway.call(action, params, as(who));

	describe("what it refuses", () => {
		test.each([
			["loopback", "http://127.0.0.1/"],
			["private 10.x", "http://10.0.0.5/"],
			["private 192.168.x", "http://192.168.1.1:8080/"],
			["private 172.16-31.x", "http://172.20.0.1/"],
			["link-local (cloud metadata)", "http://169.254.169.254/latest/meta-data"],
			["IPv6 loopback", "http://[::1]/"],
			["IPv6 private", "http://[fd00::1]/"],
			["IPv4 inside IPv6", "http://[::ffff:127.0.0.1]/"],
			["metadata address inside IPv6", "http://[::ffff:169.254.169.254]/"]
		])("%s", async (name, url) => {
			expect(await errorOf(call("admin.thirdparty.add", { name: "x", url }))).toBe("PRIVATE_ADDRESS");
			expect((await call("admin.thirdparty.list", {})).summary.total).toBe(0);
		});

		test("other schemes, passwords in the URL, and text which is not a URL", async () => {
			for (const url of ["file:///etc/passwd", "ftp://example.com/", "http://user:pw@example.com/", "not a url"]) {
				expect(await errorOf(call("admin.thirdparty.add", { name: "x", url }))).toBe("INVALID_URL");
			}
		});

		test("a change of URL is checked as well, and changes nothing when refused", async () => {
			process.env.ALLOW_PRIVATE_PROBES = "true";
			const { server } = await call("admin.thirdparty.add", { name: "keep", url: `http://127.0.0.1:${port}/` });
			delete process.env.ALLOW_PRIVATE_PROBES;

			expect(await errorOf(call("admin.thirdparty.update", { id: server.id, url: "http://10.1.1.1/" }))).toBe("PRIVATE_ADDRESS");
			expect((await call("admin.thirdparty.history", { id: server.id })).server.url).toBe(`http://127.0.0.1:${port}/`);
			await call("admin.thirdparty.remove", { id: server.id });
		});

		test("a name which turns out to be a private address is refused when the connection is made", async () => {
			// "localhost" is not an IP, so it passes the URL check; the lookup at connect time must catch it
			const { server } = await call("admin.thirdparty.add", { name: "sneaky", url: `http://localhost:${port}/` });
			expect(server).toMatchObject({ status: "down", lastError: "Address is on a private network" });
			await call("admin.thirdparty.remove", { id: server.id });
		});

		test("tenant admins cannot make the server fetch anything", async () => {
			expect(await errorOf(call("admin.thirdparty.add", { name: "x", url: "http://example.com/" }, "tenant"))).toBe("FORBIDDEN_PLATFORM_ADMIN_ONLY");
			expect(await errorOf(call("admin.thirdparty.check", {}, "tenant"))).toBe("FORBIDDEN_PLATFORM_ADMIN_ONLY");
			expect(await errorOf(call("admin.thirdparty.list", {}, "tenant"))).toBe("FORBIDDEN_PLATFORM_ADMIN_ONLY");
		});
	});

	describe("with ALLOW_PRIVATE_PROBES=true (a server on your own network)", () => {
		let server;
		beforeEach(async () => {
			process.env.ALLOW_PRIVATE_PROBES = "true";
			server = (await call("admin.thirdparty.add", { name: "Local API", url: `http://127.0.0.1:${port}/`, tags: ["mail", "eu"] })).server;
		});
		afterEach(async () => { await call("admin.thirdparty.remove", { id: server.id }).catch(() => {}); });

		test("add checks the server at once and audits it", async () => {
			expect(server).toMatchObject({ name: "Local API", status: "up", uptime: 100, tags: ["mail", "eu"], host: `127.0.0.1:${port}`, trend: [true] });
			await new Promise(resolve => setTimeout(resolve, 50));
			expect(audits).toEqual([expect.objectContaining({ nature: "ADMIN_THIRDPARTY_ADDED", ref_id: server.id })]);
		});

		test("an answer under 500 is reachable (an API root often says 401), a 5xx is down", async () => {
			answer = 401;
			expect((await call("admin.thirdparty.check", { id: server.id })).result).toMatchObject({ ok: true, status: 401 });
			answer = 503;
			expect((await call("admin.thirdparty.check", { id: server.id })).result).toMatchObject({ ok: false, status: 503, error: "HTTP 503" });

			const listed = (await call("admin.thirdparty.list", {})).servers[0];
			expect(listed).toMatchObject({ status: "down", lastError: "HTTP 503", uptime: 66.7, trend: [true, true, false] });
		});

		test("a server which was mostly up but is up now is degraded below 90% uptime", async () => {
			answer = 500;
			for (let i = 0; i < 2; i++) await call("admin.thirdparty.check", { id: server.id });
			answer = 200;
			await call("admin.thirdparty.check", { id: server.id });
			expect((await call("admin.thirdparty.list", {})).servers[0].status).toBe("degraded");
		});

		test("list filters by status and by text, and sums up", async () => {
			const other = (await call("admin.thirdparty.add", { name: "Zed", url: `http://127.0.0.1:${port}/z` })).server;

			const all = await call("admin.thirdparty.list", {});
			expect(all.summary).toMatchObject({ total: 2, up: 2, down: 0 });
			expect(all.servers.map(s => s.name)).toEqual(["Local API", "Zed"]);
			expect((await call("admin.thirdparty.list", { search: "MAIL" })).servers.map(s => s.name)).toEqual(["Local API"]);
			expect((await call("admin.thirdparty.list", { status: "down" })).servers).toEqual([]);

			await call("admin.thirdparty.remove", { id: other.id });
		});

		test("update changes the fields given and nothing else; an empty update is refused", async () => {
			const res = await call("admin.thirdparty.update", { id: server.id, name: "Renamed", timeoutMs: 1000 });
			expect(res.server).toMatchObject({ name: "Renamed", timeoutMs: 1000, url: server.url });
			expect(await errorOf(call("admin.thirdparty.update", { id: server.id }))).toBe("NOTHING_TO_UPDATE");
		});

		test("history returns the results, oldest first, and respects the limit", async () => {
			await call("admin.thirdparty.check", { id: server.id });
			await call("admin.thirdparty.check", { id: server.id });
			expect((await call("admin.thirdparty.history", { id: server.id })).results).toHaveLength(3);
			expect((await call("admin.thirdparty.history", { id: server.id, limit: 2 })).results).toHaveLength(2);
		});

		test("remove deletes the server with its history; a second remove says not found", async () => {
			expect(await call("admin.thirdparty.remove", { id: server.id })).toEqual({ status: "success", id: server.id });
			expect(await errorOf(call("admin.thirdparty.history", { id: server.id }))).toBe("SERVER_NOT_FOUND");
			expect(await errorOf(call("admin.thirdparty.remove", { id: server.id }))).toBe("SERVER_NOT_FOUND");
			expect(await errorOf(call("admin.thirdparty.check", { id: "nope" }))).toBe("SERVER_NOT_FOUND");
		});

		test("a server which does not answer is down, with the reason", async () => {
			const dead = http.createServer(); await new Promise(r => dead.listen(0, "127.0.0.1", r));
			const deadPort = dead.address().port; await new Promise(r => dead.close(r));

			const res = await call("admin.thirdparty.add", { name: "Dead", url: `http://127.0.0.1:${deadPort}/` });
			expect(res.server).toMatchObject({ status: "down", uptime: 0 });
			expect(res.server.lastError).toMatch(/ECONNREFUSED/);
			await call("admin.thirdparty.remove", { id: res.server.id });
		});
	});
});
