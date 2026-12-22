/**
 * The team and block list shared with the other PBEfocus.com sites (Quiz, Coach, Flash Cards, Karaoke).
 *
 * The shared code lives in scripts/teams/ (imported as './teams/...': a classic script's imports
 * resolve against the script's own address, scripts/). It is copied from the pbefocus.com repo by its
 * scripts/sync-teams.mjs). It is loaded here after the app starts, so it never slows Score down,
 * and Score works exactly as before if it can't load.
 *
 * What Score does with it:
 *  - A new session starts with your saved teams and blocks (see shared_names_for_new_session, used
 *    by createNewSession). Sessions you already have never change by themselves.
 *  - Removing a team or block in a session leaves the shared list alone.
 *  - The Blocks and Teams buttons open the same builders every PBEfocus.com site has.
 *  - "Save teams and blocks to my list" adds this session's team and block names to the shared list.
 */
var PBEShared = null;

(function () {
  function shared_builder_text(key, vars) {
    return t('shared_teams.builder.' + key, vars || {});
  }

  function start_shared_teams() {
    if (typeof window === 'undefined' || !window.Y || typeof document === 'undefined' || !document.createElement) return;
    var loading;
    try {
      loading = Promise.all([
        import('./teams/client.js'),
        import('./teams/model.js'),
        import('./teams/seasons.js')
      ]);
    } catch (error) {
      return;
    }
    loading.then(function (modules) {
      var client = modules[0];
      var model = modules[1];
      var SEASONS = modules[2].SEASONS;
      var teams = client.connectTeams({ Y: window.Y });

      function shared_names() {
        var state = teams.state;
        var seasonId = shared_season_id(state);
        return {
          teamNames: model.teamsOf(state, seasonId).map(function (team) { return team.name; }),
          blockNames: seasonId ? model.blocksOf(state, seasonId).map(function (block) { return block.name; }) : []
        };
      }

      function shared_save_session(teamNames, blockNames) {
        var added = { teams: 0, blocks: 0 };
        teams.update(function (state) {
          var result = add_names_to_shared_list(model, state, teamNames, blockNames, SEASONS);
          added = result.added;
          return result.state;
        });
        return added;
      }

      function shared_open_builder(kind) {
        return import('./teams/builders.js').then(function (builders) {
          var options = { teams: teams, seasons: SEASONS, text: shared_builder_text };
          if (kind === 'blocks') builders.openBlocksBuilder(options);
          else builders.openTeamBuilder(options);
        });
      }

      PBEShared = { teams: teams, names: shared_names, saveSession: shared_save_session, openBuilder: shared_open_builder };
      // Cloud sync of the list, when this device syncs a quiz (scripts/app-teams-sync.js)
      if (typeof TeamsSync !== 'undefined') {
        TeamsSync.attach(teams, teams_sync_deps()).catch(function () {});
      }
      if (typeof update_shared_teams_buttons === 'function') update_shared_teams_buttons();
    }).catch(function () {
      PBEShared = null;
    });
  }

  if (typeof document !== 'undefined' && document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start_shared_teams);
  } else {
    setTimeout(start_shared_teams, 0);
  }
})();

/**
 * Adds team and block names this session has and the shared list lacks, never removing or renaming
 * anything. `model` is scripts/teams/model.js; `seasons` is scripts/teams/seasons.js's SEASONS.
 * Names go into the season picked on the other sites, else the season with the most blocks, else
 * this year's season (made if needed). Returns { state, added: { teams, blocks } }.
 */
function add_names_to_shared_list(model, state, teamNames, blockNames, seasons) {
  var added = { teams: 0, blocks: 0 };
  var next = state;
  var seasonId = shared_season_id(next);
  if (!seasonId && seasons && seasons[0]) {
    var existing = next.seasons.find(function (s) { return s.yearId === seasons[0].yearId; });
    if (existing) {
      seasonId = existing.id;
    } else {
      seasonId = model.newId();
      next = model.putSeason(next, { id: seasonId, name: seasons[0].name, yearId: seasons[0].yearId });
    }
  }
  var lowerName = function (s) { return String(s || '').trim().toLowerCase(); };
  var haveTeams = new Set(model.teamsOf(next, seasonId).map(function (team) { return lowerName(team.name); }));
  (teamNames || []).forEach(function (name) {
    if (!lowerName(name) || haveTeams.has(lowerName(name))) return;
    haveTeams.add(lowerName(name));
    next = model.putTeam(next, { name: name, seasonId: seasonId, order: next.teams.length });
    added.teams++;
  });
  if (seasonId) {
    var haveBlocks = new Set(model.blocksOf(next, seasonId).map(function (block) { return lowerName(block.name); }));
    var order = model.blocksOf(next, seasonId).length;
    (blockNames || []).forEach(function (name) {
      if (!lowerName(name) || haveBlocks.has(lowerName(name))) return;
      haveBlocks.add(lowerName(name));
      next = model.putBlock(next, { name: name, seasonId: seasonId, order: order++, ranges: [] });
      added.blocks++;
    });
  }
  return { state: next, added: added };
}

/**
 * The season Score uses from the shared list: the one picked on the other sites, else the one with
 * the most blocks (the newest on a tie). null when there are no seasons.
 */
function shared_season_id(state) {
  if (state.selection && state.selection.seasonId && state.seasons.some(function (s) { return s.id === state.selection.seasonId; })) {
    return state.selection.seasonId;
  }
  var best = null;
  state.seasons.forEach(function (season) {
    var count = state.blocks.filter(function (b) { return b.seasonId === season.id; }).length;
    if (!best || count > best.count || (count === best.count && season.updatedAt > best.season.updatedAt)) {
      best = { season: season, count: count };
    }
  });
  return best ? best.season.id : null;
}

/**
 * Team and block names for a new session from the shared list, or null when it has none (then Score
 * copies the names from the session you were in, as before).
 */
function shared_names_for_new_session() {
  if (!PBEShared) return null;
  try {
    var names = PBEShared.names();
    return (names.teamNames.length || names.blockNames.length) ? names : null;
  } catch (error) {
    return null;
  }
}

function update_shared_teams_buttons() {
  if (typeof document === 'undefined') return;
  ['shared_blocks_button', 'shared_teams_button', 'shared_save_button'].forEach(function (id) {
    var button = document.getElementById(id);
    if (button) button.disabled = !PBEShared;
  });
}

function open_shared_builder(kind) {
  if (!PBEShared) {
    alert(t('shared_teams.not_ready'));
    return;
  }
  PBEShared.openBuilder(kind);
}

function save_session_to_shared_list() {
  if (!PBEShared) {
    alert(t('shared_teams.not_ready'));
    return;
  }
  var teamNames = get_team_names().slice(1);
  var blockNames = get_block_names().slice(1); // the first is the session's "No Block"
  var added = PBEShared.saveSession(teamNames, blockNames);
  if (!added.teams && !added.blocks) {
    alert(t('shared_teams.nothing_new'));
  } else {
    alert(t('shared_teams.saved', { teams: added.teams, blocks: added.blocks }));
  }
}
