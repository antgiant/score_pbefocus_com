/**
 * Cloud sync for the team and block list shared by every PBEfocus.com site.
 *
 * The list lives on the device (scripts/teams/client.js, through the hidden pbefocus.com page), so
 * Quiz, Flash Cards, Karaoke and Coach all see it. When this device syncs a quiz with Google Drive
 * or OneDrive, the list also syncs to a private place in that same account, never to a shared
 * event folder or Sheet, so other scorers don't see it:
 *   Google Drive  PBE Focus / teams      (made by this app, so drive.file reaches it)
 *   OneDrive      Apps / PBE Focus / teams
 * The folder sync engine does the work, with a Y.Doc that mirrors the device's list update by
 * update. Yjs merges every device's changes, so nothing is lost, and a removal on one device is a
 * removal everywhere only for that one item, as on the device.
 *
 * Settings are per device: localStorage "pbe-teams-sync:v1" = { provider, folder, folderName, clientId }.
 */
var TeamsSync = (function () {
  var CONFIG_KEY = "pbe-teams-sync:v1";
  var FROM_LIST = "pbe-teams-list";
  var IDLE_MS = 60000;
  var SOON_MS = 4000;

  var list = null; // the shared list client
  var run = null; // { engine, doc, timer, config, detach }
  var listeners = [];

  function readTeamsConfig() {
    try {
      var raw = localStorage.getItem(CONFIG_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (e) {
      return null;
    }
  }

  function writeTeamsConfig(config) {
    try {
      if (config) { localStorage.setItem(CONFIG_KEY, JSON.stringify(config)); }
      else { localStorage.removeItem(CONFIG_KEY); }
    } catch (e) {}
  }

  /** Where the list goes in this provider: always the person's own private space. */
  function privateTarget(provider, deps) {
    if (provider === "google") {
      return deps.providers.ensureGoogleFolderPath({ fetch: deps.fetch, getToken: deps.getToken, path: ["PBE Focus", "teams"] })
        .then(function (id) { return { folder: { folderId: id }, folderName: "PBE Focus / teams" }; });
    }
    return Promise.resolve({ folder: { appPath: "teams" }, folderName: "PBE Focus / teams" });
  }

  function teamsBackendFor(config, deps) {
    var common = { fetch: deps.fetch, getToken: deps.getToken };
    if (config.provider === "google") {
      return deps.providers.createGoogleBackend(Object.assign({ folderId: config.folder.folderId }, common));
    }
    return deps.providers.createGraphBackend(Object.assign({ folder: config.folder }, common));
  }

  function memoryStore() {
    var mem = {};
    return { get: function (k) { return Promise.resolve(mem[k]); }, set: function (k, v) { mem[k] = v; return Promise.resolve(); } };
  }

  function idbStore() {
    if (typeof indexedDB === "undefined") { return memoryStore(); }
    var dbPromise = null;
    function openTeamsDb() {
      if (!dbPromise) {
        dbPromise = new Promise(function (resolve, reject) {
          var req = indexedDB.open("pbe-teams-sync", 1);
          req.onupgradeneeded = function () { req.result.createObjectStore("kv"); };
          req.onsuccess = function () { resolve(req.result); };
          req.onerror = function () { reject(req.error); };
        });
      }
      return dbPromise;
    }
    function tx(mode, fn) {
      return openTeamsDb().then(function (db) {
        return new Promise(function (resolve, reject) {
          var t = db.transaction("kv", mode);
          var result = fn(t.objectStore("kv"));
          t.oncomplete = function () { resolve(result && result.result); };
          t.onerror = function () { reject(t.error); };
        });
      });
    }
    return {
      get: function (key) { return tx("readonly", function (s) { return s.get(key); }); },
      set: function (key, value) { return tx("readwrite", function (s) { return s.put(value, key); }); }
    };
  }

  function notifyTeams() {
    var status = getTeamsStatus();
    listeners.forEach(function (fn) { try { fn(status); } catch (e) {} });
  }

  function onTeamsChange(fn) {
    listeners.push(fn);
    return function () { listeners = listeners.filter(function (l) { return l !== fn; }); };
  }

  function getTeamsStatus() {
    var config = readTeamsConfig();
    if (!config) { return { state: "off" }; }
    if (!run) { return { state: list ? "starting" : "waiting", provider: config.provider, folderName: config.folderName }; }
    var s = run.engine.getStatus();
    return { state: s.state, pending: s.pending, lastSync: s.lastSync, provider: config.provider, folderName: config.folderName };
  }

  function scheduleTeams(delay) {
    if (!run) { return; }
    clearTimeout(run.timer);
    var hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
    if (hidden && delay == null) { return; }
    run.timer = setTimeout(syncTeamsNow, delay != null ? delay : IDLE_MS);
  }

  function syncTeamsNow() {
    if (!run) { return Promise.resolve(null); }
    var current = run;
    clearTimeout(current.timer);
    return current.engine.sync().then(function (result) {
      if (run === current) {
        notifyTeams();
        scheduleTeams(result && !result.ok ? result.retryInMs : null);
      }
      return result;
    });
  }

  /**
   * Start syncing if this device has settings and the list has loaded. deps (for tests):
   * { Y, Engine, providers, auth, fetch, store }.
   */
  function startTeams(deps) {
    stopTeams();
    var config = readTeamsConfig();
    if (!config || !list) { notifyTeams(); return Promise.resolve(false); }
    var Y = deps.Y;
    var auth = deps.auth.get(config.provider);
    var tokenNow = function () { return auth.getToken(); };
    var doc = new Y.Doc();
    // The cloud copy starts as the device's list; from then on each side hears the other's updates
    Y.applyUpdate(doc, list.encodeState(), FROM_LIST);
    var engine = deps.Engine.create({
      Y: Y,
      doc: doc,
      backend: teamsBackendFor(config, { fetch: deps.fetch, getToken: tokenNow, providers: deps.providers }),
      store: deps.store || idbStore(),
      clientId: config.clientId
    });
    var stopList = list.onDocUpdate(function (update, origin) {
      if (origin === FROM_LIST) { return; }
      Y.applyUpdate(doc, update, FROM_LIST);
    });
    var toList = function (update, origin) {
      if (origin === FROM_LIST) { return; }
      // From the cloud (or anything else on this copy): into the device's list, and so every site
      list.applyUpdate(update, FROM_LIST);
      if (origin !== deps.Engine.REMOTE_ORIGIN && run) { scheduleTeams(SOON_MS); }
    };
    doc.on("update", toList);
    var soon = function (update, origin) { if (origin !== FROM_LIST && run) { scheduleTeams(SOON_MS); } };
    var stopSoon = list.onDocUpdate(soon);
    run = { engine: engine, doc: doc, timer: null, config: config, detach: function () { stopList(); stopSoon(); doc.off("update", toList); } };
    return engine.start().then(function () {
      notifyTeams();
      syncTeamsNow();
      return true;
    });
  }

  function stopTeams() {
    if (!run) { return; }
    clearTimeout(run.timer);
    run.engine.stop();
    run.detach();
    run = null;
    notifyTeams();
  }

  /**
   * Turn sync on with a provider the person is signed in to (called right after they set up sync
   * for a quiz, or from the Storage dialog). Keeps this device's client id if it had one.
   */
  function enableTeams(provider, deps) {
    var auth = deps.auth.get(provider);
    var signedInToken = function () { return auth.getToken(); };
    return privateTarget(provider, { fetch: deps.fetch, getToken: signedInToken, providers: deps.providers }).then(function (target) {
      var old = readTeamsConfig();
      writeTeamsConfig({
        provider: provider,
        folder: target.folder,
        folderName: target.folderName,
        clientId: (old && old.provider === provider && old.clientId) || deps.newClientId()
      });
      return startTeams(deps);
    });
  }

  /** Stop syncing the list on this device. The cloud copy and the device's list both stay. */
  function disableTeams() {
    stopTeams();
    writeTeamsConfig(null);
    notifyTeams();
  }

  /** The shared list has loaded on this page (from app-shared-teams.js). */
  function attachTeams(client, deps) {
    list = client;
    if (typeof document !== "undefined" && !attachTeams.hooked) {
      attachTeams.hooked = true;
      document.addEventListener("visibilitychange", function () {
        if (!run) { return; }
        if (document.visibilityState === "visible") { syncTeamsNow(); } else { run.engine.flush().catch(function () {}); }
      });
      window.addEventListener("online", function () { syncTeamsNow(); });
      window.addEventListener("pagehide", function () { if (run) { run.engine.flush().catch(function () {}); } });
    }
    return startTeams(deps);
  }

  return {
    CONFIG_KEY: CONFIG_KEY,
    readConfig: readTeamsConfig,
    enable: enableTeams,
    disable: disableTeams,
    attach: attachTeams,
    start: startTeams,
    stop: stopTeams,
    syncNow: syncTeamsNow,
    getStatus: getTeamsStatus,
    onChange: onTeamsChange
  };
})();

/** The pieces TeamsSync needs on the page. */
function teams_sync_deps() {
  return {
    Y: Y,
    Engine: FolderSyncEngine,
    providers: FolderProviders,
    auth: FolderAuth,
    fetch: function () { return fetch.apply(null, arguments); },
    newClientId: FolderSync.newClientId
  };
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = TeamsSync;
}
