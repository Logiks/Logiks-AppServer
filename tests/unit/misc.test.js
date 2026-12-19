"use strict";

const MISC = require("../../api/helpers/misc");

describe("MISC helper (pure logic, no DB/network)", () => {
	test("slugify lowercases, strips punctuation, and dashes spaces", () => {
		expect(MISC.slugify("Hello, World!  Foo")).toBe("hello-world-foo");
	});

	test("toTitle capitalizes the first letter of each word", () => {
		expect(MISC.toTitle("hello world")).toBe("Hello World");
	});

	test("geoDistanceMeters returns ~0 for identical coordinates", () => {
		expect(MISC.geoDistanceMeters("12.9716,77.5946", "12.9716,77.5946")).toBeCloseTo(0, 5);
	});

	test("geoDistanceMeters returns a sane distance between two known points", () => {
		// Bengaluru -> Chennai, straight-line distance is ~290km.
		const meters = MISC.geoDistanceMeters("12.9716,77.5946", "13.0827,80.2707");
		expect(meters).toBeGreaterThan(270000);
		expect(meters).toBeLessThan(310000);
	});

	test("executeFunctionByName calls a controller method, and falls back to a service action", async () => {
		global.DEMOCTRL = { run: async (params) => ({ local: params.n }) };
		const ctx = { call: jest.fn(async () => "remote") };

		await expect(MISC.executeFunctionByName("DEMOCTRL.run", { n: 1 }, ctx)).resolves.toEqual({ local: 1 });
		expect(ctx.call).not.toHaveBeenCalled();

		await expect(MISC.executeFunctionByName("billing.paid", { n: 2 }, ctx)).resolves.toBe("remote");
		expect(ctx.call).toHaveBeenCalledWith("billing.paid", { n: 2 });
		delete global.DEMOCTRL;
	});

	describe("redact", () => {
		test("masks secret-looking keys at any depth and leaves the rest, without changing the input", () => {
			const input = { user: "u", password: "hunter2", headers: { Authorization: "Bearer x", "x-ok": "v" }, list: [{ apiKey: "K", n: 1 }] };
			const out = MISC.redact(input);
			expect(out).toEqual({ user: "u", password: "[redacted]", headers: { Authorization: "[redacted]", "x-ok": "v" }, list: [{ apiKey: "[redacted]", n: 1 }] });
			expect(input.password).toBe("hunter2");
		});

		test("keys replaces the defaults, extraKeys adds to them, mask is configurable", () => {
			expect(MISC.redact({ password: "p", email: "e" }, { keys: ["email"] })).toEqual({ password: "p", email: "[redacted]" });
			expect(MISC.redact({ password: "p", email: "e", n: 1 }, { extraKeys: /^email$/ })).toEqual({ password: "[redacted]", email: "[redacted]", n: 1 });
			expect(MISC.redact({ token: "t" }, { mask: "***" })).toEqual({ token: "***" });
		});

		test("handles primitives, null, circular references, depth and array limits", () => {
			expect(MISC.redact("text")).toBe("text");
			expect(MISC.redact(null)).toBeNull();
			const a = { name: "a" }; a.self = a;
			expect(MISC.redact(a).self).toBe("[circular]");
			expect(MISC.redact({ a: { b: { c: 1 } } }, { maxDepth: 1 })).toEqual({ a: { b: "[depth limit]" } });
			expect(MISC.redact([1, 2, 3, 4], { maxItems: 2 })).toEqual([1, 2, "...(+2 more)"]);
		});

		test("keeps Dates, summarises Buffers and Errors", () => {
			const d = new Date(0);
			const out = MISC.redact({ d, b: Buffer.from("abc"), e: new Error("boom") });
			expect(out.d).toBe(d);
			expect(out.b).toBe("[buffer 3 bytes]");
			expect(out.e).toEqual({ name: "Error", message: "boom" });
		});
	});

	describe("redactUrl", () => {
		test("blanks token query params and keeps the others", () => {
			expect(MISC.redactUrl("/api/x?token=abc&q=1&api_key=k2")).toBe("/api/x?token=[redacted]&q=1&api_key=[redacted]");
		});

		test("params and mask are configurable, empty input is safe", () => {
			expect(MISC.redactUrl("/x?sid=1&token=t", { params: ["sid"], mask: "-" })).toBe("/x?sid=-&token=t");
			expect(MISC.redactUrl(undefined)).toBe("");
		});
	});
});
