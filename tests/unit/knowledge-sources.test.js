"use strict";

// KNOWLEDGE sources beyond the Vector-Gateway: "local" (chunks embedded through AICORE.embed and kept in
// sys_ai_knowledge_chunks) and "sql" (read-only search over an allowed table). Both sit in the same registry as the
// gateway bases, so a persona can mix them. The database and the embedding source are in-memory fakes.

const { fakeCache } = require("./helpers/fakes");

global._ = require("lodash");
global.MISC = { generateDefaultDBRecord: () => ({}) };

let tables, queries, queryResult, dialect;
const match = (where) => (r) => Object.entries(where || {}).every(([k, v]) => r[k] === v);

global._DB = {
	db_dialect: () => dialect,
	db_selectQ: async (db, table, cols, where) => ({ status: "success", results: (tables[table] || []).filter(match(where)).map(r => ({ ...r })) }),
	db_insertQ1: async (db, table, row) => { (tables[table] = tables[table] || []).push({ id: tables[table].length + 1, ...row }); return {}; },
	db_insert_batchQ: async (db, table, rows) => { (tables[table] = tables[table] || []).push(...rows.map(r => ({ ...r }))); return { status: "success" }; },
	db_deleteQ: async (db, table, where) => { tables[table] = (tables[table] || []).filter(r => !match(where)(r)); return {}; },
	db_updateQ: async (db, table, data, where) => { (tables[table] || []).filter(match(where)).forEach(r => Object.assign(r, data)); return {}; },
	db_query: async (db, sql, params) => {
		queries.push({ db, sql, params });
		const chunks = (tables.sys_ai_knowledge_chunks || []).filter(r => r.guid === params[0] && r.knowledge_code === params[1]);
		if (/COUNT\(DISTINCT doc_id\)/.test(sql)) return { status: "success", results: [{ n: new Set(chunks.map(c => c.doc_id)).size }] };
		if (/GROUP BY doc_id/.test(sql)) {
			const by = _.countBy(chunks, "doc_id");
			return { status: "success", results: Object.keys(by).sort().map(d => ({ doc_id: d, chunks: by[d] })) };
		}
		return typeof queryResult === "function" ? queryResult(sql, params) : queryResult;
	}
};

// Bag of words over a tiny vocabulary: texts about the same thing point the same way
const VOCAB = ["refund", "shipping", "password", "invoice"];
const vectorFor = (text) => VOCAB.map(w => (String(text).toLowerCase().match(new RegExp(w, "g")) || []).length);
let embedCalls;
global.AICORE = { embed: jest.fn(async (texts, ctx, params) => { embedCalls.push({ texts, ctx, params }); return { vectors: texts.map(vectorFor), engineKey: "fake" }; }) };

let KNOWLEDGE, LOCAL;
const ctx = { meta: { user: { guid: "g1", userId: "admin" } } };
const flush = () => new Promise(resolve => setImmediate(resolve));

beforeEach(() => {
	jest.resetModules();
	jest.spyOn(console, "error").mockImplementation(() => {});
	global._CACHE = fakeCache();
	global.CONFIG = { aicore: { retry: { maxAttempts: 1 }, knowledge: { sql: {
		appdb: { kb_articles: { tenantColumn: "guid" }, public_faq: { shared: true } }
	} } } };
	tables = {}; queries = []; embedCalls = []; dialect = "MYSQL"; queryResult = { status: "success", results: [] };
	KNOWLEDGE = require("../../api/controllers/knowledge");
	LOCAL = require("../../api/controllers/knowledge/local");
});
afterEach(() => jest.restoreAllMocks());

describe("registry", () => {
	test("a local base needs no server, key or database name", async () => {
		const base = await KNOWLEDGE.upsert("g1", "kb.local", { title: "Local", source: "local" }, ctx);
		expect(base).toMatchObject({ knowledge_code: "kb.local", server_url: "", namespace: "kb.local", has_key: false });
		expect(base.params.source).toBe("local");
	});

	test("an unknown source is refused, and a gateway base still needs its url", async () => {
		await expect(KNOWLEDGE.upsert("g1", "x", { source: "ftp" }, ctx)).rejects.toThrow(/unknown source/);
		await expect(KNOWLEDGE.upsert("g1", "x", { dbId: "d", namespace: "n" }, ctx)).rejects.toThrow(/server_url/);
	});

	test("a SQL base is only saved for a table the platform allows", async () => {
		await expect(KNOWLEDGE.upsert("g1", "kb.sql", { source: "sql", dbId: "appdb", namespace: "users", params: { columns: ["name"] } }, ctx)).rejects.toThrow(/not allowed/);
		await expect(KNOWLEDGE.upsert("g1", "kb.sql", { source: "sql", dbId: "appdb", namespace: "kb_articles", params: { columns: ["body; DROP"] } }, ctx)).rejects.toThrow(/params.columns/);
		await expect(KNOWLEDGE.upsert("g1", "kb.sql", { source: "sql", dbId: "appdb", namespace: "kb_articles", params: { columns: ["title", "body"] } }, ctx)).resolves.toMatchObject({ db_id: "appdb" });
	});
});

describe("local source", () => {
	beforeEach(async () => { await KNOWLEDGE.upsert("g1", "kb.local", { source: "local" }, ctx); });

	test("chunks are cut at sentence and paragraph boundaries, with an overlap", () => {
		const text = ("Sentence about refund policy. ").repeat(60);
		const chunks = LOCAL.chunkText(text, 400, 50);
		expect(chunks.length).toBeGreaterThan(3);
		chunks.forEach(c => expect(c.length).toBeLessThanOrEqual(400));
		expect(LOCAL.chunkText("   ")).toEqual([]);
	});

	test("ingest stores embedded chunks, and a search ranks them by similarity", async () => {
		await KNOWLEDGE.ingest("g1", "kb.local", "d-refund", "Refunds are paid within 5 days. The refund goes to the original card.", { source: "faq" });
		await KNOWLEDGE.ingest("g1", "kb.local", "d-ship", "Shipping takes 3 days. Shipping is free over 50.");

		expect(tables.sys_ai_knowledge_chunks).toHaveLength(2);
		expect(tables.sys_ai_knowledge_chunks[0]).toMatchObject({ guid: "g1", knowledge_code: "kb.local", doc_id: "d-refund", dim: 4, model: "fake" });

		const hits = await KNOWLEDGE.search("g1", "how long does a refund take", false, { scopes: ["kb.local"] }, {}, 5);
		expect(hits[0]).toMatchObject({ docId: "d-refund", knowledge: "kb.local", payload: { source: "faq" } });
		expect(hits[0].score).toBeGreaterThan(hits[1].score);
	});

	test("re-ingesting a document replaces its chunks, and a failing embedding source leaves the old ones", async () => {
		await KNOWLEDGE.ingest("g1", "kb.local", "d1", "refund refund");
		await KNOWLEDGE.ingest("g1", "kb.local", "d1", "password reset steps");
		expect(tables.sys_ai_knowledge_chunks.map(c => c.text)).toEqual(["password reset steps"]);

		AICORE.embed.mockRejectedValueOnce(new Error("embedding source down"));
		await expect(KNOWLEDGE.ingest("g1", "kb.local", "d1", "invoice")).rejects.toThrow(/embedding source down/);
		expect(tables.sys_ai_knowledge_chunks.map(c => c.text)).toEqual(["password reset steps"]);
	});

	test("the base's embedding settings are passed on, and tenants never see each other's chunks", async () => {
		await KNOWLEDGE.upsert("g1", "kb.tuned", { source: "local", params: { embedEngine: "tooling", embedModel: "bge-small" } }, ctx);
		await KNOWLEDGE.ingest("g1", "kb.tuned", "d1", "invoice due");
		expect(embedCalls[0].params).toEqual({ engine: "tooling", model: "bge-small" });
		expect(embedCalls[0].ctx.meta.user.guid).toBe("g1");

		tables.sys_ai_knowledge_chunks.push({ guid: "other", knowledge_code: "kb.tuned", doc_id: "x", chunk_index: 0, text: "invoice secret", embedding: "[0,0,0,5]", dim: 4, payload: "{}" });
		const hits = await KNOWLEDGE.search("g1", "invoice", false, { scopes: ["kb.tuned"] }, {}, 5);
		expect(hits.map(h => h.text)).toEqual(["invoice due"]);
	});

	test("chunks made with another vector length are ignored", async () => {
		await KNOWLEDGE.ingest("g1", "kb.local", "d1", "refund");
		tables.sys_ai_knowledge_chunks.push({ guid: "g1", knowledge_code: "kb.local", doc_id: "old", chunk_index: 0, text: "refund old model", embedding: "[1,0]", dim: 2, payload: "{}" });
		const hits = await KNOWLEDGE.search("g1", "refund", false, { scopes: ["kb.local"] }, {}, 5);
		expect(hits.map(h => h.docId)).toEqual(["d1"]);
	});

	test("documents can be listed, read, counted, removed, and are gone with the base", async () => {
		await KNOWLEDGE.ingestBatch("g1", "kb.local", [{ docId: "a", text: "refund" }, { docId: "b", text: "shipping" }]);
		expect((await KNOWLEDGE.listDocuments("g1", "kb.local")).documents).toEqual([{ docId: "a", chunks: 1 }, { docId: "b", chunks: 1 }]);
		expect((await KNOWLEDGE.getDocument("g1", "kb.local", "a")).chunks[0].text).toBe("refund");
		expect(await KNOWLEDGE.getDocument("g1", "kb.local", "nope")).toEqual({ found: false, docId: "nope" });

		expect((await KNOWLEDGE.sync("g1", "kb.local")).docCount).toBe(2);
		await KNOWLEDGE.removeDocuments("g1", "kb.local", "a");
		expect(tables.sys_ai_knowledge_chunks.map(c => c.doc_id)).toEqual(["b"]);

		expect(await KNOWLEDGE.health("g1", "kb.local")).toMatchObject({ ok: true, details: { documents: 1 } });

		await KNOWLEDGE.remove("g1", "kb.local", ctx);
		expect(tables.sys_ai_knowledge_chunks).toEqual([]);
	});
});

describe("sql source", () => {
	const make = (code, extra = {}, table = "kb_articles") =>
		KNOWLEDGE.upsert("g1", code, { source: "sql", dbId: "appdb", namespace: table, params: { columns: ["title", "body"], idColumn: "id", ...extra } }, ctx);

	test("MySQL full-text: the query is parameterised and limited to the caller's tenant", async () => {
		await make("kb.sql");
		queryResult = { status: "success", results: [{ id: 7, title: "Refunds", body: "Paid in 5 days", _score: 2.5 }] };

		const hits = await KNOWLEDGE.search("g1", "refund policy", false, { scopes: ["kb.sql"] }, {}, 3);

		expect(hits).toEqual([{ text: "Refunds\nPaid in 5 days", score: 2.5, docId: "7", chunkIndex: null, knowledge: "kb.sql", payload: { source: "sql", table: "kb_articles" } }]);
		const q = queries[0];
		expect(q.sql).toMatch(/MATCH\(`title`,`body`\) AGAINST\(\? IN NATURAL LANGUAGE MODE\)/);
		expect(q.sql).toMatch(/AND `guid` = \?/);
		expect(q.sql).not.toMatch(/refund policy/);        //the search words are bound parameters, never part of the SQL text
		expect(q.params).toEqual(["refund policy", "refund policy", "g1"]);
	});

	test("other engines (or mode: like) match with LIKE, keep wildcards out of the pattern and rank by words matched", async () => {
		dialect = "PGSQL";
		await make("kb.sql");
		queryResult = { status: "success", results: [
			{ id: 1, title: "Refunds", body: "refund within 5 days" },
			{ id: 2, title: "Shipping", body: "shipping and refund rules" }
		] };

		const hits = await KNOWLEDGE.search("g1", "refund 100%_off", false, { scopes: ["kb.sql"] }, {}, 5);

		expect(queries[0].sql).toMatch(/LIKE \? ESCAPE/);
		//wildcards typed by the user never reach a pattern: the query is cut into plain words first
		expect(queries[0].params.slice(0, -1).every(p => /^%[\p{L}\p{N}]+%$/u.test(p))).toBe(true);
		expect(queries[0].params.at(-1)).toBe("g1");
		expect(hits.map(h => h.docId)).toEqual(["1", "2"]);       //both match "refund"; order is stable
	});

	test("each dialect gets its own quoting, escape clause and row limit", async () => {
		await make("kb.sql");
		queryResult = { status: "success", results: [] };
		const run = async (d) => { dialect = d; queries.length = 0; await KNOWLEDGE.search("g1", "refund", false, { scopes: ["kb.sql"] }, {}, 3); return queries[0].sql; };

		const pg = await run("PGSQL");
		expect(pg).toMatch(/"title" LIKE \? ESCAPE '\\'/);
		expect(pg).toMatch(/FROM "kb_articles"/);
		expect(pg).toMatch(/LIMIT 20$/);

		const ms = await run("MSSQL");
		expect(ms).toMatch(/^SELECT TOP 20 \[id\],\[title\],\[body\] FROM \[kb_articles\]/);
		expect(ms).not.toMatch(/LIMIT/);

		const my = await run("MYSQL");
		expect(my).toMatch(/MATCH\(/);

		dialect = "MONGODB";
		await expect(KNOWLEDGE.search("g1", "refund", false, { scopes: ["kb.sql"] }, { strict: true }, 3)).rejects.toThrow(/does not support the MONGODB/);
		dialect = "MYSQL";
	});

	test("full-text without a FULLTEXT index falls back to LIKE instead of failing the search", async () => {
		dialect = "MYSQL";
		await make("kb.sql");
		queryResult = (sql) => /MATCH\(/.test(sql)
			? { status: "error", err_message: "Can't find FULLTEXT index matching the column list" }
			: { status: "success", results: [{ id: 3, title: "Refunds", body: "refund within 5 days" }] };

		const hits = await KNOWLEDGE.search("g1", "refund", false, { scopes: ["kb.sql"] }, {}, 3);

		expect(queries.map(q => /MATCH\(/.test(q.sql))).toEqual([true, false]);
		expect(hits.map(h => h.docId)).toEqual(["3"]);
	});

	test("a shared table has no tenant condition, a read-only base refuses documents", async () => {
		await make("kb.pub", {}, "public_faq");
		await KNOWLEDGE.search("g1", "refund", false, { scopes: ["kb.pub"] }, {}, 3);
		expect(queries[0].sql).not.toMatch(/guid/);

		await expect(KNOWLEDGE.ingest("g1", "kb.pub", "d", "text")).rejects.toThrow(/read-only/);
		await expect(KNOWLEDGE.removeDocuments("g1", "kb.pub", "d")).rejects.toThrow(/read-only/);
		await expect(KNOWLEDGE.listDocuments("g1", "kb.pub")).rejects.toThrow(/not listed as documents/);
	});

	test("the allow-list is checked again at search time, so removing a table from the config stops it", async () => {
		await make("kb.sql");
		delete CONFIG.aicore.knowledge.sql.appdb.kb_articles;
		await expect(KNOWLEDGE.search("g1", "refund", false, { scopes: ["kb.sql"] }, { strict: true }, 3)).rejects.toThrow(/not allowed/);
		expect(queries).toEqual([]);
	});

	test("sync counts rows of the tenant and a database error is reported, not thrown, by health", async () => {
		await make("kb.sql");
		queryResult = { status: "success", results: [{ n: 12 }] };
		expect((await KNOWLEDGE.sync("g1", "kb.sql")).docCount).toBe(12);
		expect(queries[0].params).toEqual(["g1"]);

		queryResult = { status: "error", err_message: "no such table" };
		expect(await KNOWLEDGE.health("g1", "kb.sql")).toMatchObject({ ok: false, error: expect.stringMatching(/no such table/) });
	});
});

describe("mixed bases behind one persona", () => {
	test("hits from a gateway-less local base and a SQL base are merged best-first", async () => {
		await KNOWLEDGE.upsert("g1", "kb.local", { source: "local" }, ctx);
		await KNOWLEDGE.upsert("g1", "kb.sql", { source: "sql", dbId: "appdb", namespace: "kb_articles", params: { columns: ["body"] } }, ctx);
		await KNOWLEDGE.ingest("g1", "kb.local", "d1", "refund refund");
		queryResult = { status: "success", results: [{ id: 3, body: "refund note", _score: 0.2 }] };

		const hits = await KNOWLEDGE.search("g1", "refund", false, { scopes: ["kb.local", "kb.sql"] }, {}, 5);
		expect(hits.map(h => h.knowledge)).toEqual(["kb.local", "kb.sql"]);
	});

	test("one source failing does not fail the turn", async () => {
		await KNOWLEDGE.upsert("g1", "kb.local", { source: "local" }, ctx);
		await KNOWLEDGE.upsert("g1", "kb.sql", { source: "sql", dbId: "appdb", namespace: "kb_articles", params: { columns: ["body"] } }, ctx);
		await KNOWLEDGE.ingest("g1", "kb.local", "d1", "refund");
		queryResult = { status: "error", err_message: "boom" };

		const hits = await KNOWLEDGE.search("g1", "refund", false, { scopes: ["kb.local", "kb.sql"] }, {}, 5);
		expect(hits.map(h => h.knowledge)).toEqual(["kb.local"]);
		await flush();
	});
});

describe("image ingestion", () => {
	const setup = async (mime) => {
		await KNOWLEDGE.upsert("g1", "kb.local", { source: "local" }, ctx);
		tables.files_tbl = [{ id: 9, guid: "g1", blocked: "false", file_mime: mime }];
		global.KNOWLEDGE = KNOWLEDGE;
		global.TOOLING = { extract: jest.fn(async () => "text from a pdf") };
		const BASICS = require("../../api/controllers/aicore/basics");
		jest.spyOn(BASICS, "imageToText").mockResolvedValue({ text: "A red stop sign.\nText in the image:\nSTOP" });
		return { AICORE_REAL: require("../../api/controllers/aicore"), BASICS };
	};

	test("a stored image is described and read by a vision model, and that text is what the base indexes", async () => {
		const { AICORE_REAL, BASICS } = await setup("image/png");
		const result = await AICORE_REAL.ingestKnowledge("kb.local", 9, ctx, { docId: "sign" });

		expect(BASICS.imageToText).toHaveBeenCalledWith({ fileId: 9 }, ctx);
		expect(TOOLING.extract).not.toHaveBeenCalled();
		expect(result).toMatchObject({ ingested: true, docId: "sign", kind: "image" });
		expect(tables.sys_ai_knowledge_chunks[0].text).toMatch(/red stop sign/);
		expect(JSON.parse(tables.sys_ai_knowledge_chunks[0].payload)).toMatchObject({ kind: "image", mimeType: "image/png", source: "9" });
	});

	test("a document goes through text extraction as before", async () => {
		const { AICORE_REAL, BASICS } = await setup("application/pdf");
		const result = await AICORE_REAL.ingestKnowledge("kb.local", 9, ctx, {});

		expect(BASICS.imageToText).not.toHaveBeenCalled();
		expect(result).toMatchObject({ ingested: true, kind: "text" });
	});
});
