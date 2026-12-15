// sse-client.js
// Connects to /api/events using a short-lived ticket, because EventSource
// cannot send an Authorization header.
//
// The server ends a stream in two ways it announces first:
//   "expired" - the stream reached its maximum lifetime. Reconnect straight away with a fresh ticket.
//   "closed"  - the server ended it ({ reason }). A "logout" reason means stop; any other reason reconnects.
// If the ticket request is refused with 401/403 the user is no longer signed in, so the client stops.
// onStatus receives: connected, expired, closed, disconnected, unauthorized, error.

/*
 * How to use this client:
 *
 * import { connectEvents } from "./sse-client.js";

const conn = connectEvents({
  baseUrl: "https://your-server",
  getAccessToken: async () => localStorage.getItem("access_token"),
  onEvent: (name, data) => console.log("event", name, data),
  onStatus: (status, info) => console.log("sse", status, info),
});

// on logout or page teardown
window.addEventListener("beforeunload", () => conn.close());
 * 
 * */

export function connectEvents({ baseUrl, getAccessToken, onEvent, onStatus }) {
  let es = null;
  let closed = false;
  let retry = 1000;
  let timer = null;

  async function open() {
    if (closed) return;
    clearTimeout(timer);
    timer = null;

    try {
      // 1. Trade the Bearer token for a single-use ticket and a server-issued stream id
      const r = await fetch(`${baseUrl}/api/sse/ticket`, {
        method: "POST",
        headers: { Authorization: `Bearer ${await getAccessToken()}` },
      });
      if (r.status === 401 || r.status === 403) {
        closed = true;
        onStatus?.("unauthorized", { status: r.status });
        return;
      }
      if (!r.ok) throw new Error(`ticket request failed: ${r.status}`);
      const { eventId, ticket } = await r.json();

      // 2. Open the stream with the ticket
      const source = new EventSource(
        `${baseUrl}/api/events/${encodeURIComponent(eventId)}?ticket=${encodeURIComponent(ticket)}`
      );
      es = source;
      // Set once the server has said why it is ending the stream, so the error that follows is not a second reconnect
      let ended = false;
      const end = () => {
        ended = true;
        source.close();
      };

      // Lifetime reached: nothing is wrong, just get a new ticket now (and so a fresh login check)
      source.addEventListener("expired", () => {
        end();
        onStatus?.("expired");
        open();
      });

      // The server ended the stream on purpose
      source.addEventListener("closed", (e) => {
        end();
        let reason = "closed";
        try { reason = JSON.parse(e.data).reason || reason; } catch (_) {}
        onStatus?.("closed", { reason });
        if (reason === "logout") {
          closed = true;
          return;
        }
        scheduleReconnect();
      });

      source.addEventListener("connected", () => {
        retry = 1000;
        onStatus?.("connected", { eventId });
      });

      // Named events pushed via sse.push; add one listener per event name you use
      for (const name of ["notification", "task.progress"]) {
        source.addEventListener(name, (e) => onEvent(name, JSON.parse(e.data)));
      }

      // Unnamed events
      source.onmessage = (e) => onEvent("message", JSON.parse(e.data));

      // 3. The ticket is single-use, so the browser's built-in auto-reconnect
      // (which reuses the same URL) would get a 401. Close it and start over
      // with a fresh ticket.
      source.onerror = () => {
        if (ended) return;
        source.close();
        onStatus?.("disconnected");
        scheduleReconnect();
      };
    } catch (err) {
      onStatus?.("error", err);
      scheduleReconnect();
    }
  }

  function scheduleReconnect() {
    if (closed) return;
    if (timer) return;
    timer = setTimeout(open, retry);
    retry = Math.min(retry * 2, 30000); // exponential backoff, capped at 30s
  }

  open();

  return {
    close() {
      closed = true;
      clearTimeout(timer);
      es?.close();
    },
  };
}
