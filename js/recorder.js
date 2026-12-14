// Opnemen met MediaRecorder in segmenten. Elk segment is een los, geldig bestand.

var CANDIDATES = [
  ["audio/mp4;codecs=mp4a.40.2", "m4a"],
  ["audio/mp4", "m4a"],
  ["audio/webm;codecs=opus", "webm"],
  ["audio/webm", "webm"],
  ["audio/ogg;codecs=opus", "ogg"]
];

export function pickMime() {
  if (typeof MediaRecorder === "undefined") return null;
  for (var i = 0; i < CANDIDATES.length; i++) {
    var c = CANDIDATES[i];
    try { if (MediaRecorder.isTypeSupported(c[0])) return { mimeType: c[0], ext: c[1] }; } catch (e) { /* volgende */ }
  }
  return { mimeType: "", ext: "m4a" };
}

export function extFor(mimeType) {
  if (/mp4|aac/i.test(mimeType)) return "m4a";
  if (/webm/i.test(mimeType)) return "webm";
  if (/ogg/i.test(mimeType)) return "ogg";
  return "m4a";
}

export var TIMESLICE_MS = 5000;

export class SegmentRecorder {
  // hooks: onChunk(blob) -> Promise, onInterrupt(reason, detail)
  constructor(hooks, mime) {
    this.hooks = hooks;
    this.mime = mime;
    this.stream = null;
    this.mr = null;
    this.stopRequested = false;
    this.interrupted = false;
    this.queue = Promise.resolve();
    this.mimeType = "";
  }

  async start() {
    var stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: true }
    });
    this.stream = stream;
    var opts = { audioBitsPerSecond: 96000 };
    if (this.mime && this.mime.mimeType) opts.mimeType = this.mime.mimeType;
    var mr;
    try { mr = new MediaRecorder(stream, opts); } catch (e) { mr = new MediaRecorder(stream); }
    this.mr = mr;
    this.mimeType = mr.mimeType || (this.mime && this.mime.mimeType) || "";
    var self = this;
    mr.ondataavailable = function (ev) {
      if (ev.data && ev.data.size > 0) {
        var blob = ev.data;
        self.queue = self.queue.then(function () { return self.hooks.onChunk(blob); }).catch(function (err) {
          self.fire("opslag", err);
        });
      }
    };
    mr.onerror = function (ev) { self.fire("recorder", ev && ev.error ? ev.error : ev); };
    mr.onstop = function () { if (!self.stopRequested) self.fire("gestopt"); };
    stream.getAudioTracks().forEach(function (t) {
      t.addEventListener("ended", function () { if (!self.stopRequested) self.fire("microfoon-weg"); });
      t.addEventListener("mute", function () { if (!self.stopRequested) self.fire("microfoon-stil"); });
    });
    mr.start(TIMESLICE_MS);
  }

  fire(reason, detail) {
    if (this.stopRequested) return;
    this.interrupted = true;
    try { this.hooks.onInterrupt(reason, detail); } catch (e) { /* negeren */ }
  }

  get state() { return this.mr ? this.mr.state : "inactive"; }

  // Stopt en wacht tot het laatste stukje is opgeslagen.
  async stop() {
    this.stopRequested = true;
    var mr = this.mr;
    if (mr && mr.state !== "inactive") {
      await new Promise(function (resolve) {
        var finished = false;
        function fin() { if (!finished) { finished = true; resolve(); } }
        mr.addEventListener("stop", fin);
        try { mr.stop(); } catch (e) { fin(); }
        setTimeout(fin, 4000);
      });
    }
    await this.queue;
    this.release();
  }

  release() {
    if (this.stream) {
      this.stream.getTracks().forEach(function (t) { try { t.stop(); } catch (e) { /* negeren */ } });
      this.stream = null;
    }
  }
}
