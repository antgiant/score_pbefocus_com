/**
 * QR merge: pass a quiz and its scores between two devices with no account
 * and no internet. One device shows the quiz as a short loop of QR codes; the
 * other scans them with its camera and merges them with the same import path
 * as a .yjs file (CRDT merge by quiz UUID, with a backup first).
 *
 * Nothing leaves either device: the codes go from a screen to a camera, and the
 * camera image is only read in memory while scanning.
 *
 * Frame text:  PBEQR1|{messageId}|{z or r}|{index}|{count}|{base64 chunk}
 *   z = deflate-raw compressed, r = raw (browsers without CompressionStream)
 */
var QrMergeCodec = (function () {
  var PREFIX = "PBEQR1";
  var CHUNK_CHARS = 600; // small codes scan reliably from a phone screen

  function qrBytesToBase64(bytes) {
    var out = "";
    for (var i = 0; i < bytes.length; i += 0x8000) {
      out += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(out);
  }

  function qrBase64ToBytes(text) {
    var bin = atob(text);
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) { bytes[i] = bin.charCodeAt(i); }
    return bytes;
  }

  function streamBytes(bytes, stream) {
    var piped = new Blob([bytes]).stream().pipeThrough(stream);
    return new Response(piped).arrayBuffer().then(function (buf) { return new Uint8Array(buf); });
  }

  function canCompress() {
    return typeof CompressionStream === "function" && typeof DecompressionStream === "function";
  }

  /** Resolves { flag, bytes }: compressed when the browser can, raw otherwise. */
  function pack(bytes) {
    if (!canCompress()) { return Promise.resolve({ flag: "r", bytes: bytes }); }
    return streamBytes(bytes, new CompressionStream("deflate-raw")).then(function (z) {
      return z.length < bytes.length ? { flag: "z", bytes: z } : { flag: "r", bytes: bytes };
    }, function () {
      return { flag: "r", bytes: bytes };
    });
  }

  function unpack(flag, bytes) {
    if (flag === "r") { return Promise.resolve(bytes); }
    if (!canCompress()) { return Promise.reject({ code: "no-decompress" }); }
    return streamBytes(bytes, new DecompressionStream("deflate-raw"));
  }

  function newMessageId() {
    var b = new Uint8Array(4);
    crypto.getRandomValues(b);
    return Array.prototype.map.call(b, function (x) { return ("0" + x.toString(16)).slice(-2); }).join("");
  }

  /** Resolves the list of frame strings for these bytes. */
  function encode(bytes, options) {
    var chunkChars = (options && options.chunkChars) || CHUNK_CHARS;
    var id = (options && options.messageId) || newMessageId();
    return pack(bytes).then(function (packed) {
      var text = qrBytesToBase64(packed.bytes);
      var chunks = [];
      for (var i = 0; i < text.length; i += chunkChars) { chunks.push(text.slice(i, i + chunkChars)); }
      if (!chunks.length) { chunks.push(""); }
      return chunks.map(function (c, n) {
        return [PREFIX, id, packed.flag, n + 1, chunks.length, c].join("|");
      });
    });
  }

  function parse(text) {
    if (typeof text !== "string" || text.indexOf(PREFIX + "|") !== 0) { return null; }
    var parts = text.split("|");
    if (parts.length !== 6) { return null; }
    var index = parseInt(parts[3], 10), count = parseInt(parts[4], 10);
    if (!(count >= 1) || !(index >= 1) || index > count || (parts[2] !== "z" && parts[2] !== "r")) { return null; }
    return { id: parts[1], flag: parts[2], index: index, count: count, data: parts[5] };
  }

  /**
   * Gathers frames in any order. add() returns
   *   { state: "ignored" }                       not one of our codes
   *   { state: "progress", have, count }         still collecting
   *   { state: "complete", have, count, bytes }  promise of the bytes
   * A code from a different message starts over.
   */
  function createCollector() {
    var current = null;
    return {
      add: function (text) {
        var f = parse(text);
        if (!f) { return { state: "ignored" }; }
        if (!current || current.id !== f.id || current.count !== f.count) {
          current = { id: f.id, flag: f.flag, count: f.count, parts: {}, have: 0, done: false };
        }
        if (!(f.index in current.parts)) {
          current.parts[f.index] = f.data;
          current.have++;
        }
        if (current.have < current.count) {
          return { state: "progress", have: current.have, count: current.count };
        }
        if (current.done) { return { state: "progress", have: current.have, count: current.count }; }
        current.done = true;
        var text64 = "";
        for (var i = 1; i <= current.count; i++) { text64 += current.parts[i]; }
        var flag = current.flag;
        var bytes = Promise.resolve().then(function () { return unpack(flag, qrBase64ToBytes(text64)); });
        return { state: "complete", have: current.have, count: current.count, bytes: bytes };
      },
      reset: function () { current = null; }
    };
  }

  return { encode: encode, parse: parse, createCollector: createCollector, toBase64: qrBytesToBase64, fromBase64: qrBase64ToBytes, CHUNK_CHARS: CHUNK_CHARS };
})();

var QrMergeUI = (function () {
  var FRAME_MS = 700;
  var SCAN_MS = 150;
  var JSQR_PATH = "scripts/vendor/jsQR.js";
  var active = null; // { overlay, cleanup }

  function qrEsc(text) {
    var div = document.createElement("div");
    div.textContent = text == null ? "" : String(text);
    return div.innerHTML;
  }

  function close() {
    if (!active) { return; }
    var a = active;
    active = null;
    try { a.cleanup(); } catch (e) {}
    a.overlay.remove();
  }

  function openQrDialog(innerHTML) {
    close();
    var overlay = document.createElement("div");
    overlay.className = "sync-dialog-overlay qr-overlay";
    overlay.innerHTML = '<div class="sync-dialog qr-dialog" role="dialog" aria-modal="true" aria-labelledby="qr-dialog-title">' + innerHTML +
      '<div class="storage-footer"><button type="button" class="config-add-btn" id="qr-close">' + qrEsc(t("qr.close")) + '</button></div></div>';
    document.body.appendChild(overlay);
    active = { overlay: overlay, cleanup: function () {} };
    overlay.querySelector("#qr-close").addEventListener("click", close);
    overlay.addEventListener("keydown", function (e) { if (e.key === "Escape") { close(); } });
    overlay.querySelector("#qr-close").focus();
    return overlay;
  }

  function ensureImportExport() {
    return typeof ensure_feature_loaded === "function" ? ensure_feature_loaded("importExport") : Promise.resolve();
  }

  function renderCode(text) {
    var qr = qrcode(0, "L");
    qr.addData(text, "Byte");
    qr.make();
    return qr.createDataURL(4, 4);
  }

  var SHOWN_PREFIX = "pbe-qr-shown:";

  /** State vector saved when this device last finished showing codes for a quiz (base64), or null. */
  function readShown(sessionId) {
    try { return localStorage.getItem(SHOWN_PREFIX + sessionId); } catch (e) { return null; }
  }

  function writeShown(sessionId, vector) {
    try { localStorage.setItem(SHOWN_PREFIX + sessionId, QrMergeCodec.toBase64(vector)); } catch (e) {}
  }

  /**
   * Bytes to show: only what changed since this device last finished showing
   * codes (mode "changes"), or the whole quiz (mode "all"). Also returns the
   * state vector to save once the other device has them.
   */
  function bytesFor(sessionId, mode) {
    var doc = typeof getSessionDoc === "function" ? getSessionDoc(sessionId) : null;
    if (!doc) { return null; }
    var vector = Y.encodeStateVector(doc);
    var saved = mode === "changes" ? readShown(sessionId) : null;
    var bytes = saved ? Y.encodeStateAsUpdate(doc, QrMergeCodec.fromBase64(saved)) : exportSession(sessionId);
    return bytes ? { bytes: bytes, vector: vector } : null;
  }

  /** Show the current quiz as a looping set of QR codes. */
  function showCodes(mode) {
    var sessionId = get_current_session_id();
    var hasSaved = !!readShown(sessionId);
    mode = mode || (hasSaved ? "changes" : "all");
    var overlay = openQrDialog('<h2 id="qr-dialog-title">' + qrEsc(t("qr.show_title")) + '</h2>' +
      '<p>' + qrEsc(t("qr.show_help")) + '</p>' +
      (hasSaved ? '<p><button type="button" class="config-add-btn" id="qr-mode-changes"' + (mode === "changes" ? ' aria-pressed="true"' : ' aria-pressed="false"') + '>' + qrEsc(t("qr.mode_changes")) + '</button> ' +
        '<button type="button" class="config-add-btn" id="qr-mode-all"' + (mode === "all" ? ' aria-pressed="true"' : ' aria-pressed="false"') + '>' + qrEsc(t("qr.mode_all")) + '</button></p>' : '') +
      '<div class="qr-code-box"><img id="qr-code-img" alt="' + qrEsc(t("qr.code_alt")) + '"></div>' +
      '<p id="qr-show-progress" class="storage-hint" role="status" aria-live="polite"></p>' +
      '<p class="storage-hint">' + qrEsc(t("qr.done_hint")) + '</p>' +
      '<button type="button" class="config-add-btn" id="qr-done">' + qrEsc(t("qr.done_button")) + '</button>');
    var timer = null;
    var shownVector = null;
    active.cleanup = function () { clearTimeout(timer); };
    var modeChanges = overlay.querySelector("#qr-mode-changes");
    var modeAll = overlay.querySelector("#qr-mode-all");
    if (modeChanges) { modeChanges.addEventListener("click", function () { showCodes("changes"); }); }
    if (modeAll) { modeAll.addEventListener("click", function () { showCodes("all"); }); }
    overlay.querySelector("#qr-done").addEventListener("click", function () {
      if (shownVector) { writeShown(sessionId, shownVector); }
      close();
    });
    return ensureImportExport().then(function () {
      var picked = bytesFor(sessionId, mode);
      if (!picked) { throw { code: "export" }; }
      shownVector = picked.vector;
      return QrMergeCodec.encode(picked.bytes);
    }).then(function (frames) {
      if (!active || active.overlay !== overlay) { return; }
      var img = overlay.querySelector("#qr-code-img");
      var label = overlay.querySelector("#qr-show-progress");
      var i = 0;
      var tick = function () {
        img.src = renderCode(frames[i]);
        label.textContent = t("qr.show_progress", { index: i + 1, count: frames.length });
        i = (i + 1) % frames.length;
        timer = setTimeout(tick, FRAME_MS);
      };
      tick();
    }).catch(function () {
      var label = overlay.querySelector("#qr-show-progress");
      if (label) { label.textContent = t("qr.error_export"); }
    });
  }

  function loadScriptOnce(src) {
    if (typeof load_script_once === "function") { return load_script_once(src); }
    return new Promise(function (resolve, reject) {
      var s = document.createElement("script");
      s.src = src; s.async = true; s.onload = resolve; s.onerror = reject;
      document.head.appendChild(s);
    });
  }

  /** Resolves a function(video, canvas) -> Promise<string[]> of QR texts in view. */
  function createReader() {
    if (typeof BarcodeDetector === "function" && BarcodeDetector.getSupportedFormats) {
      return BarcodeDetector.getSupportedFormats().then(function (formats) {
        if (formats.indexOf("qr_code") === -1) { throw new Error("no qr"); }
        var detector = new BarcodeDetector({ formats: ["qr_code"] });
        return function (video) {
          return detector.detect(video).then(function (codes) { return codes.map(function (c) { return c.rawValue; }); });
        };
      }).catch(jsqrReader);
    }
    return jsqrReader();
  }

  function jsqrReader() {
    return loadScriptOnce(JSQR_PATH).then(function () {
      return function (video, canvas) {
        var w = video.videoWidth, h = video.videoHeight;
        if (!w || !h) { return Promise.resolve([]); }
        var scale = Math.min(1, 720 / Math.max(w, h));
        canvas.width = Math.round(w * scale);
        canvas.height = Math.round(h * scale);
        var ctx = canvas.getContext("2d", { willReadFrequently: true });
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        var image = ctx.getImageData(0, 0, canvas.width, canvas.height);
        var found = jsQR(image.data, canvas.width, canvas.height, { inversionAttempts: "dontInvert" });
        return Promise.resolve(found ? [found.data] : []);
      };
    });
  }

  /** Scan another device's codes and merge the quiz into this device. */
  function scan() {
    var overlay = openQrDialog('<h2 id="qr-dialog-title">' + qrEsc(t("qr.scan_title")) + '</h2>' +
      '<p>' + qrEsc(t("qr.scan_help")) + '</p>' +
      '<video id="qr-video" class="qr-video" playsinline muted></video>' +
      '<canvas id="qr-canvas" hidden></canvas>' +
      '<p id="qr-scan-progress" class="storage-hint" role="status" aria-live="polite">' + qrEsc(t("qr.scan_starting")) + '</p>');
    var label = overlay.querySelector("#qr-scan-progress");
    var video = overlay.querySelector("#qr-video");
    var canvas = overlay.querySelector("#qr-canvas");
    var stream = null, timer = null, stopped = false;
    var collector = QrMergeCodec.createCollector();
    active.cleanup = function () {
      stopped = true;
      clearTimeout(timer);
      if (stream) { stream.getTracks().forEach(function (tr) { tr.stop(); }); }
    };
    var say = function (text) { if (label) { label.textContent = text; } };

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      say(t("qr.camera_unavailable"));
      return Promise.resolve(false);
    }
    return Promise.all([
      navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" } }, audio: false }),
      createReader(),
      ensureImportExport()
    ]).then(function (results) {
      stream = results[0];
      var read = results[1];
      if (stopped) { stream.getTracks().forEach(function (tr) { tr.stop(); }); return false; }
      video.muted = true;
      video.setAttribute("playsinline", "");
      video.srcObject = stream;
      return video.play().then(function () {
        say(t("qr.scan_waiting"));
        return new Promise(function (resolve) {
          var loop = function () {
            if (stopped) { resolve(false); return; }
            read(video, canvas).then(function (texts) {
              var done = null;
              texts.forEach(function (text) {
                var r = collector.add(text);
                if (r.state === "progress") { say(t("qr.scan_progress", { have: r.have, count: r.count })); }
                if (r.state === "complete") { done = r; }
              });
              if (!done) { timer = setTimeout(loop, SCAN_MS); return; }
              say(t("qr.scan_merging"));
              if (stream) { stream.getTracks().forEach(function (tr) { tr.stop(); }); }
              done.bytes.then(function (bytes) {
                return importSessionData(bytes);
              }).then(function (result) {
                if (!result || !result.success) { throw { code: "import" }; }
                if (typeof sync_data_to_display === "function") { sync_data_to_display(); }
                if (typeof FolderSync !== "undefined" && FolderSync.onSessionChanged) { FolderSync.onSessionChanged(); }
                say(t("qr.merged"));
                resolve(true);
              }).catch(function () {
                say(t("qr.error_import"));
                resolve(false);
              });
            }, function () {
              timer = setTimeout(loop, SCAN_MS);
            });
          };
          loop();
        });
      });
    }).catch(function (err) {
      say(err && err.name === "NotAllowedError" ? t("qr.camera_denied") : t("qr.camera_unavailable"));
      return false;
    });
  }

  return { showCodes: showCodes, scan: scan, close: close, bytesFor: bytesFor };
})();

if (typeof module !== "undefined" && module.exports) {
  module.exports = { QrMergeCodec: QrMergeCodec, QrMergeUI: QrMergeUI };
}
