const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const P = require('../../scripts/app-folder-providers.js');

function fakeFetch(routes) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url, init });
    for (const [match, handler] of routes) {
      if (typeof match === 'string' ? url.includes(match) : match(url, init)) {
        const r = await handler(url, init);
        return {
          ok: r.status === undefined || r.status < 400,
          status: r.status || 200,
          headers: { get: (k) => (r.headers || {})[k] || null },
          json: async () => r.json,
          arrayBuffer: async () => (r.bytes || new Uint8Array()).buffer.slice(
            (r.bytes || new Uint8Array()).byteOffset,
            (r.bytes || new Uint8Array()).byteOffset + (r.bytes || new Uint8Array()).byteLength)
        };
      }
    }
    throw new Error('unrouted ' + url);
  };
  fn.calls = calls;
  return fn;
}
const token = () => Promise.resolve('tok');

describe('error mapping', () => {
  it('maps 401, throttling and network failures', async () => {
    const f401 = fakeFetch([['', () => ({ status: 401 })]]);
    const b = P.createGoogleBackend({ fetch: f401, getToken: token, folderId: 'F' });
    await assert.rejects(b.list(), { code: 'auth', status: 401 });

    const f429 = fakeFetch([['', () => ({ status: 429, headers: { 'Retry-After': '7' } })]]);
    await assert.rejects(P.createGoogleBackend({ fetch: f429, getToken: token, folderId: 'F' }).list(), { status: 429, retryAfter: 7 });

    const fnet = async () => { throw new TypeError('Failed to fetch'); };
    await assert.rejects(P.createGoogleBackend({ fetch: fnet, getToken: token, folderId: 'F' }).list(), { offline: true });
  });
});

describe('google backend', () => {
  it('lists with paging, downloads by name, updates vs creates', async () => {
    const f = fakeFetch([
      [(u) => u.includes('/files?q=') && !u.includes('pageToken'), () => ({ json: { nextPageToken: 'n', files: [{ id: '1', name: 'c-a.yjs', md5Checksum: 'm1' }] } })],
      [(u) => u.includes('pageToken=n'), () => ({ json: { files: [{ id: '2', name: 'c-b.yjs', modifiedTime: 't', size: '5' }] } })],
      ['alt=media', () => ({ bytes: new Uint8Array([1, 2, 3]) })],
      [(u, i) => i.method === 'PATCH', () => ({ json: {} })],
      [(u, i) => i.method === 'POST', () => ({ json: { id: '9' } })]
    ]);
    const b = P.createGoogleBackend({ fetch: f, getToken: token, folderId: 'F' });
    const list = await b.list();
    assert.deepEqual(list, [{ name: 'c-a.yjs', rev: 'm1', modified: undefined }, { name: 'c-b.yjs', rev: 't:5', modified: undefined }]);
    assert.deepEqual([...await b.get('c-a.yjs')], [1, 2, 3]);
    assert.equal(await b.get('missing.yjs'), null);
    await b.put('c-a.yjs', new Uint8Array([4]));
    assert.equal(f.calls.at(-1).init.method, 'PATCH');
    assert.ok(f.calls.at(-1).url.includes('/files/1?uploadType=media'));
    await b.put('c-new.yjs', new Uint8Array([5]));
    const post = f.calls.at(-1);
    assert.equal(post.init.method, 'POST');
    assert.ok(post.init.headers['Content-Type'].startsWith('multipart/related'));
    assert.equal(post.init.headers.Authorization, 'Bearer tok');
    // next put of same name now updates
    await b.put('c-new.yjs', new Uint8Array([6]));
    assert.equal(f.calls.at(-1).init.method, 'PATCH');
  });

  it('finds or creates a folder path', async () => {
    let created = 0;
    const f = fakeFetch([
      [(u, i) => i.method === 'POST', () => { created++; return { json: { id: 'new' + created } }; }],
      [(u) => u.includes("name%3D'PBE%20Focus'"), () => ({ json: { files: [{ id: 'existing' }] } })],
      [(u) => u.includes('files?fields'), () => ({ json: { files: [] } })]
    ]);
    const id = await P.ensureGoogleFolderPath({ fetch: f, getToken: token, path: ['PBE Focus', 'scorekeeper', 'sess'] });
    assert.equal(created, 2);
    assert.equal(id, 'new2');
  });
});

describe('graph backend', () => {
  it('lists files only, follows next links, and uses eTag as revision', async () => {
    const f = fakeFetch([
      [(u) => u.includes('/drives/D/items/I/children?'), () => ({ json: { value: [{ name: 'c-a.yjs', eTag: 'e1' }, { name: 'sub', folder: {} }], '@odata.nextLink': 'https://graph.microsoft.com/next' } })],
      ['/next', () => ({ json: { value: [{ name: 'snapshot-a.yjs', lastModifiedDateTime: 'x', size: 3 }] } })]
    ]);
    const b = P.createGraphBackend({ fetch: f, getToken: token, folder: { driveId: 'D', itemId: 'I' } });
    assert.deepEqual(await b.list(), [{ name: 'c-a.yjs', rev: 'e1', modified: undefined }, { name: 'snapshot-a.yjs', rev: 'x:3', modified: undefined }]);
  });

  it('reports modified times as epoch milliseconds', async () => {
    const f = fakeFetch([['/children', () => ({ json: { value: [{ name: 'c-a.yjs', eTag: 'e', lastModifiedDateTime: '2026-10-24T12:00:00Z' }] } })]]);
    const b = P.createGraphBackend({ fetch: f, getToken: token, folder: { itemId: 'I' } });
    assert.equal((await b.list())[0].modified, Date.parse('2026-10-24T12:00:00Z'));
  });

  it('reads and writes content by name, tolerates 404 on get, rejects oversize', async () => {
    const f = fakeFetch([
      [(u, i) => i.method === 'PUT', () => ({ json: {} })],
      ['c-gone.yjs', () => ({ status: 404 })],
      [':/c-a.yjs:/content', () => ({ bytes: new Uint8Array([7]) })]
    ]);
    const b = P.createGraphBackend({ fetch: f, getToken: token, folder: { itemId: 'I' } });
    assert.deepEqual([...await b.get('c-a.yjs')], [7]);
    assert.equal(await b.get('c-gone.yjs'), null);
    await b.put('c-a.yjs', new Uint8Array([1]));
    assert.ok(f.calls.at(-1).url.includes('/me/drive/items/I:/c-a.yjs:/content'));
    await assert.rejects(b.put('big.yjs', new Uint8Array(4 * 1024 * 1024 + 1)), { code: 'too-large' });
  });

  it('app-folder paths: empty listing before first write, path-style URLs', async () => {
    const f = fakeFetch([
      ['/children', () => ({ status: 404 })],
      [(u, i) => i.method === 'PUT', () => ({ json: {} })]
    ]);
    const b = P.createGraphBackend({ fetch: f, getToken: token, folder: { appPath: 'scorekeeper/sess 1' } });
    assert.deepEqual(await b.list(), []);
    await b.put('c-a.yjs', new Uint8Array([1]));
    assert.ok(f.calls.at(-1).url.endsWith('/approot:/scorekeeper/sess%201/c-a.yjs:/content'));
  });

  it('resolves share links to folders only', async () => {
    const link = 'https://1drv.ms/f/s!abc';
    const enc = P.encodeShareUrl(link);
    assert.ok(enc.startsWith('u!') && !/[+/=]/.test(enc));
    const f = fakeFetch([
      ['/shares/', () => ({ json: { id: 'I', name: 'Event', folder: {}, parentReference: { driveId: 'D' } } })]
    ]);
    assert.deepEqual(await P.resolveGraphShareLink({ fetch: f, getToken: token, url: link }), { driveId: 'D', itemId: 'I', name: 'Event' });
    const f2 = fakeFetch([['/shares/', () => ({ json: { id: 'I', name: 'file.txt', parentReference: {} } })]]);
    await assert.rejects(P.resolveGraphShareLink({ fetch: f2, getToken: token, url: link }), { code: 'not-a-folder' });
  });
});

describe('subfolders', () => {
  it('reuses an existing Google subfolder or creates one', async () => {
    const f = fakeFetch([[(u, i) => i.method === 'POST', () => ({ json: { id: 'made' } })], ['files?fields', () => ({ json: { files: [] } })]]);
    assert.equal(await P.ensureGoogleSubfolder({ fetch: f, getToken: token, parentId: 'P', name: "Bob's quiz" }), 'made');
    const f2 = fakeFetch([['files?fields', () => ({ json: { files: [{ id: 'old' }] } })]]);
    assert.equal(await P.ensureGoogleSubfolder({ fetch: f2, getToken: token, parentId: 'P', name: 'x' }), 'old');
  });
  it('creates a OneDrive subfolder and keeps the drive id', async () => {
    const f = fakeFetch([['/children', () => ({ json: { id: 'new', name: 'Quiz' } })]]);
    const ref = await P.createGraphSubfolder({ fetch: f, getToken: token, parent: { driveId: 'D', itemId: 'I' }, name: 'Quiz' });
    assert.deepEqual(ref, { driveId: 'D', itemId: 'new', name: 'Quiz' });
    assert.ok(f.calls[0].url.includes('/drives/D/items/I/children'));
  });
});

describe('session marker', () => {
  it('round-trips and rejects other JSON', () => {
    const bytes = P.buildMarker({ sessionId: 's-1', name: 'Regional' });
    assert.deepEqual(P.parseMarker(bytes).sessionId, 's-1');
    assert.equal(P.parseMarker(new TextEncoder().encode('{"a":1}')), null);
    assert.equal(P.parseMarker(new Uint8Array([1, 2])), null);
  });
});

describe('google sheet backend', () => {
  // A tiny in-memory Sheets API: tabs hold column A as an array of strings.
  function fakeSheets() {
    const tabs = { About: ['Score Keeper uses this Sheet.'] };
    const routes = [
      [(u, i) => u.includes(':batchUpdate'), (u, i) => {
        const title = JSON.parse(i.body).requests[0].addSheet.properties.title;
        if (tabs[title]) { return { status: 400 }; }
        tabs[title] = [];
        return { json: {} };
      }],
      [(u, i) => u.includes('/values/') && i.method === 'PUT', (u, i) => {
        const range = decodeURIComponent(u.split('/values/')[1].split('?')[0]);
        const title = range.slice(1, range.lastIndexOf("'!")).replace(/''/g, "'");
        const values = JSON.parse(i.body).values.map((r) => r[0]);
        values.forEach((v, n) => { tabs[title][n] = v; });
        return { json: {} };
      }],
      [(u) => u.includes('includeGridData=true'), () => ({
        json: { sheets: Object.keys(tabs).map((title) => ({
          properties: { title },
          data: [{ rowData: tabs[title].map((v) => ({ values: [{ userEnteredValue: { stringValue: v } }] })) }]
        })) }
      })]
    ];
    return { tabs, fetch: fakeFetch(routes) };
  }

  it('round-trips bytes through tabs and ignores tabs it did not write', async () => {
    const s = fakeSheets();
    const a = P.createGoogleSheetBackend({ fetch: s.fetch, getToken: token, sheetId: 'S', now: () => 1000 });
    assert.deepEqual(await a.list(), []);
    await a.put('c-a.yjs', new Uint8Array([1, 2, 3, 250]));

    const b = P.createGoogleSheetBackend({ fetch: s.fetch, getToken: token, sheetId: 'S' });
    const list = await b.list();
    assert.equal(list.length, 1);
    assert.equal(list[0].name, 'c-a.yjs');
    assert.equal(list[0].modified, 1000);
    assert.deepEqual([...await b.get('c-a.yjs')], [1, 2, 3, 250]);
    assert.equal(await b.get('About'), null);
    assert.equal(await b.get('missing.yjs'), null);
  });

  it('splits large files across cells and changes the revision when content changes', async () => {
    const s = fakeSheets();
    const a = P.createGoogleSheetBackend({ fetch: s.fetch, getToken: token, sheetId: 'S' });
    await a.list();
    const big = new Uint8Array(70000).map((_, i) => i % 256);
    await a.put('snapshot-a.yjs', big);
    assert.ok(s.tabs['snapshot-a.yjs'].length >= 4, 'several chunk cells');
    s.tabs['snapshot-a.yjs'].forEach((cell) => assert.ok(cell.length <= 50000));
    const first = (await a.list())[0].rev;
    assert.deepEqual([...await a.get('snapshot-a.yjs')], [...big]);

    // A shorter rewrite leaves stale cells below; the chunk count in A1 keeps them out.
    await a.put('snapshot-a.yjs', new Uint8Array([9]));
    const after = await a.list();
    assert.notEqual(after[0].rev, first);
    assert.deepEqual([...await a.get('snapshot-a.yjs')], [9]);
  });

  it('reuses a tab another device created first', async () => {
    const s = fakeSheets();
    const a = P.createGoogleSheetBackend({ fetch: s.fetch, getToken: token, sheetId: 'S' });
    const b = P.createGoogleSheetBackend({ fetch: s.fetch, getToken: token, sheetId: 'S' });
    await a.put('pbe-session.json', new Uint8Array([1]));
    await b.put('pbe-session.json', new Uint8Array([2]));
    await a.list();
    assert.deepEqual([...await a.get('pbe-session.json')], [2]);
  });

  it('lets two scorers merge Yjs edits through one Sheet', async () => {
    const Y = require('yjs');
    const Engine = require('../../scripts/app-folder-sync-engine.js');
    const { createMemoryStore } = require('../helpers/mock-folder-backend');
    const s = fakeSheets();
    const make = (id) => {
      const doc = new Y.Doc();
      const backend = P.createGoogleSheetBackend({ fetch: s.fetch, getToken: token, sheetId: 'S' });
      return { doc, engine: Engine.create({ Y, doc, backend, store: createMemoryStore(), clientId: id }) };
    };
    const one = make('aaaa'), two = make('bbbb');
    await one.engine.start(); await two.engine.start();
    one.doc.getMap('m').set('team1', 10);
    two.doc.getMap('m').set('team2', 20);
    for (let i = 0; i < 3; i++) { await one.engine.sync(); await two.engine.sync(); }
    assert.equal(JSON.stringify(Object.entries(one.doc.getMap('m').toJSON()).sort()), '[["team1",10],["team2",20]]');
    assert.equal(JSON.stringify(Object.entries(two.doc.getMap('m').toJSON()).sort()), '[["team1",10],["team2",20]]');
  });

  it('quotes tab names in ranges and creates the event Sheet with an about tab', async () => {
    const s = fakeSheets();
    const a = P.createGoogleSheetBackend({ fetch: s.fetch, getToken: token, sheetId: 'S' });
    await a.put("it's.yjs", new Uint8Array([1]));
    assert.ok(decodeURIComponent(s.fetch.calls.at(-1).url).includes("'it''s.yjs'!A1:A2"));

    const f = fakeFetch([['spreadsheets?fields', (u, i) => {
      const body = JSON.parse(i.body);
      assert.equal(body.properties.title, 'PBE Score: Q');
      assert.equal(body.sheets[0].properties.title, 'About');
      return { json: { spreadsheetId: 'NEW', spreadsheetUrl: 'https://docs.google.com/x', properties: { title: 'PBE Score: Q' } } };
    }]]);
    const made = await P.createGoogleSheet({ fetch: f, getToken: token, title: 'PBE Score: Q', aboutTitle: 'About', aboutText: 'x' });
    assert.deepEqual(made, { sheetId: 'NEW', name: 'PBE Score: Q', url: 'https://docs.google.com/x' });
  });
});
