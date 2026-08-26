'use strict';

const test = require('node:test');
const assert = require('node:assert');

const protocol = require('../lib/protocol');
const { DeviceState } = require('../lib/state');

test('resolves the datapoint names from the payload, not the product name', () => {
  const airjet = protocol.describe({ temp_now: 20, temp_set: 30, heat_power: 0, filter_power: 0 }, 'Whatever');
  assert.deepEqual(
    [airjet.currentTempKey, airjet.targetTempKey, airjet.heatKey, airjet.filterKey],
    ['temp_now', 'temp_set', 'heat_power', 'filter_power'],
  );

  const hydrojet = protocol.describe({ Tnow: 20, Tset: 30, heat: 0, filter: 0 }, 'Whatever');
  assert.deepEqual(
    [hydrojet.currentTempKey, hydrojet.targetTempKey, hydrojet.heatKey, hydrojet.filterKey],
    ['Tnow', 'Tset', 'heat', 'filter'],
  );
});

test('ignores a payload with no temperature datapoints', () => {
  assert.equal(protocol.describe({ power: 1, time: 3 }, 'Pool Filter'), null);
  assert.equal(protocol.describe({}, 'Airjet'), null);
});

test('reads the temperature unit from either style of unit datapoint', () => {
  assert.equal(protocol.resolveUnit({ temp_set_unit: '摄氏' }, 'temp_set_unit'), 'C');
  assert.equal(protocol.resolveUnit({ temp_set_unit: '华氏' }, 'temp_set_unit'), 'F');
  assert.equal(protocol.resolveUnit({ Tunit: 1 }, 'Tunit'), 'C');
  assert.equal(protocol.resolveUnit({ Tunit: 0 }, 'Tunit'), 'F');
});

test('falls back to the magnitude of the readings when the unit is unrecognisable', () => {
  assert.equal(protocol.resolveUnit({ temp_now: 95, temp_set: 102, temp_set_unit: '?' }, 'temp_set_unit'), 'F');
  assert.equal(protocol.resolveUnit({ temp_now: 35, temp_set: 38 }, null), 'C');
});

test('only known spa products are exposed by default', () => {
  assert.equal(protocol.isSpaProduct('Airjet'), true);
  assert.equal(protocol.isSpaProduct('Hydrojet_Pro'), true);
  assert.equal(protocol.isSpaProduct('泳池过滤器'), false);
});

test('a local write survives stale polls but expires eventually', () => {
  const state = new DeviceState();
  state.mergeRemote(1000, { heat: 0 });
  state.applyLocal({ heat: 3 });

  assert.equal(state.mergeRemote(1000, { heat: 0 }), false, 'stale payload ignored');
  assert.equal(state.attrs.heat, 3);

  // Once the optimistic window closes, the server is authoritative again even
  // if the pump never reported the change.
  state.optimisticUntil = 0;
  assert.equal(state.mergeRemote(1000, { heat: 0 }), true);
  assert.equal(state.attrs.heat, 0);
});

test('an empty status payload is treated as "no data"', () => {
  const state = new DeviceState();
  assert.equal(state.mergeRemote(0, {}), false);
  assert.equal(state.hasData, false);
});
