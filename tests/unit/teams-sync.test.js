// Cloud sync of the team and block list shared by every PBEfocus.com site (scripts/app-teams-sync.js)
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const Y = require('yjs');
const Engine = require('../../scripts/app-folder-sync-engine.js');
const { createMockFolder, createMemoryStore } = require('../helpers/mock-folder-backend');

const teamsDir = path.join(__dirname, '../../scripts/teams/');
const load = (name) => import(pathToFileURL(teamsDir + name).href);

function memoryStorage() {
  const data = {};
  return {
    getItem: (k) => (k in data ? data[k] : null),
    setItem: (k, v) => { data[k] = String(v); },
    removeItem: (k) => { delete data[k]; },
  };
}

// One device: its own localStorage, its own copy of TeamsSync, its own list, the shared folder
async function device(folder, id) {
  const { connectTeams } = await load('client.js');
  const storage = memoryStorage();
  global.localStorage = storage;
  delete require.cache[require.resolve('../../scripts/app-teams-sync.js')];
  const TeamsSync = require('../../scripts/app-teams-sync.js');
  const list = connectTeams({ document: null, storage, Y });
  const backend = folder.view();
  const providers = {
    ensureGoogleFolderPath: () => Promise.resolve('folder-id'),
    createGoogleBackend: () => backend,
    createGraphBackend: () => backend,
  };
  const deps = {
    Y, Engine, providers, store: createMemoryStore(),
    auth: { get: () => ({ getToken: () => Promise.resolve('token') }) },
    fetch: () => Promise.reject(new Error('no network in tests')),
    newClientId: () => id,
  };
  const use = () => { global.localStorage = storage; };
  return { TeamsSync, list, deps, backend, storage, use, id };
}

async function settle(devices, rounds = 3) {
  for (let i = 0; i < rounds; i++) {
    for (const d of devices) { d.use(); await d.TeamsSync.syncNow(); }
  }
}

describe('team and block list cloud sync', () => {
  it('does nothing until sync is turned on', async () => {
    const d = await device(createMockFolder(), 'a1');
    d.use();
    assert.equal(await d.TeamsSync.attach(d.list, d.deps), false);
    assert.deepEqual(d.TeamsSync.getStatus(), { state: 'off' });
    assert.equal(d.backend.calls.put, 0);
    d.list.close();
  });

  it('keeps the list in a private folder, never the quiz folder', async () => {
    const d = await device(createMockFolder(), 'a1');
    d.use();
    await d.TeamsSync.attach(d.list, d.deps);
    await d.TeamsSync.enable('google', d.deps);
    assert.deepEqual(JSON.parse(d.storage.getItem('pbe-teams-sync:v1')).folder, { folderId: 'folder-id' });
    await d.TeamsSync.enable('microsoft', d.deps);
    assert.deepEqual(JSON.parse(d.storage.getItem('pbe-teams-sync:v1')).folder, { appPath: 'teams' });
    d.TeamsSync.stop();
    d.list.close();
  });

  it("brings a coach's teams and blocks from one device to another, and both ways", async () => {
    const model = await load('model.js');
    const folder = createMockFolder();
    const phone = await device(folder, 'p1');
    const laptop = await device(folder, 'l1');

    phone.use();
    phone.list.update((s) => model.putBlock(model.putSeason(s, { id: 's1', name: '2026-2027', yearId: '2026-current' }), { id: 'b1', seasonId: 's1', name: 'Block 1', ranges: [{ book: '41-mark', chapter: 1 }] }));
    await phone.TeamsSync.attach(phone.list, phone.deps);
    await phone.TeamsSync.enable('microsoft', phone.deps);

    laptop.use();
    laptop.list.update((s) => model.putTeam(s, { id: 't1', seasonId: 's1', name: 'Eagles', slots: [{ number: 1, name: 'Sam', blockIds: ['b1'] }] }));
    await laptop.TeamsSync.attach(laptop.list, laptop.deps);
    await laptop.TeamsSync.enable('microsoft', laptop.deps);

    await settle([phone, laptop]);
    assert.equal(laptop.list.state.blocks[0]?.name, 'Block 1');
    assert.equal(phone.list.state.teams[0]?.name, 'Eagles');
    assert.equal(phone.list.state.teams[0]?.slots[0].name, 'Sam');

    // A change after sync is on reaches the other device too
    phone.use();
    phone.list.update((s) => model.putBlock(s, { id: 'b2', seasonId: 's1', name: 'Block 2', ranges: [{ book: '41-mark', chapter: 2 }] }));
    await settle([phone, laptop]);
    assert.deepEqual(laptop.list.state.blocks.map((b) => b.name).sort(), ['Block 1', 'Block 2']);

    phone.TeamsSync.stop();
    laptop.TeamsSync.stop();
    phone.list.close();
    laptop.list.close();
  });

  it('loses nothing made while offline, on either device', async () => {
    const model = await load('model.js');
    const folder = createMockFolder();
    const a = await device(folder, 'a1');
    const b = await device(folder, 'b1');
    for (const d of [a, b]) { d.use(); await d.TeamsSync.attach(d.list, d.deps); await d.TeamsSync.enable('google', d.deps); }
    a.backend.offline = true;
    b.backend.offline = true;
    a.use();
    a.list.update((s) => model.putTeam(s, { id: 'ta', name: 'Made on A', slots: [] }));
    b.use();
    b.list.update((s) => model.putTeam(s, { id: 'tb', name: 'Made on B', slots: [] }));
    await settle([a, b], 1);
    a.backend.offline = false;
    b.backend.offline = false;
    await settle([a, b]);
    for (const d of [a, b]) {
      assert.deepEqual(d.list.state.teams.map((t) => t.name).sort(), ['Made on A', 'Made on B']);
    }
    for (const d of [a, b]) { d.TeamsSync.stop(); d.list.close(); }
  });

  it('stopping leaves both the list and the cloud copy as they are', async () => {
    const model = await load('model.js');
    const folder = createMockFolder();
    const a = await device(folder, 'a1');
    a.use();
    a.list.update((s) => model.putTeam(s, { id: 't1', name: 'Eagles', slots: [] }));
    await a.TeamsSync.attach(a.list, a.deps);
    await a.TeamsSync.enable('google', a.deps);
    await settle([a]);
    const files = (await a.backend.list()).length;
    a.TeamsSync.disable();
    assert.equal(a.storage.getItem('pbe-teams-sync:v1'), null);
    assert.equal(a.list.state.teams[0].name, 'Eagles');
    assert.equal((await a.backend.list()).length, files);
    a.list.close();
  });
});
