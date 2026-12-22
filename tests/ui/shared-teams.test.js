const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { loadApp } = require('../helpers/dom');
const { createYjsDoc } = require('../helpers/yjs-seeds');

function seed() {
  return createYjsDoc({
    currentSession: 1,
    sessions: [{
      name: 'Session 1',
      maxPointsPerQuestion: 6,
      rounding: false,
      teams: ['Team 1', 'Team 2'],
      blocks: ['No Block', 'Block A'],
      questions: [
        { name: 'Q1', score: 5, block: 1, ignore: false, teamScores: [{ score: 3, extraCredit: 0 }, { score: 2, extraCredit: 0 }] },
        { name: 'Q2', score: 3, block: 1, ignore: false, teamScores: [{ score: 1, extraCredit: 0 }, { score: 0, extraCredit: 0 }] }
      ],
      currentQuestion: 2
    }]
  });
}

async function newSessionNames(context, ydoc) {
  await context.update_data_element('new_session');
  const id = ydoc.getMap('meta').get('currentSession');
  const session = context.DocManager.sessionDocs.get(id).getMap('session');
  const names = (byId, order) => Array.from(order.toArray(), (key) => String(byId.get(key).get('name')));
  return {
    teams: names(session.get('teamsById'), session.get('teamOrder')),
    blocks: names(session.get('blocksById'), session.get('blockOrder'))
  };
}

const modelUrl = pathToFileURL(path.join(__dirname, '../../scripts/teams/model.js')).href;

test('without a shared list, a new session copies the names of the session you were in, as before', async () => {
  const { context, ydoc } = loadApp(seed());
  context.sync_data_to_display();
  const names = await newSessionNames(context, ydoc);
  assert.deepEqual(names.teams, ['Team 1', 'Team 2']);
  assert.deepEqual(names.blocks, ['No Block', 'Block A']);
});

test('with a shared list, a new session starts with your saved teams and blocks', async () => {
  const { context, ydoc } = loadApp(seed());
  context.PBEShared = { names: () => ({ teamNames: ['Wolves', 'Eagles', 'Hawks'], blockNames: ['Block 1', 'Block 2'] }) };
  context.sync_data_to_display();
  const names = await newSessionNames(context, ydoc);
  assert.deepEqual(names.teams, ['Wolves', 'Eagles', 'Hawks']);
  assert.deepEqual(names.blocks, ['No Block', 'Block 1', 'Block 2']);
});

test('a shared list with teams but no blocks keeps the session\'s block names', async () => {
  const { context, ydoc } = loadApp(seed());
  context.PBEShared = { names: () => ({ teamNames: ['Wolves'], blockNames: [] }) };
  context.sync_data_to_display();
  const names = await newSessionNames(context, ydoc);
  assert.deepEqual(names.teams, ['Wolves']);
  assert.deepEqual(names.blocks, ['No Block', 'Block A']);
});

test('existing sessions never change when the shared list does', async () => {
  const { context, ydoc } = loadApp(seed());
  const firstId = ydoc.getMap('meta').get('sessionOrder')[0];
  const before = JSON.stringify(context.DocManager.sessionDocs.get(firstId).getMap('session').toJSON());
  context.PBEShared = { names: () => ({ teamNames: ['Wolves'], blockNames: ['Block 1'] }) };
  context.sync_data_to_display();
  await newSessionNames(context, ydoc);
  const after = JSON.stringify(context.DocManager.sessionDocs.get(firstId).getMap('session').toJSON());
  assert.equal(after, before);
});

test('Save teams and blocks sends this session\'s names, leaving out No Block', () => {
  const { context } = loadApp(seed());
  let sent = null;
  context.alert = () => {};
  context.PBEShared = { saveSession: (teams, blocks) => { sent = { teams: Array.from(teams), blocks: Array.from(blocks) }; return { teams: 2, blocks: 1 }; } };
  context.sync_data_to_display();
  context.save_session_to_shared_list();
  assert.deepEqual(sent, { teams: ['Team 1', 'Team 2'], blocks: ['Block A'] });
});

test('saving to the shared list only adds names it lacks and never removes any', async () => {
  const model = await import(modelUrl);
  const { context } = loadApp(seed());
  const seasons = [{ yearId: '2026-current', name: '2026-2027' }];
  let state = model.putTeam(model.emptyState(), { id: 'keep', name: 'Wolves' }, 1);
  const first = context.add_names_to_shared_list(model, state, ['wolves', 'Eagles', ''], ['Block A'], seasons);
  assert.deepEqual({ ...first.added }, { teams: 1, blocks: 1 });
  assert.deepEqual(Array.from(first.state.teams, (t) => t.name).sort(), ['Eagles', 'Wolves']);
  assert.equal(first.state.seasons[0].yearId, '2026-current');
  const again = context.add_names_to_shared_list(model, first.state, ['Eagles'], ['block a'], seasons);
  assert.deepEqual({ ...again.added }, { teams: 0, blocks: 0 });
  assert.equal(again.state.teams.length, 2);
});

test('the shared list buttons are in the menu and translated in every language', () => {
  const { context } = loadApp(seed());
  const html = require('node:fs').readFileSync(path.join(__dirname, '../../index.html'), 'utf8');
  for (const id of ['shared_blocks_button', 'shared_teams_button', 'shared_save_button']) {
    assert.ok(html.includes(`id="${id}"`), id);
  }
  for (const lang of ['en', 'es', 'fr', 'pig']) {
    context.i18n_current_language = lang;
    assert.notEqual(context.t('shared_teams.save_button'), 'shared_teams.save_button', lang);
    assert.notEqual(context.t('shared_teams.builder.split_for_me'), 'shared_teams.builder.split_for_me', lang);
  }
});
