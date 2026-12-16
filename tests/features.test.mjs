import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGame, step, applyCommand, beginRound, callAllowed, replay, makeEnvelope, initHash, serialize, deserialize, eliminate } from '../js/rules.js';

const mk = (o = {}) => createGame({ seed: 5, width: 20, height: 20, maxTicks: 400, players: [{ id: 'a' }, { id: 'b' }], ...o });

test('rocks are never on a start and stop moves', () => {
  const g = mk({ rocks: 12 });
  assert.ok(g.rocks.some(Boolean));
  for (const p of g.players) for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) assert.equal(g.rocks[(p.y + dy) * 20 + p.x + dx], 0);
  const p = g.players[0];
  g.rocks[p.y * 20 + p.x + 3] = 1;
  p.dir = 'right'; step(g); step(g);
  assert.ok(p.alive);
  const x = p.x;
  step(g); step(g);
  assert.ok(p.alive, 'a rock stops the player');
  assert.equal(p.x, x);
  assert.equal(p.dir, null);
});

test('pick a start moves the pad and the clock waits', () => {
  const g = mk({ pickStart: true });
  initHash(g);
  assert.equal(g.picking, true);
  step(g); assert.equal(g.tick, 0);
  assert.equal(applyCommand(g, { cmdId: 'c1', playerId: 'a', type: 'start', x: 9, y: 9, tick: 0 }).ok, true);
  assert.equal(g.cells[9 * 20 + 9], 1);
  assert.equal(g.players[0].area, 9);
  assert.equal(applyCommand(g, { cmdId: 'c2', playerId: 'b', type: 'start', x: 9, y: 10, tick: 0 }).ok, false);
  beginRound(g); step(g); assert.equal(g.tick, 1);
  assert.equal(applyCommand(g, { cmdId: 'c3', playerId: 'a', type: 'start', x: 5, y: 5, tick: 1 }).ok, false);
  assert.equal(deserialize(serialize(g)).picking, false);
});

test('team respawn returns a cut player to a pad', () => {
  const g = createGame({ seed: 3, width: 20, height: 20, maxTicks: 400, teams: true, respawn: true,
    players: [{ id: 'a', team: 0 }, { id: 'b', team: 0 }, { id: 'c', team: 1 }, { id: 'd', team: 1 }] });
  eliminate(g, 0, 2, 'trail-cut');
  assert.equal(g.players[0].alive, false);
  for (let i = 0; i < 20; i++) step(g);
  assert.equal(g.players[0].alive, true);
  assert.equal(g.phase, 'active');
});

test('calling the round needs 70% and a land-weighted majority', () => {
  const g = mk();
  assert.equal(applyCommand(g, { cmdId: 'x', playerId: 'a', type: 'call', tick: 0 }).ok, false);
  for (let i = 0; i < 300; i++) g.cells[i] = 1;
  g.players[0].area = 300; g.players[1].area = 9;
  assert.equal(callAllowed(g), true);
  assert.equal(applyCommand(g, { cmdId: 'y', playerId: 'b', type: 'call', tick: 0 }).ok, true);
  assert.equal(g.phase, 'active');
  applyCommand(g, { cmdId: 'z', playerId: 'a', type: 'call', tick: 0 });
  assert.equal(g.phase, 'ended');
  assert.equal(g.reason, 'called');
  assert.equal(g.winner, 'a');
});
