/*
 * Cloudflare Pages Function: GET /api/data
 * Aggregates Wuhan live weather, air quality (Open-Meteo), and CNY FX rates
 * on Cloudflare's edge so a Kindle in Wuhan only talks to its own Pages origin.
 */

const WMO_CONDITIONS = {
  0: "晴",
  1: "大部晴",
  2: "多云",
  3: "阴",
  45: "雾",
  48: "冻雾",
  51: "微雨",
  53: "细雨",
  55: "密雨",
  56: "冻毛雨",
  57: "冻细雨",
  61: "小雨",
  63: "中雨",
  65: "大雨",
  66: "小冻雨",
  67: "冻雨",
  71: "小雪",
  73: "中雪",
  75: "大雪",
  77: "米雪",
  80: "小阵雨",
  81: "阵雨",
  82: "强阵雨",
  85: "阵雪",
  86: "大阵雪",
  95: "雷阵雨",
  96: "雷雨夹雹",
  99: "强雷雹"
};

function roundNum(val, digits = 0) {
  if (val === null || val === undefined || Number.isNaN(Number(val))) return null;
  const f = Math.pow(10, digits);
  return Math.round(Number(val) * f) / f;
}

function windCompass(deg) {
  if (deg === null || deg === undefined || Number.isNaN(Number(deg))) return "";
  const dirs = ["北", "东北", "东", "东南", "南", "西南", "西", "西北"];
  return dirs[Math.floor(((Number(deg) % 360) + 360 + 22.5) / 45) % 8];
}

function beaufortLevel(kmh) {
  if (kmh === null || kmh === undefined || Number.isNaN(Number(kmh))) return 0;
  const bounds = [1, 6, 12, 20, 29, 39, 50, 62, 75, 89, 103, 118];
  for (let i = 0; i < bounds.length; i++) {
    if (Number(kmh) < bounds[i]) return i;
  }
  return 12;
}

function aqiLabel(aqi) {
  if (aqi === null || aqi === undefined) return "—";
  if (aqi <= 50) return "优";
  if (aqi <= 100) return "良";
  if (aqi <= 150) return "轻度";
  if (aqi <= 200) return "中度";
  return "重度";
}

function wuhanCue(temp, feelsLike, humidity, code, maxPop) {
  const isRain = (code >= 51 && code <= 67) || (code >= 80 && code <= 82) || code >= 95;
  const isSnow = (code >= 71 && code <= 77) || code === 85 || code === 86;
  const isFog = code === 45 || code === 48;

  if (isSnow) return "江城飘雪，路面湿滑，行路缓步保暖。";
  if (isRain) return "今日江城有雨，出门备伞，鞋袜防湿。";
  if (maxPop !== null && maxPop >= 55) return "云脚渐沉，降水概率高，外出宜带折叠伞。";
  if (isFog) return "两江起雾，能见度偏低，晨间出行留神。";
  if (feelsLike !== null && feelsLike >= 34) return "江城暑湿蒸腾，避开午后烈日，多补盐水。";
  if (feelsLike !== null && feelsLike >= 29 && humidity >= 70) return "闷热露点偏高，室内宜通风除湿。";
  if (temp !== null && temp <= 8 && humidity >= 65) return "江风湿冷透骨，出门宜添绒衣护颈。";
  if (temp !== null && temp <= 5) return "冬日清寒，早晚温差大，慎防风寒。";
  if (temp !== null && temp >= 14 && temp <= 25 && (code === 0 || code === 1 || code === 2)) {
    return "江天清朗，温湿适中，宜沿江散步或开窗透气。";
  }
  return "天色平稳，按自己的节奏过完这一日。";
}

async function fetchJson(url, timeoutMs = 4500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { "user-agent": "Wuhan-Almanac-EInk/1.0" }
    });
    if (!res.ok) throw new Error("HTTP " + res.status);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

export async function onRequest() {
  const weatherUrl =
    "https://api.open-meteo.com/v1/forecast?latitude=30.5928&longitude=114.3055" +
    "&current=temperature_2m,apparent_temperature,relative_humidity_2m,surface_pressure,weather_code,wind_speed_10m,wind_direction_10m" +
    "&hourly=temperature_2m,precipitation_probability,weather_code" +
    "&daily=weather_code,temperature_2m_max,temperature_2m_min,sunrise,sunset,precipitation_probability_max" +
    "&timezone=Asia%2FShanghai&forecast_days=5";

  const airUrl =
    "https://air-quality-api.open-meteo.com/v1/air-quality?latitude=30.5928&longitude=114.3055" +
    "&current=us_aqi,pm2_5,pm10&timezone=Asia%2FShanghai";

  const fxUrl = "https://open.er-api.com/v6/latest/CNY";

  const [weatherRes, airRes, fxRes] = await Promise.allSettled([
    fetchJson(weatherUrl, 4500),
    fetchJson(airUrl, 4000),
    fetchJson(fxUrl, 4000)
  ]);

  if (weatherRes.status !== "fulfilled") {
    return new Response(
      JSON.stringify({
        source: "error",
        message: "weather upstream unavailable"
      }),
      {
        status: 503,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store"
        }
      }
    );
  }

  const w = weatherRes.value || {};
  const cur = w.current || {};
  const hr = w.hourly || {};
  const dy = w.daily || {};

  const temp = roundNum(cur.temperature_2m, 0);
  const feelsLike = roundNum(cur.apparent_temperature, 0);
  const humidity = roundNum(cur.relative_humidity_2m, 0);
  const pressure = roundNum(cur.surface_pressure, 0);
  const code = cur.weather_code !== undefined ? Number(cur.weather_code) : 2;
  const windSpeedKmh = roundNum(cur.wind_speed_10m, 1);
  const windDirDeg = roundNum(cur.wind_direction_10m, 0);
  const windLevel = beaufortLevel(windSpeedKmh);
  const windDirText = windLevel === 0 ? "静风" : windCompass(windDirDeg) + "风 " + windLevel + "级";

  // Build 8 key 3-hour slots for today (03, 06, 09, 12, 15, 18, 21, 24->next 00)
  const times = hr.time || [];
  const temps = hr.temperature_2m || [];
  const pops = hr.precipitation_probability || [];
  const hcodes = hr.weather_code || [];

  const todayStr = (dy.time && dy.time[0]) || "";
  const tomorrowStr = (dy.time && dy.time[1]) || "";
  const wantedSlots = [
    { match: todayStr + "T03:00", label: "03" },
    { match: todayStr + "T06:00", label: "06" },
    { match: todayStr + "T09:00", label: "09" },
    { match: todayStr + "T12:00", label: "12" },
    { match: todayStr + "T15:00", label: "15" },
    { match: todayStr + "T18:00", label: "18" },
    { match: todayStr + "T21:00", label: "21" },
    { match: tomorrowStr + "T00:00", label: "24" }
  ];

  const hourly = [];
  for (const slot of wantedSlots) {
    const idx = times.indexOf(slot.match);
    if (idx !== -1) {
      hourly.push({
        label: slot.label,
        temp: roundNum(temps[idx], 0),
        pop: roundNum(pops[idx], 0) || 0,
        code: hcodes[idx] !== undefined ? Number(hcodes[idx]) : code
      });
    }
  }

  const daily = [];
  const dTimes = dy.time || [];
  for (let i = 0; i < Math.min(5, dTimes.length); i++) {
    const dc = dy.weather_code && dy.weather_code[i] !== undefined ? Number(dy.weather_code[i]) : 2;
    daily.push({
      date: dTimes[i],
      code: dc,
      condition: WMO_CONDITIONS[dc] || "多云",
      high: roundNum(dy.temperature_2m_max && dy.temperature_2m_max[i], 0),
      low: roundNum(dy.temperature_2m_min && dy.temperature_2m_min[i], 0),
      pop: roundNum(dy.precipitation_probability_max && dy.precipitation_probability_max[i], 0) || 0,
      sunrise: dy.sunrise && dy.sunrise[i] ? String(dy.sunrise[i]).slice(11, 16) : null,
      sunset: dy.sunset && dy.sunset[i] ? String(dy.sunset[i]).slice(11, 16) : null
    });
  }

  const todayPop = daily[0] ? daily[0].pop : null;

  let air = null;
  if (airRes.status === "fulfilled" && airRes.value && airRes.value.current) {
    const ac = airRes.value.current;
    const aqi = roundNum(ac.us_aqi, 0);
    air = {
      aqi,
      levelText: aqiLabel(aqi),
      pm25: roundNum(ac.pm2_5, 0),
      pm10: roundNum(ac.pm10, 0)
    };
  }

  let fx = null;
  if (fxRes.status === "fulfilled" && fxRes.value && fxRes.value.rates) {
    const r = fxRes.value.rates;
    const usdPerCny = Number(r.USD);
    const eurPerCny = Number(r.EUR);
    const phpPerCny = Number(r.PHP);
    fx = {
      usdCny: usdPerCny > 0 ? roundNum(1 / usdPerCny, 2) : null,
      eurCny: eurPerCny > 0 ? roundNum(1 / eurPerCny, 2) : null,
      cnyPhp: phpPerCny > 0 ? roundNum(phpPerCny, 2) : null
    };
  }

  const payload = {
    source: "live",
    updatedAt: new Date().toISOString(),
    place: "武汉",
    coords: "30°35′N 114°18′E",
    current: {
      temp,
      feelsLike,
      humidity,
      pressure,
      code,
      condition: WMO_CONDITIONS[code] || "多云",
      windSpeedKmh,
      windDirDeg,
      windDirText,
      windLevel,
      cue: wuhanCue(temp, feelsLike, humidity, code, todayPop)
    },
    hourly,
    daily,
    air,
    fx
  };

  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "public, max-age=300, s-maxage=600, stale-while-revalidate=1800",
      "access-control-allow-origin": "*"
    }
  });
}
