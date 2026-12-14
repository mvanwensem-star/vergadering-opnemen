import { fmtTime, fmtBytes, fmtDateTime, uid, buildFileName } from "./util.js";
import { loadSettings, saveSettings, isConfigured, folderSegments } from "./config.js";
import * as db from "./db.js";
import { pickMime, extFor, SegmentRecorder, TIMESLICE_MS } from "./recorder.js";
import * as auth from "./auth.js";
import { uploadBlob, GraphClient } from "./uploader.js";

var APP_VERSION = "1.0.0";
var GAP_MS = 20000;            // geen nieuw stukje opname binnen 20 s = probleem

function $(id) { return document.getElementById(id); }
function el(tag, cls, text) {
  var e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

var mime = pickMime();
var act = null;               // actieve (of onderbroken) opname: { rec, sr, segStart, accBase, lastChunkAt }
var alarm = null;             // { kind: 'stopped' | 'warning', title, text, recId }
var uploadingId = null;
var uploadProgress = { done: 0, total: 0 };
var needSignIn = false;
var wake = { lock: null, state: "idle" };   // idle | on | unsupported | failed
var persistState = "unknown";
var openAudio = {};           // recId -> [urls]
var hiddenAt = 0;
var timerHandle = null;
var recsCache = [];

// ---------- kleine UI-hulpen ----------
function notice(text) {
  $("notice-text").textContent = text;
  $("notice").hidden = false;
}
$("notice-close").addEventListener("click", function () { $("notice").hidden = true; });

function ask(o) {
  return new Promise(function (resolve) {
    var dlg = $("dlg");
    if (!dlg.showModal) { resolve(window.confirm(o.title + "\n\n" + o.text)); return; }
    $("dlg-title").textContent = o.title;
    $("dlg-text").textContent = o.text;
    var ok = $("dlg-ok"), cancel = $("dlg-cancel");
    ok.textContent = o.ok || "Ja";
    cancel.textContent = o.cancel || "Annuleer";
    ok.className = "btn " + (o.danger ? "btn-danger" : "btn-primary");
    function finish(v) {
      ok.onclick = null; cancel.onclick = null; dlg.oncancel = null;
      if (dlg.open) dlg.close();
      resolve(v);
    }
    ok.onclick = function () { finish(true); };
    cancel.onclick = function () { finish(false); };
    dlg.oncancel = function (e) { e.preventDefault(); finish(false); };
    dlg.showModal();
  });
}

// ---------- scherm vasthouden ----------
async function acquireWake() {
  if (!("wakeLock" in navigator)) { wake.state = "unsupported"; renderVitals(); return; }
  if (wake.lock && !wake.lock.released) { wake.state = "on"; renderVitals(); return; }
  try {
    wake.lock = await navigator.wakeLock.request("screen");
    wake.state = "on";
    wake.lock.addEventListener("release", function () { if (needWake()) { wake.state = "failed"; renderVitals(); } });
  } catch (e) { wake.state = "failed"; }
  renderVitals();
}
function releaseWake() {
  if (wake.lock) { try { wake.lock.release(); } catch (e) { /* negeren */ } }
  wake.lock = null;
  wake.state = "idle";
  renderVitals();
}
function needWake() { return (act && act.rec.status === "recording") || !!uploadingId; }

async function requestPersist() {
  try {
    if (navigator.storage && navigator.storage.persist) {
      var already = navigator.storage.persisted ? await navigator.storage.persisted() : false;
      persistState = already || (await navigator.storage.persist()) ? "yes" : "no";
    } else persistState = "unsupported";
  } catch (e) { persistState = "no"; }
  renderVitals();
}

function renderVitals() {
  var w = $("vital-wake"), s = $("vital-store");
  var wt = w.querySelector("span");
  w.className = "";
  if (wake.state === "on") { w.className = "ok"; wt.textContent = "Scherm blijft aan"; }
  else if (wake.state === "unsupported") { w.className = "warn"; wt.textContent = "Scherm kan uitgaan: zet Automatisch vergrendelen op Nooit"; }
  else if (wake.state === "failed") { w.className = "bad"; wt.textContent = "Scherm kan uitgaan, tik op het scherm"; }
  else { wt.textContent = "Scherm blijft aan tijdens opname"; }
  var st = s.querySelector("span");
  s.className = "";
  if (persistState === "yes") { s.className = "ok"; st.textContent = "Opslag beschermd"; }
  else if (persistState === "no") { s.className = "warn"; st.textContent = "Opslag niet beschermd"; }
  else if (persistState === "unsupported") { st.textContent = "Lokaal bewaard"; }
  else { st.textContent = "Bewaard op deze telefoon"; }
}

// ---------- alarm ----------
function showAlarm(a) {
  alarm = a;
  renderAlarm();
  try { if (navigator.vibrate) navigator.vibrate([400, 150, 400, 150, 800]); } catch (e) { /* negeren */ }
}
function clearAlarm() { alarm = null; renderAlarm(); }
function renderAlarm() {
  var box = $("alarm");
  if (!alarm) { box.hidden = true; document.title = "Vergadering opnemen"; return; }
  box.hidden = false;
  $("alarm-title").textContent = alarm.title;
  $("alarm-text").textContent = alarm.text;
  $("alarm-finish").hidden = alarm.kind !== "stopped";
  $("alarm-dismiss").hidden = alarm.kind !== "warning";
  document.title = "! " + alarm.title;
}

// ---------- weergave van de hoofdkaart ----------
function durationNow() {
  if (!act) return 0;
  if (act.rec.status === "recording") return act.accBase + (Date.now() - act.segStart);
  return act.rec.durationMs || 0;
}

function renderMain() {
  var v = $("view-main");
  var status = act ? act.rec.status : "idle";
  v.classList.toggle("is-recording", status === "recording");
  v.classList.toggle("is-interrupted", status === "interrupted");
  var btn = $("btn-record");
  var inp = $("subject");
  if (status === "recording") {
    $("state-label").textContent = "Opname loopt";
    $("rec-hint").textContent = "Tik om te stoppen";
    btn.setAttribute("aria-label", "Stop opname");
  } else if (status === "interrupted") {
    $("state-label").textContent = "Opname gestopt";
    $("rec-hint").textContent = "Tik om verder te gaan (nieuw deel)";
    btn.setAttribute("aria-label", "Hervat opname");
  } else {
    $("state-label").textContent = "Klaar om op te nemen";
    $("rec-hint").textContent = "Tik om te starten";
    btn.setAttribute("aria-label", "Start opname");
    $("timer").textContent = "00:00:00";
    $("heartbeat").innerHTML = "&nbsp;";
  }
  if (act) inp.value = act.rec.subject || "";
  updateTick();
}

function updateTick() {
  if (!act) return;
  var d = durationNow();
  $("timer").textContent = fmtTime(d);
  if (act.rec.status === "recording") {
    document.title = "\u25CF " + fmtTime(d) + " opname";
    var ago = Math.round((Date.now() - act.lastChunkAt) / 1000);
    var hb = $("heartbeat");
    hb.textContent = "Opgeslagen: " + fmtBytes(act.rec.size) + (act.rec.size ? " (laatste " + ago + " s geleden)" : " (eerste stukje volgt)");
    hb.style.color = ago > 12 ? "var(--amber)" : "";
  } else if (act.rec.status === "interrupted") {
    $("heartbeat").textContent = "Opgeslagen tot nu toe: " + fmtBytes(act.rec.size);
  }
}

function startTimers() {
  stopTimers();
  timerHandle = setInterval(function () {
    updateTick();
    if (act && act.rec.status === "recording" && act.sr && Date.now() - act.lastChunkAt > GAP_MS) {
      onInterrupt(act.sr, "stil", null);
    }
  }, 500);
}
function stopTimers() { if (timerHandle) { clearInterval(timerHandle); timerHandle = null; } }

// ---------- opnemen ----------
function newRec(subject) {
  return {
    id: uid(), subject: subject, startedAt: Date.now(), mimeType: (mime && mime.mimeType) || "", ext: mime ? mime.ext : "m4a",
    status: "recording", segments: 0, nextSeq: 0, durationMs: 0, size: 0, gaps: [], upload: null, lastError: null
  };
}

async function startSegment(rec) {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !mime) {
    notice("Deze browser kan niet opnemen. Open de app in Safari op je iPhone (iOS 14.5 of nieuwer).");
    return false;
  }
  var segment = rec.segments;
  var sr = new SegmentRecorder({
    onChunk: function (blob) { return handleChunk(sr, segment, blob); },
    onInterrupt: function (reason, detail) { onInterrupt(sr, reason, detail); }
  }, mime);
  try {
    await sr.start();
  } catch (e) {
    sr.release();
    var denied = e && (e.name === "NotAllowedError" || e.name === "SecurityError");
    notice(denied ? "Geen toegang tot de microfoon. Ga naar Instellingen > Safari > Microfoon (of tik op aA in de adresbalk) en sta toe." : "Opnemen starten mislukt: " + (e && e.message ? e.message : e));
    return false;
  }
  rec.segments = segment + 1;
  rec.status = "recording";
  if (sr.mimeType) { rec.mimeType = sr.mimeType; rec.ext = extFor(sr.mimeType); }
  act = { rec: rec, sr: sr, segStart: Date.now(), accBase: rec.durationMs || 0, lastChunkAt: Date.now() };
  await db.putRec(rec);
  clearAlarm();
  startTimers();
  acquireWake();
  requestPersist();
  renderMain();
  renderList();
  return true;
}

async function handleChunk(sr, segment, blob) {
  if (!act || act.sr !== sr) {
    // Laat het laatste stukje van een oud segment niet verloren gaan.
    if (!act || act.rec.status === "uploaded") return;
  }
  var rec = act.rec;
  var now = Date.now();
  if (act.sr === sr && rec.status === "recording") {
    if (rec.size > 0 && now - act.lastChunkAt > GAP_MS) {
      rec.gaps.push({ atMs: durationNow(), gapMs: now - act.lastChunkAt });
      showAlarm({ kind: "warning", recId: rec.id, title: "Let op: gat in de opname", text: "Er kwamen ongeveer " + Math.round((now - act.lastChunkAt) / 1000) + " seconden geen gegevens binnen. Dat stuk kan ontbreken." });
    }
    act.lastChunkAt = now;
    rec.durationMs = act.accBase + (now - act.segStart);
  }
  var seq = rec.nextSeq++;
  rec.size += blob.size;
  try {
    await db.addChunk(rec, { recId: rec.id, seq: seq, segment: segment, at: now, blob: blob });
  } catch (e) {
    showAlarm({ kind: "warning", recId: rec.id, title: "Opslag mislukt", text: "Het bewaren van de opname op je telefoon lukt niet (" + (e && e.name ? e.name : "fout") + "). Is je opslag vol? Stop de opname en upload meteen." });
  }
}

function onInterrupt(sr, reason, detail) {
  if (!act || act.sr !== sr || act.rec.status !== "recording") return;
  var rec = act.rec;
  var now = Date.now();
  var last = now - act.lastChunkAt > 2 * TIMESLICE_MS ? act.lastChunkAt : now;
  rec.durationMs = act.accBase + (last - act.segStart);
  rec.status = "interrupted";
  rec.interruptReason = reason;
  stopTimers();
  releaseWake();
  var texts = {
    "gestopt": "De opname is gestopt. Meestal gebeurt dat omdat het scherm vergrendelde, je naar een andere app ging of er gebeld werd.",
    "microfoon-weg": "De microfoon is weggevallen (bijvoorbeeld door een telefoongesprek, Siri of een koptelefoon).",
    "microfoon-stil": "De microfoon is onderbroken (bijvoorbeeld door een telefoongesprek of Siri).",
    "recorder": "Er ging iets mis in de recorder van je telefoon.",
    "stil": "Er komt geen geluid-data meer binnen. De opname is waarschijnlijk gestopt.",
    "opslag": "Opslaan op je telefoon mislukt."
  };
  showAlarm({
    kind: "stopped", recId: rec.id, title: "OPNAME GESTOPT",
    text: (texts[reason] || "De opname is onderbroken.") + " Tot nu toe staat er " + fmtTime(rec.durationMs) + " veilig opgeslagen. Tik op Hervat opname om verder te gaan in een nieuw deel."
  });
  db.putRec(rec).catch(function () {});
  // Mic loslaten en laatste stukjes wegschrijven op de achtergrond.
  sr.stop().catch(function () {}).then(function () { return db.putRec(rec); }).then(refreshList);
  renderMain();
  renderList();
}

async function startNewRecording() {
  var subject = $("subject").value.trim();
  var rec = newRec(subject);
  var ok = await startSegment(rec);
  if (!ok) { act = null; renderMain(); }
}

async function resumeRecording() {
  if (!act) return;
  var rec = act.rec;
  var oldSr = act.sr;
  if (oldSr) { try { await oldSr.stop(); } catch (e) { /* negeren */ } }
  rec.durationMs = act.rec.status === "recording" ? durationNow() : rec.durationMs;
  var ok = await startSegment(rec);
  if (!ok) { rec.status = "interrupted"; renderMain(); }
}

async function finishOther(rec) {
  rec.status = "stopped";
  await db.putRec(rec);
  await refreshList();
  var s = loadSettings();
  if (s.autoUpload && isConfigured(s)) uploadRecording(rec.id);
}

async function finishRecording(autoUpload) {
  if (!act) return;
  var rec = act.rec;
  var sr = act.sr;
  stopTimers();
  if (rec.status === "recording") rec.durationMs = durationNow();
  if (sr) { try { await sr.stop(); } catch (e) { /* negeren */ } }
  rec.status = "stopped";
  await db.putRec(rec);
  act = null;
  clearAlarm();
  releaseWake();
  $("subject").value = "";
  document.title = "Vergadering opnemen";
  renderMain();
  await refreshList();
  var s = loadSettings();
  if (autoUpload !== false && s.autoUpload) {
    if (isConfigured(s)) uploadRecording(rec.id);
    else notice("Opname bewaard op je telefoon. Stel Microsoft in via het tandwiel om te kunnen uploaden.");
  }
}

$("btn-record").addEventListener("click", async function () {
  if (!act) { await startNewRecording(); return; }
  if (act.rec.status === "interrupted") { await resumeRecording(); return; }
  var yes = await ask({ title: "Opname stoppen?", text: "Ben je klaar met deze vergadering? Daarna wordt de opname geüpload.", ok: "Ja, stoppen", cancel: "Doorgaan met opnemen" });
  if (yes) await finishRecording(true);
});
$("alarm-resume").addEventListener("click", function () { resumeRecording(); });
$("alarm-finish").addEventListener("click", function () { finishRecording(true); });
$("alarm-dismiss").addEventListener("click", function () { clearAlarm(); });
$("subject").addEventListener("input", function () {
  if (act) { act.rec.subject = $("subject").value.trim(); db.putRec(act.rec).catch(function () {}); }
});

window.addEventListener("beforeunload", function (e) {
  if (act && act.rec.status === "recording") { e.preventDefault(); e.returnValue = ""; }
});

document.addEventListener("visibilitychange", function () {
  if (document.visibilityState === "hidden") { hiddenAt = Date.now(); return; }
  var away = hiddenAt ? Date.now() - hiddenAt : 0;
  hiddenAt = 0;
  if (needWake()) acquireWake();
  if (act && act.rec.status === "recording" && away > 4000) {
    showAlarm({
      kind: "warning", recId: act.rec.id, title: "Je was " + Math.round(away / 1000) + " s weg uit de app",
      text: "Op een iPhone kan de opname dan stilvallen. Controleer of de teller doorloopt. Twijfel je, tik dan op Hervat opname: dat start een nieuw deel."
    });
  }
});

// ---------- upload ----------
function setProgress(done, total, busy) {
  uploadProgress = { done: done, total: total };
  var pct = total ? Math.min(100, Math.floor(done / total * 100)) : 0;
  $("upload-pct").textContent = pct + "%";
  $("upload-bar").style.width = pct + "%";
  $("upload-bar").parentElement.setAttribute("aria-valuenow", String(pct));
  $("upload-bar").parentElement.classList.toggle("busy", !!busy);
}

function showPanel(rec, statusText, cls, canRetry) {
  $("upload-panel").hidden = false;
  $("upload-name").textContent = (rec.subject || "Vergadering") + " \u00B7 " + fmtBytes(rec.size);
  var st = $("upload-status");
  st.textContent = statusText;
  st.className = "panel-status" + (cls ? " " + cls : "");
  $("upload-retry").hidden = !canRetry;
  $("upload-retry").dataset.id = rec.id;
}

function errText(e) {
  if (e && e.authRequired) return "Inloggen is verlopen. Tik op Opnieuw proberen om opnieuw in te loggen.";
  return (e && e.message ? e.message : "Onbekende fout") + ". Je opname staat veilig op je telefoon.";
}

function groupParts(chunks, rec) {
  var map = {};
  chunks.sort(function (a, b) { return a.seq - b.seq; });
  chunks.forEach(function (c) { (map[c.segment] = map[c.segment] || []).push(c.blob); });
  var keys = Object.keys(map).map(Number).sort(function (a, b) { return a - b; });
  return keys.map(function (k, i) {
    return { segment: k, blob: new Blob(map[k], { type: rec.mimeType || "" }) };
  });
}

async function uploadRecording(id) {
  if (uploadingId) return;
  var s = loadSettings();
  if (!isConfigured(s)) { notice("Stel eerst de client-id in via het tandwiel (Instellingen)."); return; }
  var rec = await db.getRec(id);
  if (!rec || rec.status !== "stopped") return;
  if (!auth.currentAccount() || needSignIn) {
    localStorage.setItem("vo.pending", id);
    showPanel(rec, "Je gaat naar Microsoft om in te loggen\u2026", "", false);
    try { await auth.signIn(); } catch (e) { showPanel(rec, errText(e), "err", true); }
    return;
  }
  uploadingId = id;
  rec.lastError = null;
  acquireWake();
  try {
    var chunks = await db.getChunks(id);
    var parts = groupParts(chunks, rec).filter(function (p) { return p.blob.size > 0; });
    if (!parts.length) throw new Error("Deze opname bevat geen geluid");
    var total = parts.reduce(function (a, p) { return a + p.blob.size; }, 0);
    var plan = parts.map(function (p, i) {
      return { segment: p.segment, size: p.blob.size, fileName: buildFileName(rec.startedAt, rec.subject, rec.ext, i + 1, parts.length), state: {}, result: null };
    });
    var same = rec.upload && rec.upload.parts && rec.upload.parts.length === plan.length && rec.upload.parts.every(function (p, i) { return p.size === plan[i].size && p.fileName === plan[i].fileName; });
    rec.upload = same ? rec.upload : { parts: plan, folder: s.folder };
    await db.putRec(rec);
    var segs = folderSegments(s.folder);
    var client = new GraphClient({ getToken: auth.getToken });
    var doneBytes = 0;
    for (var i = 0; i < parts.length; i++) {
      var p = rec.upload.parts[i];
      if (p.state && p.state.done && p.result) { doneBytes += p.size; continue; }
      var label = parts.length > 1 ? "Deel " + (i + 1) + " van " + parts.length + ": " : "";
      showPanel(rec, label + "Uploaden\u2026 laat de app open staan.", "", false);
      setProgress(doneBytes + (p.state.offset || 0), total, true);
      var result = await uploadBlob({
        blob: parts[i].blob, fileName: p.fileName, folderSegments: segs, client: client,
        state: p.state,
        onState: function () { return db.putRec(rec); },
        onProgress: function (o, t) {
          setProgress(doneBytes + o, total, true);
          var pct = Math.floor((doneBytes + o) / total * 100);
          $("upload-status").textContent = label + "Uploaden\u2026 " + fmtBytes(doneBytes + o) + " van " + fmtBytes(total) + " (" + pct + "%)";
        }
      });
      p.result = result;
      doneBytes += p.size;
      await db.putRec(rec);
    }
    rec.status = "uploaded";
    rec.uploadedAt = Date.now();
    rec.uploadedNames = rec.upload.parts.map(function (x) { return x.result.name; });
    await db.putRec(rec);
    await db.deleteChunks(id);
    setProgress(total, total, false);
    showPanel(rec, "Klaar! In OneDrive: " + rec.uploadedNames.join(", "), "ok", false);
    localStorage.removeItem("vo.pending");
    needSignIn = false;
  } catch (e) {
    rec.lastError = errText(e);
    if (e && e.authRequired) needSignIn = true;
    try { await db.putRec(rec); } catch (e2) { /* negeren */ }
    setProgress(uploadProgress.done, uploadProgress.total, false);
    showPanel(rec, rec.lastError, "err", true);
  } finally {
    uploadingId = null;
    if (!needWake()) releaseWake();
    refreshList();
  }
}

$("upload-retry").addEventListener("click", function () { uploadRecording($("upload-retry").dataset.id); });

// ---------- lijst met lokale opnames ----------
async function refreshList() {
  recsCache = await db.allRecs();
  renderList();
}

function statusChip(rec) {
  if (act && act.rec.id === rec.id && rec.status === "recording") return ["Bezig", "warn"];
  if (rec.status === "interrupted") return ["Gestopt", "bad"];
  if (rec.status === "stopped") return rec.lastError ? ["Upload mislukt", "bad"] : (rec.upload && rec.upload.parts ? ["Upload bezig", "warn"] : ["Nog niet geüpload", "warn"]);
  if (rec.status === "uploaded") return ["In OneDrive", "ok"];
  return [rec.status, ""];
}

function renderList() {
  var ul = $("list");
  ul.textContent = "";
  var recs = recsCache.slice();
  $("list-empty").hidden = recs.length > 0;
  var panelRec = null;
  recs.forEach(function (rec) {
    if (rec.status === "stopped" && (rec.lastError || (rec.upload && rec.upload.parts)) && !panelRec) panelRec = rec;
    var li = el("li", "item");
    var top = el("div", "item-top");
    var left = el("div");
    left.appendChild(el("div", "item-title", rec.subject || "Vergadering zonder onderwerp"));
    var parts = rec.segments > 1 ? " \u00B7 " + rec.segments + " delen" : "";
    left.appendChild(el("div", "item-meta", fmtDateTime(rec.startedAt) + " \u00B7 " + fmtTime(rec.durationMs || 0) + " \u00B7 " + fmtBytes(rec.size || 0) + parts));
    top.appendChild(left);
    var ch = statusChip(rec);
    top.appendChild(el("span", "chip " + ch[1], ch[0]));
    li.appendChild(top);
    if (rec.status === "uploaded" && rec.uploadedNames) li.appendChild(el("div", "item-note", "OneDrive: " + rec.uploadedNames.join(", ")));
    if (rec.gaps && rec.gaps.length) li.appendChild(el("div", "item-note err", "Let op: " + rec.gaps.length + " gat(en) in de opname."));
    if (rec.lastError && rec.status === "stopped") li.appendChild(el("div", "item-note err", rec.lastError));
    var actions = el("div", "item-actions");
    var isActive = act && act.rec.id === rec.id;
    if (rec.status === "interrupted") {
      var b1 = el("button", "btn btn-primary", "Verder opnemen");
      b1.disabled = !!(act && act.rec.id !== rec.id);
      b1.onclick = function () { if (!act) act = { rec: rec, sr: null, segStart: 0, accBase: rec.durationMs || 0, lastChunkAt: Date.now() }; resumeRecording(); };
      actions.appendChild(b1);
      var b2 = el("button", "btn", "Afronden en uploaden");
      b2.onclick = function () { if (act && act.rec.id === rec.id) finishRecording(true); else finishOther(rec); };
      actions.appendChild(b2);
    }
    if (rec.status === "stopped") {
      var started = rec.upload && rec.upload.parts;
      var b3 = el("button", "btn btn-primary", rec.lastError || started ? "Opnieuw proberen" : "Uploaden");
      b3.disabled = !!uploadingId;
      b3.onclick = function () { uploadRecording(rec.id); };
      actions.appendChild(b3);
    }
    if (!isActive && rec.status !== "uploaded" && rec.size) {
      var b4 = el("button", "btn btn-ghost", openAudio[rec.id] ? "Sluit speler" : "Beluister");
      b4.onclick = function () { toggleAudio(rec, li); };
      actions.appendChild(b4);
    }
    if (!isActive) {
      var b5 = el("button", "btn btn-ghost", rec.status === "uploaded" ? "Verwijder uit lijst" : "Verwijder");
      b5.onclick = function () { removeRec(rec); };
      actions.appendChild(b5);
    }
    li.appendChild(actions);
    if (openAudio[rec.id]) attachAudio(rec, li);
    ul.appendChild(li);
  });
  if (!uploadingId) {
    if (panelRec) showPanel(panelRec, panelRec.lastError || "Upload is onderbroken. Tik op Opnieuw proberen om verder te gaan waar je gebleven was.", panelRec.lastError ? "err" : "", true);
    else if ($("upload-retry").hidden === false) $("upload-panel").hidden = true;
  }
}

async function toggleAudio(rec, li) {
  if (openAudio[rec.id]) { openAudio[rec.id].forEach(function (u) { URL.revokeObjectURL(u.url); }); delete openAudio[rec.id]; renderList(); return; }
  var chunks = await db.getChunks(rec.id);
  var parts = groupParts(chunks, rec);
  openAudio[rec.id] = parts.map(function (p, i) { return { url: URL.createObjectURL(p.blob), n: i + 1, of: parts.length }; });
  renderList();
}
function attachAudio(rec, li) {
  openAudio[rec.id].forEach(function (u) {
    if (u.of > 1) li.appendChild(el("div", "audio-label", "Deel " + u.n + " van " + u.of));
    var a = document.createElement("audio");
    a.controls = true; a.preload = "metadata"; a.src = u.url;
    li.appendChild(a);
  });
}

async function removeRec(rec) {
  var uploaded = rec.status === "uploaded";
  var yes = await ask(uploaded
    ? { title: "Uit de lijst halen?", text: "Deze opname staat al in OneDrive. Hier verdwijnt alleen het regeltje.", ok: "Ja, weghalen", cancel: "Laat staan" }
    : { title: "Echt verwijderen?", text: "Deze opname staat nog niet in OneDrive. Als je verwijdert, is hij voorgoed weg van deze telefoon.", ok: "Ja, verwijderen", cancel: "Nee, bewaren", danger: true });
  if (!yes) return;
  if (act && act.rec.id === rec.id) return;
  if (openAudio[rec.id]) { openAudio[rec.id].forEach(function (u) { URL.revokeObjectURL(u.url); }); delete openAudio[rec.id]; }
  await db.deleteRec(rec.id);
  if (!uploadingId) $("upload-panel").hidden = true;
  await refreshList();
}

// ---------- instellingen ----------
function showView(name) {
  $("view-main").hidden = name !== "main";
  $("view-settings").hidden = name !== "settings";
  window.scrollTo(0, 0);
  if (name === "settings") fillSettings();
}
$("btn-settings").addEventListener("click", function () { showView("settings"); });
$("btn-back").addEventListener("click", function () { showView("main"); });

function readForm() {
  return { clientId: $("set-client").value, tenant: $("set-tenant").value, folder: $("set-folder").value, autoUpload: $("set-auto").checked };
}
function msg(id, text, cls) {
  var m = $(id);
  m.hidden = !text;
  m.textContent = text || "";
  m.className = "msg " + (cls || "");
}
function renderAccount() {
  var a = auth.currentAccount();
  $("acct-line").textContent = a ? "Ingelogd als " + (a.name || a.username) + (a.name && a.username ? " (" + a.username + ")" : "") : "Niet ingelogd";
  $("set-signin").hidden = !!a;
  $("set-signout").hidden = !a;
}
async function fillSettings() {
  var s = loadSettings();
  $("set-client").value = s.clientId;
  $("set-tenant").value = s.tenant;
  $("set-folder").value = s.folder;
  $("set-auto").checked = s.autoUpload;
  $("redirect-uri").textContent = auth.redirectUri();
  $("about-mime").textContent = mime ? (mime.mimeType || "standaard") + " (." + mime.ext + ")" : "niet ondersteund";
  $("about-wake").textContent = "wakeLock" in navigator ? "ondersteund" : "niet ondersteund";
  $("about-persist").textContent = persistState === "yes" ? "ja" : persistState === "no" ? "nee" : persistState === "unsupported" ? "onbekend" : "nog niet gevraagd";
  $("about-version").textContent = APP_VERSION;
  try {
    var est = navigator.storage && navigator.storage.estimate ? await navigator.storage.estimate() : null;
    $("about-storage").textContent = est && est.quota ? fmtBytes(est.usage || 0) + " van " + fmtBytes(est.quota) : "onbekend";
  } catch (e) { $("about-storage").textContent = "onbekend"; }
  renderAccount();
}
async function saveFromForm() {
  var f = readForm();
  var before = loadSettings();
  var saved = saveSettings(f);
  if (saved.clientId && !isConfigured(saved)) { msg("set-msg", "Dit lijkt geen geldige client-id (een code van 36 tekens met streepjes).", "err"); return false; }
  if (before.clientId !== saved.clientId || before.tenant !== saved.tenant) { auth.resetAuth(); }
  msg("set-msg", "Opgeslagen.", "ok");
  return true;
}
$("set-save").addEventListener("click", saveFromForm);
$("set-signin").addEventListener("click", async function () {
  if (!(await saveFromForm())) return;
  if (!isConfigured(loadSettings())) { msg("set-msg", "Vul eerst de client-id in.", "err"); return; }
  try { await auth.signIn(); } catch (e) { msg("test-msg", "Inloggen starten mislukt: " + e.message, "err"); }
});
$("set-signout").addEventListener("click", async function () {
  try { await auth.signOut(); } catch (e) { msg("test-msg", "Uitloggen mislukt: " + e.message, "err"); }
});
$("set-test").addEventListener("click", async function () {
  if (!(await saveFromForm())) return;
  var s = loadSettings();
  if (!isConfigured(s)) { msg("test-msg", "Vul eerst de client-id in.", "err"); return; }
  if (!auth.currentAccount()) { msg("test-msg", "Log eerst in met Microsoft.", "err"); return; }
  msg("test-msg", "Bezig met testen\u2026", "");
  try {
    var client = new GraphClient({ getToken: auth.getToken });
    var me = await client.call("GET", "/me/drive");
    if (me.status !== 200) throw new Error("OneDrive niet bereikbaar (" + me.status + ")");
    await client.ensureFolder(folderSegments(s.folder));
    msg("test-msg", "Gelukt. De map staat klaar: " + folderSegments(s.folder).join(" / "), "ok");
  } catch (e) {
    needSignIn = !!(e && e.authRequired);
    msg("test-msg", "Test mislukt: " + (e && e.message ? e.message : e), "err");
  }
});

// ---------- opstarten ----------
async function boot() {
  $("about-version").textContent = APP_VERSION;
  var standalone = window.navigator.standalone === true || (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches);
  var ios = /iPhone|iPad|iPod/.test(navigator.userAgent);
  if (!standalone && ios && !localStorage.getItem("vo.a2hs")) $("a2hs").hidden = false;
  $("a2hs-close").addEventListener("click", function () { $("a2hs").hidden = true; localStorage.setItem("vo.a2hs", "1"); });
  renderVitals();

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("sw.js", { scope: "./" }).catch(function () {});
  }

  // Opnames uit een eerdere sessie
  var recs = [];
  try { recs = await db.allRecs(); } catch (e) { notice("Lokale opslag is niet beschikbaar (privémodus?). Opnemen is dan niet veilig."); }
  var changed = false;
  for (var i = 0; i < recs.length; i++) {
    var r = recs[i];
    if (r.status === "recording") { r.status = "interrupted"; r.interruptReason = "herstart"; changed = true; await db.putRec(r); }
    if (r.status === "uploaded") { var left = await db.getChunks(r.id); if (left.length) await db.deleteChunks(r.id); }
  }
  recsCache = await db.allRecs();
  var orphan = recsCache.find(function (r) { return r.status === "interrupted"; });
  if (orphan) {
    act = { rec: orphan, sr: null, segStart: 0, accBase: orphan.durationMs || 0, lastChunkAt: Date.now() };
    showAlarm({
      kind: "stopped", recId: orphan.id, title: "OPNAME ONDERBROKEN",
      text: "De app was gesloten of herladen tijdens een opname" + (orphan.subject ? " (" + orphan.subject + ")" : "") + ". Er staat " + fmtTime(orphan.durationMs || 0) + " veilig opgeslagen. Je kunt verder opnemen in een nieuw deel of afronden en uploaden."
    });
  }
  renderMain();
  renderList();

  // Inloggen afhandelen
  try {
    var res = await auth.initAuth();
    if (res.account) needSignIn = false;
    var pending = localStorage.getItem("vo.pending");
    if (res.returned && pending) {
      localStorage.removeItem("vo.pending");
      uploadRecording(pending);
    }
  } catch (e) {
    notice("Inloggen verwerken mislukt: " + (e && e.message ? e.message : e));
  }
  renderAccount();
}

boot();
