// Instellingen in localStorage. Hier staat bewust GEEN client-id, tenant of e-mailadres in de code.
const KEY = "vo.settings.v1";

export const DEFAULTS = {
  clientId: "",
  tenant: "organizations",
  folder: "GrokBot workspace Marcel/04 Management & strategie/Notulen/Opnames",
  autoUpload: true
};

export function loadSettings() {
  var s = {};
  try { s = JSON.parse(localStorage.getItem(KEY) || "{}") || {}; } catch (e) { s = {}; }
  return Object.assign({}, DEFAULTS, s);
}

export function saveSettings(s) {
  var clean = {
    clientId: String(s.clientId || "").trim(),
    tenant: String(s.tenant || "").trim() || DEFAULTS.tenant,
    folder: String(s.folder || "").trim() || DEFAULTS.folder,
    autoUpload: !!s.autoUpload
  };
  localStorage.setItem(KEY, JSON.stringify(clean));
  return clean;
}

export function isConfigured(s) {
  return /^[0-9a-fA-F-]{36}$/.test(s.clientId || "");
}

export function folderSegments(folder) {
  return String(folder || "").split("/").map(function (x) { return x.trim(); }).filter(Boolean);
}
