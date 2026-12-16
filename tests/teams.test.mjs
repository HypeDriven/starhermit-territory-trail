import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGame, deserialize, eliminate, hashState, serialize, step } from '../js/rules.js';
import { createRoom, newRoom, quickJoin, stateFromSnap } from '../js/online.js';

function board(maxTicks = 30) {
  const state = createGame({ seed: 7, width: 12, height: 12, maxTicks, teams: true,
    players: [0, 0, 1, 1].map((team, i) => ({ id: `s${i}`, team })) });
  state.cells.fill(0);
  for (const p of state.players) { p.area = 0; p.x = 1; p.y = 1; }
  return state;
}

const at = (x, y) => y * 12 + x;

test('returning on allied land claims a trail and preserves ally ownership', () => {
  const state = board();
  const [player, ally] = state.players;
  Object.assign(player, { x: 5, y: 4, dir: 'down', outside: true, trail: [at(5, 3), at(5, 4)] });
  for (const c of player.trail) { state.trailOf[c] = 1; state.trailMask[c] = 1; }
  state.cells[at(5, 5)] = 2;
  ally.area = 1;
  step(state);
  assert.equal(state.cells[at(5, 5)], 2);
  assert.equal(state.cells[at(5, 4)], 1);
  assert.equal(ally.area, 1);
  assert.equal(player.area, 2);
  assert.equal(player.outside, false);
  assert.equal(player.trail.length, 0);
});

test('allied heads can share a cell, and enemy cuts reach both trails', () => {
  const state = board();
  const [player, ally, rival] = state.players;
  Object.assign(player, { x: 4, y: 5, dir: 'right' });
  Object.assign(ally, { x: 5, y: 4, dir: 'down' });
  step(state);
  const c = at(5, 5);
  assert.equal(state.trailMask[c], 3);
  assert.ok(player.alive && ally.alive);
  assert.deepEqual(player.trail, [c]);
  assert.deepEqual(ally.trail, [c]);
  player.dir = ally.dir = null;
  Object.assign(rival, { x: 6, y: 5, dir: 'left' });
  step(state);
  assert.equal(state.trailMask[c], 4);
  assert.equal(state.trailOf[c], 3);
  assert.ok(!player.alive && !ally.alive);
  assert.equal(rival.eliminations, 2);
  assert.equal(state.reason, 'elimination');
  assert.equal(state.players.find((p) => p.id === state.winner).team, 1);
});

test('an ally crossing a live trail leaves it intact when the first player exits', () => {
  const state = board();
  const c = at(5, 5);
  state.trailMask[c] = 1;
  state.trailOf[c] = 1;
  state.players[0].trail = [c];
  Object.assign(state.players[1], { x: 5, y: 4, dir: 'down' });
  step(state);
  assert.equal(state.trailMask[c], 3);
  assert.ok(state.players[0].alive);
  eliminate(state, 0, -1, 'left');
  assert.equal(state.trailMask[c], 2);
  assert.equal(state.trailOf[c], 2);
  const copy = deserialize(serialize(state));
  assert.equal(hashState(copy), hashState(state));
  assert.deepEqual(copy.trailMask, state.trailMask);
});

test('team time scores combine seats, while the team area goal ignores cut bonuses', () => {
  const timed = board(1);
  [40, 35, 60, 10].forEach((area, i) => { timed.players[i].area = area; });
  step(timed);
  assert.equal(timed.winner, 's0');
  const goal = board();
  goal.areaGoal = 50;
  [25, 25, 20, 20].forEach((area, i) => { goal.players[i].area = area; });
  goal.players[2].eliminations = 2;
  step(goal);
  assert.equal(goal.reason, 'area-goal');
  assert.equal(goal.winner, 's0');
});

test('team room creation and quick join scope the two-by-two shape', async () => {
  const room = { id: 'r' };
  assert.deepEqual(newRoom(true), { teamCount: 2, seatsPerTeam: 2, metadata: { mode: 'teams', size: 'medium', friends: false }, backfillAiPlayers: true });
  const platform = {
    createRoom: async (cfg) => { assert.deepEqual(cfg, newRoom(true)); return room; },
    openRoom: async (id) => { assert.equal(id, room.id); return room; },
    quickJoin: async (shape) => { assert.deepEqual(shape, { teamCount: 2, seatsPerTeam: 2 }); return room; },
  };
  assert.equal(await createRoom(platform, true), room);
  assert.equal(await quickJoin(platform, true), room);
  const state = stateFromSnap({ teams: true, width: 1, height: 1, seats: [{ id: 's0', team: 1 }] },
    { c: '1', t: '0', p: [[0, 0, -1, 1, 1, 0, 0, 0]], ph: 'active' }, null);
  assert.equal(state.teams, true);
  assert.equal(state.players[0].team, 1);
});
