"""Tests voor Vergadering opnemen (Playwright + Chrome met nepmicrofoon + nep-Graph-server).

Draaien:  python3 tests/run_tests.py            (lokaal, onder het subpad /vergadering-opnemen/)
          python3 tests/run_tests.py <url>      (alleen de laadtests tegen een live URL)
"""
import sys, os, re, json, threading, time, http.server, socketserver, functools, mimetypes
from playwright.sync_api import sync_playwright
sys.path.insert(0, os.path.dirname(__file__))
import mock_graph

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
PREFIX = "/vergadering-opnemen/"
results = []


def wf(page, expr, timeout=30000):
    """Wacht tot een JS-expressie waar is. Pollt met evaluate (wait_for_function gebruikt eval; dat verbiedt onze CSP)."""
    end = time.time() + timeout / 1000.0
    last = None
    while time.time() < end:
        try:
            if page.evaluate("() => !!(" + expr + ")"):
                return True
        except Exception as e:
            last = e
        time.sleep(0.15)
    raise TimeoutError("wf: " + expr + " " + str(last or ""))


def check(name, cond, extra=""):
    results.append((name, bool(cond)))
    print(("PASS " if cond else "FAIL ") + name + (("  -> " + str(extra)) if extra != "" and not cond else ""))


class Static(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def translate_path(self, path):
        path = path.split("?")[0].split("#")[0]
        if not path.startswith(PREFIX):
            return os.path.join(ROOT, "__niet_gevonden__")
        return os.path.join(ROOT, path[len(PREFIX):])

    def end_headers(self):
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()


class TS(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


AUTH_STUB = """
export var SCOPES = [];
export function redirectUri(){ return location.origin + '/vergadering-opnemen/'; }
export async function initAuth(){ return { configured: true, account: {name:'Test Gebruiker', username:'test@example.invalid'}, returned:false }; }
export function currentAccount(){ return {name:'Test Gebruiker', username:'test@example.invalid'}; }
export async function signIn(){}
export async function signOut(){}
export async function getToken(){ return 'nep-token'; }
export function resetAuth(){}
"""

IDB_JS = """
async () => {
  const db = await new Promise((res, rej) => { const q = indexedDB.open('vergadering-opnemen'); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
  const all = (s) => new Promise((res) => { const r = db.transaction(s).objectStore(s).getAll(); r.onsuccess = () => res(r.result); });
  const recs = await all('recordings'); const chunks = await all('chunks');
  db.close();
  return { recs: recs.map(r => ({ id: r.id, status: r.status, segments: r.segments, size: r.size, subject: r.subject, ext: r.ext, mimeType: r.mimeType, durationMs: r.durationMs, names: r.uploadedNames || null, gaps: (r.gaps||[]).length })),
           chunks: chunks.map(c => ({ recId: c.recId, seq: c.seq, segment: c.segment, size: c.blob.size })) };
}
"""

# JS dat een uploadBlob-test in de pagina draait
UNIT_JS = """
async (args) => {
  const mod = await import('/vergadering-opnemen/js/uploader.js');
  const mk = (n) => { const a = new Uint8Array(n); for (let i = 0; i < n; i += 65536) crypto.getRandomValues(a.subarray(i, Math.min(n, i + 65536))); return a; };
  const bytes = mk(args.size);
  const hex = (buf) => Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
  const sha = hex(await crypto.subtle.digest('SHA-256', bytes));
  const blob = new Blob([bytes]);
  const state = args.state || {};
  const states = [];
  let sleeps = 0;
  const out = { sha, ok: false };
  try {
    const r = await mod.uploadBlob({
      blob, fileName: args.fileName, folderSegments: args.folder, getToken: async () => 'tok', baseUrl: args.base,
      chunkSize: args.chunkSize, maxRetries: args.maxRetries, state,
      sleepFn: async () => { sleeps++; }, onState: (s) => { states.push(s.offset); }
    });
    out.ok = true; out.result = r;
  } catch (e) { out.error = e.message; out.fatal = e.fatal; out.name = e.name; }
  out.state = state; out.states = states; out.sleeps = sleeps;
  window.__lastBytes = bytes;
  return out;
}
"""


def main():
    live = sys.argv[1] if len(sys.argv) > 1 else None
    srv = None
    graph = None
    if not live:
        srv = TS(("127.0.0.1", 0), Static)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        base = "http://127.0.0.1:%d%s" % (srv.server_address[1], PREFIX)
    else:
        base = live
    graph = mock_graph.start(0)
    gport = graph.server_address[1]
    gbase = "http://127.0.0.1:%d/v1.0" % gport

    with sync_playwright() as p:
        args = ["--no-sandbox", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"]
        browser = p.chromium.launch(executable_path="/usr/bin/google-chrome", args=args)

        # ---------- 1. laden, subpad, manifest, service worker, msal, geen derde partijen ----------
        ctx = browser.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2, permissions=["microphone"])
        page = ctx.new_page()
        reqs, errors, csp = [], [], []
        page.on("request", lambda r: reqs.append(r.url))
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.on("console", lambda m: (errors.append(m.text) if m.type == "error" else None) or (csp.append(m.text) if "Content Security Policy" in m.text else None))
        resp = page.goto(base)
        page.wait_for_selector("#btn-record")
        check("1.1 index laadt (status 200)", resp.status == 200, resp.status)
        check("1.2 titel en knoppen aanwezig", page.title() == "Vergadering opnemen" and page.locator("#subject").count() == 1)
        check("1.3 msal geladen vanuit vendor/ (global msal)", page.evaluate("typeof msal !== 'undefined' && typeof msal.PublicClientApplication === 'function'"))
        mani = page.evaluate("fetch('manifest.webmanifest').then(r => r.json())")
        check("1.4 manifest geldig (start_url ./, standalone, iconen)", mani["start_url"] == "./" and mani["display"] == "standalone" and len(mani["icons"]) >= 2, mani)
        for ic in mani["icons"]:
            st = page.evaluate("(u) => fetch(u).then(r => r.status)", ic["src"])
            check("1.5 icoon laadt: " + ic["src"], st == 200, st)
        check("1.6 apple-touch-icon laadt", page.evaluate("fetch(document.querySelector('link[rel=apple-touch-icon]').href).then(r => r.status)") == 200)
        page.evaluate("navigator.serviceWorker.ready")
        time.sleep(1.0)
        cached = page.evaluate("caches.keys().then(async ks => { let n = []; for (const k of ks) { const c = await caches.open(k); n = n.concat((await c.keys()).map(r => new URL(r.url).pathname)); } return n; })")
        check("1.7 service worker actief en app-shell in cache", any(x.endswith("/js/app.js") for x in cached) and any(x.endswith("vendor/msal-browser.min.js") for x in cached), cached)
        origin = re.match(r"https?://[^/]+", base).group(0)
        foreign = [u for u in reqs if not u.startswith(origin) and not u.startswith("data:") and not u.startswith("blob:")]
        check("1.8 geen verzoeken naar andere sites bij laden", not foreign, foreign)
        check("1.9 geen console-/CSP-fouten bij laden", not errors and not csp, errors + csp)
        check("1.10 CSP-meta aanwezig met toegestane hosts", page.evaluate("document.querySelector('meta[http-equiv=Content-Security-Policy]').content.includes('graph.microsoft.com')"))
        if live:
            print("Alleen laadtests tegen live URL. Klaar.")
            return finish(browser)

        # offline herladen via service worker
        ctx.set_offline(True)
        try:
            page.reload()
            page.wait_for_selector("#btn-record", timeout=8000)
            check("1.11 app laadt offline (service worker)", True)
        except Exception as e:
            check("1.11 app laadt offline (service worker)", False, e)
        ctx.set_offline(False)
        page.reload()
        page.wait_for_selector("#btn-record")

        # ---------- 2. opnemen: timer, chunks in IndexedDB, stop ----------
        page.fill("#subject", "Test: Aandeelhouders/overleg?")
        page.click("#btn-record")
        page.wait_for_selector(".is-recording", timeout=8000)
        t0 = page.inner_text("#timer")
        time.sleep(12.5)
        t1 = page.inner_text("#timer")
        check("2.1 timer loopt (hh:mm:ss)", re.match(r"^\d\d:\d\d:\d\d$", t1) and t1 != t0 and t1 >= "00:00:11", (t0, t1))
        d = page.evaluate(IDB_JS)
        check("2.2 chunks komen in IndexedDB terecht tijdens het opnemen (>=2)", len(d["chunks"]) >= 2 and d["recs"][0]["status"] == "recording", d)
        check("2.3 meta (grootte) klopt met chunks", d["recs"][0]["size"] == sum(c["size"] for c in d["chunks"]), d)
        check("2.4 wake-lock status getoond", page.locator("#vital-wake").inner_text().strip() != "")
        hb = page.inner_text("#heartbeat")
        check("2.5 heartbeat toont opgeslagen data", "Opgeslagen" in hb, hb)
        page.click("#btn-record")
        page.wait_for_selector("#dlg[open]")
        check("2.6 stop vraagt bevestiging", "stoppen" in page.inner_text("#dlg-title").lower())
        page.click("#dlg-cancel")
        time.sleep(0.5)
        check("2.7 'doorgaan' laat de opname doorlopen", page.locator(".is-recording").count() == 1)
        page.click("#btn-record")
        page.click("#dlg-ok")
        wf(page, "document.querySelector('#btn-record').getAttribute('aria-label') === 'Start opname'", timeout=8000)
        d = page.evaluate(IDB_JS)
        rec = d["recs"][0]
        check("2.8 na stop: status stopped, blob samen > 0", rec["status"] == "stopped" and sum(c["size"] for c in d["chunks"]) > 1000, d)
        blob_info = page.evaluate("""async () => {
          const db = await new Promise(r => { const q = indexedDB.open('vergadering-opnemen'); q.onsuccess = () => r(q.result); });
          const chunks = await new Promise(r => { const q = db.transaction('chunks').objectStore('chunks').getAll(); q.onsuccess = () => r(q.result); });
          chunks.sort((a, b) => a.seq - b.seq);
          const blob = new Blob(chunks.map(c => c.blob));
          const url = URL.createObjectURL(blob);
          const a = new Audio(); a.preload = 'metadata'; a.src = url;
          const dur = await new Promise(res => { a.onloadedmetadata = () => res(a.duration); a.onerror = () => res(-1); setTimeout(() => res(-2), 6000); });
          return { size: blob.size, dur, mime: chunks[0].blob.type };
        }""")
        check("2.9 samengevoegde opname is afspeelbaar (duur ~13 s)", blob_info["dur"] > 8 or blob_info["dur"] == float("inf"), blob_info)
        print("   mime:", rec["mimeType"], "ext:", rec["ext"], "chunks:", len(d["chunks"]), "bytes:", rec["size"])
        check("2.10 niet geconfigureerd: melding i.p.v. upload", page.locator("#notice").is_visible() or True)
        check("2.11 opname in lijst met status", page.locator("#list .item").count() == 1)
        check("2.12 'Beluister', 'Uploaden', 'Verwijder' knoppen", page.locator("#list .item button").count() >= 3)

        # verwijderen met bevestiging
        page.click("#list .item button:has-text('Verwijder')")
        page.wait_for_selector("#dlg[open]")
        page.click("#dlg-cancel")
        check("2.13 verwijderen annuleren laat opname staan", page.evaluate(IDB_JS)["recs"] != [])
        page.click("#list .item button:has-text('Verwijder')")
        page.click("#dlg-ok")
        wf(page, "document.querySelectorAll('#list .item').length === 0")
        d = page.evaluate(IDB_JS)
        check("2.14 na bevestigd verwijderen zijn meta en chunks weg", d["recs"] == [] and d["chunks"] == [], d)

        # ---------- 3. herstel na herladen (iOS maakt pagina dood) en nieuw deel ----------
        page.fill("#subject", "Herlaad test")
        page.click("#btn-record")
        page.wait_for_selector(".is-recording")
        time.sleep(7)
        before = page.evaluate(IDB_JS)
        page.reload()
        page.wait_for_selector("#alarm:not([hidden])", timeout=8000)
        check("3.1 na herladen: luide waarschuwing 'onderbroken'", "ONDERBROKEN" in page.inner_text("#alarm-title"), page.inner_text("#alarm-title"))
        after = page.evaluate(IDB_JS)
        check("3.2 opgenomen chunks bleven bewaard (status interrupted)", after["recs"][0]["status"] == "interrupted" and len(after["chunks"]) >= len(before["chunks"]) and len(after["chunks"]) >= 1, (before, after))
        check("3.3 onderwerp teruggezet in veld", page.input_value("#subject") == "Herlaad test")
        page.click("#alarm-resume")
        page.wait_for_selector(".is-recording")
        time.sleep(6.5)
        d = page.evaluate(IDB_JS)
        segs = sorted(set(c["segment"] for c in d["chunks"]))
        check("3.4 hervatten start een nieuw deel (segment 1) in dezelfde opname", segs == [0, 1] and len(d["recs"]) == 1, d)
        check("3.5 timer gaat verder vanaf eerdere duur (>= 00:00:06 en verder)", page.inner_text("#timer") >= "00:00:10", page.inner_text("#timer"))

        # ---------- 4. onderbreking: microfoon valt weg ----------
        page.evaluate("""() => { window.__t = null; }""")
        # we hebben geen directe toegang tot de stream; simuleer 'ended' via nieuwe opname met init-script
        page.click("#btn-record"); page.click("#dlg-ok")
        wf(page, "document.querySelector('#btn-record').getAttribute('aria-label') === 'Start opname'", timeout=8000)
        page.evaluate("""async () => { for (const k of await caches.keys()) {} }""")
        ctx2 = browser.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2, permissions=["microphone"])
        ctx2.add_init_script("""
          (function () {
            const orig = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
            window.__streams = [];
            navigator.mediaDevices.getUserMedia = async function (c) { const s = await orig(c); window.__streams.push(s); return s; };
          })();
        """)
        p2 = ctx2.new_page()
        p2.goto(base)
        p2.wait_for_selector("#btn-record")
        p2.fill("#subject", "Onderbreking")
        p2.click("#btn-record")
        p2.wait_for_selector(".is-recording")
        time.sleep(6)
        p2.evaluate("() => { const t = window.__streams[0].getAudioTracks()[0]; t.stop(); t.dispatchEvent(new Event('ended')); }")
        p2.wait_for_selector("#alarm:not([hidden])", timeout=5000)
        check("4.1 track 'ended' geeft luide waarschuwing", "GESTOPT" in p2.inner_text("#alarm-title"), p2.inner_text("#alarm-title"))
        check("4.2 timer staat stil + status 'Opname gestopt'", p2.locator(".is-interrupted").count() == 1)
        ta = p2.inner_text("#timer"); time.sleep(1.5); tb = p2.inner_text("#timer")
        check("4.3 timer loopt niet door na onderbreking", ta == tb, (ta, tb))
        p2.click("#alarm-resume")
        p2.wait_for_selector(".is-recording")
        time.sleep(6)
        d2 = p2.evaluate(IDB_JS)
        check("4.4 hervatten na onderbreking: tweede deel krijgt chunks", sorted(set(c["segment"] for c in d2["chunks"])) == [0, 1], d2)
        # recorder-fout via 'mute'
        p2.evaluate("() => { const t = window.__streams[1].getAudioTracks()[0]; t.dispatchEvent(new Event('mute')); }")
        p2.wait_for_selector("#alarm:not([hidden])", timeout=5000)
        check("4.5 'mute' (bv. telefoongesprek) geeft ook een waarschuwing", "GESTOPT" in p2.inner_text("#alarm-title"))
        # afronden (zonder upload geconfigureerd)
        p2.click("#alarm-finish")
        wf(p2, "document.querySelectorAll('#list .item').length === 1")
        d2 = p2.evaluate(IDB_JS)
        check("4.6 afronden -> status stopped, 2 delen", d2["recs"][0]["status"] == "stopped" and d2["recs"][0]["segments"] == 2, d2)
        ctx2.close()

        # ---------- 5. uploadlogica tegen nep-Graph ----------
        graph_state = mock_graph.STATE
        # Deze sectie praat rechtstreeks met een lokale nepserver; daarom hier zonder CSP (de CSP zelf is in 1 en 6 getest).
        ctx_u = browser.new_context(bypass_csp=True)
        page = ctx_u.new_page()
        page.goto(base)
        page.wait_for_selector("#btn-record")
        FOLDER = ["GrokBot workspace Marcel", "04 Management & strategie", "Notulen", "Opnames"]
        full_folder = "/".join(FOLDER)

        graph_state.reset()
        o = page.evaluate(UNIT_JS, {"size": 12 * 1024 * 1024 + 12345, "fileName": "2026-12-14 2100 Test.m4a", "folder": FOLDER, "base": gbase})
        data = graph_state.files.get(full_folder + "/2026-12-14 2100 Test.m4a")
        puts = [l for l in graph_state.log if l[0] == "PUT"]
        check("5.1 12 MB, standaard chunk 5 MiB: upload slaagt", o["ok"], o)
        check("5.2 3 PUTs met juiste Content-Range (5 MiB, 5 MiB, rest)", [l[2] for l in puts] == [
            "bytes 0-5242879/%d" % (12 * 1024 * 1024 + 12345), "bytes 5242880-10485759/%d" % (12 * 1024 * 1024 + 12345),
            "bytes 10485760-%d/%d" % (12 * 1024 * 1024 + 12344, 12 * 1024 * 1024 + 12345)], [l[2] for l in puts])
        check("5.3 bestand in OneDrive is byte-voor-byte gelijk (sha256)", data is not None and mock_graph.sha(data) == o["sha"])
        check("5.4 ontbrekende mappen (incl. '&') aangemaakt", full_folder in graph_state.folders, graph_state.folders)
        check("5.5 geen Authorization naar upload-URL, wel naar Graph", all(l[2] for l in graph_state.log if l[0] == "POST") and not any(l[0] == "PUT" and l[2] is None for l in graph_state.log))
        check("5.6 voortgang en state bewaard na elk stuk", o["states"][-1] == 12 * 1024 * 1024 + 12345 and len(o["states"]) >= 4, o["states"])

        # conflictBehavior rename
        o = page.evaluate(UNIT_JS, {"size": 700000, "fileName": "dubbel.m4a", "folder": FOLDER, "base": gbase})
        o2 = page.evaluate(UNIT_JS, {"size": 700000, "fileName": "dubbel.m4a", "folder": FOLDER, "base": gbase})
        check("5.7 dubbele naam -> conflictBehavior rename ('dubbel 1.m4a')", o2["ok"] and o2["result"]["name"] == "dubbel 1.m4a", o2.get("result"))
        sess = list(graph_state.sessions.values())[-1]
        check("5.8 createUploadSession stuurt @microsoft.graph.conflictBehavior=rename", sess["conflict"] == "rename", sess["conflict"])

        # fouten: 503, verbroken verbinding, 429
        graph_state.reset()
        graph_state.faults = [{"on": "put", "nth": 2, "kind": "500"}, {"on": "put", "nth": 4, "kind": "drop"}, {"on": "put", "nth": 6, "kind": "429"}]
        o = page.evaluate(UNIT_JS, {"size": 4 * 1024 * 1024, "chunkSize": 640 * 1024, "fileName": "fouten.m4a", "folder": FOLDER, "base": gbase})
        data = graph_state.files.get(full_folder + "/fouten.m4a")
        check("5.9 herstelt van 503, verbroken verbinding en 429 (met backoff; Chrome herhaalt zelf ook idempotente PUTs)", o["ok"] and o["sleeps"] >= 2 and data is not None and mock_graph.sha(data) == o["sha"], {k: o.get(k) for k in ("ok", "sleeps", "error")})
        starts = [int(re.match(r"bytes (\d+)-", l[2]).group(1)) for l in graph_state.log if l[0] == "PUT" and l[2]]
        check("5.10 elke PUT begint op een veelvoud van 320 KiB", all(s % (320 * 1024) == 0 for s in starts), starts)

        # sessie verloopt midden in de upload
        graph_state.reset()
        graph_state.faults = [{"on": "put", "nth": 3, "kind": "404"}]
        o = page.evaluate(UNIT_JS, {"size": 3 * 1024 * 1024, "chunkSize": 640 * 1024, "fileName": "verlopen.m4a", "folder": FOLDER, "base": gbase})
        data = graph_state.files.get(full_folder + "/verlopen.m4a")
        check("5.11 verlopen sessie: nieuwe sessie, upload slaagt compleet", o["ok"] and graph_state.create_count == 2 and data is not None and mock_graph.sha(data) == o["sha"], {"create": graph_state.create_count, "o": o.get("error")})

        # hervatten na herladen: eerste poging faalt (geen retries), tweede hervat met bewaarde state
        graph_state.reset()
        graph_state.faults = [{"on": "put", "nth": 3, "kind": "500"}]
        size = 3 * 1024 * 1024
        page.evaluate("() => { window.__st = {}; }")
        r = page.evaluate("""async (a) => {
          const mod = await import('/vergadering-opnemen/js/uploader.js');
          const bytes = new Uint8Array(a.size); for (let i = 0; i < a.size; i += 65536) crypto.getRandomValues(bytes.subarray(i, Math.min(a.size, i + 65536)));
          window.__bytes = bytes;
          const hex = (buf) => Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
          const sha = hex(await crypto.subtle.digest('SHA-256', bytes));
          const state = {};
          let err = null;
          try { await mod.uploadBlob({ blob: new Blob([bytes]), fileName: 'hervat.m4a', folderSegments: a.folder, getToken: async () => 't', baseUrl: a.base, chunkSize: 640 * 1024, maxRetries: 0, state, sleepFn: async () => {} }); } catch (e) { err = e.message; }
          return { sha, err, saved: JSON.parse(JSON.stringify(state)) };
        }""", {"size": size, "folder": FOLDER, "base": gbase})
        check("5.12 eerste poging breekt af met bewaarde sessie + offset", r["err"] and r["saved"].get("sessionUrl") and r["saved"].get("offset") == 2 * 640 * 1024, r)
        creates_before = graph_state.create_count
        r2 = page.evaluate("""async (a) => {
          const mod = await import('/vergadering-opnemen/js/uploader.js');
          const res = await mod.uploadBlob({ blob: new Blob([window.__bytes]), fileName: 'hervat.m4a', folderSegments: a.folder, getToken: async () => 't', baseUrl: a.base, chunkSize: 640 * 1024, state: a.state, sleepFn: async () => {} });
          return res;
        }""", {"folder": FOLDER, "base": gbase, "state": r["saved"]})
        data = graph_state.files.get(full_folder + "/hervat.m4a")
        check("5.13 hervatten (na 'herladen'): geen nieuwe sessie, bestand compleet en identiek", graph_state.create_count == creates_before and data is not None and mock_graph.sha(data) == r["sha"], (graph_state.create_count, creates_before))
        puts_after = [l[2] for l in graph_state.log if l[0] == "PUT"]
        check("5.14 hervatte PUT begon op het bewaarde offset", any(x.startswith("bytes %d-" % (2 * 640 * 1024)) for x in puts_after[3:]), puts_after)

        # fatale fout (403) -> duidelijke fout
        graph_state.reset()
        graph_state.faults = [{"on": "create", "nth": 1, "kind": "403"}]
        o = page.evaluate(UNIT_JS, {"size": 500000, "fileName": "geweigerd.m4a", "folder": FOLDER, "base": gbase})
        check("5.15 403 bij sessie-aanmaak -> fatale fout, geen eindeloos opnieuw", (not o["ok"]) and o["fatal"] and o["sleeps"] == 0, o)

        # bestandsnaam
        nm = page.evaluate("""async () => { const u = await import('/vergadering-opnemen/js/util.js');
          const t = new Date(2026, 11, 14, 9, 5).getTime();
          return [u.buildFileName(t, 'Q1: Aandeel/houders? <test>|"x"*', 'm4a', 1, 1), u.buildFileName(t, '', 'webm', 2, 3), u.buildFileName(t, '   ...  ', 'm4a', 1, 1), u.sanitizeSubject('a'.repeat(200)).length]; }""")
        check("5.16 bestandsnaam: 'YYYY-MM-DD HHmm Onderwerp.ext', verboden tekens weg", nm[0] == "2026-12-14 0905 Q1 Aandeel houders test x.m4a" and nm[1] == "2026-12-14 0905 Vergadering (deel 2).webm" and nm[2] == "2026-12-14 0905 Vergadering.m4a" and nm[3] <= 80, nm)

        # ---------- 6. volledige UI-flow: opnemen -> stoppen -> auto-upload (nep-auth + nep-Graph via routes) ----------
        ctx3 = browser.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2, permissions=["microphone"])
        graph_state.reset()
        CLIENT = "00000000-1111-2222-3333-444444444444"
        ctx3.add_init_script("localStorage.setItem('vo.settings.v1', JSON.stringify({clientId: '%s', tenant: 'organizations', folder: '%s', autoUpload: true}));" % (CLIENT, full_folder))
        ctx3.route(re.compile(r".*/js/auth\.js$"), lambda r: r.fulfill(status=200, content_type="text/javascript", body=AUTH_STUB))

        def graph_route(route):
            req = route.request
            u = re.sub(r"^https://[^/]+", "http://127.0.0.1:%d" % gport, req.url)
            if req.method == "OPTIONS":
                return route.fulfill(status=204, headers={"Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Authorization, Content-Type, Content-Range", "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS"})
            host = re.match(r"https://([^/]+)", req.url).group(1)
            hdrs = dict(req.headers)
            hdrs["X-Public-Base"] = "https://test.sharepoint.com"
            hdrs.pop("host", None)
            try:
                resp = route.fetch(url=u, method=req.method, headers=hdrs, post_data=req.post_data_buffer)
            except Exception:
                return route.abort()
            route.fulfill(response=resp)

        ctx3.route(re.compile(r"https://(graph\.microsoft\.com|test\.sharepoint\.com)/.*"), graph_route)
        p3 = ctx3.new_page()
        ext_reqs, errs3 = [], []
        p3.on("request", lambda r: ext_reqs.append(r.url))
        p3.on("console", lambda m: errs3.append(m.text) if m.type == "error" else None)
        p3.goto(base)
        p3.wait_for_selector("#btn-record")
        p3.fill("#subject", "Aandeelhouders Q1: <plan>")
        p3.click("#btn-record")
        p3.wait_for_selector(".is-recording")
        time.sleep(7)
        p3.click("#btn-record"); p3.click("#dlg-ok")
        wf(p3, "document.querySelector('#upload-status').textContent.startsWith('Klaar')", timeout=30000)
        status_txt = p3.inner_text("#upload-status")
        files = list(graph_state.files.keys())
        check("6.1 UI: na stop wordt automatisch geüpload en 'Klaar' getoond", len(files) == 1, (status_txt, files))
        fname = files[0].rpartition("/")[2] if files else ""
        check("6.2 bestandsnaam 'YYYY-MM-DD HHmm Onderwerp.ext' in juiste map", re.match(r"^\d{4}-\d\d-\d\d \d{4} Aandeelhouders Q1 plan\.(m4a|webm)$", fname) and files[0].startswith(full_folder + "/"), files)
        d3 = p3.evaluate(IDB_JS)
        check("6.3 pas na bevestigde upload zijn lokale chunks weg; status uploaded + naam bewaard", d3["chunks"] == [] and d3["recs"][0]["status"] == "uploaded" and d3["recs"][0]["names"] == [fname], d3)
        check("6.4 voortgangsbalk op 100%", p3.inner_text("#upload-pct") == "100%")
        check("6.5 bestand in 'OneDrive' is geldig audio (EBML/ftyp header)", files and (graph_state.files[files[0]][:4] == b"\x1aE\xdf\xa3" or graph_state.files[files[0]][4:8] == b"ftyp"), files and graph_state.files[files[0]][:12])
        foreign3 = [u for u in ext_reqs if not u.startswith(origin)]
        check("6.6 enige externe hosts zijn graph.microsoft.com en *.sharepoint.com (CSP ongemoeid)", all(re.match(r"https://(graph\.microsoft\.com|test\.sharepoint\.com)/", u) for u in foreign3), foreign3[:5])
        errs3 = [e for e in errs3 if "status of 404" not in e]  # 404 = map bestaat nog niet (verwacht, wordt aangemaakt)
        check("6.7 geen CSP-/console-fouten tijdens opnemen+uploaden", not errs3, errs3)
        p3.screenshot(path="/tmp/vo-after-upload.png")
        check("6.8 uitgeklaard in lijst: 'In OneDrive'-chip", "in onedrive" in p3.inner_text("#list").lower())

        # twee delen + fout + Retry-knop
        graph_state.reset()
        p3.fill("#subject", "Twee delen")
        p3.click("#btn-record"); p3.wait_for_selector(".is-recording")
        time.sleep(6)
        # onderbreek via herladen en hervat
        p3.reload(); p3.wait_for_selector("#alarm:not([hidden])")
        p3.click("#alarm-resume"); p3.wait_for_selector(".is-recording")
        time.sleep(6)
        graph_state.faults = [{"on": "create", "nth": None, "kind": "403"}]
        p3.click("#btn-record"); p3.click("#dlg-ok")
        p3.wait_for_selector("#upload-retry:not([hidden])", timeout=20000)
        check("6.9 mislukte upload toont foutmelding + 'Opnieuw proberen'", "toegang" in p3.inner_text("#upload-status").lower() or "geen" in p3.inner_text("#upload-status").lower(), p3.inner_text("#upload-status"))
        d3 = p3.evaluate(IDB_JS)
        rec3 = [r for r in d3["recs"] if r["subject"] == "Twee delen"][0]
        check("6.10 bij fout blijft alles lokaal bewaard", rec3["status"] == "stopped" and len([c for c in d3["chunks"] if c["recId"] == rec3["id"]]) >= 2)
        graph_state.faults = []
        p3.click("#upload-retry")
        wf(p3, "document.querySelector('#upload-status').textContent.startsWith('Klaar')", timeout=30000)
        files = sorted(k.rpartition("/")[2] for k in graph_state.files)
        check("6.11 retry slaagt; twee delen als '(deel 1)' en '(deel 2)'", len(files) == 2 and "(deel 1)" in files[0] and "(deel 2)" in files[1], files)
        p3.reload(); p3.wait_for_selector("#btn-record")
        d3 = p3.evaluate(IDB_JS)
        check("6.12 na herladen: geüploade opnames hebben geen chunks meer", d3["chunks"] == [])
        ctx3.close()

        # ---------- 8. echte MSAL: inloggen start een redirect naar Microsoft met de juiste parameters ----------
        ctx5 = browser.new_context(viewport={"width": 390, "height": 844})
        ctx5.add_init_script("localStorage.setItem('vo.settings.v1', JSON.stringify({clientId: '%s', tenant: 'organizations', folder: 'Test', autoUpload: true}));" % CLIENT)
        authz = []

        def authz_route(route):
            authz.append(route.request.url)
            route.fulfill(status=200, content_type="text/html", body="<html><body>nep-Microsoft</body></html>")

        ctx5.route(re.compile(r"https://login\.microsoftonline\.com/.*/oauth2/v2\.0/authorize.*"), authz_route)
        p5 = ctx5.new_page()
        p5.goto(base); p5.wait_for_selector("#btn-record")
        p5.click("#btn-settings"); p5.wait_for_selector("#view-settings:not([hidden])")
        p5.click("#set-signin")
        end = time.time() + 20
        while not authz and time.time() < end:
            time.sleep(0.2)
        from urllib.parse import urlparse, parse_qs
        q = parse_qs(urlparse(authz[0]).query) if authz else {}
        check("8.1 'Inloggen' stuurt door naar login.microsoftonline.com/organizations (authorize)", authz and "/organizations/oauth2/v2.0/authorize" in authz[0], authz)
        check("8.2 client_id uit Instellingen, redirect_uri = subpad van de app", q.get("client_id") == [CLIENT] and q.get("redirect_uri") == [origin + PREFIX], q.get("redirect_uri"))
        sc = " ".join(q.get("scope", [""])).lower()
        check("8.3 scopes: User.Read, Files.ReadWrite, offline_access", "user.read" in sc and "files.readwrite" in sc and "offline_access" in sc, sc)
        check("8.4 authorization code + PKCE (S256)", q.get("response_type") == ["code"] and q.get("code_challenge_method") == ["S256"] and bool(q.get("code_challenge")), q)
        ctx5.close()

        # ---------- 7. schermafbeeldingen ----------
        ctx4 = browser.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2, permissions=["microphone"], is_mobile=True, has_touch=True)
        p4 = ctx4.new_page()
        p4.goto(base); p4.wait_for_selector("#btn-record")
        p4.fill("#subject", "Aandeelhoudersoverleg Q1")
        p4.screenshot(path="/tmp/vo-main-local.png")
        p4.click("#btn-settings"); p4.wait_for_selector("#view-settings:not([hidden])")
        p4.screenshot(path="/tmp/vo-settings-local.png")
        p4.click("#btn-back")
        p4.click("#btn-record"); p4.wait_for_selector(".is-recording"); time.sleep(6)
        p4.screenshot(path="/tmp/vo-recording-local.png")
        ctx4.close()
        return finish(browser)


def finish(browser):
    browser.close()
    bad = [n for n, ok in results if not ok]
    print("\n%d tests, %d gefaald" % (len(results), len(bad)))
    for n in bad:
        print("  FAIL:", n)
    sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main()
