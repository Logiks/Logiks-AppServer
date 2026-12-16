"use strict";

// AICORE.extractFromSource / extractContent: text comes from the tooling-backed KNOWLEDGE.extract, then (optionally)
// goes through BASICS.extract. Both collaborators are mocked, so nothing touches the network or a model.

global._ = require("lodash");

jest.mock("../../api/controllers/knowledge.js", () => ({ extract: jest.fn() }));
jest.mock("../../api/controllers/aicore/basics.js", () => ({ extract: jest.fn() }));

const KNOWLEDGE = require("../../api/controllers/knowledge.js");
const BASICS = require("../../api/controllers/aicore/basics.js");
const AICORE = require("../../api/controllers/aicore.js");

const ctx = { meta: { user: { userId: "u1", guid: "g1" } } };

beforeEach(() => {
	KNOWLEDGE.extract.mockReset();
	BASICS.extract.mockReset();
});

describe("extractFromSource", () => {
	test("extracts the source's text for the caller's tenant, then fills the payload from it", async () => {
		KNOWLEDGE.extract.mockResolvedValue("Invoice 42, total 100");
		BASICS.extract.mockResolvedValue({ number: "42", total: "100" });

		const out = await AICORE.extractFromSource(12, { number: "", total: "" }, ctx);

		expect(KNOWLEDGE.extract).toHaveBeenCalledWith("g1", 12, ctx);
		expect(BASICS.extract).toHaveBeenCalledWith("Invoice 42, total 100", { number: "", total: "" }, ctx);
		expect(out).toEqual({ content: "Invoice 42, total 100", data: { number: "42", total: "100" } });
	});

	test("a URL source is passed through unchanged", async () => {
		KNOWLEDGE.extract.mockResolvedValue("text");
		BASICS.extract.mockResolvedValue({ a: "1" });
		await AICORE.extractFromSource("https://example.com/a.pdf", { a: "" }, ctx);
		expect(KNOWLEDGE.extract).toHaveBeenCalledWith("g1", "https://example.com/a.pdf", ctx);
	});

	test.each([[undefined], [{}], [null]])("without a payload (%p) only the raw text is returned", async (payload) => {
		KNOWLEDGE.extract.mockResolvedValue("raw text");
		expect(await AICORE.extractFromSource(1, payload, ctx)).toEqual({ content: "raw text", data: null });
		expect(BASICS.extract).not.toHaveBeenCalled();
	});

	test("rawOnly skips the model even when a payload is given", async () => {
		KNOWLEDGE.extract.mockResolvedValue("raw text");
		expect(await AICORE.extractFromSource(1, { a: "" }, ctx, { rawOnly: true })).toEqual({ content: "raw text", data: null });
		expect(BASICS.extract).not.toHaveBeenCalled();
	});

	test("a file with no text returns nulls and never calls the model", async () => {
		KNOWLEDGE.extract.mockResolvedValue(null);
		expect(await AICORE.extractFromSource(1, { a: "" }, ctx)).toEqual({ content: null, data: null });
		expect(BASICS.extract).not.toHaveBeenCalled();
	});

	test("extraction failures propagate", async () => {
		KNOWLEDGE.extract.mockRejectedValue(new Error("tooling down"));
		await expect(AICORE.extractFromSource(1, { a: "" }, ctx)).rejects.toThrow("tooling down");
	});
});

describe("extractContent", () => {
	test("returns the raw text", async () => {
		KNOWLEDGE.extract.mockResolvedValue("hello");
		expect(await AICORE.extractContent(5, ctx)).toBe("hello");
		expect(KNOWLEDGE.extract).toHaveBeenCalledWith("g1", 5, ctx);
	});
});
