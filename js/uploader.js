// Upload naar OneDrive via Microsoft Graph (createUploadSession, hervatbaar, in stukken).
// Deze module kent geen UI en geen MSAL: token, fetch en wachttijd worden meegegeven,
// zodat de logica te testen is met een nepserver.
import { sleep } from "./util.js";

export var GRAPH = "https://graph.microsoft.com/v1.0";
export var UNIT = 320 * 1024;            // Graph eist veelvouden van 320 KiB
export var CHUNK_SIZE = UNIT * 16;       // 5 MiB per PUT

export class UploadError extends Error {
  constructor(message, opts) {
    super(message);
    this.name = "UploadError";
    this.status = opts && opts.status;
    this.fatal = !!(opts && opts.fatal);
    this.authRequired = !!(opts && opts.authRequired);
    this.sessionLost = !!(opts && opts.sessionLost);
  }
}

export function encodePath(segments) {
  return segments.map(function (s) { return encodeURIComponent(s); }).join("/");
}

function parseRetryAfter(res) {
  var v = res.headers && res.headers.get ? res.headers.get("Retry-After") : null;
  var n = v ? parseInt(v, 10) : NaN;
  return isNaN(n) ? 0 : Math.min(n, 120) * 1000;
}

function backoff(attempt) {
  var base = Math.min(30000, 1000 * Math.pow(2, attempt));
  return base / 2 + Math.random() * base / 2;
}

function isRetryableStatus(s) {
  return s === 408 || s === 429 || s === 500 || s === 502 || s === 503 || s === 504;
}

// Opties: { getToken(force?), baseUrl, fetchFn, sleepFn, maxRetries }
export class GraphClient {
  constructor(opts) {
    this.getToken = opts.getToken;
    this.baseUrl = opts.baseUrl || GRAPH;
    this.fetchFn = opts.fetchFn || function () { return fetch.apply(null, arguments); };
    this.sleepFn = opts.sleepFn || sleep;
    this.maxRetries = opts.maxRetries == null ? 5 : opts.maxRetries;
  }

  // JSON-aanroep naar Graph met token, 401-verversing en backoff bij 429/5xx.
  async call(method, path, body) {
    var refreshed = false;
    for (var attempt = 0; ; attempt++) {
      var token = await this.getToken(refreshed);
      var res;
      try {
        res = await this.fetchFn(this.baseUrl + path, {
          method: method,
          headers: Object.assign({ Authorization: "Bearer " + token }, body ? { "Content-Type": "application/json" } : {}),
          body: body ? JSON.stringify(body) : undefined
        });
      } catch (e) {
        if (attempt >= this.maxRetries) throw new UploadError("Geen verbinding met Microsoft", {});
        await this.sleepFn(backoff(attempt));
        continue;
      }
      if (res.status === 401 && !refreshed) { refreshed = true; continue; }
      if (res.status === 401 || res.status === 403) {
        throw new UploadError(res.status === 401 ? "Inloggen is verlopen" : "Geen toegang tot OneDrive (controleer de rechten in Entra)", { status: res.status, fatal: true, authRequired: res.status === 401 });
      }
      if (isRetryableStatus(res.status) && attempt < this.maxRetries) {
        await this.sleepFn(Math.max(parseRetryAfter(res), backoff(attempt)));
        continue;
      }
      return res;
    }
  }

  // Maakt ontbrekende mappen aan, laag voor laag.
  async ensureFolder(segments) {
    var acc = [];
    for (var i = 0; i < segments.length; i++) {
      var parent = acc.slice();
      acc.push(segments[i]);
      var res = await this.call("GET", "/me/drive/root:/" + encodePath(acc));
      if (res.status === 200) continue;
      if (res.status !== 404) throw new UploadError("Map controleren mislukt (" + res.status + ")", { status: res.status, fatal: res.status >= 400 && res.status < 500 });
      var childrenPath = parent.length ? "/me/drive/root:/" + encodePath(parent) + ":/children" : "/me/drive/root/children";
      var cr = await this.call("POST", childrenPath, { name: segments[i], folder: {}, "@microsoft.graph.conflictBehavior": "fail" });
      if (cr.status !== 201 && cr.status !== 200 && cr.status !== 409) {
        throw new UploadError("Map aanmaken mislukt (" + cr.status + ")", { status: cr.status, fatal: cr.status >= 400 && cr.status < 500 });
      }
    }
  }

  async createSession(folderSegments, fileName) {
    var path = "/me/drive/root:/" + encodePath(folderSegments.concat([fileName])) + ":/createUploadSession";
    var res = await this.call("POST", path, { item: { "@microsoft.graph.conflictBehavior": "rename", name: fileName } });
    if (res.status !== 200) throw new UploadError("Upload starten mislukt (" + res.status + ")", { status: res.status, fatal: res.status >= 400 && res.status < 500 });
    var j = await res.json();
    if (!j.uploadUrl) throw new UploadError("Microsoft gaf geen uploadadres terug", { fatal: true });
    return { sessionUrl: j.uploadUrl, expiresAt: j.expirationDateTime || null };
  }
}

// Vraagt aan de uploadsessie welk byte er verwacht wordt. null = sessie bestaat niet meer.
export async function sessionOffset(sessionUrl, fetchFn) {
  var res = await fetchFn(sessionUrl, { method: "GET" });
  if (res.status === 404 || res.status === 410) return null;
  if (!res.ok) throw new UploadError("Uploadstatus ophalen mislukt (" + res.status + ")", { status: res.status });
  var j = await res.json();
  return parseNextOffset(j.nextExpectedRanges);
}

export function parseNextOffset(ranges) {
  if (!ranges || !ranges.length) return 0;
  var n = parseInt(String(ranges[0]).split("-")[0], 10);
  return isNaN(n) ? 0 : n;
}

// Uploadt een blob. 'state' = { sessionUrl, expiresAt, offset } en wordt bijgewerkt;
// onState(state) wordt na elke stap aangeroepen om te bewaren (voor hervatten na herladen).
// Resultaat: { name, id, webUrl, size }
export async function uploadBlob(opts) {
  var blob = opts.blob, fileName = opts.fileName, folder = opts.folderSegments;
  var state = opts.state || {};
  var chunkSize = opts.chunkSize || CHUNK_SIZE;
  if (chunkSize % UNIT !== 0) throw new Error("chunkSize moet een veelvoud van 320 KiB zijn");
  var maxRetries = opts.maxRetries == null ? 6 : opts.maxRetries;
  var fetchFn = opts.fetchFn || function () { return fetch.apply(null, arguments); };
  var sleepFn = opts.sleepFn || sleep;
  var onState = opts.onState || function () {};
  var onProgress = opts.onProgress || function () {};
  var total = blob.size;
  if (total === 0) throw new UploadError("De opname is leeg", { fatal: true });
  var client = opts.client || new GraphClient({ getToken: opts.getToken, baseUrl: opts.baseUrl, fetchFn: fetchFn, sleepFn: sleepFn });
  var sessionsCreated = 0;

  async function newSession() {
    if (sessionsCreated >= 3) throw new UploadError("Uploadsessie keer op keer verlopen", { fatal: false });
    sessionsCreated++;
    if (opts.ensureFolder !== false) await client.ensureFolder(folder);
    var s = await client.createSession(folder, fileName);
    state.sessionUrl = s.sessionUrl; state.expiresAt = s.expiresAt; state.offset = 0;
    await onState(state);
  }

  if (state.sessionUrl) {
    // Hervatten: controleer bij de server waar we waren gebleven.
    var off = null;
    try { off = await sessionOffset(state.sessionUrl, fetchFn); } catch (e) { off = state.offset || 0; }
    if (off === null) { state.sessionUrl = null; } else { state.offset = off; }
  }
  if (!state.sessionUrl) await newSession();
  state.offset = state.offset || 0;
  onProgress(state.offset, total);

  var failures = 0;
  while (true) {
    if (opts.signal && opts.signal.aborted) throw new UploadError("Upload gestopt", { fatal: true });
    if (state.offset >= total) {
      // Alles is verstuurd maar we kregen geen eindantwoord: vraag de status/het item op.
      throw new UploadError("Upload lijkt klaar maar is niet bevestigd door Microsoft", {});
    }
    var start = state.offset;
    var end = Math.min(start + chunkSize, total);
    var res = null, err = null;
    try {
      res = await fetchFn(state.sessionUrl, {
        method: "PUT",
        headers: { "Content-Range": "bytes " + start + "-" + (end - 1) + "/" + total },
        body: blob.slice(start, end)
      });
    } catch (e) { err = e; }

    if (res && (res.status === 200 || res.status === 201)) {
      var item = {};
      try { item = await res.json(); } catch (e) { /* leeg antwoord */ }
      state.offset = total;
      state.done = true;
      await onState(state);
      onProgress(total, total);
      return { name: item.name || fileName, id: item.id || null, webUrl: item.webUrl || null, size: item.size || total };
    }
    if (res && res.status === 202) {
      var j = {};
      try { j = await res.json(); } catch (e) { /* leeg */ }
      var next = j.nextExpectedRanges && j.nextExpectedRanges.length ? parseNextOffset(j.nextExpectedRanges) : end;
      state.offset = next;
      failures = 0;
      await onState(state);
      onProgress(Math.min(next, total), total);
      continue;
    }

    // Hier is iets misgegaan.
    var status = res ? res.status : 0;
    if (res && !isRetryableStatus(status) && status !== 416 && status !== 404 && status !== 410 && status !== 409) {
      throw new UploadError("Upload geweigerd door Microsoft (" + status + ")", { status: status, fatal: true });
    }
    failures++;
    if (failures > maxRetries) {
      throw new UploadError(err ? "Geen verbinding meer met Microsoft" : "Upload mislukt (" + status + ")", { status: status });
    }
    await sleepFn(Math.max(res ? parseRetryAfter(res) : 0, backoff(failures - 1)));
    var resync = null, resyncOk = true;
    try { resync = await sessionOffset(state.sessionUrl, fetchFn); } catch (e) { resyncOk = false; }
    if (resyncOk) {
      if (resync === null) { await newSession(); }
      else { state.offset = resync; await onState(state); onProgress(resync, total); }
    }
  }
}
