/**
 * Push from the data collector: a small local endpoint where the user's
 * scraper or collector POSTs data straight into Cobble.
 *
 *   POST http://127.0.0.1:<port>/data/<source name>
 *   Authorization: Bearer <the token in COBBLE_PUSH_TOKEN>
 *   Body: a JSON array of objects, {"rows": [...]}, or CSV (text/csv)
 *
 * Listens on 127.0.0.1 only, is off unless a token is set, and refuses
 * requests from other addresses, without the token, or over 10 MB.
 */
import { createServer, type IncomingMessage, type Server } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { parseCsv } from "./datasets";
import { toRows } from "./intake";

export const PUSH_LIMITS = { bytes: 10_000_000 };

export interface PushTarget {
  /** Stores rows into the named source (creating a hand-fed source if needed). */
  receive(source: string, rows: Record<string, unknown>[]): { added: number; duplicates: number };
}

function sameToken(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function body(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > PUSH_LIMITS.bytes) throw Object.assign(new Error("too large"), { status: 413 });
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Starts the push endpoint; resolves with the server and its port. */
export function startPushServer(
  target: PushTarget,
  opts: { token: string; port?: number },
): Promise<{ server: Server; port: number }> {
  if (!opts.token || opts.token.length < 16) return Promise.reject(new Error("Set COBBLE_PUSH_TOKEN to a long random value to turn the push endpoint on"));
  const server = createServer(async (req, res) => {
    const send = (status: number, payload: object) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
    };
    try {
      const remote = req.socket.remoteAddress ?? "";
      if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(remote)) return send(403, { error: "only this computer may push" });
      const auth = /^Bearer\s+(.+)$/.exec(req.headers.authorization ?? "")?.[1] ?? "";
      if (!sameToken(auth, opts.token)) return send(401, { error: "missing or wrong token" });
      const match = /^\/data\/([^/?#]{1,60})$/.exec(req.url ?? "");
      if (req.method !== "POST" || !match) return send(404, { error: "POST /data/<source name>" });
      const name = decodeURIComponent(match[1]!);
      const text = await body(req);
      const rows = /text\/csv/i.test(req.headers["content-type"] ?? "") ? parseCsv(text) : toRows(text);
      if (!rows.length) return send(400, { error: "no rows in the body" });
      const result = target.receive(name, rows);
      send(200, { source: name, ...result });
    } catch (error) {
      const status = (error as { status?: number }).status ?? 400;
      send(status, { error: status === 413 ? "the body is over 10 MB" : error instanceof Error ? error.message.slice(0, 200) : "error" });
    }
  });
  return new Promise((resolveStart, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 0, "127.0.0.1", () => {
      const address = server.address();
      resolveStart({ server, port: typeof address === "object" && address ? address.port : 0 });
    });
  });
}
