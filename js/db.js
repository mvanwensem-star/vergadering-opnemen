// IndexedDB: elk stukje opname wordt direct bewaard, zodat er niets verloren gaat
// als iOS de pagina onderbreekt of herlaadt.
var DB_NAME = "vergadering-opnemen";
var dbp = null;

export function openDb() {
  if (dbp) return dbp;
  dbp = new Promise(function (resolve, reject) {
    var req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = function () {
      var db = req.result;
      if (!db.objectStoreNames.contains("recordings")) db.createObjectStore("recordings", { keyPath: "id" });
      if (!db.objectStoreNames.contains("chunks")) db.createObjectStore("chunks", { keyPath: ["recId", "seq"] });
    };
    req.onsuccess = function () { resolve(req.result); };
    req.onerror = function () { reject(req.error); };
  });
  return dbp;
}

function done(tx) {
  return new Promise(function (resolve, reject) {
    tx.oncomplete = function () { resolve(); };
    tx.onerror = function () { reject(tx.error); };
    tx.onabort = function () { reject(tx.error || new Error("IndexedDB-transactie afgebroken")); };
  });
}

function reqP(r) {
  return new Promise(function (resolve, reject) {
    r.onsuccess = function () { resolve(r.result); };
    r.onerror = function () { reject(r.error); };
  });
}

export async function putRec(rec) {
  var db = await openDb();
  var tx = db.transaction("recordings", "readwrite");
  tx.objectStore("recordings").put(rec);
  return done(tx);
}

export async function getRec(id) {
  var db = await openDb();
  return reqP(db.transaction("recordings").objectStore("recordings").get(id));
}

export async function allRecs() {
  var db = await openDb();
  var list = await reqP(db.transaction("recordings").objectStore("recordings").getAll());
  list.sort(function (a, b) { return b.startedAt - a.startedAt; });
  return list;
}

// Chunk en metadata in een transactie: of allebei, of geen van beide.
export async function addChunk(rec, chunk) {
  var db = await openDb();
  var tx = db.transaction(["chunks", "recordings"], "readwrite");
  tx.objectStore("chunks").put(chunk);
  tx.objectStore("recordings").put(rec);
  return done(tx);
}

export async function getChunks(recId) {
  var db = await openDb();
  var range = IDBKeyRange.bound([recId, 0], [recId, Number.MAX_SAFE_INTEGER]);
  return reqP(db.transaction("chunks").objectStore("chunks").getAll(range));
}

export async function deleteChunks(recId) {
  var db = await openDb();
  var tx = db.transaction("chunks", "readwrite");
  tx.objectStore("chunks").delete(IDBKeyRange.bound([recId, 0], [recId, Number.MAX_SAFE_INTEGER]));
  return done(tx);
}

export async function deleteRec(id) {
  var db = await openDb();
  var tx = db.transaction(["chunks", "recordings"], "readwrite");
  tx.objectStore("chunks").delete(IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]));
  tx.objectStore("recordings").delete(id);
  return done(tx);
}
