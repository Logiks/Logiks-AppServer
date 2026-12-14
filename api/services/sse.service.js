//SSE Event Handler
"use strict";

const crypto = require("crypto");

const clients = new Map();

//EventSource cannot send an Authorization header, so an authenticated caller
//first trades its Bearer token for a short-lived, single-use ticket bound to
//one user + one stream id, and passes that in the EventSource URL instead.
//Tickets live in Redis (not process memory) so a ticket issued by one gateway process can be redeemed on another.
const TICKET_TTL_MS = 30 * 1000;
const ticketKey = (ticket) => `sse:ticket:${ticket}`;
const cfg = (typeof CONFIG !== "undefined" && CONFIG && CONFIG.sse) || {};
const MAX_STREAMS_PER_USER = cfg.max_streams_per_user || 5;
//The ticket is only checked when a stream opens, so a stream is closed after this long and the client has to ask
//for a new ticket. That is what makes logout, token expiry and disabled users take effect on open streams.
const MAX_LIFETIME_MS = (cfg.max_lifetime_minutes || 30) * 60 * 1000;
//A client that stops reading must not make the server buffer without limit
const MAX_BUFFERED_BYTES = cfg.max_buffered_bytes || 1024 * 1024;
const TICKETS_PER_MINUTE = cfg.tickets_per_minute || 20;

//Writes to a stream; drops a client that is not reading. Returns false when the stream is gone.
function safeWrite(res, chunk) {
    try {
        if(res.destroyed || res.writableEnded) return false;
        if(res.writableLength > MAX_BUFFERED_BYTES) {
            res.destroy();
            return false;
        }
        res.write(chunk);
        return true;
    } catch(e) {
        return false;
    }
}

const cleanEvent = (event) => String(event).replace(/[\r\n]/g, " ");

//Closes every stream a user has open on this process
function closeUserStreams(userId, reason) {
    let n = 0;
    for(const [id, c] of [...clients]) {
        if(c.owner !== userId) continue;
        safeWrite(c.res, `event: closed\ndata: ${JSON.stringify({ reason: reason || "closed" })}\n\n`);
        try { c.res.end(); } catch(e) {}
        if(clients.get(id) === c) clients.delete(id);
        n++;
    }
    return n;
}

module.exports = {
    name: "sse",

    actions: {
        ticket: {
            rest: {
                method: "POST",
                fullPath: "/api/sse/ticket"
            },
            async handler(ctx) {
                const userId = ctx.meta?.user?.userId;
                if(!userId) throw new LogiksError("Authentication required", 401, "NO_AUTH");

                //Tickets are cheap but live in Redis, so one user cannot create them without limit
                const redis = _CACHE.getRedisInstance();
                const rateKey = `sse:ticketrate:${userId}`;
                const issued = await redis.incr(rateKey);
                if(issued === 1) await redis.expire(rateKey, 60);
                if(issued > TICKETS_PER_MINUTE) throw new LogiksError("Too many event tickets requested", 429, "TOO_MANY_TICKETS");

                //The server picks the stream id so it cannot be guessed or chosen by another user
                const eventId = crypto.randomUUID();
                const ticket = crypto.randomBytes(32).toString("hex");
                await redis.set(ticketKey(ticket), JSON.stringify({ userId, eventId }), "PX", TICKET_TTL_MS);

                return { eventId, ticket, expiresIn: TICKET_TTL_MS / 1000 };
            }
        },

        recieveEvents: {
            timeout: 0,
            retryPolicy: {
                enabled: false
            },

            async handler(ctx) {
                try {
                    const req = ctx.meta.$req;
                    const res = ctx.meta.$res;

                    const id = ctx.params.eventId;

                    //Single-use: removed whether or not it turns out to be valid
                    let t = null;
                    if(typeof ctx.params.ticket === "string" && /^[a-f0-9]{64}$/.test(ctx.params.ticket)) {
                        const raw = await _CACHE.getRedisInstance().getdel(ticketKey(ctx.params.ticket));
                        try { t = raw ? JSON.parse(raw) : null; } catch(e) { t = null; }
                    }
                    if(!t || t.eventId !== id) {
                        throw new LogiksError("Invalid or expired event ticket", 401, "INVALID_TICKET");
                    }
                    const owner = t.userId;

                    let open = 0;
                    for(const c of clients.values()) if(c.owner === owner) open++;
                    if(open >= MAX_STREAMS_PER_USER && !clients.has(id)) {
                        throw new LogiksError("Too many open event streams", 429, "TOO_MANY_STREAMS");
                    }

                    // A stream id belongs to whoever opened it; another user must not be able to replace it
                    const existing = clients.get(id);
                    if(existing && existing.owner !== owner) {
                        return {"status": "error", "msg": "Event stream id is already in use"};
                    }
                    if(existing) {
                        try { existing.res.end(); } catch(e) {}
                    }

                    res.writeHead(200, {
                        "Content-Type": "text/event-stream",
                        "Cache-Control": "no-cache",
                        "Connection": "keep-alive",
                        "X-Accel-Buffering": "no"
                    });

                    safeWrite(res, `event: connected\n\n`);
                    safeWrite(res, `data: ${JSON.stringify({ id })}\n\n`);

                    clients.set(id, { res, owner });

                    return new Promise(resolve => {
                        let done = false;
                        const heartbeat = setInterval(() => {
                            if(!safeWrite(res, ": heartbeat\n\n")) cleanup();
                        }, 15000);

                        //Tell the client why it is being closed so it asks for a new ticket and reconnects
                        const lifetime = setTimeout(() => {
                            safeWrite(res, `event: expired\ndata: {}\n\n`);
                            cleanup();
                        }, MAX_LIFETIME_MS);

                        heartbeat.unref?.();
                        lifetime.unref?.();

                        function cleanup() {
                            if(done) return;
                            done = true;
                            clearInterval(heartbeat);
                            clearTimeout(lifetime);
                            // Only drop the entry if it is still this connection (a reconnect may have replaced it)
                            if(clients.get(id)?.res === res) clients.delete(id);
                            try { res.end(); } catch(e) {}
                            resolve();
                        }

                        req.on("close", cleanup);
                        res.on?.("error", cleanup);
                    });
                } catch(e1) {
                    //Auth/limit failures must reach the client as real 401/429, not a 200 error body
                    if(e1 instanceof LogiksError) throw e1;
                    console.error("SSE.recieveEvents_ERROR", e1);
                    return {"status": "error", "msg": e1.message};
                }
            }
        }
    },

    methods: {
        sendEvent(id, event, data) {
            const client = clients.get(id)?.res;
            if (!client) return false;

            // newlines in the event name would let a payload inject extra SSE fields
            return safeWrite(client, `event: ${cleanEvent(event)}\ndata: ${JSON.stringify(data)}\n\n`);
        },

        //Preferred for callers: address a user, not a stream id, so an event can only reach its intended owner
        sendToUser(userId, event, data) {
            let n = 0;
            for(const c of clients.values()) {
                if(c.owner === userId && safeWrite(c.res, `event: ${cleanEvent(event)}\ndata: ${JSON.stringify(data)}\n\n`)) n++;
            }
            return n;
        }
    },

    events: {
        //use SSE.broadcast to send events to all clients
        "sse.push"(ctx) {
            const payload = ctx.params;
            if(!payload || !clients.get(payload.id)) return;

            this.sendEvent(payload.id, payload.event, payload.data);
        },

        //broker.broadcast("sse.pushUser", { userId, event, data })
        "sse.pushUser"(ctx) {
            const p = ctx.params;
            if(!p || !p.userId) return;
            this.sendToUser(p.userId, p.event, p.data);
        },

        //broker.broadcast("sse.disconnectUser", { userId }) on logout, disable, password change
        "sse.disconnectUser"(ctx) {
            const p = ctx.params;
            if(!p || !p.userId) return;
            closeUserStreams(p.userId, p.reason || "session ended");
        }
    }
}
