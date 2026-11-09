/**
 * Temporary instrumentation for the B2 card session.
 * Remove by deleting this file and the two cwsDebug lines in server.mjs.
 *
 * Records every CWS request/response (PIN removed) in memory and in
 * tmp/cws-debug.jsonl, prints one console line per meaningful exchange,
 * and serves /debug/* routes on the bridge (127.0.0.1 only).
 */

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOG_DIR = path.join(__dirname, "..", "tmp");
const LOG_FILE = path.join(LOG_DIR, "cws-debug.jsonl");
const MAX_ENTRIES = 300;

const exchanges = [];

function enabled() {
  return String(process.env.PAYMENT_DEBUG || "1") !== "0";
}

function redact(value) {
  if (Array.isArray(value)) return value.map(redact);
  if (!value || typeof value !== "object") return value;
  const out = {};
  for (const [key, val] of Object.entries(value)) {
    if (/^(pin|ssl_pin|password)$/i.test(key)) {
      out[key] = "***";
    } else if (key === "signatureBitmap" && val && typeof val === "object") {
      out[key] = { format: val.format, data: `<${String(val.data || "").length} chars>` };
    } else {
      out[key] = redact(val);
    }
  }
  return out;
}

function block(response) {
  const data = response?.data;
  return data?.paymentGatewayCommand || data?.cardReaderCommand || data || {};
}

function consoleLine(entry) {
  const b = block(entry.response);
  const tx = b.paymentTransactionData;
  const events = Array.isArray(b.eventQueue)
    ? b.eventQueue.map((e) => e.statusDetails).filter(Boolean)
    : [];
  const isPoll = entry.method === "getPaymentTransactionStatus";
  if (isPoll && !b.completed && !b.requiredInformation && events.length === 0) return;

  const parts = [`[cws] ${entry.method}`, `${entry.ms}ms`];
  if (entry.error) parts.push(`ERROR ${entry.error}`);
  if (b.completed !== undefined) parts.push(`completed=${b.completed}`);
  if (events.length) parts.push(`events=${events.join(",")}`);
  if (b.requiredInformation) parts.push(`NEEDS=${b.requiredInformation.join(",")}`);
  if (tx) {
    parts.push(`result=${tx.result}`);
    if (tx.errors?.length) parts.push(`errors=${tx.errors.join(" / ")}`);
    if (tx.cardEntryType) parts.push(`entry=${tx.cardEntryType}`);
    if (tx.iccCvmr) parts.push(`cvm=${tx.iccCvmr}`);
    if (tx.id) parts.push(`id=${tx.id}`);
  }
  console.log(parts.join(" "));
}

function store(entry) {
  exchanges.push(entry);
  if (exchanges.length > MAX_ENTRIES) exchanges.shift();
  consoleLine(entry);
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.appendFileSync(LOG_FILE, `${JSON.stringify(entry)}\n`);
  } catch {
    /* logging must never break a payment */
  }
}

export function installCwsDebug(client) {
  if (!enabled()) return;
  const originalSend = client.send.bind(client);
  client.send = async (command, options) => {
    const started = Date.now();
    const entry = {
      at: new Date(started).toISOString(),
      method: command?.method,
      requestId: command?.requestId,
      request: redact(command)
    };
    try {
      const response = await originalSend(command, options);
      entry.ms = Date.now() - started;
      entry.response = redact(response);
      store(entry);
      return response;
    } catch (err) {
      entry.ms = Date.now() - started;
      entry.error = err.message;
      store(entry);
      throw err;
    }
  };
  console.log(`[pax-bridge] debug on: CWS traffic logged to ${LOG_FILE}`);
}

function todayYmd() {
  const d = new Date();
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
}

export async function handleDebugRoute(req, res, { cws, sendJson, readJsonBody, mapError }) {
  if (!enabled()) return false;
  const url = new URL(req.url || "/", "http://127.0.0.1");
  const { pathname, searchParams } = url;
  if (!pathname.startsWith("/debug/")) return false;

  try {
    if (req.method === "GET" && pathname === "/debug/log") {
      const limit = Math.max(1, Math.min(Number(searchParams.get("limit")) || 20, MAX_ENTRIES));
      const skipPolls = searchParams.get("polls") !== "1";
      const rows = exchanges.filter(
        (e) =>
          !skipPolls ||
          e.method !== "getPaymentTransactionStatus" ||
          block(e.response).completed ||
          block(e.response).requiredInformation
      );
      sendJson(res, 200, { success: true, count: rows.length, entries: rows.slice(-limit) });
      return true;
    }

    if (req.method === "GET" && pathname === "/debug/history") {
      sendJson(res, 200, { success: true, count: cws.history.length, results: cws.history });
      return true;
    }

    if (req.method === "GET" && pathname === "/debug/pending") {
      sendJson(res, 200, {
        success: true,
        active_transaction: cws.activeLabel,
        active_chan_id: cws.activeChanId,
        pending_input: cws.pendingInput
      });
      return true;
    }

    if (req.method === "GET" && pathname === "/debug/lookup") {
      const result = await cws.searchTransactions({
        last4: searchParams.get("last4"),
        beginDate: searchParams.get("from") || (searchParams.get("last4") ? null : todayYmd()),
        endDate: searchParams.get("to") || (searchParams.get("last4") ? null : todayYmd()),
        transId: searchParams.get("id"),
        utcDate: searchParams.get("utc")
      });
      sendJson(res, 200, result);
      return true;
    }

    if (req.method === "POST" && pathname === "/debug/reset-reader") {
      await readJsonBody(req);
      sendJson(res, 200, await cws.resetReader());
      return true;
    }

    if (req.method === "POST" && pathname === "/debug/clear") {
      await readJsonBody(req);
      exchanges.length = 0;
      cws.history.length = 0;
      sendJson(res, 200, { success: true });
      return true;
    }
  } catch (err) {
    const mapped = mapError(err);
    sendJson(res, mapped.status, mapped.body);
    return true;
  }

  sendJson(res, 404, { success: false, message: "Unknown debug route" });
  return true;
}
