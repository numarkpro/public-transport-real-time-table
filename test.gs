// ================================================================
// Transit Board — Google Apps Script Backend
// Деплой: Extensions → Apps Script → Deploy → New deployment
//         Type: Web App, Execute as: Me, Who has access: Anyone
// После деплоя скопируй URL и вставь в index.html (APPS_SCRIPT_URL)
// ================================================================


const STOPS_JSON = JSON.stringify({
  "stops": [
    { "id": "2091", "name": "Ikšķiles iela", "direction": "← no centra", "street": "Prūšu iela" },
    { "id": "2081", "name": "Prūšu iela",    "direction": "→ uz centru",  "street": "Prūšu iela" },
    { "id": "0652", "name": "Mobilitātes punkts Ķengarags", "direction": "→ uz Dārziņi", "street": "Višķu iela" },
    { "id": "",     "name": "Šķirotava",     "direction": "",             "street": "Lokomotīves iela" },
    { "id": "0201", "name": "Ikšķiles iela", "direction": "← no centra",  "street": "Latgales iela" },
    { "id": "0202", "name": "Ikšķiles iela", "direction": "→ uz centru",  "street": "Latgales iela" },
    { "id": "3258", "name": "Ikšķiles iela", "direction": "← no centra",  "street": "Latgales iela" },
    { "id": "3261", "name": "Ikšķiles iela", "direction": "→ uz centru",  "street": "Latgales iela" }
  ]
});


const API_URL  = "https://www.stops.lt/rigaapp/read.php";
const VIVI_URL = "https://trainmap.vivi.lv/api/trainGraph";
const RIGA_TZ  = "Europe/Riga";

const GTFS_URL = "https://www.vivi.lv/uploads/GTFS.zip";
const VIVI_LIVE_URLS = [
  VIVI_URL,
  "https://trainmap.pv.lv/api/trainGraph"
];


// ── Entry point ─────────────────────────────────────────────
function doGet(e) {
  const action = (e && e.parameter && e.parameter.action) || "all";

  let result;
  try {
    if (action === "stops")       result = loadStops();
    else if (action === "all")    result = getAllDepartures();
    else if (action === "health") result = { status: "ok", time: Math.floor(Date.now() / 1000) };
    else                          result = { error: "Unknown action: " + action };
  } catch (err) {
    result = { error: err.message };
  }

  return ContentService
    .createTextOutput(JSON.stringify(result))
    .setMimeType(ContentService.MimeType.JSON);
}


// ── Helpers ──────────────────────────────────────────────────
function loadStops() {
  return JSON.parse(STOPS_JSON).stops;
}

// Рижское время в секундах от полуночи.
// Часовой пояс и переход на летнее/зимнее время учитываются автоматически.
function secondsFromMidnight() {
  const now = new Date();
  const parts = Utilities.formatDate(now, RIGA_TZ, "HH:mm:ss").split(":");

  return (
    parseInt(parts[0], 10) * 3600 +
    parseInt(parts[1], 10) * 60 +
    parseInt(parts[2], 10)
  );
}


// ── stops.lt API ─────────────────────────────────────────────
function buildStopRequest(stopId) {
  return {
    url: API_URL + "?stopid=" + encodeURIComponent(stopId) + "&time=" + Date.now(),
    method: "get",
    headers: {
      "Origin-Custom": "stops.lt",
      "Referer":       "https://stops.lt/",
      "User-Agent":    "Mozilla/5.0"
    },
    muteHttpExceptions: true
  };
}


function parseDepartures(rawText) {
  const nowSec = secondsFromMidnight();
  const lines = rawText.trim().split("\n");
  const departures = [];


  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;

    const parts = line.split(",");
    if (parts.length < 6) continue;


    const transportType  = parts[0];
    const route          = parts[1];
    const direction      = parts[2];
    const scheduledSec   = parseInt(parts[3], 10);
    const transportId    = parseInt(parts[4], 10);
    const destination    = parts[5];


    const schedMin = Math.round((scheduledSec - nowSec) / 60);
    if (schedMin < -1) continue;


    departures.push({
      type:          transportType,
      route:         route,
      direction:     direction,
      destination:   destination,
      scheduled_min: schedMin,
      scheduled_sec: scheduledSec,
      transport_id:  transportId
    });
  }


  departures.sort((a, b) => a.scheduled_sec - b.scheduled_sec);
  return departures.slice(0, 10);
}


// ── ViVi trains API ──────────────────────────────────────────
function parseTrainResponse(responseText) {
  const nowSec = secondsFromMidnight();

  try {
    const parsed = JSON.parse(responseText);
    const trains = Array.isArray(parsed)
      ? parsed
      : (parsed && Array.isArray(parsed.data) ? parsed.data : []);
    const departures = [];


    for (const train of trains) {
      const stops = train.stops || [];

      const skiIdx = stops.findIndex(s => (s.title || "").toLowerCase().includes("irotava"));
      if (skiIdx === -1) continue;


      const depIso = stops[skiIdx].departure || "";
      const hhmm   = depIso.length >= 16 ? depIso.substring(11, 16) : "";
      if (!hhmm || !hhmm.includes(":")) continue;


      const h = parseInt(hhmm.substring(0, 2), 10);
      const m = parseInt(hhmm.substring(3, 5), 10);

      const schedSec = h * 3600 + m * 60;
      const schedMin = Math.round((schedSec - nowSec) / 60);
      if (schedMin < -1) continue;


      departures.push({
        type:          "train",
        route:         String(train.train || "?"),
        direction:     train.direction || "",
        destination:   stops.length ? (stops[stops.length - 1].title || "?") : "?",
        origin:        stops.length ? (stops[0].title || "") : "",
        scheduled_min: schedMin,
        scheduled_sec: schedSec,
        transport_id:  0
      });
    }


    departures.sort((a, b) => a.scheduled_sec - b.scheduled_sec);
    return departures.slice(0, 10);
  } catch (e) {
    return { error: e.message };
  }
}


// ── /api/all — параллельные запросы через UrlFetchApp.fetchAll ─
function getAllDepartures() {
  const stops = loadStops();


  // 1. Строим список запросов и запоминаем индекс каждой остановки
  const requests = [];
  const indexMap = [];
  let trainStopIndex = -1;


  for (let i = 0; i < stops.length; i++) {
    const stop   = stops[i];
    const stopId = (stop.id || "").trim();


    if (!stopId) {
      if ((stop.name || "").toLowerCase().includes("irotava")) {
        trainStopIndex = i;
      }
    } else {
      requests.push(buildStopRequest(stopId));
      indexMap.push({ stopIndex: i, type: "bus" });
    }
  }


  // 2. Все обычные остановки через fetchAll
  const responses = requests.length > 0
    ? UrlFetchApp.fetchAll(requests)
    : [];


  // 3. Разбираем ответы автобусов и добавляем поезд отдельно
  const departuresMap = {};


  for (let r = 0; r < responses.length; r++) {
    const { stopIndex } = indexMap[r];
    const resp = responses[r];


    if (resp.getResponseCode() !== 200) {
      departuresMap[stopIndex] = { error: "HTTP " + resp.getResponseCode() };
      continue;
    }


    departuresMap[stopIndex] = parseDepartures(resp.getContentText());
  }


  if (trainStopIndex !== -1) {
    departuresMap[trainStopIndex] = fetchViViWithFallback();
  }


  // 4. Собираем итоговый массив
  const result = stops.map((stop, i) =>
    ({ stop: stop, departures: departuresMap[i] !== undefined ? departuresMap[i] : [] })
  );


  return {
    timestamp: Math.floor(Date.now() / 1000),
    now_sec:   secondsFromMidnight(),
    stops:     result
  };
}


// ── ViVi API request ──────────────────────────────────────────
function fetchViViOnce(request) {
  return UrlFetchApp.fetch(request.url, {
    method: request.method,
    followRedirects: request.followRedirects,
    muteHttpExceptions: request.muteHttpExceptions,
    headers: request.headers
  });
}


function buildViViRequest() {
  return {
    url: VIVI_URL,
    method: "get",
    followRedirects: true,
    muteHttpExceptions: true,
    headers: {
      "Accept": "*/*",
      "Accept-Encoding": "gzip, deflate, br, zstd",
      "Accept-Language": "en-US,en;q=0.9",
      "Content-Type": "application/json",
      "Origin": "https://trainmap.vivi.lv",
      "Referer": "https://trainmap.vivi.lv/",
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36 Edg/157.0.0.0",
      "sec-ch-ua": "\"Not-A.Brand\";v=\"99\", \"Microsoft Edge\";v=\"157\", \"Chromium\";v=\"157\"",
      "sec-ch-ua-mobile": "?0",
      "sec-ch-ua-platform": "\"Windows\"",
      "sec-fetch-dest": "empty",
      "sec-fetch-mode": "cors",
      "sec-fetch-site": "same-origin",
      "Cache-Control": "no-cache"
    }
  };
}


function fetchViViTrainGraph() {
  try {
    let resp = fetchViViOnce(buildViViRequest());
    // A fresh cache-busted request can recover from a cached 403 response.
    if (resp.getResponseCode() === 403) {
      const retry = buildViViRequest();
      retry.url = VIVI_URL;
      resp = fetchViViOnce(retry);
    }

    if (resp.getResponseCode() !== 200) {
      return { error: "HTTP " + resp.getResponseCode() };
    }

    return resp.getContentText();
  } catch (e) {
    return { error: e.message };
  }
}


function fetchTrainGraphLive() {
  const cache = CacheService.getScriptCache();
  const cached = cache.get("vivi_train_graph_live");
  if (cached) return cached;

  for (const liveUrl of VIVI_LIVE_URLS) {
    try {
      const req = buildViViRequest();
      req.url = liveUrl;
      const liveHost = liveUrl.split("/").slice(0, 3).join("/");
      req.headers["Origin"] = liveHost;
      req.headers["Referer"] = liveHost + "/";
      const resp = fetchViViOnce(req);
      if (resp.getResponseCode() === 200) {
        const text = resp.getContentText();
        cache.put("vivi_train_graph_live", text, 300);
        return text;
      }
    } catch (e) {}
  }
  return null;
}


function splitCsvLine(line) {
  const values = [];
  let value = "";
  let quoted = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (quoted && line[i + 1] === '"') {
        value += '"';
        i++;
      } else {
        quoted = !quoted;
      }
    } else if (ch === ',' && !quoted) {
      values.push(value);
      value = "";
    } else {
      value += ch;
    }
  }
  values.push(value);
  return values;
}


function parseGtfsCsv(text) {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (!lines.length) return [];

  const headers = splitCsvLine(lines[0]);
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    const values = splitCsvLine(lines[i]);
    const row = {};
    headers.forEach((header, index) => row[header] = values[index] || "");
    rows.push(row);
  }
  return rows;
}


function gtfsTimeToSec(timeText) {
  const parts = timeText.split(":");
  if (parts.length !== 3) return null;
  const h = parseInt(parts[0], 10);
  const m = parseInt(parts[1], 10);
  const s = parseInt(parts[2], 10);
  if (isNaN(h) || isNaN(m) || isNaN(s)) return null;
  return h * 3600 + m * 60 + s;
}


function fetchGtfsTrainDepartures() {
  const nowSec = secondsFromMidnight();
  const dateKey = Utilities.formatDate(new Date(), RIGA_TZ, "yyyyMMdd");
  const cache = CacheService.getScriptCache();
  const cached = cache.get("gtfs_skirotava_" + dateKey);
  if (cached) return JSON.parse(cached);

  try {
    const resp = UrlFetchApp.fetch(GTFS_URL, {
      muteHttpExceptions: true,
      followRedirects: true,
      headers: { "User-Agent": "Mozilla/5.0" }
    });
    if (resp.getResponseCode() !== 200) {
      return { error: "GTFS HTTP " + resp.getResponseCode() };
    }

    const files = Utilities.unzip(resp.getBlob());
    const textByName = {};
    for (const file of files) {
      textByName[file.getName()] = file.getDataAsString("UTF-8");
    }

    const stops = parseGtfsCsv(textByName["stops.txt"] || "");
    const stopRows = stops.filter(s =>
      (s.stop_name || "").toLowerCase().includes("irotava")
    );
    if (!stopRows.length) return { error: "Šķirotava nav GTFS datos" };

    const stopIds = {};
    stopRows.forEach(s => stopIds[s.stop_id] = true);

    const trips = parseGtfsCsv(textByName["trips.txt"] || "");
    const tripMap = {};
    trips.forEach(t => tripMap[t.trip_id] = t);

    const routes = parseGtfsCsv(textByName["routes.txt"] || "");
    const routeMap = {};
    routes.forEach(r => routeMap[r.route_id] = r);

    const stopTimes = parseGtfsCsv(textByName["stop_times.txt"] || "");
    const departures = [];

    for (const st of stopTimes) {
      if (!stopIds[st.stop_id]) continue;
      const schedSec = gtfsTimeToSec(st.departure_time || st.arrival_time || "");
      if (schedSec === null) continue;

      let schedMin = Math.round((schedSec - nowSec) / 60);
      if (schedSec >= 24 * 3600) {
        schedMin = Math.round((schedSec - nowSec) / 60);
      }
      if (schedMin < -1) continue;

      const trip = tripMap[st.trip_id] || {};
      const route = routeMap[trip.route_id] || {};

      departures.push({
        type: "train",
        route: route.route_short_name || trip.trip_short_name || "?",
        direction: trip.direction_id || "",
        destination: trip.trip_headsign || route.route_long_name || "?",
        origin: "",
        scheduled_min: schedMin,
        scheduled_sec: schedSec,
        transport_id: 0
      });
    }

    departures.sort((a, b) => a.scheduled_min - b.scheduled_min);
    const result = departures.slice(0, 10);
    cache.put("gtfs_skirotava_" + dateKey, JSON.stringify(result), 21600);
    return result;
  } catch (e) {
    return { error: e.message };
  }
}


function fetchViViWithFallback() {
  const liveText = fetchTrainGraphLive();
  if (liveText) {
    const parsed = parseTrainResponse(liveText);
    if (!parsed.error && parsed.length) return parsed;
  }
  return [];
}