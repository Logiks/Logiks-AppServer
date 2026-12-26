//Knowledge source "local": a self-contained RAG store with no Vector-Gateway. Documents are cut into chunks,
//each chunk is embedded through AICORE.embed (OpenAI, LogiksAI or the tooling server, whichever is set up) and
//kept in sys_ai_knowledge_chunks; a search embeds the question and ranks the base's chunks by cosine similarity.
//
//It is meant for small and medium bases (the search reads every chunk of the base, up to params.maxChunks, default
//20000). A base that outgrows that belongs on a Vector-Gateway: the same persona can list both.
//
//params of the base: { source: "local", embedEngine?, embedModel?, chunk_size (default 1000 characters),
//chunk_overlap (default 100), maxChunks? }
//The embedding settings are fixed when the first document is stored. Chunks made with another model (a different
//vector length) are ignored by a search, so change them only together with re-ingesting the documents.

const TABLE = "sys_ai_knowledge_chunks";
const DEFAULT_CHUNK = 1000;
const DEFAULT_OVERLAP = 100;
const DEFAULT_MAX_CHUNKS = 20000;
const EMBED_BATCH = 32;
const INSERT_BATCH = 100;
const MEMORY_TTL_MS = 30000;

//guid:code -> { at, items: [{ docId, chunkIndex, text, payload, vector, norm }] }. A short-lived copy so a chat
//turn does not read and parse the whole base; writes on this node drop it, other nodes see changes within the TTL.
const MEMORY = new Map();
const memoryKey = (row) => row.guid + ":" + row.knowledge_code;

function validate() {}

//Text -> pieces of about `size` characters, cut at paragraph/sentence/word boundaries where there is one
function chunkText(text, size = DEFAULT_CHUNK, overlap = DEFAULT_OVERLAP) {
    const clean = String(text).replace(/\r\n/g, "\n").trim();
    if (!clean) return [];
    size = Math.max(200, Number(size) || DEFAULT_CHUNK);
    overlap = Math.min(Math.max(0, Number(overlap) || 0), Math.floor(size / 2));

    const chunks = [];
    let start = 0;
    while (start < clean.length) {
        let end = Math.min(start + size, clean.length);
        if (end < clean.length) {
            const window = clean.slice(start, end);
            const cut = Math.max(window.lastIndexOf("\n\n"), window.lastIndexOf(". "), window.lastIndexOf("\n"), window.lastIndexOf(" "));
            if (cut > size * 0.5) end = start + cut + 1;
        }
        const piece = clean.slice(start, end).trim();
        if (piece) chunks.push(piece);
        if (end >= clean.length) break;
        start = Math.max(end - overlap, start + 1);
    }
    return chunks;
}

function embedParams(row) {
    return _.pickBy({ engine: row.params.embedEngine, model: row.params.embedModel }, v => v);
}

async function embedAll(row, texts) {
    const ctx = { meta: { user: { guid: row.guid, userId: "knowledge" } } };
    const vectors = [];
    let model = null;
    for (let i = 0; i < texts.length; i += EMBED_BATCH) {
        const out = await AICORE.embed(texts.slice(i, i + EMBED_BATCH), ctx, embedParams(row));
        vectors.push(...out.vectors);
        model = model || (row.params.embedModel || out.engineKey);
    }
    if (vectors.length !== texts.length) throw new Error("KNOWLEDGE: the embedding source returned a different number of vectors than texts");
    return { vectors, model };
}

async function ingest(row, docId, text, payload = {}, opts = {}) {
    const pieces = chunkText(text, opts.chunkSize || row.params.chunk_size, opts.chunkOverlap || row.params.chunk_overlap);
    if (!pieces.length) return { accepted: 0, chunks: 0 };

    //embedded before anything is touched, so a failing embedding source leaves the old version of the document alone
    const { vectors, model } = await embedAll(row, pieces);

    if (opts.replace !== false) await removeDocuments(row, [docId]);

    const stamp = MISC.generateDefaultDBRecord({ guid: row.guid, userId: "knowledge" }, false);
    const rows = pieces.map((piece, i) => _.extend({
        guid: row.guid,
        knowledge_code: row.knowledge_code,
        doc_id: String(docId),
        chunk_index: i,
        text: piece,
        payload: JSON.stringify(payload || {}),
        embedding: JSON.stringify(vectors[i]),
        model: String(model || ""),
        dim: vectors[i].length
    }, stamp, { guid: row.guid }));

    for (let i = 0; i < rows.length; i += INSERT_BATCH) {
        const result = await _DB.db_insert_batchQ("appdb", TABLE, rows.slice(i, i + INSERT_BATCH));
        if (!result || result.status === "error") throw new Error(`KNOWLEDGE: storing chunks failed - ${result?.err_message || "database not connected"}`);
    }

    MEMORY.delete(memoryKey(row));
    return { accepted: 1, chunks: pieces.length, docId: String(docId) };
}

async function ingestBatch(row, documents, opts = {}) {
    let accepted = 0, chunks = 0;
    for (const d of documents) {
        const r = await ingest(row, d.docId, d.text, d.payload || {}, opts);
        accepted += r.accepted;
        chunks += r.chunks;
    }
    return { accepted, chunks };
}

async function removeDocuments(row, docIds) {
    for (const id of docIds) {
        await _DB.db_deleteQ("appdb", TABLE, { guid: row.guid, knowledge_code: row.knowledge_code, doc_id: String(id) });
    }
    MEMORY.delete(memoryKey(row));
    return { removed: docIds.length };
}

//Everything a base holds, for the cleanup when the base is removed
async function removeAll(row) {
    await _DB.db_deleteQ("appdb", TABLE, { guid: row.guid, knowledge_code: row.knowledge_code });
    MEMORY.delete(memoryKey(row));
}

async function load(row) {
    const hit = MEMORY.get(memoryKey(row));
    if (hit && Date.now() - hit.at < MEMORY_TTL_MS) return hit.items;

    const limit = Math.max(1, Number(row.params.maxChunks) || DEFAULT_MAX_CHUNKS);
    const result = await _DB.db_selectQ("appdb", TABLE, "doc_id,chunk_index,text,payload,embedding,dim", { guid: row.guid, knowledge_code: row.knowledge_code }, {}, `ORDER BY id LIMIT ${limit + 1}`);
    if (!result || result.status === "error") throw new Error(`KNOWLEDGE: reading chunks failed - ${result?.err_message || "database not connected"}`);

    const rows = result.results || [];
    if (rows.length > limit) console.error(`KNOWLEDGE: '${row.knowledge_code}' holds more than ${limit} chunks, only the first ${limit} are searched - move it to a Vector-Gateway or raise params.maxChunks`);

    const items = rows.slice(0, limit).map(r => {
        const vector = parseVector(r.embedding);
        return { docId: r.doc_id, chunkIndex: r.chunk_index, text: r.text, payload: parseObject(r.payload), vector, norm: norm(vector) };
    }).filter(i => i.vector.length && i.norm > 0);

    MEMORY.set(memoryKey(row), { at: Date.now(), items });
    return items;
}

async function search(row, query, topN) {
    const items = await load(row);
    if (!items.length) return [];

    const { vectors } = await embedAll(row, [query]);
    const q = vectors[0];
    const qn = norm(q);
    if (!qn) return [];

    return items
        .filter(i => i.vector.length === q.length)
        .map(i => ({ item: i, score: dot(q, i.vector) / (qn * i.norm) }))
        .sort((a, b) => b.score - a.score)
        .slice(0, topN)
        .map(({ item, score }) => ({ text: item.text, score, docId: item.docId, chunkIndex: item.chunkIndex, knowledge: row.knowledge_code, payload: item.payload }));
}

//Documents with their chunk counts. cursor is the offset of the next page.
async function listDocuments(row, opts = {}) {
    const limit = Math.min(Math.max(1, Number(opts.limit) || 50), 200);
    const offset = Math.max(0, Number(opts.cursor) || 0);
    const result = await _DB.db_query("appdb", `SELECT doc_id, COUNT(*) AS chunks FROM ${TABLE} WHERE guid = ? AND knowledge_code = ? GROUP BY doc_id ORDER BY doc_id LIMIT ${limit + 1} OFFSET ${offset}`, [row.guid, row.knowledge_code], { flat: true });
    const rows = result?.results || [];
    return {
        documents: rows.slice(0, limit).map(r => ({ docId: r.doc_id, chunks: Number(r.chunks) })),
        total: await countDocuments(row),
        nextCursor: rows.length > limit ? String(offset + limit) : null
    };
}

async function getDocument(row, docId, opts = {}) {
    const limit = Math.min(Math.max(1, Number(opts.limit) || 100), 500);
    const offset = Math.max(0, Number(opts.cursor) || 0);
    const result = await _DB.db_selectQ("appdb", TABLE, "chunk_index,text,payload", { guid: row.guid, knowledge_code: row.knowledge_code, doc_id: String(docId) }, {}, `ORDER BY chunk_index LIMIT ${limit + 1} OFFSET ${offset}`);
    const rows = result?.results || [];
    if (!rows.length && !offset) return { found: false, docId };
    return {
        docId: String(docId),
        chunks: rows.slice(0, limit).map(r => ({ chunkIndex: r.chunk_index, text: r.text, payload: parseObject(r.payload) })),
        nextCursor: rows.length > limit ? String(offset + limit) : null
    };
}

async function countDocuments(row) {
    const result = await _DB.db_query("appdb", `SELECT COUNT(DISTINCT doc_id) AS n FROM ${TABLE} WHERE guid = ? AND knowledge_code = ?`, [row.guid, row.knowledge_code], { flat: true });
    return Number(result?.results?.[0]?.n) || 0;
}

function parseVector(value) {
    try {
        const v = typeof value === "string" ? JSON.parse(value) : value;
        return Array.isArray(v) ? v : [];
    } catch (e) {
        return [];
    }
}

function parseObject(value) {
    try {
        const v = typeof value === "string" ? JSON.parse(value) : value;
        return v && typeof v === "object" ? v : {};
    } catch (e) {
        return {};
    }
}

function dot(a, b) {
    let s = 0;
    for (let i = 0; i < a.length; i++) s += a[i] * b[i];
    return s;
}

function norm(v) {
    return Math.sqrt(dot(v, v));
}

module.exports = {
    kind: "local",
    validate,
    chunkText,
    ingest,
    ingestBatch,
    removeDocuments,
    removeAll,
    search,
    listDocuments,
    getDocument,
    count: countDocuments
};
