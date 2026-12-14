// Inloggen met Microsoft (MSAL.js, lokaal meegeleverd in vendor/). Redirect-flow, want die
// werkt het betrouwbaarst in een iOS-app op het beginscherm.
import { loadSettings, isConfigured } from "./config.js";

export var SCOPES = ["User.Read", "Files.ReadWrite", "offline_access"];

var msalApp = null;
var msalKey = "";
var lastAccount = null;

export function redirectUri() {
  var u = new URL("./", window.location.href);
  return u.origin + u.pathname;   // bv. https://.../vergadering-opnemen/
}

async function getApp() {
  var s = loadSettings();
  if (!isConfigured(s)) return null;
  if (typeof msal === "undefined") throw new Error("MSAL niet geladen");
  var key = s.clientId + "|" + s.tenant;
  if (msalApp && msalKey === key) return msalApp;
  msalApp = new msal.PublicClientApplication({
    auth: {
      clientId: s.clientId,
      authority: "https://login.microsoftonline.com/" + encodeURIComponent(s.tenant),
      redirectUri: redirectUri(),
      postLogoutRedirectUri: redirectUri()
    },
    cache: { cacheLocation: "localStorage" }
  });
  msalKey = key;
  await msalApp.initialize();
  return msalApp;
}

function pickAccount(app) {
  var list = app.getAllAccounts();
  if (!list.length) return null;
  var a = app.getActiveAccount() || list[0];
  app.setActiveAccount(a);
  return a;
}

// Aanroepen bij het laden van de pagina: verwerkt de terugkeer van Microsoft.
export async function initAuth() {
  var app = await getApp();
  if (!app) return { configured: false, account: null, returned: false };
  var result = await app.handleRedirectPromise();
  if (result && result.account) app.setActiveAccount(result.account);
  lastAccount = pickAccount(app);
  return { configured: true, account: lastAccount, returned: !!(result && result.account) };
}

export function currentAccount() { return lastAccount; }

export async function signIn() {
  var app = await getApp();
  if (!app) throw new Error("Vul eerst de client-id in bij Instellingen.");
  await app.loginRedirect({ scopes: SCOPES, redirectUri: redirectUri(), prompt: "select_account" });
}

export async function signOut() {
  var app = await getApp();
  if (!app) return;
  var acc = pickAccount(app);
  lastAccount = null;
  await app.logoutRedirect({ account: acc || undefined, postLogoutRedirectUri: redirectUri() });
}

// Geeft een access token. Gooit een fout met .authRequired = true als opnieuw inloggen nodig is.
export async function getToken(forceRefresh) {
  var app = await getApp();
  if (!app) { var e0 = new Error("Microsoft is nog niet ingesteld"); e0.authRequired = true; throw e0; }
  var acc = pickAccount(app);
  if (!acc) { var e1 = new Error("Je bent niet ingelogd"); e1.authRequired = true; throw e1; }
  try {
    var r = await app.acquireTokenSilent({ scopes: SCOPES, account: acc, forceRefresh: !!forceRefresh });
    return r.accessToken;
  } catch (err) {
    var e2 = new Error("Opnieuw inloggen nodig");
    e2.authRequired = true;
    e2.cause = err;
    throw e2;
  }
}

export function resetAuth() { msalApp = null; msalKey = ""; lastAccount = null; }
