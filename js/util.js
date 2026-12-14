// Kleine hulpfuncties (geen afhankelijkheden)

export function pad(n) { return String(n).padStart(2, "0"); }

export function fmtTime(ms) {
  var s = Math.max(0, Math.floor(ms / 1000));
  var h = Math.floor(s / 3600);
  var m = Math.floor((s % 3600) / 60);
  return pad(h) + ":" + pad(m) + ":" + pad(s % 60);
}

export function fmtBytes(b) {
  if (b < 1024) return b + " B";
  if (b < 1024 * 1024) return (b / 1024).toFixed(0) + " kB";
  if (b < 1024 * 1024 * 1024) return (b / 1024 / 1024).toFixed(1).replace(".", ",") + " MB";
  return (b / 1024 / 1024 / 1024).toFixed(2).replace(".", ",") + " GB";
}

export function fmtDateTime(ts) {
  var d = new Date(ts);
  var dagen = ["zo", "ma", "di", "wo", "do", "vr", "za"];
  return dagen[d.getDay()] + " " + d.getDate() + "-" + (d.getMonth() + 1) + "-" + d.getFullYear() + " " + pad(d.getHours()) + ":" + pad(d.getMinutes());
}

export function uid() {
  var a = new Uint8Array(8);
  crypto.getRandomValues(a);
  var s = "";
  for (var i = 0; i < a.length; i++) s += a[i].toString(16).padStart(2, "0");
  return Date.now().toString(36) + "-" + s;
}

// Haalt tekens weg die OneDrive/SharePoint niet toestaat in bestandsnamen.
export function sanitizeSubject(s) {
  var t = String(s == null ? "" : s)
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/[\\\/:*?"<>|#%~{}]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (t.length > 80) t = t.slice(0, 80).trim();
  t = t.replace(/[. ]+$/g, "").replace(/^\.+/, "");
  return t || "Vergadering";
}

// 'YYYY-MM-DD HHmm Onderwerp.m4a' met lokale starttijd.
// Bij meerdere delen: '... Onderwerp (deel 2).m4a'.
export function buildFileName(startMs, subject, ext, part, parts) {
  var d = new Date(startMs);
  var stamp = d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " " + pad(d.getHours()) + pad(d.getMinutes());
  var name = stamp + " " + sanitizeSubject(subject);
  if (parts && parts > 1) name += " (deel " + part + ")";
  return name + "." + ext;
}

export function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
