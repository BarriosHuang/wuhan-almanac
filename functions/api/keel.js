/*
 * Cloudflare Pages Function: /api/keel
 * Authenticated event-sourced sync, deterministic daily materialization,
 * and arbitrary date-range CSV / JSON export backed by Cloudflare D1.
 */

const VALID_FIELDS = new Set(["water", "move", "craft", "sleep", "sounding"]);
const VALID_OPS = new Set(["delta", "reset", "set", "migrate"]);
const VALID_SOUNDINGS = new Set(["shallow", "cruise", "deep"]);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SHANGHAI_OFFSET_MS = 8 * 3600 * 1000;

function toShanghaiDay(epochMs) {
  return new Date(epochMs + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10);
}

function toShanghaiIso(epochMs) {
  return new Date(epochMs + SHANGHAI_OFFSET_MS).toISOString().slice(0, 19) + "+08:00";
}

function clamp(n, min, max) {
  return Math.max(min, Math.min(max, n));
}

async function sha256Hex(input) {
  const data = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", data);
  const bytes = new Uint8Array(digest);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

function timingSafeEqualStr(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) {
    diff |= ab[i] ^ bb[i];
  }
  return diff === 0;
}

function parseCookie(cookieHeader, name) {
  if (!cookieHeader) return null;
  const parts = cookieHeader.split(";");
  for (let i = 0; i < parts.length; i++) {
    const kv = parts[i].trim();
    const eq = kv.indexOf("=");
    if (eq > 0 && kv.slice(0, eq) === name) {
      return decodeURIComponent(kv.slice(eq + 1));
    }
  }
  return null;
}

async function authenticate(request, env) {
  const secret = env && env.KEEL_AUTH_TOKEN ? String(env.KEEL_AUTH_TOKEN).trim() : "";
  if (!secret) {
    return { ok: false, status: 503, error: "auth_not_configured", cookieHash: null, fromHeader: false };
  }
  const expectedHash = await sha256Hex("keel-v1:" + secret);

  const authHeader = request.headers.get("authorization") || "";
  let rawToken = null;
  if (authHeader.toLowerCase().startsWith("bearer ")) {
    rawToken = authHeader.slice(7).trim();
  } else if (request.headers.get("x-keel-token")) {
    rawToken = request.headers.get("x-keel-token").trim();
  }

  if (rawToken) {
    const candidateHash = await sha256Hex("keel-v1:" + rawToken);
    if (timingSafeEqualStr(candidateHash, expectedHash)) {
      return { ok: true, status: 200, error: null, cookieHash: expectedHash, fromHeader: true };
    }
    return { ok: false, status: 401, error: "unauthorized", cookieHash: null, fromHeader: false };
  }

  const cookieVal = parseCookie(request.headers.get("cookie") || "", "keel_auth");
  if (cookieVal && timingSafeEqualStr(cookieVal, expectedHash)) {
    return { ok: true, status: 200, error: null, cookieHash: expectedHash, fromHeader: false };
  }

  return { ok: false, status: 401, error: "unauthorized", cookieHash: null, fromHeader: false };
}

function buildCookieHeader(cookieHash) {
  return (
    "keel_auth=" +
    encodeURIComponent(cookieHash) +
    "; Path=/api/keel; HttpOnly; Secure; SameSite=Lax; Max-Age=31536000"
  );
}

function jsonResponse(body, status = 200, extraHeaders = {}) {
  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store"
  });
  for (const [k, v] of Object.entries(extraHeaders)) {
    if (v !== undefined && v !== null) headers.set(k, v);
  }
  return new Response(JSON.stringify(body), { status, headers });
}

function csvCell(val) {
  if (val === null || val === undefined) return "";
  const s = String(val);
  if (/[",\r\n]/.test(s)) {
    return '"' + s.replace(/"/g, '""') + '"';
  }
  return s;
}

function rowsToCsv(columns, rows, withBom) {
  const lines = [columns.join(",")];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    lines.push(columns.map((c) => csvCell(r[c])).join(","));
  }
  return (withBom ? "\uFEFF" : "") + lines.join("\r\n") + "\r\n";
}

function foldDayEvents(dayDate, rows) {
  let water = 0;
  let hasRealWater = false;
  let move = 0;
  let hasRealMove = false;
  let craft = 0;
  let hasRealCraft = false;
  let sleep = 0;
  let hasRealSleep = false;
  let sounding = "cruise";
  let hasRealSounding = false;
  let firstTs = null;
  let lastTs = null;

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const ts = Number(row.event_ts_ms);
    if (firstTs === null || ts < firstTs) firstTs = ts;
    if (lastTs === null || ts > lastTs) lastTs = ts;

    const field = row.field;
    const op = row.op;
    const vInt = row.value_int === null || row.value_int === undefined ? null : Number(row.value_int);
    const dInt = Number(row.delta_int) || 0;
    const vTxt = row.value_text === null || row.value_text === undefined ? null : String(row.value_text);

    if (field === "water") {
      if (op === "migrate") {
        if (!hasRealWater && vInt !== null) {
          water = Math.max(water, clamp(vInt, 0, 4));
        }
      } else if (op === "delta") {
        hasRealWater = true;
        water = clamp(water + (dInt || 1), 0, 4);
      } else if (op === "reset") {
        hasRealWater = true;
        water = 0;
      } else if (op === "set" && vInt !== null) {
        hasRealWater = true;
        water = clamp(vInt, 0, 4);
      }
    } else if (field === "move") {
      if (op === "migrate") {
        if (!hasRealMove && vInt === 1) move = 1;
      } else if (op === "set" && vInt !== null) {
        hasRealMove = true;
        move = vInt ? 1 : 0;
      }
    } else if (field === "craft") {
      if (op === "migrate") {
        if (!hasRealCraft && vInt === 1) craft = 1;
      } else if (op === "set" && vInt !== null) {
        hasRealCraft = true;
        craft = vInt ? 1 : 0;
      }
    } else if (field === "sleep") {
      if (op === "migrate") {
        if (!hasRealSleep && vInt === 1) sleep = 1;
      } else if (op === "set" && vInt !== null) {
        hasRealSleep = true;
        sleep = vInt ? 1 : 0;
      }
    } else if (field === "sounding") {
      if (vTxt && VALID_SOUNDINGS.has(vTxt)) {
        if (op === "migrate") {
          if (!hasRealSounding) sounding = vTxt;
        } else if (op === "set") {
          hasRealSounding = true;
          sounding = vTxt;
        }
      }
    }
  }

  return {
    day_date: dayDate,
    water,
    move,
    craft,
    sleep,
    sounding,
    event_count: rows.length,
    first_event_ts_ms: firstTs,
    last_event_ts_ms: lastTs,
    updated_time_cst: toShanghaiIso(Date.now())
  };
}

function formatDailyApiRow(row, dayDate) {
  if (!row) {
    return {
      dayDate,
      water: 0,
      move: false,
      craft: false,
      sleep: false,
      sounding: "cruise",
      eventCount: 0,
      firstEventCst: null,
      lastEventCst: null,
      updatedTimeCst: null
    };
  }
  return {
    dayDate: row.day_date,
    water: Number(row.water) || 0,
    move: Boolean(row.move),
    craft: Boolean(row.craft),
    sleep: Boolean(row.sleep),
    sounding: row.sounding || "cruise",
    eventCount: Number(row.event_count) || 0,
    firstEventCst: row.first_event_ts_ms ? toShanghaiIso(Number(row.first_event_ts_ms)) : null,
    lastEventCst: row.last_event_ts_ms ? toShanghaiIso(Number(row.last_event_ts_ms)) : null,
    updatedTimeCst: row.updated_time_cst || null
  };
}

async function recomputeDays(db, daySet) {
  const summaries = {};
  for (const dayDate of daySet) {
    const res = await db
      .prepare(
        "SELECT event_id, day_date, event_ts_ms, field, op, delta_int, value_int, value_text " +
          "FROM keel_events WHERE day_date = ? ORDER BY event_ts_ms ASC, event_id ASC"
      )
      .bind(dayDate)
      .all();
    const rows = (res && res.results) || [];
    if (rows.length === 0) continue;
    const folded = foldDayEvents(dayDate, rows);
    await db
      .prepare(
        "INSERT OR REPLACE INTO keel_daily " +
          "(day_date, water, move, craft, sleep, sounding, event_count, first_event_ts_ms, last_event_ts_ms, updated_time_cst) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      )
      .bind(
        folded.day_date,
        folded.water,
        folded.move,
        folded.craft,
        folded.sleep,
        folded.sounding,
        folded.event_count,
        folded.first_event_ts_ms,
        folded.last_event_ts_ms,
        folded.updated_time_cst
      )
      .run();
    summaries[dayDate] = formatDailyApiRow(folded, dayDate);
  }
  return summaries;
}

function sanitizeEvent(raw, fallbackDeviceId, fallbackDeviceLabel, nowMs) {
  if (!raw || typeof raw !== "object") return null;
  const eventId = String(raw.eventId || "").trim().slice(0, 96);
  const field = String(raw.field || "").trim();
  const op = String(raw.op || "").trim();
  if (!eventId || !VALID_FIELDS.has(field) || !VALID_OPS.has(op)) return null;

  let tsMs = Number(raw.tsMs);
  if (!Number.isFinite(tsMs) || tsMs < 946684800000 || tsMs > nowMs + 86400000) {
    tsMs = nowMs;
  }
  tsMs = Math.round(tsMs);

  let dayDate = toShanghaiDay(tsMs);
  if (op === "migrate" && typeof raw.dayDate === "string" && DATE_RE.test(raw.dayDate)) {
    dayDate = raw.dayDate;
  }

  const deviceId = String(raw.deviceId || fallbackDeviceId || "dev_unknown").trim().slice(0, 48);
  const deviceLabel = String(raw.deviceLabel || fallbackDeviceLabel || "").trim().slice(0, 32);

  let deltaInt = 0;
  let valueInt = null;
  let valueText = null;

  if (field === "water") {
    if (op === "delta") {
      deltaInt = clamp(Math.round(Number(raw.deltaInt) || 1), -4, 4);
      valueInt = raw.valueInt != null ? clamp(Math.round(Number(raw.valueInt) || 0), 0, 4) : null;
    } else if (op === "reset") {
      deltaInt = 0;
      valueInt = 0;
    } else {
      valueInt = clamp(Math.round(Number(raw.valueInt) || 0), 0, 4);
    }
  } else if (field === "sounding") {
    const candidate = String(raw.valueText || "").trim();
    if (!VALID_SOUNDINGS.has(candidate)) return null;
    valueText = candidate;
  } else {
    valueInt = raw.valueInt ? 1 : 0;
  }

  return {
    event_id: eventId,
    day_date: dayDate,
    event_ts_ms: tsMs,
    event_time_cst: toShanghaiIso(tsMs),
    received_ts_ms: nowMs,
    device_id: deviceId,
    device_label: deviceLabel,
    field,
    op,
    delta_int: deltaInt,
    value_int: valueInt,
    value_text: valueText
  };
}

export async function onRequestPost(context) {
  const { request, env } = context;
  if (!env || !env.DB) {
    return jsonResponse({ ok: false, error: "db_not_bound" }, 503);
  }

  const auth = await authenticate(request, env);
  if (!auth.ok) {
    return jsonResponse({ ok: false, error: auth.error }, auth.status);
  }

  let body;
  try {
    body = await request.json();
  } catch (e) {
    return jsonResponse({ ok: false, error: "invalid_json" }, 400);
  }

  const nowMs = Date.now();
  const serverDay = toShanghaiDay(nowMs);
  const deviceId = String((body && body.deviceId) || "dev_unknown").trim().slice(0, 48);
  const deviceLabel = String((body && body.deviceLabel) || "").trim().slice(0, 32);
  const rawEvents = Array.isArray(body && body.events) ? body.events.slice(0, 200) : [];

  const validEvents = [];
  const acceptedIds = [];
  const touchedDays = new Set();

  for (let i = 0; i < rawEvents.length; i++) {
    const ev = sanitizeEvent(rawEvents[i], deviceId, deviceLabel, nowMs);
    if (ev) {
      validEvents.push(ev);
      acceptedIds.push(ev.event_id);
      touchedDays.add(ev.day_date);
    }
  }

  try {
    if (validEvents.length > 0) {
      const insertStmt = env.DB.prepare(
        "INSERT OR IGNORE INTO keel_events " +
          "(event_id, day_date, event_ts_ms, event_time_cst, received_ts_ms, device_id, device_label, field, op, delta_int, value_int, value_text) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      );
      const batch = validEvents.map((e) =>
        insertStmt.bind(
          e.event_id,
          e.day_date,
          e.event_ts_ms,
          e.event_time_cst,
          e.received_ts_ms,
          e.device_id,
          e.device_label,
          e.field,
          e.op,
          e.delta_int,
          e.value_int,
          e.value_text
        )
      );
      await env.DB.batch(batch);
    }

    const daysMap = await recomputeDays(env.DB, touchedDays);
    const targetDay =
      body && typeof body.day === "string" && DATE_RE.test(body.day) ? body.day : serverDay;

    let today = daysMap[targetDay];
    if (!today) {
      const row = await env.DB.prepare("SELECT * FROM keel_daily WHERE day_date = ?")
        .bind(targetDay)
        .first();
      today = formatDailyApiRow(row, targetDay);
    }

    const extraHeaders = auth.fromHeader && auth.cookieHash
      ? { "set-cookie": buildCookieHeader(auth.cookieHash) }
      : {};

    return jsonResponse(
      {
        ok: true,
        timezone: "Asia/Shanghai",
        serverDay,
        acceptedIds,
        today,
        days: daysMap
      },
      200,
      extraHeaders
    );
  } catch (err) {
    return jsonResponse({ ok: false, error: "db_error", detail: String(err && err.message ? err.message : err) }, 500);
  }
}

export async function onRequestGet(context) {
  const { request, env } = context;
  if (!env || !env.DB) {
    return jsonResponse({ ok: false, error: "db_not_bound" }, 503);
  }

  const auth = await authenticate(request, env);
  if (!auth.ok) {
    return jsonResponse({ ok: false, error: auth.error }, auth.status);
  }

  const url = new URL(request.url);
  const nowMs = Date.now();
  const todayStr = toShanghaiDay(nowMs);
  const defaultFrom = toShanghaiDay(nowMs - 29 * 86400 * 1000);

  let from = url.searchParams.get("from") || defaultFrom;
  let to = url.searchParams.get("to") || todayStr;
  if (!DATE_RE.test(from)) from = defaultFrom;
  if (!DATE_RE.test(to)) to = todayStr;
  if (from > to) {
    const tmp = from;
    from = to;
    to = tmp;
  }

  const typeParam = (url.searchParams.get("type") || "daily").toLowerCase();
  const type = typeParam === "events" || typeParam === "both" ? typeParam : "daily";
  const format = (url.searchParams.get("format") || "json").toLowerCase() === "csv" ? "csv" : "json";
  const download = url.searchParams.get("download") === "1";

  const extraHeaders = auth.fromHeader && auth.cookieHash
    ? { "set-cookie": buildCookieHeader(auth.cookieHash) }
    : {};

  try {
    let dailyRows = [];
    let eventRows = [];

    if (type === "daily" || type === "both") {
      const res = await env.DB.prepare(
        "SELECT day_date, water, move, craft, sleep, sounding, event_count, first_event_ts_ms, last_event_ts_ms, updated_time_cst " +
          "FROM keel_daily WHERE day_date >= ? AND day_date <= ? ORDER BY day_date ASC"
      )
        .bind(from, to)
        .all();
      dailyRows = (res && res.results) || [];
    }

    if (type === "events" || type === "both") {
      const res = await env.DB.prepare(
        "SELECT event_id, day_date, event_time_cst, event_ts_ms, received_ts_ms, device_id, device_label, field, op, delta_int, value_int, value_text " +
          "FROM keel_events WHERE day_date >= ? AND day_date <= ? ORDER BY event_ts_ms ASC, event_id ASC"
      )
        .bind(from, to)
        .all();
      eventRows = (res && res.results) || [];
    }

    if (format === "csv") {
      const csvType = type === "events" ? "events" : "daily";
      let csvText;
      if (csvType === "events") {
        csvText = rowsToCsv(
          [
            "event_id",
            "day_date",
            "event_time_cst",
            "event_ts_ms",
            "received_ts_ms",
            "device_id",
            "device_label",
            "field",
            "op",
            "delta_int",
            "value_int",
            "value_text"
          ],
          eventRows,
          download
        );
      } else {
        const mapped = dailyRows.map((r) => ({
          day_date: r.day_date,
          water_cups: r.water,
          move_done: r.move,
          craft_done: r.craft,
          sleep_done: r.sleep,
          sounding: r.sounding,
          event_count: r.event_count,
          first_event_cst: r.first_event_ts_ms ? toShanghaiIso(Number(r.first_event_ts_ms)) : "",
          last_event_cst: r.last_event_ts_ms ? toShanghaiIso(Number(r.last_event_ts_ms)) : "",
          updated_time_cst: r.updated_time_cst || ""
        }));
        csvText = rowsToCsv(
          [
            "day_date",
            "water_cups",
            "move_done",
            "craft_done",
            "sleep_done",
            "sounding",
            "event_count",
            "first_event_cst",
            "last_event_cst",
            "updated_time_cst"
          ],
          mapped,
          download
        );
      }

      const headers = new Headers({
        "content-type": "text/csv; charset=utf-8",
        "cache-control": "no-store",
        ...extraHeaders
      });
      if (download) {
        headers.set(
          "content-disposition",
          'attachment; filename="wuhan-almanac-' + csvType + "-" + from + "_to_" + to + '.csv"'
        );
      }
      return new Response(csvText, { status: 200, headers });
    }

    const payload = {
      ok: true,
      timezone: "Asia/Shanghai",
      from,
      to,
      type
    };
    if (type === "daily" || type === "both") {
      payload.daily = dailyRows.map((r) => formatDailyApiRow(r, r.day_date));
    }
    if (type === "events" || type === "both") {
      payload.events = eventRows;
    }

    if (download) {
      extraHeaders["content-disposition"] =
        'attachment; filename="wuhan-almanac-' + type + "-" + from + "_to_" + to + '.json"';
    }
    return jsonResponse(payload, 200, extraHeaders);
  } catch (err) {
    return jsonResponse({ ok: false, error: "db_error", detail: String(err && err.message ? err.message : err) }, 500);
  }
}
