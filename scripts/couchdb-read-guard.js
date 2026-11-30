// Read-only HTTP guard in front of CouchDB.
//
// Forwards reading requests to the upstream CouchDB and refuses every other one
// with 403, so a library that writes on its own (sync parameters, checkpoints,
// design docs, database creation) cannot change the database. Every refused
// request is counted and logged (method and path only, never headers or bodies).

import http from "node:http";
import { appendFileSync } from "node:fs";

// POST endpoints that only read. Everything else that is not GET or HEAD is refused.
const READ_POST_ENDPOINTS = new Set(["_all_docs", "_bulk_get", "_find", "_changes", "_revs_diff"]);

export function isReadRequest(method, pathname) {
  if (method === "GET" || method === "HEAD") return true;
  if (method !== "POST") return false;
  const segments = pathname.split("/").filter(Boolean);
  // /{db}/{endpoint} only: a POST to /{db} creates a document.
  return segments.length === 2 && READ_POST_ENDPOINTS.has(segments[1]);
}

/**
 * Starts the guard on 127.0.0.1 (random port unless `port` is given).
 * Returns { url, stats, close }. `stats` holds allowed/rejected counts by method.
 */
export async function startReadGuard({ upstream, port = 0, logFile } = {}) {
  const target = new URL(upstream);
  // firstRequestAt / lastRequestAt: arrival of the first and last request (allowed or
  // rejected); lastResponseAt: when the last response finished. ISO 8601 UTC.
  const stats = {
    allowed: 0,
    rejected: 0,
    allowedByKind: {},
    rejectedRequests: [],
    firstRequestAt: null,
    lastRequestAt: null,
    lastResponseAt: null,
  };

  const log = (line) => {
    if (logFile) appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`);
  };

  const server = http.createServer((req, res) => {
    const arrivedAt = new Date().toISOString();
    stats.firstRequestAt ??= arrivedAt;
    stats.lastRequestAt = arrivedAt;
    res.on("close", () => {
      stats.lastResponseAt = new Date().toISOString();
    });
    const url = new URL(req.url, "http://guard");
    if (!isReadRequest(req.method, url.pathname)) {
      stats.rejected++;
      stats.rejectedRequests.push(`${req.method} ${url.pathname}`);
      log(`REJECTED ${req.method} ${url.pathname}`);
      req.resume();
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "forbidden", reason: "read-only guard: writes are refused" }));
      return;
    }
    stats.allowed++;
    const last = url.pathname.split("/").filter(Boolean).pop() ?? "/";
    const kind = `${req.method} ${last.startsWith("_") ? last : "<doc>"}`;
    stats.allowedByKind[kind] = (stats.allowedByKind[kind] ?? 0) + 1;

    const headers = { ...req.headers, host: target.host };
    const upstreamReq = http.request(
      {
        hostname: target.hostname,
        port: target.port,
        method: req.method,
        path: url.pathname + url.search,
        headers,
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      },
    );
    upstreamReq.on("error", (err) => {
      log(`UPSTREAM ERROR ${req.method} ${url.pathname}: ${err.message}`);
      if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "bad_gateway", reason: err.message }));
    });
    req.pipe(upstreamReq);
  });

  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  const { port: actualPort } = server.address();
  log(`guard listening on 127.0.0.1:${actualPort} -> ${target.origin}`);

  return {
    url: `http://127.0.0.1:${actualPort}`,
    stats,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

// Standalone: GUARD_UPSTREAM=http://127.0.0.1:5984 GUARD_PORT=15985 node scripts/couchdb-read-guard.js
if (import.meta.url === `file://${process.argv[1]}`) {
  const upstream = process.env.GUARD_UPSTREAM;
  if (!upstream) {
    console.error("GUARD_UPSTREAM is required");
    process.exit(1);
  }
  const guard = await startReadGuard({
    upstream,
    port: parseInt(process.env.GUARD_PORT || "0", 10),
    logFile: process.env.GUARD_LOG,
  });
  console.log(`read-only guard on ${guard.url}`);
  const stop = async () => {
    await guard.close();
    console.log(`allowed ${guard.stats.allowed}, rejected ${guard.stats.rejected}`);
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
