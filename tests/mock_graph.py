"""Kleine nep-Microsoft-Graph-server voor de tests (geen echte Microsoft-verbinding nodig).

Nabootst: map controleren/aanmaken, createUploadSession en de hervatbare PUT-stukjes met
Content-Range-controle. Fouten kunnen worden ingeschakeld via server.faults.
"""
import json, re, threading, hashlib, uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote

UNIT = 320 * 1024


class State:
    def __init__(self):
        self.reset()

    def reset(self):
        self.folders = set()
        self.sessions = {}      # id -> dict(name,total,data,folder)
        self.files = {}         # path -> bytes
        self.log = []           # (method, path, extra)
        self.faults = []        # lijst van dicts: {"on": "put"|"create"|"status", "nth": n, "kind": "500"|"drop"|"404"|"429"|"403"}
        self.put_count = 0
        self.create_count = 0
        self.lock = threading.Lock()


STATE = State()


def take_fault(kind_on, counter):
    for f in STATE.faults:
        if f["on"] == kind_on and (f.get("nth") is None or f["nth"] == counter) and not f.get("used"):
            f["used"] = True
            return f["kind"]
    return None


class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):
        pass

    def cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type, Content-Range")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, PUT, OPTIONS")

    def send_json(self, code, obj, extra=None):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.cors()
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def drop(self):
        self.close_connection = True
        try:
            self.connection.shutdown(2)
        except Exception:
            pass

    def read_body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return self.rfile.read(n) if n else b""

    def do_OPTIONS(self):
        self.send_response(204)
        self.cors()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        path = unquote(self.path.split("?")[0])
        with STATE.lock:
            STATE.log.append(("GET", path, self.headers.get("Authorization")))
            m = re.match(r"^/upload/(\w+)$", path)
            if m:
                if take_fault("status", None):
                    return self.send_json(500, {})
                s = STATE.sessions.get(m.group(1))
                if not s:
                    return self.send_json(404, {"error": {"code": "itemNotFound"}})
                return self.send_json(200, {"nextExpectedRanges": ["%d-" % len(s["data"])]})
            m = re.match(r"^/v1\.0/me/drive/root:/(.+)$", path)
            if m:
                p = m.group(1).rstrip(":")
                if p in STATE.folders:
                    return self.send_json(200, {"name": p.split("/")[-1], "folder": {}})
                return self.send_json(404, {"error": {"code": "itemNotFound"}})
            if path == "/v1.0/me/drive":
                return self.send_json(200, {"id": "drive1"})
        self.send_json(404, {})

    def do_POST(self):
        path = unquote(self.path.split("?")[0])
        body = self.read_body()
        with STATE.lock:
            auth = self.headers.get("Authorization")
            STATE.log.append(("POST", path, auth))
            m = re.match(r"^/v1\.0/me/drive/root:/(.+):/children$", path)
            if m or path == "/v1.0/me/drive/root/children":
                parent = m.group(1) if m else ""
                name = json.loads(body)["name"]
                full = (parent + "/" + name) if parent else name
                if parent and parent not in STATE.folders:
                    return self.send_json(404, {})
                if full in STATE.folders:
                    return self.send_json(409, {"error": {"code": "nameAlreadyExists"}})
                STATE.folders.add(full)
                return self.send_json(201, {"name": name, "folder": {}})
            m = re.match(r"^/v1\.0/me/drive/root:/(.+):/createUploadSession$", path)
            if m:
                STATE.create_count += 1
                fault = take_fault("create", STATE.create_count)
                if fault == "403":
                    return self.send_json(403, {"error": {"code": "accessDenied"}})
                if fault == "500":
                    return self.send_json(500, {})
                full = m.group(1)
                folder, _, fname = full.rpartition("/")
                if folder not in STATE.folders:
                    return self.send_json(404, {"error": {"code": "itemNotFound"}})
                sid = uuid.uuid4().hex[:12]
                payload = json.loads(body)
                STATE.sessions[sid] = {"name": payload["item"]["name"], "conflict": payload["item"].get("@microsoft.graph.conflictBehavior"), "folder": folder, "data": b"", "total": None}
                public = self.headers.get("X-Public-Base")
                base = public if public else "http://%s" % self.headers.get("Host")
                return self.send_json(200, {"uploadUrl": "%s/upload/%s" % (base, sid), "expirationDateTime": "2099-01-01T00:00:00Z"})
        self.send_json(404, {})

    def do_PUT(self):
        path = unquote(self.path.split("?")[0])
        body = self.read_body()
        with STATE.lock:
            STATE.put_count += 1
            n = STATE.put_count
            m = re.match(r"^/upload/(\w+)$", path)
            cr = self.headers.get("Content-Range")
            STATE.log.append(("PUT", path, cr))
            if self.headers.get("Authorization"):
                return self.send_json(400, {"error": "Authorization hoort niet mee te gaan naar de upload-URL"})
            fault = take_fault("put", n)
            if fault == "drop":
                return self.drop()
            if fault == "500":
                return self.send_json(503, {}, {"Retry-After": "0"})
            if fault == "429":
                return self.send_json(429, {}, {"Retry-After": "1"})
            if fault == "404":
                STATE.sessions.pop(m.group(1), None)
                return self.send_json(404, {"error": {"code": "itemNotFound"}})
            if not m or m.group(1) not in STATE.sessions:
                return self.send_json(404, {"error": {"code": "itemNotFound"}})
            s = STATE.sessions[m.group(1)]
            mm = re.match(r"^bytes (\d+)-(\d+)/(\d+)$", cr or "")
            if not mm:
                return self.send_json(400, {"error": "Content-Range ontbreekt"})
            a, b, t = map(int, mm.groups())
            if len(body) != b - a + 1:
                return self.send_json(400, {"error": "Content-Length klopt niet met Content-Range"})
            if a != len(s["data"]):
                return self.send_json(416, {"error": "verkeerde offset", "nextExpectedRanges": ["%d-" % len(s["data"])]})
            if b + 1 != t and len(body) % UNIT != 0:
                return self.send_json(400, {"error": "chunk geen veelvoud van 320 KiB"})
            s["data"] += body
            s["total"] = t
            if b + 1 == t:
                name = s["name"]
                full = s["folder"] + "/" + name
                i = 1
                while full in STATE.files:
                    base, dot, ext = name.rpartition(".")
                    full = s["folder"] + "/" + "%s %d.%s" % (base, i, ext)
                    i += 1
                STATE.files[full] = s["data"]
                return self.send_json(201, {"id": "item-" + sid_of(m), "name": full.rpartition("/")[2], "size": t, "webUrl": "https://example.invalid/" + full})
            return self.send_json(202, {"nextExpectedRanges": ["%d-" % len(s["data"])]})


def sid_of(m):
    return m.group(1)


def start(port=0):
    srv = ThreadingHTTPServer(("127.0.0.1", port), H)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    return srv


def sha(b):
    return hashlib.sha256(b).hexdigest()
