/*
 * Cloudflare Pages Function: /api/keel (v2 Generic Metric & Multi-Terminal Engine)
 *
 * - Supports 50-100+ personal life/work metrics driven by D1 `metric_defs`
 * - Data types: integer | float | boolean | enum | text
 * - Aggregation modes: sum | last | max | min | avg | count
 * - Multi-terminal registry (`terminal_devices`) & board-scoped sync (`board_id`)
 * - 100% backwards-compatible with v1 Keelbook clients (`today`, `keel_daily`, `type=daily`)
 * - Exports: daily (v1 classic), metrics_daily (long table), wide_daily (pivoted table),
 *   events (raw event log), meta (registry + terminals), both (full JSON archive)
 */

const VALID_DATA_TYPES = new Set(["integer", "float", "boolean", "enum", "text"]);
const VALID_AGG_MODES = new Set(["sum", "last", "max", "min", "avg", "count"]);
const VALID_OPS = new Set(["delta", "reset", "set", "migrate"]);
const CORE_KEEL_KEYS = new Set(["water", "move", "craft", "sleep", "sounding"]);
const METRIC_KEY_RE = /^[a-z][a-z0-9_]{1,47}$/;
const BOARD_ID_RE = /^[a-z0-9_-]{1,32}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SHANGHAI_OFFSET_MS = 8 * 3600 * 1000;
const HEARTBEAT_THROTTLE_MS = 15 * 60 * 1000;

const BUILTIN_DEFS = {
  sounding: {
    metric_key: "sounding",
    label_zh: "测深状态",
    category: "mind",
    data_type: "enum",
    unit: "",
    agg_mode: "last",
    default_json: '"cruise"',
    min_num: null,
    max_num: null,
    step_num: null,
    enum_json: '["shallow","cruise","deep"]',
    boards_json: '["home","work"]',
    sort_order: 5,
    active: 1
  },
  water: {
    metric_key: "water",
    label_zh: "饮水 · 四刻",
    category: "health",
    data_type: "integer",
    unit: "杯",
    agg_mode: "sum",
    default_json: "0",
    min_num: 0,
    max_num: 4,
    step_num: 1,
    enum_json: null,
    boards_json: '["home"]',
    sort_order: 10,
    active: 1
  },
  move: {
    metric_key: "move",
    label_zh: "动身 · 江风",
    category: "health",
    data_type: "boolean",
    unit: "",
    agg_mode: "last",
    default_json: "false",
    min_num: 0,
    max_num: 1,
    step_num: 1,
    enum_json: null,
    boards_json: '["home"]',
    sort_order: 20,
    active: 1
  },
  craft: {
    metric_key: "craft",
    label_zh: "留白 · 亲手",
    category: "mind",
    data_type: "boolean",
    unit: "",
    agg_mode: "last",
    default_json: "false",
    min_num: 0,
    max_num: 1,
    step_num: 1,
    enum_json: null,
    boards_json: '["home"]',
    sort_order: 30,
    active: 1
  },
  sleep: {
    metric_key: "sleep",
    label_zh: "止键 · 早息",
    category: "life",
    data_type: "boolean",
    unit: "",
    agg_mode: "last",
    default_json: "false",
    min_num: 0,
    max_num: 1,
    step_num: 1,
    enum_json: null,
    boards_json: '["home"]',
    sort_order: 40,
    active: 1
  }
};

function toShanghaiDay(epochMs) {
  return new Date(epochMs + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10);
}

function toShanghaiIso(epochMs) {
  return new Date(epochMs + SHANGHAI_OFFSET_MS).toISOString().slice(0, 19) + "+08:00";
}

function safeJsonParse(raw, fallback) {
  if (raw === null || raw === undefined || raw === "") return fallback;
  try {
    return JSON.parse(raw);
  } catch (e) {
    return fallback;
  }
}

function roundDecimal(n, digits = 4) {
  if (!Number.isFinite(n)) return null;
  const f = Math.pow(10, digits);
  return Math.round(n * f) / f;
}

function applyBounds(val, def) {
  if (val === null || val === undefined || !Number.isFinite(Number(val))) return null;
  let n = Number(val);
  if (def.min_num !== null && def.min_num !== undefined && Number.isFinite(Number(def.min_num))) {
    n = Math.max(Number(def.min_num), n);
  }
  if (def.max_num !== null && def.max_num !== undefined && Number.isFinite(Number(def.max_num))) {
    n = Math.min(Number(def.max_num), n);
  }
  if (def.data_type === "integer" || def.data_type === "boolean") {
    return Math.round(n);
  }
  return roundDecimal(n, 4);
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

function formatMetricDefApi(def) {
  return {
    metricKey: def.metric_key,
    labelZh: def.label_zh,
    category: def.category || "life",
    dataType: def.data_type,
    unit: def.unit || "",
    aggMode: def.agg_mode,
    defaultVal: safeJsonParse(def.default_json, null),
    minNum: def.min_num === null || def.min_num === undefined ? null : Number(def.min_num),
    maxNum: def.max_num === null || def.max_num === undefined ? null : Number(def.max_num),
    stepNum: def.step_num === null || def.step_num === undefined ? null : Number(def.step_num),
    enumValues: safeJsonParse(def.enum_json, null),
    boards: safeJsonParse(def.boards_json, ["home"]),
    sortOrder: Number(def.sort_order) || 100,
    active: Boolean(def.active),
    updatedTimeCst: def.updated_time_cst || null
  };
}

async function loadMetricDefsMap(db) {
  const map = {};
  for (const [k, v] of Object.entries(BUILTIN_DEFS)) {
    map[k] = { ...v };
  }
  const res = await db
    .prepare("SELECT * FROM metric_defs ORDER BY sort_order ASC, metric_key ASC")
    .all();
  const rows = (res && res.results) || [];
  for (let i = 0; i < rows.length; i++) {
    map[rows[i].metric_key] = rows[i];
  }
  return map;
}

function inferAutoDef(ev, nowCst) {
  let dataType = "text";
  if (ev.value_text !== null && ev.value_text !== undefined && ev.value_num === null && ev.delta_num === 0) {
    dataType = "text";
  } else if (ev.op === "delta" || ev.delta_num !== 0) {
    dataType = Number.isInteger(ev.delta_num) && (ev.value_num === null || Number.isInteger(ev.value_num))
      ? "integer"
      : "float";
  } else if (ev.value_num !== null && ev.value_num !== undefined) {
    dataType = Number.isInteger(ev.value_num) ? "integer" : "float";
  }
  const aggMode = ev.op === "delta" ? "sum" : "last";
  const defaultJson = aggMode === "sum" ? "0" : "null";
  return {
    metric_key: ev.field,
    label_zh: ev.field,
    category: "custom",
    data_type: dataType,
    unit: ev.unit || "",
    agg_mode: aggMode,
    default_json: defaultJson,
    min_num: aggMode === "sum" ? 0 : null,
    max_num: null,
    step_num: aggMode === "sum" ? 1 : null,
    enum_json: null,
    boards_json: JSON.stringify([ev.board_id || "home"]),
    sort_order: 200,
    active: 1,
    updated_time_cst: nowCst
  };
}

function sanitizeEvent(raw, fallbackDeviceId, fallbackDeviceLabel, fallbackBoardId, nowMs) {
  if (!raw || typeof raw !== "object") return null;
  const eventId = String(raw.eventId || "").trim().slice(0, 96);
  const metricKey = String(raw.metric || raw.metricKey || raw.field || "").trim().toLowerCase();
  const op = String(raw.op || "set").trim().toLowerCase();
  if (!eventId || !METRIC_KEY_RE.test(metricKey) || !VALID_OPS.has(op)) return null;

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
  let boardId = String(raw.boardId || raw.board || fallbackBoardId || "home").trim().toLowerCase();
  if (!BOARD_ID_RE.test(boardId)) boardId = "home";

  const unit = String(raw.unit || "").trim().slice(0, 16);
  const note = raw.note !== undefined && raw.note !== null ? String(raw.note).trim().slice(0, 160) : null;

  // Normalize numeric / boolean / text payload cleanly across v1 and v2 formats
  let deltaNum = 0;
  let valueNum = null;
  let valueText = null;

  const rawDelta = raw.deltaNum !== undefined ? raw.deltaNum : raw.delta !== undefined ? raw.delta : raw.deltaInt;
  if (rawDelta !== undefined && rawDelta !== null && rawDelta !== "" && Number.isFinite(Number(rawDelta))) {
    deltaNum = roundDecimal(Number(rawDelta), 4);
  }

  const rawVal = raw.valueNum !== undefined
    ? raw.valueNum
    : raw.value !== undefined
      ? raw.value
      : raw.valueInt !== undefined
        ? raw.valueInt
        : undefined;

  if (typeof rawVal === "boolean") {
    valueNum = rawVal ? 1 : 0;
  } else if (typeof rawVal === "number" && Number.isFinite(rawVal)) {
    valueNum = roundDecimal(rawVal, 4);
  } else if (typeof rawVal === "string" && rawVal.trim() !== "") {
    valueText = rawVal.trim().slice(0, 240);
  }

  if (raw.valueText !== undefined && raw.valueText !== null && String(raw.valueText).trim() !== "") {
    valueText = String(raw.valueText).trim().slice(0, 240);
  }

  if (op === "delta" && deltaNum === 0) {
    deltaNum = 1;
  }
  if (op === "reset") {
    deltaNum = 0;
    if (valueNum === null) valueNum = 0;
  }

  const deltaInt = Math.round(deltaNum);
  const valueInt = valueNum !== null ? Math.round(valueNum) : null;

  return {
    event_id: eventId,
    day_date: dayDate,
    event_ts_ms: tsMs,
    event_time_cst: toShanghaiIso(tsMs),
    received_ts_ms: nowMs,
    device_id: deviceId,
    device_label: deviceLabel,
    field: metricKey,
    op,
    delta_int: deltaInt,
    delta_num: deltaNum,
    value_int: valueInt,
    value_num: valueNum,
    value_text: valueText,
    unit,
    board_id: boardId,
    note
  };
}

function getRowNum(row) {
  if (row.value_num !== null && row.value_num !== undefined && Number.isFinite(Number(row.value_num))) {
    return Number(row.value_num);
  }
  if (row.value_int !== null && row.value_int !== undefined && Number.isFinite(Number(row.value_int))) {
    return Number(row.value_int);
  }
  return null;
}

function getRowDelta(row) {
  if (row.delta_num !== null && row.delta_num !== undefined && Number(row.delta_num) !== 0) {
    return Number(row.delta_num);
  }
  if (row.delta_int !== null && row.delta_int !== undefined && Number(row.delta_int) !== 0) {
    return Number(row.delta_int);
  }
  return 0;
}

function foldMetricEvents(dayDate, def, rows) {
  const defaultVal = safeJsonParse(def.default_json, null);
  const enumAllowed = Array.isArray(safeJsonParse(def.enum_json, null))
    ? new Set(safeJsonParse(def.enum_json, null))
    : null;

  const isNumericType = def.data_type === "integer" || def.data_type === "float";
  const isBoolType = def.data_type === "boolean";
  const isTextType = def.data_type === "enum" || def.data_type === "text";

  let hasReal = false;
  let curNum = isNumericType
    ? (typeof defaultVal === "number" ? defaultVal : 0)
    : isBoolType
      ? (defaultVal ? 1 : 0)
      : null;
  let curText = isTextType
    ? (defaultVal !== null && defaultVal !== undefined ? String(defaultVal) : null)
    : null;

  // Track active samples for sum/max/min/avg/count statistics
  let samples = [];
  let firstTs = null;
  let lastTs = null;
  let lastDeviceId = null;

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const ts = Number(row.event_ts_ms);
    if (firstTs === null || ts < firstTs) firstTs = ts;
    if (lastTs === null || ts > lastTs) {
      lastTs = ts;
      lastDeviceId = row.device_id || lastDeviceId;
    }

    const op = row.op;
    const vNum = getRowNum(row);
    const dNum = getRowDelta(row);
    const vTxt = row.value_text !== null && row.value_text !== undefined ? String(row.value_text) : null;

    if (isBoolType) {
      if (op === "migrate") {
        if (!hasReal && vNum === 1) curNum = 1;
      } else if (op === "reset") {
        hasReal = true;
        curNum = defaultVal ? 1 : 0;
        samples = [];
      } else if (op === "set" && vNum !== null) {
        hasReal = true;
        curNum = vNum ? 1 : 0;
        samples.push(curNum);
      }
      continue;
    }

    if (isTextType) {
      if (op === "reset") {
        hasReal = true;
        curText = defaultVal !== null && defaultVal !== undefined ? String(defaultVal) : null;
        samples = [];
      } else if (vTxt !== null && (!enumAllowed || enumAllowed.has(vTxt))) {
        if (op === "migrate") {
          if (!hasReal) curText = vTxt;
        } else {
          hasReal = true;
          curText = vTxt;
          samples.push(1);
        }
      }
      continue;
    }

    // Numeric metrics (integer / float) across sum | last | max | min | avg | count
    if (def.agg_mode === "sum") {
      if (op === "migrate") {
        if (!hasReal && vNum !== null) {
          const b = applyBounds(vNum, def);
          curNum = curNum === null ? b : Math.max(curNum, b);
          samples = [curNum];
        }
      } else if (op === "reset") {
        hasReal = true;
        curNum = typeof defaultVal === "number" ? defaultVal : 0;
        samples = [];
      } else if (op === "delta") {
        hasReal = true;
        const step = dNum !== 0 ? dNum : (def.step_num || 1);
        curNum = applyBounds((curNum || 0) + step, def);
        samples.push(step);
      } else if (op === "set" && vNum !== null) {
        hasReal = true;
        curNum = applyBounds(vNum, def);
        samples = [curNum];
      }
    } else if (def.agg_mode === "last") {
      if (op === "migrate") {
        if (!hasReal && vNum !== null) {
          curNum = applyBounds(vNum, def);
          samples = [curNum];
        }
      } else if (op === "reset") {
        hasReal = true;
        curNum = typeof defaultVal === "number" ? defaultVal : null;
        samples = [];
      } else if (op === "delta") {
        hasReal = true;
        const step = dNum !== 0 ? dNum : (def.step_num || 1);
        curNum = applyBounds((curNum || 0) + step, def);
        samples.push(curNum);
      } else if (op === "set" && vNum !== null) {
        hasReal = true;
        curNum = applyBounds(vNum, def);
        samples.push(curNum);
      }
    } else {
      // max | min | avg | count
      if (op === "migrate") {
        if (!hasReal && vNum !== null) {
          samples = [applyBounds(vNum, def)];
        }
      } else if (op === "reset") {
        hasReal = true;
        samples = [];
      } else if (op === "set" && vNum !== null) {
        hasReal = true;
        samples.push(applyBounds(vNum, def));
      } else if (op === "delta") {
        hasReal = true;
        const step = dNum !== 0 ? dNum : (def.step_num || 1);
        samples.push(applyBounds(step, def));
      }
    }
  }

  let minNum = null;
  let maxNum = null;
  let sumNum = null;
  let lastNum = null;
  let primaryNum = curNum;

  if ((isNumericType || isBoolType) && samples.length > 0) {
    minNum = samples[0];
    maxNum = samples[0];
    sumNum = 0;
    for (let s = 0; s < samples.length; s++) {
      const val = samples[s];
      if (val < minNum) minNum = val;
      if (val > maxNum) maxNum = val;
      sumNum += val;
    }
    sumNum = roundDecimal(sumNum, 4);
    lastNum = samples[samples.length - 1];

    if (def.agg_mode === "max") primaryNum = maxNum;
    else if (def.agg_mode === "min") primaryNum = minNum;
    else if (def.agg_mode === "avg") primaryNum = roundDecimal(sumNum / samples.length, 4);
    else if (def.agg_mode === "count") primaryNum = samples.length;
  } else if (def.agg_mode === "count") {
    primaryNum = samples.length;
  }

  if (isNumericType && primaryNum !== null && def.agg_mode !== "avg" && def.agg_mode !== "count") {
    primaryNum = applyBounds(primaryNum, def);
  }

  return {
    day_date: dayDate,
    metric_key: def.metric_key,
    data_type: def.data_type,
    agg_mode: def.agg_mode,
    unit: def.unit || "",
    value_num: isTextType && def.agg_mode !== "count" ? null : primaryNum,
    value_text: isTextType ? curText : null,
    sample_count: samples.length,
    event_count: rows.length,
    min_num: minNum,
    max_num: maxNum,
    sum_num: def.agg_mode === "sum" ? primaryNum : sumNum,
    last_num: isNumericType ? (def.agg_mode === "sum" ? primaryNum : lastNum) : null,
    first_event_ts_ms: firstTs,
    last_event_ts_ms: lastTs,
    last_device_id: lastDeviceId,
    updated_time_cst: toShanghaiIso(Date.now())
  };
}

function typedMetricValue(row, def) {
  if (!row) {
    return def ? safeJsonParse(def.default_json, null) : null;
  }
  const dt = row.data_type || (def && def.data_type) || "text";
  if (dt === "boolean") return Boolean(row.value_num);
  if (dt === "integer") return row.value_num !== null && row.value_num !== undefined ? Math.round(Number(row.value_num)) : null;
  if (dt === "float") return row.value_num !== null && row.value_num !== undefined ? Number(row.value_num) : null;
  if (row.agg_mode === "count") return Number(row.value_num) || 0;
  return row.value_text !== undefined ? row.value_text : null;
}

function formatMetricStateApi(row, def) {
  return {
    metricKey: def.metric_key,
    labelZh: def.label_zh,
    category: def.category || "life",
    dataType: def.data_type,
    aggMode: def.agg_mode,
    unit: def.unit || "",
    value: typedMetricValue(row, def),
    sampleCount: row ? Number(row.sample_count) || 0 : 0,
    eventCount: row ? Number(row.event_count) || 0 : 0,
    min: row && row.min_num !== null && row.min_num !== undefined ? Number(row.min_num) : null,
    max: row && row.max_num !== null && row.max_num !== undefined ? Number(row.max_num) : null,
    firstEventCst: row && row.first_event_ts_ms ? toShanghaiIso(Number(row.first_event_ts_ms)) : null,
    lastEventCst: row && row.last_event_ts_ms ? toShanghaiIso(Number(row.last_event_ts_ms)) : null,
    lastDeviceId: row ? row.last_device_id || null : null,
    updatedTimeCst: row ? row.updated_time_cst || null : null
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

async function syncClassicKeelDaily(db, dayDate) {
  const res = await db
    .prepare(
      "SELECT metric_key, value_num, value_text, event_count, first_event_ts_ms, last_event_ts_ms " +
        "FROM metric_daily WHERE day_date = ? AND metric_key IN ('water','move','craft','sleep','sounding')"
    )
    .bind(dayDate)
    .all();
  const rows = (res && res.results) || [];
  if (rows.length === 0) return null;

  let water = 0;
  let move = 0;
  let craft = 0;
  let sleep = 0;
  let sounding = "cruise";
  let eventCount = 0;
  let firstTs = null;
  let lastTs = null;

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    eventCount += Number(r.event_count) || 0;
    if (r.first_event_ts_ms != null && (firstTs === null || Number(r.first_event_ts_ms) < firstTs)) {
      firstTs = Number(r.first_event_ts_ms);
    }
    if (r.last_event_ts_ms != null && (lastTs === null || Number(r.last_event_ts_ms) > lastTs)) {
      lastTs = Number(r.last_event_ts_ms);
    }
    if (r.metric_key === "water") water = Math.round(Number(r.value_num) || 0);
    else if (r.metric_key === "move") move = r.value_num ? 1 : 0;
    else if (r.metric_key === "craft") craft = r.value_num ? 1 : 0;
    else if (r.metric_key === "sleep") sleep = r.value_num ? 1 : 0;
    else if (r.metric_key === "sounding" && r.value_text) sounding = r.value_text;
  }

  const updatedCst = toShanghaiIso(Date.now());
  await db
    .prepare(
      "INSERT OR REPLACE INTO keel_daily " +
        "(day_date, water, move, craft, sleep, sounding, event_count, first_event_ts_ms, last_event_ts_ms, updated_time_cst) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    )
    .bind(dayDate, water, move, craft, sleep, sounding, eventCount, firstTs, lastTs, updatedCst)
    .run();

  return formatDailyApiRow(
    {
      day_date: dayDate,
      water,
      move,
      craft,
      sleep,
      sounding,
      event_count: eventCount,
      first_event_ts_ms: firstTs,
      last_event_ts_ms: lastTs,
      updated_time_cst: updatedCst
    },
    dayDate
  );
}

async function recomputeTouchedMetrics(db, touchedPairs, defsMap) {
  const touchedCoreDays = new Set();
  for (const pairKey of touchedPairs) {
    const sep = pairKey.indexOf("|");
    const dayDate = pairKey.slice(0, sep);
    const metricKey = pairKey.slice(sep + 1);
    const def = defsMap[metricKey];
    if (!def) continue;

    const res = await db
      .prepare(
        "SELECT event_id, day_date, event_ts_ms, device_id, field, op, delta_int, delta_num, value_int, value_num, value_text " +
          "FROM keel_events WHERE day_date = ? AND field = ? ORDER BY event_ts_ms ASC, event_id ASC"
      )
      .bind(dayDate, metricKey)
      .all();
    const rows = (res && res.results) || [];
    if (rows.length === 0) continue;

    const folded = foldMetricEvents(dayDate, def, rows);
    await db
      .prepare(
        "INSERT OR REPLACE INTO metric_daily " +
          "(day_date, metric_key, data_type, agg_mode, unit, value_num, value_text, sample_count, event_count, " +
          "min_num, max_num, sum_num, last_num, first_event_ts_ms, last_event_ts_ms, last_device_id, updated_time_cst) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      )
      .bind(
        folded.day_date,
        folded.metric_key,
        folded.data_type,
        folded.agg_mode,
        folded.unit,
        folded.value_num,
        folded.value_text,
        folded.sample_count,
        folded.event_count,
        folded.min_num,
        folded.max_num,
        folded.sum_num,
        folded.last_num,
        folded.first_event_ts_ms,
        folded.last_event_ts_ms,
        folded.last_device_id,
        folded.updated_time_cst
      )
      .run();

    if (CORE_KEEL_KEYS.has(metricKey)) {
      touchedCoreDays.add(dayDate);
    }
  }

  const classicDays = {};
  for (const dayDate of touchedCoreDays) {
    const summary = await syncClassicKeelDaily(db, dayDate);
    if (summary) classicDays[dayDate] = summary;
  }
  return classicDays;
}

async function maybeUpsertTerminalDevice(db, deviceId, deviceLabel, boardId, forceWrite, nowMs) {
  if (!deviceId || deviceId === "dev_unknown") return;
  const existing = await db
    .prepare("SELECT device_label, board_id, last_seen_ts_ms, first_seen_cst FROM terminal_devices WHERE device_id = ?")
    .bind(deviceId)
    .first();
  const nowCst = toShanghaiIso(nowMs);
  if (!existing) {
    await db
      .prepare(
        "INSERT OR REPLACE INTO terminal_devices " +
          "(device_id, device_label, board_id, subscribed_metrics_json, first_seen_cst, last_seen_cst, last_seen_ts_ms) " +
          "VALUES (?, ?, ?, NULL, ?, ?, ?)"
      )
      .bind(deviceId, deviceLabel, boardId, nowCst, nowCst, nowMs)
      .run();
    return;
  }
  const changed = existing.device_label !== deviceLabel || existing.board_id !== boardId;
  const stale = nowMs - Number(existing.last_seen_ts_ms || 0) >= HEARTBEAT_THROTTLE_MS;
  if (forceWrite || changed || stale) {
    await db
      .prepare(
        "UPDATE terminal_devices SET device_label = ?, board_id = ?, last_seen_cst = ?, last_seen_ts_ms = ? WHERE device_id = ?"
      )
      .bind(deviceLabel, boardId, nowCst, nowMs, deviceId)
      .run();
  }
}

async function handleUpsertMetrics(db, body, extraHeaders) {
  const list = Array.isArray(body && body.metrics) ? body.metrics.slice(0, 100) : [];
  if (list.length === 0) {
    return jsonResponse({ ok: false, error: "empty_metrics_list" }, 400, extraHeaders);
  }
  const nowCst = toShanghaiIso(Date.now());
  const upserted = [];
  const stmts = [];
  const stmt = db.prepare(
    "INSERT OR REPLACE INTO metric_defs " +
      "(metric_key, label_zh, category, data_type, unit, agg_mode, default_json, min_num, max_num, step_num, enum_json, boards_json, sort_order, active, updated_time_cst) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  );

  for (let i = 0; i < list.length; i++) {
    const m = list[i];
    if (!m || typeof m !== "object") continue;
    const key = String(m.metricKey || m.metric_key || "").trim().toLowerCase();
    const dataType = String(m.dataType || m.data_type || "float").trim().toLowerCase();
    const aggMode = String(m.aggMode || m.agg_mode || (dataType === "integer" ? "sum" : "last")).trim().toLowerCase();
    if (!METRIC_KEY_RE.test(key) || !VALID_DATA_TYPES.has(dataType) || !VALID_AGG_MODES.has(aggMode)) {
      continue;
    }
    const labelZh = String(m.labelZh || m.label_zh || key).trim().slice(0, 48);
    const category = String(m.category || "life").trim().slice(0, 24);
    const unit = String(m.unit || "").trim().slice(0, 16);
    const defaultVal = m.defaultVal !== undefined ? m.defaultVal : m.default_val !== undefined ? m.default_val : null;
    const defaultJson = JSON.stringify(defaultVal);
    const minNum = m.minNum !== undefined && m.minNum !== null && Number.isFinite(Number(m.minNum)) ? Number(m.minNum) : null;
    const maxNum = m.maxNum !== undefined && m.maxNum !== null && Number.isFinite(Number(m.maxNum)) ? Number(m.maxNum) : null;
    const stepNum = m.stepNum !== undefined && m.stepNum !== null && Number.isFinite(Number(m.stepNum)) ? Number(m.stepNum) : null;
    const enumVals = Array.isArray(m.enumValues) ? m.enumValues.map((s) => String(s).trim()).filter(Boolean) : null;
    const enumJson = enumVals && enumVals.length > 0 ? JSON.stringify(enumVals) : null;
    const boards = Array.isArray(m.boards) && m.boards.length > 0
      ? m.boards.map((b) => String(b).trim().toLowerCase()).filter((b) => BOARD_ID_RE.test(b))
      : ["home"];
    const boardsJson = JSON.stringify(boards.length > 0 ? boards : ["home"]);
    const sortOrder = Number.isFinite(Number(m.sortOrder)) ? Math.round(Number(m.sortOrder)) : 100;
    const active = m.active === false || m.active === 0 ? 0 : 1;

    stmts.push(
      stmt.bind(
        key, labelZh, category, dataType, unit, aggMode, defaultJson,
        minNum, maxNum, stepNum, enumJson, boardsJson, sortOrder, active, nowCst
      )
    );
    upserted.push(key);
  }

  if (stmts.length === 0) {
    return jsonResponse({ ok: false, error: "no_valid_metrics" }, 400, extraHeaders);
  }
  await db.batch(stmts);
  const defsMap = await loadMetricDefsMap(db);
  return jsonResponse(
    {
      ok: true,
      upserted,
      metricDefs: upserted.map((k) => formatMetricDefApi(defsMap[k]))
    },
    200,
    extraHeaders
  );
}

function selectMetricKeysForBoard(defsMap, boardId, explicitKeys, categoryFilter) {
  if (explicitKeys && explicitKeys.length > 0) {
    return explicitKeys.filter((k) => Boolean(defsMap[k]));
  }
  const list = Object.values(defsMap)
    .filter((d) => {
      if (!d.active) return false;
      if (categoryFilter && d.category !== categoryFilter) return false;
      if (boardId && boardId !== "all") {
        const boards = safeJsonParse(d.boards_json, ["home"]);
        return Array.isArray(boards) && (boards.includes(boardId) || boards.includes("*"));
      }
      return true;
    })
    .sort((a, b) => (Number(a.sort_order) - Number(b.sort_order)) || a.metric_key.localeCompare(b.metric_key));
  return list.map((d) => d.metric_key);
}

async function loadBoardConfig(db, boardId) {
  try {
    const row = await db
      .prepare("SELECT board_id, config_json, updated_ts_ms, updated_time_cst, updated_device_id FROM board_configs WHERE board_id = ?")
      .bind(boardId)
      .first();
    if (!row) return null;
    return {
      boardId: row.board_id,
      data: safeJsonParse(row.config_json, {}),
      updatedTsMs: Number(row.updated_ts_ms) || 0,
      updatedTimeCst: row.updated_time_cst || null,
      updatedDeviceId: row.updated_device_id || ""
    };
  } catch (e) {
    return null;
  }
}

async function maybeUpsertBoardConfig(db, boardId, incoming, deviceId, nowMs) {
  if (!incoming || typeof incoming !== "object") return null;
  const dataObj = incoming.data && typeof incoming.data === "object" ? incoming.data : incoming;
  let serialized = "";
  try {
    serialized = JSON.stringify(dataObj);
  } catch (e) {
    return null;
  }
  if (!serialized || serialized.length > 16384) return null;
  const incomingTs = Number.isFinite(Number(incoming.updatedTsMs)) && Number(incoming.updatedTsMs) > 0
    ? Math.round(Number(incoming.updatedTsMs))
    : nowMs;
  try {
    const existing = await db
      .prepare("SELECT updated_ts_ms FROM board_configs WHERE board_id = ?")
      .bind(boardId)
      .first();
    if (existing && Number(existing.updated_ts_ms || 0) > incomingTs) {
      return await loadBoardConfig(db, boardId);
    }
    const nowCst = toShanghaiIso(incomingTs);
    await db
      .prepare(
        "INSERT OR REPLACE INTO board_configs (board_id, config_json, updated_ts_ms, updated_time_cst, updated_device_id) " +
          "VALUES (?, ?, ?, ?, ?)"
      )
      .bind(boardId, serialized, incomingTs, nowCst, deviceId || "")
      .run();
    return {
      boardId,
      data: dataObj,
      updatedTsMs: incomingTs,
      updatedTimeCst: nowCst,
      updatedDeviceId: deviceId || ""
    };
  } catch (e) {
    return null;
  }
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
  const extraHeaders = auth.fromHeader && auth.cookieHash
    ? { "set-cookie": buildCookieHeader(auth.cookieHash) }
    : {};

  let body;
  try {
    body = await request.json();
  } catch (e) {
    return jsonResponse({ ok: false, error: "invalid_json" }, 400, extraHeaders);
  }

  try {
    if (body && body.action === "upsert_metrics") {
      return await handleUpsertMetrics(env.DB, body, extraHeaders);
    }

    const nowMs = Date.now();
    const nowCst = toShanghaiIso(nowMs);
    const serverDay = toShanghaiDay(nowMs);
    const deviceId = String((body && body.deviceId) || "dev_unknown").trim().slice(0, 48);
    const deviceLabel = String((body && body.deviceLabel) || "").trim().slice(0, 32);
    let boardId = String((body && (body.board || body.boardId)) || "home").trim().toLowerCase();
    if (!BOARD_ID_RE.test(boardId)) boardId = "home";

    const rawEvents = Array.isArray(body && body.events) ? body.events.slice(0, 200) : [];
    const defsMap = await loadMetricDefsMap(env.DB);

    const validEvents = [];
    const acceptedIds = [];
    const touchedPairs = new Set();
    const autoNewDefs = [];

    for (let i = 0; i < rawEvents.length; i++) {
      const ev = sanitizeEvent(rawEvents[i], deviceId, deviceLabel, boardId, nowMs);
      if (!ev) continue;
      if (!defsMap[ev.field]) {
        const inferred = inferAutoDef(ev, nowCst);
        defsMap[ev.field] = inferred;
        autoNewDefs.push(inferred);
      }
      if (!ev.unit && defsMap[ev.field] && defsMap[ev.field].unit) {
        ev.unit = defsMap[ev.field].unit;
      }
      validEvents.push(ev);
      acceptedIds.push(ev.event_id);
      touchedPairs.add(ev.day_date + "|" + ev.field);
    }

    if (autoNewDefs.length > 0) {
      const defStmt = env.DB.prepare(
        "INSERT OR IGNORE INTO metric_defs " +
          "(metric_key, label_zh, category, data_type, unit, agg_mode, default_json, min_num, max_num, step_num, enum_json, boards_json, sort_order, active, updated_time_cst) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      );
      await env.DB.batch(
        autoNewDefs.map((d) =>
          defStmt.bind(
            d.metric_key, d.label_zh, d.category, d.data_type, d.unit, d.agg_mode,
            d.default_json, d.min_num, d.max_num, d.step_num, d.enum_json, d.boards_json,
            d.sort_order, d.active, d.updated_time_cst
          )
        )
      );
    }

    if (validEvents.length > 0) {
      const insertStmt = env.DB.prepare(
        "INSERT OR IGNORE INTO keel_events " +
          "(event_id, day_date, event_ts_ms, event_time_cst, received_ts_ms, device_id, device_label, field, op, delta_int, delta_num, value_int, value_num, value_text, unit, board_id, note) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      );
      await env.DB.batch(
        validEvents.map((e) =>
          insertStmt.bind(
            e.event_id, e.day_date, e.event_ts_ms, e.event_time_cst, e.received_ts_ms,
            e.device_id, e.device_label, e.field, e.op, e.delta_int, e.delta_num,
            e.value_int, e.value_num, e.value_text, e.unit, e.board_id, e.note
          )
        )
      );
    }

    const classicDays = await recomputeTouchedMetrics(env.DB, touchedPairs, defsMap);
    await maybeUpsertTerminalDevice(env.DB, deviceId, deviceLabel, boardId, validEvents.length > 0, nowMs);

    let boardConfig = null;
    if (body && body.boardConfig && typeof body.boardConfig === "object") {
      boardConfig = await maybeUpsertBoardConfig(env.DB, boardId, body.boardConfig, deviceId, nowMs);
    }
    if (!boardConfig) {
      boardConfig = await loadBoardConfig(env.DB, boardId);
    }

    const targetDay =
      body && typeof body.day === "string" && DATE_RE.test(body.day) ? body.day : serverDay;

    // Backwards-compatible `today` object
    let today = classicDays[targetDay];
    if (!today) {
      const row = await env.DB.prepare("SELECT * FROM keel_daily WHERE day_date = ?")
        .bind(targetDay)
        .first();
      today = formatDailyApiRow(row, targetDay);
    }

    // Generic board-scoped or requested `metrics` map for targetDay
    const requestedMetricKeys = Array.isArray(body && body.metrics)
      ? body.metrics.map((k) => String(k).trim().toLowerCase()).filter((k) => METRIC_KEY_RE.test(k))
      : null;
    const activeKeys = selectMetricKeysForBoard(defsMap, boardId, requestedMetricKeys, null);

    const dayMetricRes = await env.DB.prepare("SELECT * FROM metric_daily WHERE day_date = ?")
      .bind(targetDay)
      .all();
    const dayMetricRows = (dayMetricRes && dayMetricRes.results) || [];
    const dayRowByKey = {};
    for (let i = 0; i < dayMetricRows.length; i++) {
      dayRowByKey[dayMetricRows[i].metric_key] = dayMetricRows[i];
    }

    const metricsMap = {};
    for (let i = 0; i < activeKeys.length; i++) {
      const mk = activeKeys[i];
      metricsMap[mk] = formatMetricStateApi(dayRowByKey[mk] || null, defsMap[mk]);
    }

    return jsonResponse(
      {
        ok: true,
        timezone: "Asia/Shanghai",
        serverDay,
        board: boardId,
        acceptedIds,
        today,
        metrics: metricsMap,
        boardConfig,
        days: classicDays
      },
      200,
      extraHeaders
    );
  } catch (err) {
    return jsonResponse(
      { ok: false, error: "db_error", detail: String(err && err.message ? err.message : err) },
      500,
      extraHeaders
    );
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

  const extraHeaders = auth.fromHeader && auth.cookieHash
    ? { "set-cookie": buildCookieHeader(auth.cookieHash) }
    : {};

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
  const allowedTypes = new Set(["daily", "metrics_daily", "wide_daily", "events", "meta", "both"]);
  const type = allowedTypes.has(typeParam) ? typeParam : "daily";
  const format = (url.searchParams.get("format") || "json").toLowerCase() === "csv" ? "csv" : "json";
  const download = url.searchParams.get("download") === "1";

  const metricsParam = url.searchParams.get("metrics") || "";
  const explicitMetrics = metricsParam
    ? metricsParam.split(",").map((s) => s.trim().toLowerCase()).filter((s) => METRIC_KEY_RE.test(s))
    : null;
  const categoryFilter = (url.searchParams.get("category") || "").trim() || null;
  const boardParam = (url.searchParams.get("board") || "").trim().toLowerCase();
  const boardFilter = boardParam && BOARD_ID_RE.test(boardParam) ? boardParam : null;
  const deviceFilter = (url.searchParams.get("device") || "").trim() || null;

  try {
    const defsMap = await loadMetricDefsMap(env.DB);
    const orderedDefs = Object.values(defsMap).sort(
      (a, b) => (Number(a.sort_order) - Number(b.sort_order)) || a.metric_key.localeCompare(b.metric_key)
    );

    if (type === "meta") {
      const devRes = await env.DB.prepare(
        "SELECT * FROM terminal_devices ORDER BY last_seen_ts_ms DESC"
      ).all();
      let boardConfigs = [];
      try {
        const bcRes = await env.DB.prepare(
          "SELECT board_id, config_json, updated_ts_ms, updated_time_cst, updated_device_id FROM board_configs ORDER BY board_id ASC"
        ).all();
        boardConfigs = ((bcRes && bcRes.results) || []).map((r) => ({
          boardId: r.board_id,
          data: safeJsonParse(r.config_json, {}),
          updatedTsMs: Number(r.updated_ts_ms) || 0,
          updatedTimeCst: r.updated_time_cst || null,
          updatedDeviceId: r.updated_device_id || ""
        }));
      } catch (e) {}
      return jsonResponse(
        {
          ok: true,
          timezone: "Asia/Shanghai",
          metricDefs: orderedDefs.map(formatMetricDefApi),
          devices: (devRes && devRes.results) || [],
          boardConfigs
        },
        200,
        extraHeaders
      );
    }

    const filteredKeys = selectMetricKeysForBoard(
      defsMap,
      boardFilter || "all",
      explicitMetrics,
      categoryFilter
    );
    const filteredKeySet = new Set(filteredKeys);

    let classicDailyRows = [];
    let metricDailyRows = [];
    let eventRows = [];
    let deviceRows = [];

    if (type === "daily" || type === "both") {
      const res = await env.DB.prepare(
        "SELECT day_date, water, move, craft, sleep, sounding, event_count, first_event_ts_ms, last_event_ts_ms, updated_time_cst " +
          "FROM keel_daily WHERE day_date >= ? AND day_date <= ? ORDER BY day_date ASC"
      )
        .bind(from, to)
        .all();
      classicDailyRows = (res && res.results) || [];
    }

    if (type === "metrics_daily" || type === "wide_daily" || type === "both") {
      const res = await env.DB.prepare(
        "SELECT * FROM metric_daily WHERE day_date >= ? AND day_date <= ? ORDER BY day_date ASC, metric_key ASC"
      )
        .bind(from, to)
        .all();
      const allRows = (res && res.results) || [];
      metricDailyRows = (explicitMetrics || categoryFilter || boardFilter)
        ? allRows.filter((r) => filteredKeySet.has(r.metric_key))
        : allRows;
    }

    if (type === "events" || type === "both") {
      const res = await env.DB.prepare(
        "SELECT event_id, day_date, event_time_cst, event_ts_ms, received_ts_ms, device_id, device_label, board_id, " +
          "field AS metric_key, op, delta_int, delta_num, value_int, value_num, value_text, unit, note " +
          "FROM keel_events WHERE day_date >= ? AND day_date <= ? ORDER BY event_ts_ms ASC, event_id ASC"
      )
        .bind(from, to)
        .all();
      let allEvs = (res && res.results) || [];
      if (explicitMetrics || categoryFilter || boardFilter) {
        allEvs = allEvs.filter((r) => filteredKeySet.has(r.metric_key));
      }
      if (deviceFilter) {
        allEvs = allEvs.filter((r) => r.device_id === deviceFilter || r.device_label === deviceFilter);
      }
      eventRows = allEvs;
    }

    if (type === "both") {
      const devRes = await env.DB.prepare(
        "SELECT * FROM terminal_devices ORDER BY last_seen_ts_ms DESC"
      ).all();
      deviceRows = (devRes && devRes.results) || [];
    }

    // CSV formatting across all export shapes
    if (format === "csv") {
      let csvText = "";
      let csvLabel = type;

      if (type === "events") {
        csvText = rowsToCsv(
          [
            "event_id", "day_date", "event_time_cst", "event_ts_ms", "received_ts_ms",
            "device_id", "device_label", "board_id", "metric_key", "op",
            "delta_num", "value_num", "value_text", "unit", "note"
          ],
          eventRows,
          download
        );
      } else if (type === "metrics_daily") {
        const mapped = metricDailyRows.map((r) => {
          const def = defsMap[r.metric_key];
          return {
            day_date: r.day_date,
            metric_key: r.metric_key,
            label_zh: def ? def.label_zh : r.metric_key,
            category: def ? def.category : "",
            data_type: r.data_type,
            agg_mode: r.agg_mode,
            value: typedMetricValue(r, def),
            unit: r.unit || (def ? def.unit : ""),
            sample_count: r.sample_count,
            event_count: r.event_count,
            min_num: r.min_num,
            max_num: r.max_num,
            sum_num: r.sum_num,
            first_event_cst: r.first_event_ts_ms ? toShanghaiIso(Number(r.first_event_ts_ms)) : "",
            last_event_cst: r.last_event_ts_ms ? toShanghaiIso(Number(r.last_event_ts_ms)) : "",
            last_device_id: r.last_device_id || "",
            updated_time_cst: r.updated_time_cst || ""
          };
        });
        csvText = rowsToCsv(
          [
            "day_date", "metric_key", "label_zh", "category", "data_type", "agg_mode",
            "value", "unit", "sample_count", "event_count", "min_num", "max_num", "sum_num",
            "first_event_cst", "last_event_cst", "last_device_id", "updated_time_cst"
          ],
          mapped,
          download
        );
      } else if (type === "wide_daily") {
        const byDay = {};
        const seenKeys = new Set(filteredKeys);
        for (let i = 0; i < metricDailyRows.length; i++) {
          const r = metricDailyRows[i];
          if (!byDay[r.day_date]) byDay[r.day_date] = { day_date: r.day_date };
          const def = defsMap[r.metric_key];
          byDay[r.day_date][r.metric_key] = typedMetricValue(r, def);
          seenKeys.add(r.metric_key);
        }
        const metricCols = Array.from(seenKeys).sort((a, b) => {
          const da = defsMap[a];
          const db = defsMap[b];
          return ((da ? Number(da.sort_order) : 999) - (db ? Number(db.sort_order) : 999)) || a.localeCompare(b);
        });
        const wideRows = Object.keys(byDay).sort().map((d) => byDay[d]);
        csvText = rowsToCsv(["day_date", ...metricCols], wideRows, download);
      } else {
        // Classic v1 daily CSV (100% backwards-compatible column names)
        csvLabel = "daily";
        const mapped = classicDailyRows.map((r) => ({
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
            "day_date", "water_cups", "move_done", "craft_done", "sleep_done",
            "sounding", "event_count", "first_event_cst", "last_event_cst", "updated_time_cst"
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
          'attachment; filename="wuhan-almanac-' + csvLabel + "-" + from + "_to_" + to + '.csv"'
        );
      }
      return new Response(csvText, { status: 200, headers });
    }

    // JSON response
    const payload = {
      ok: true,
      timezone: "Asia/Shanghai",
      from,
      to,
      type
    };
    if (type === "daily" || type === "both") {
      payload.daily = classicDailyRows.map((r) => formatDailyApiRow(r, r.day_date));
    }
    if (type === "metrics_daily" || type === "both") {
      payload.metricDaily = metricDailyRows.map((r) => ({
        dayDate: r.day_date,
        ...formatMetricStateApi(r, defsMap[r.metric_key] || {
          metric_key: r.metric_key,
          label_zh: r.metric_key,
          category: "custom",
          data_type: r.data_type,
          agg_mode: r.agg_mode,
          unit: r.unit,
          default_json: "null"
        })
      }));
    }
    if (type === "wide_daily") {
      const byDay = {};
      for (let i = 0; i < metricDailyRows.length; i++) {
        const r = metricDailyRows[i];
        if (!byDay[r.day_date]) byDay[r.day_date] = { day_date: r.day_date };
        byDay[r.day_date][r.metric_key] = typedMetricValue(r, defsMap[r.metric_key]);
      }
      payload.wideDaily = Object.keys(byDay).sort().map((d) => byDay[d]);
    }
    if (type === "events" || type === "both") {
      payload.events = eventRows;
    }
    if (type === "both") {
      payload.metricDefs = orderedDefs.map(formatMetricDefApi);
      payload.devices = deviceRows;
    }

    if (download) {
      extraHeaders["content-disposition"] =
        'attachment; filename="wuhan-almanac-' + type + "-" + from + "_to_" + to + '.json"';
    }
    return jsonResponse(payload, 200, extraHeaders);
  } catch (err) {
    return jsonResponse(
      { ok: false, error: "db_error", detail: String(err && err.message ? err.message : err) },
      500,
      extraHeaders
    );
  }
}
