/**
 * Cloud folder backends for the folder sync engine (REST layer only).
 *
 * Each backend exposes { list(), get(name), put(name, bytes) } as the engine
 * expects. Sign-in and folder pickers live in app-folder-auth.js; these
 * functions only need a fetch implementation and a getToken() promise, so they
 * can be tested without a browser or credentials.
 *
 * Errors are normalised for the engine and status indicator:
 *   { offline: true }                 network unreachable
 *   { code: "auth", status: 401 }     sign-in expired
 *   { status, retryAfter }            throttled / server error (seconds)
 */
var FolderProviders = (function () {
  var GOOGLE_API = "https://www.googleapis.com/drive/v3";
  var GOOGLE_UPLOAD = "https://www.googleapis.com/upload/drive/v3";
  var GRAPH_API = "https://graph.microsoft.com/v1.0";
  var GOOGLE_FOLDER_MIME = "application/vnd.google-apps.folder";
  var GRAPH_SIMPLE_UPLOAD_LIMIT = 4 * 1024 * 1024;

  function httpError(response) {
    var retryAfter = parseInt(response.headers && response.headers.get && response.headers.get("Retry-After"), 10);
    var err = { status: response.status };
    if (response.status === 401) {
      err.code = "auth";
    }
    if (retryAfter > 0) {
      err.retryAfter = retryAfter;
    }
    return err;
  }

  /** fetch wrapper that maps failures to the error shapes above. */
  function request(fetchImpl, getToken, url, init) {
    return Promise.resolve(getToken()).then(function (token) {
      var options = Object.assign({}, init);
      options.headers = Object.assign({}, init && init.headers, { Authorization: "Bearer " + token });
      return fetchImpl(url, options).then(
        function (response) {
          if (!response.ok) {
            throw httpError(response);
          }
          return response;
        },
        function () {
          throw { offline: true };
        }
      );
    });
  }

  /** ISO timestamp to epoch milliseconds, or undefined when missing (engine then treats the file as current). */
  function toMillis(iso) {
    var ms = Date.parse(iso);
    return isNaN(ms) ? undefined : ms;
  }

  function toBytes(response) {
    return response.arrayBuffer().then(function (buf) {
      return new Uint8Array(buf);
    });
  }

  // ---------------------------------------------------------------- Google

  /**
   * @param {{fetch: Function, getToken: Function, folderId: string}} o
   */
  function createGoogleBackend(o) {
    var ids = {}; // file name -> id, filled by list()

    function googleReq(url, init) {
      return request(o.fetch, o.getToken, url, init);
    }

    function googleListPage(pageToken, acc) {
      var q = "'" + o.folderId + "' in parents and trashed=false";
      var url = GOOGLE_API + "/files?q=" + encodeURIComponent(q) +
        "&fields=" + encodeURIComponent("nextPageToken,files(id,name,modifiedTime,size,md5Checksum)") +
        "&pageSize=1000" + (pageToken ? "&pageToken=" + encodeURIComponent(pageToken) : "");
      return googleReq(url).then(function (r) { return r.json(); }).then(function (data) {
        (data.files || []).forEach(function (f) {
          // If duplicate names exist (race on first create) keep the first seen.
          if (!(f.name in ids)) {
            ids[f.name] = f.id;
            acc.push({ name: f.name, rev: f.md5Checksum || (f.modifiedTime + ":" + f.size), modified: toMillis(f.modifiedTime) });
          }
        });
        return data.nextPageToken ? googleListPage(data.nextPageToken, acc) : acc;
      });
    }

    return {
      list: function () {
        ids = {};
        return googleListPage(null, []);
      },
      get: function (name) {
        if (!ids[name]) {
          return Promise.resolve(null);
        }
        return googleReq(GOOGLE_API + "/files/" + ids[name] + "?alt=media").then(toBytes);
      },
      put: function (name, bytes) {
        if (ids[name]) {
          return googleReq(GOOGLE_UPLOAD + "/files/" + ids[name] + "?uploadType=media", {
            method: "PATCH",
            headers: { "Content-Type": "application/octet-stream" },
            body: bytes
          });
        }
        var boundary = "pbe" + Math.random().toString(36).slice(2);
        var meta = JSON.stringify({ name: name, parents: [o.folderId] });
        var head = "--" + boundary + "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n" + meta +
          "\r\n--" + boundary + "\r\nContent-Type: application/octet-stream\r\n\r\n";
        var tail = "\r\n--" + boundary + "--";
        var enc = new TextEncoder();
        var h = enc.encode(head), t = enc.encode(tail);
        var body = new Uint8Array(h.length + bytes.length + t.length);
        body.set(h, 0); body.set(bytes, h.length); body.set(t, h.length + bytes.length);
        return googleReq(GOOGLE_UPLOAD + "/files?uploadType=multipart&fields=id,name", {
          method: "POST",
          headers: { "Content-Type": "multipart/related; boundary=" + boundary },
          body: body
        }).then(function (r) { return r.json(); }).then(function (f) {
          ids[name] = f.id;
        });
      }
    };
  }

  /**
   * Find or create a nested folder path (e.g. ["PBE Focus","scorekeeper",id])
   * in the app's own Drive space. Returns the last folder's id.
   */
  function ensureGoogleFolderPath(o) {
    function step(parentId, index) {
      if (index >= o.path.length) {
        return Promise.resolve(parentId);
      }
      var name = o.path[index];
      var q = "name='" + name.replace(/'/g, "\\'") + "' and mimeType='" + GOOGLE_FOLDER_MIME +
        "' and '" + parentId + "' in parents and trashed=false";
      return request(o.fetch, o.getToken, GOOGLE_API + "/files?fields=files(id)&q=" + encodeURIComponent(q))
        .then(function (r) { return r.json(); })
        .then(function (data) {
          if (data.files && data.files.length) {
            return data.files[0].id;
          }
          return request(o.fetch, o.getToken, GOOGLE_API + "/files?fields=id", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name: name, mimeType: GOOGLE_FOLDER_MIME, parents: [parentId] })
          }).then(function (r) { return r.json(); }).then(function (f) { return f.id; });
        })
        .then(function (id) { return step(id, index + 1); });
    }
    return step("root", 0);
  }

  // ---------------------------------------------------------- Google Sheet

  /**
   * A shared event kept in one Google Sheet instead of a folder.
   *
   * With the drive.file permission each person only reaches files they created
   * with the app or chose in Google's picker, so a shared folder shows each
   * scorer only their own files. A single Sheet that every scorer picks once
   * works around that: each "file" the engine writes becomes a tab named after
   * it, holding the bytes as base64 text split across cells of column A.
   *
   *   A1      "pbe1|{rev}|{chunkCount}|{modifiedMs}"
   *   A2...   base64 chunks
   *
   * One spreadsheets.get call per cycle returns every tab, so list() fetches the
   * content too and get() answers from that copy. Each device still writes only
   * its own tabs, so Yjs merges exactly as it does with folder files.
   */
  var SHEETS_API = "https://sheets.googleapis.com/v4/spreadsheets";
  var SHEET_CELL_CHARS = 40000; // a cell holds at most 50,000 characters
  var SHEET_META_PREFIX = "pbe1|";

  function bytesToBase64(bytes) {
    if (typeof Buffer !== "undefined" && typeof btoa !== "function") {
      return Buffer.from(bytes).toString("base64");
    }
    var out = "";
    for (var i = 0; i < bytes.length; i += 0x8000) {
      out += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(out);
  }

  function base64ToBytes(text) {
    if (typeof Buffer !== "undefined" && typeof atob !== "function") {
      return new Uint8Array(Buffer.from(text, "base64"));
    }
    var bin = atob(text);
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) { bytes[i] = bin.charCodeAt(i); }
    return bytes;
  }

  /** Short content hash (FNV-1a) used as the tab's revision. */
  function contentRev(text) {
    var h = 0x811c9dc5;
    for (var i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(16) + "-" + text.length;
  }

  function parseSheetMeta(value) {
    if (typeof value !== "string" || value.indexOf(SHEET_META_PREFIX) !== 0) { return null; }
    var parts = value.split("|");
    var count = parseInt(parts[2], 10);
    if (!parts[1] || !(count >= 0)) { return null; }
    var modified = parseInt(parts[3], 10);
    return { rev: parts[1], count: count, modified: isNaN(modified) ? undefined : modified };
  }

  /** Quote a tab title for A1 notation ('it''s'!A1). */
  function sheetRange(title, range) {
    return "'" + String(title).replace(/'/g, "''") + "'!" + range;
  }

  function cellText(cell) {
    var v = cell && cell.userEnteredValue;
    if (!v) { return ""; }
    if (typeof v.stringValue === "string") { return v.stringValue; }
    return v.numberValue != null ? String(v.numberValue) : "";
  }

  /**
   * @param {{fetch: Function, getToken: Function, sheetId: string, now?: Function}} o
   */
  function createGoogleSheetBackend(o) {
    var base = SHEETS_API + "/" + encodeURIComponent(o.sheetId);
    var now = o.now || function () { return Date.now(); };
    var tabs = {}; // title -> { meta, text } from the last list()

    function sheetReq(url, init) {
      return request(o.fetch, o.getToken, url, init);
    }

    function readAll() {
      var fields = "sheets(properties(title),data(rowData(values(userEnteredValue))))";
      return sheetReq(base + "?includeGridData=true&fields=" + encodeURIComponent(fields))
        .then(function (r) { return r.json(); })
        .then(function (data) {
          var found = {};
          (data.sheets || []).forEach(function (s) {
            var title = s.properties && s.properties.title;
            if (!title) { return; }
            var rows = (s.data && s.data[0] && s.data[0].rowData) || [];
            var first = rows[0] && rows[0].values && rows[0].values[0];
            var meta = parseSheetMeta(cellText(first));
            if (!meta) {
              found[title] = { meta: null, text: null };
              return;
            }
            var text = "";
            for (var i = 1; i <= meta.count; i++) {
              text += cellText(rows[i] && rows[i].values && rows[i].values[0]);
            }
            found[title] = { meta: meta, text: text };
          });
          tabs = found;
          return found;
        });
    }

    function addTab(title) {
      return sheetReq(base + ":batchUpdate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ requests: [{ addSheet: { properties: { title: title } } }] })
      }).catch(function (err) {
        // Another write (or another tab of this device) created it first.
        if (err && err.status === 400) { return null; }
        throw err;
      });
    }

    return {
      list: function () {
        return readAll().then(function (found) {
          var out = [];
          Object.keys(found).forEach(function (title) {
            var tab = found[title];
            if (tab.meta) { out.push({ name: title, rev: tab.meta.rev, modified: tab.meta.modified }); }
          });
          return out;
        });
      },
      get: function (name) {
        var tab = tabs[name];
        if (!tab || !tab.meta) { return Promise.resolve(null); }
        try {
          return Promise.resolve(base64ToBytes(tab.text));
        } catch (e) {
          return Promise.resolve(new Uint8Array(0));
        }
      },
      put: function (name, bytes) {
        var text = bytesToBase64(bytes);
        var chunks = [];
        for (var i = 0; i < text.length; i += SHEET_CELL_CHARS) { chunks.push(text.slice(i, i + SHEET_CELL_CHARS)); }
        var meta = SHEET_META_PREFIX + contentRev(text) + "|" + chunks.length + "|" + now();
        var values = [[meta]].concat(chunks.map(function (c) { return [c]; }));
        var ready = tabs[name] ? Promise.resolve() : addTab(name);
        return ready.then(function () {
          var url = base + "/values/" + encodeURIComponent(sheetRange(name, "A1:A" + values.length)) + "?valueInputOption=RAW";
          return sheetReq(url, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ values: values })
          });
        }).then(function () {
          tabs[name] = { meta: parseSheetMeta(meta), text: text };
        });
      }
    };
  }

  /**
   * Create the Sheet for a shared event, with an "about" tab explaining what
   * it is. Resolves { sheetId, name, url }.
   */
  function createGoogleSheet(o) {
    return request(o.fetch, o.getToken, SHEETS_API + "?fields=" + encodeURIComponent("spreadsheetId,spreadsheetUrl,properties.title"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        properties: { title: o.title },
        sheets: [{
          properties: { title: o.aboutTitle },
          data: [{ rowData: [{ values: [{ userEnteredValue: { stringValue: o.aboutText } }] }] }]
        }]
      })
    }).then(function (r) { return r.json(); }).then(function (s) {
      return { sheetId: s.spreadsheetId, name: (s.properties && s.properties.title) || o.title, url: s.spreadsheetUrl };
    });
  }

  // ----------------------------------------------------------------- Graph

  /**
   * Folder reference is one of:
   *   { driveId, itemId }   a picked or shared folder
   *   { appPath }           path under the app folder, e.g. "scorekeeper/<id>"
   */
  function graphBase(ref) {
    if (ref.appPath) {
      return GRAPH_API + "/me/drive/special/approot:/" + ref.appPath.split("/").map(encodeURIComponent).join("/");
    }
    if (ref.driveId) {
      return GRAPH_API + "/drives/" + ref.driveId + "/items/" + ref.itemId;
    }
    return GRAPH_API + "/me/drive/items/" + ref.itemId;
  }

  function createGraphBackend(o) {
    var base = graphBase(o.folder);
    var isPath = !!o.folder.appPath;
    var children = isPath ? base + ":/children" : base + "/children";
    var fileUrl = function (name) {
      return base + (isPath ? "" : ":") + "/" + encodeURIComponent(name) + ":/content";
    };

    function graphReq(url, init) {
      return request(o.fetch, o.getToken, url, init);
    }

    function graphListPage(url, acc) {
      return graphReq(url).then(function (r) { return r.json(); }).then(function (data) {
        (data.value || []).forEach(function (f) {
          if (!f.folder) {
            acc.push({ name: f.name, rev: f.eTag || (f.lastModifiedDateTime + ":" + f.size), modified: toMillis(f.lastModifiedDateTime) });
          }
        });
        return data["@odata.nextLink"] ? graphListPage(data["@odata.nextLink"], acc) : acc;
      });
    }

    return {
      list: function () {
        var url = children + "?$select=name,eTag,size,lastModifiedDateTime,folder&$top=200";
        return graphListPage(url, []).catch(function (err) {
          // An app-folder path that has not been written to yet does not exist.
          if (err && err.status === 404 && isPath) { return []; }
          throw err;
        });
      },
      get: function (name) {
        return graphReq(fileUrl(name)).then(toBytes).catch(function (err) {
          if (err && err.status === 404) { return null; }
          throw err;
        });
      },
      put: function (name, bytes) {
        if (bytes.length > GRAPH_SIMPLE_UPLOAD_LIMIT) {
          return Promise.reject({ status: 413, code: "too-large" });
        }
        return graphReq(fileUrl(name), {
          method: "PUT",
          headers: { "Content-Type": "application/octet-stream" },
          body: bytes
        });
      }
    };
  }

  /** Graph /shares id for a sharing URL ("u!" + unpadded base64url). */
  function encodeShareUrl(url) {
    var b64 = typeof btoa === "function" ? btoa(unescape(encodeURIComponent(url))) : Buffer.from(url, "utf8").toString("base64");
    return "u!" + b64.replace(/=+$/, "").replace(/\//g, "_").replace(/\+/g, "-");
  }

  /** Resolve a pasted OneDrive share link to a folder reference. */
  function resolveGraphShareLink(o) {
    var url = GRAPH_API + "/shares/" + encodeShareUrl(o.url) + "/driveItem?$select=id,name,folder,parentReference";
    return request(o.fetch, o.getToken, url).then(function (r) { return r.json(); }).then(function (item) {
      if (!item.folder) {
        throw { code: "not-a-folder" };
      }
      return { driveId: item.parentReference && item.parentReference.driveId, itemId: item.id, name: item.name };
    });
  }

  /** Create (or reuse) a named subfolder inside a picked Google folder. */
  function ensureGoogleSubfolder(o) {
    var q = "name='" + o.name.replace(/'/g, "\\'") + "' and mimeType='" + GOOGLE_FOLDER_MIME +
      "' and '" + o.parentId + "' in parents and trashed=false";
    return request(o.fetch, o.getToken, GOOGLE_API + "/files?fields=files(id)&q=" + encodeURIComponent(q))
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (data.files && data.files.length) {
          return data.files[0].id;
        }
        return request(o.fetch, o.getToken, GOOGLE_API + "/files?fields=id", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: o.name, mimeType: GOOGLE_FOLDER_MIME, parents: [o.parentId] })
        }).then(function (r) { return r.json(); }).then(function (f) { return f.id; });
      });
  }

  /** Create a subfolder inside a OneDrive folder; returns a folder reference. */
  function createGraphSubfolder(o) {
    var url = graphBase(o.parent) + "/children";
    return request(o.fetch, o.getToken, url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: o.name, folder: {}, "@microsoft.graph.conflictBehavior": "rename" })
    }).then(function (r) { return r.json(); }).then(function (item) {
      return { driveId: o.parent.driveId, itemId: item.id, name: item.name };
    });
  }

  // ---------------------------------------------------------------- Marker

  var MARKER_NAME = "pbe-session.json";

  function buildMarker(session) {
    return new TextEncoder().encode(JSON.stringify({
      kind: "session",
      formatVersion: 1,
      sessionId: session.sessionId,
      name: session.name
    }));
  }

  function parseMarker(bytes) {
    try {
      var m = JSON.parse(new TextDecoder().decode(bytes));
      return m && m.kind === "session" && m.sessionId ? m : null;
    } catch (e) {
      return null;
    }
  }

  return {
    createGoogleBackend: createGoogleBackend,
    createGoogleSheetBackend: createGoogleSheetBackend,
    createGoogleSheet: createGoogleSheet,
    ensureGoogleFolderPath: ensureGoogleFolderPath,
    ensureGoogleSubfolder: ensureGoogleSubfolder,
    createGraphSubfolder: createGraphSubfolder,
    createGraphBackend: createGraphBackend,
    resolveGraphShareLink: resolveGraphShareLink,
    encodeShareUrl: encodeShareUrl,
    buildMarker: buildMarker,
    parseMarker: parseMarker,
    MARKER_NAME: MARKER_NAME
  };
})();

if (typeof module !== "undefined" && module.exports) {
  module.exports = FolderProviders;
}
