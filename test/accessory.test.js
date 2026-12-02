'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { SpaAccessory } = require('../lib/spa-accessory');
const { DeviceState } = require('../lib/state');
const { Characteristic, Service, FakeAccessory, makePlatform } = require('./fake-hap');

// Payloads in the shape each generation of pump reports.
const AIRJET_ATTRS = {
  power: 1,
  temp_now: 34,
  temp_set: 38,
  temp_set_unit: '摄氏',
  heat_power: 1,
  heat_temp_reach: 0,
  filter_power: 1,
  wave_power: 0,
  locked: 0,
};

const HYDROJET_ATTRS = {
  power: 1,
  Tnow: 30,
  Tset: 40,
  Tunit: 1,
  heat: 3,
  filter: 2,
  wave: 0,
  jet: 0,
};

const HYDROJET_FAHRENHEIT_ATTRS = {
  power: 1,
  Tnow: 88,
  Tset: 100,
  Tunit: 0,
  heat: 0,
  filter: 0,
};

function build(attrs, { productName = 'Airjet', autoPowerOn = true } = {}) {
  const platform = makePlatform({ autoPowerOn });
  const accessory = new FakeAccessory('Spa', 'uuid-1');
  const device = { deviceId: 'did-1', alias: 'Spa', productName, mcuSoftVersion: '1.2.3', online: true };
  const state = new DeviceState();
  state.mergeRemote(1_700_000_000, attrs);
  state.available = true;
  const handler = new SpaAccessory(platform, accessory, device, state);
  return { platform, accessory, state, handler };
}

test('reads temperature, heater and filter from an Airjet payload', () => {
  const { handler, accessory } = build(AIRJET_ATTRS);

  assert.equal(handler.map.variant, 'airjet');
  assert.equal(handler.getCurrentTemperature(), 34);
  assert.equal(handler.getTargetTemperature(), 38);
  assert.equal(handler.getTargetHeatingState(), Characteristic.TargetHeatingCoolingState.HEAT);
  assert.equal(handler.getCurrentHeatingState(), Characteristic.CurrentHeatingCoolingState.HEAT);
  assert.equal(handler.getFilterOn(), true);
  assert.equal(handler.getDisplayUnits(), Characteristic.TemperatureDisplayUnits.CELSIUS);

  const thermostat = accessory.getService(Service.Thermostat);
  const props = thermostat.getCharacteristic(Characteristic.TargetTemperature).props;
  assert.deepEqual(
    { min: props.minValue, max: props.maxValue, step: props.minStep },
    { min: 20, max: 40, step: 1 },
  );
});

test('reads a Hydrojet payload and reports idling at target as "not heating"', () => {
  const { handler } = build({ ...HYDROJET_ATTRS, heat: 4 }, { productName: 'Hydrojet' });

  assert.equal(handler.map.variant, 'hydrojet');
  assert.equal(handler.getCurrentTemperature(), 30);
  assert.equal(handler.getTargetTemperature(), 40);
  // The heater is still enabled...
  assert.equal(handler.getTargetHeatingState(), Characteristic.TargetHeatingCoolingState.HEAT);
  // ...but the water is at temperature, so it is not actively heating.
  assert.equal(handler.getCurrentHeatingState(), Characteristic.CurrentHeatingCoolingState.OFF);
});

test('turning the heater on writes the datapoint the pump expects', async () => {
  const airjet = build({ ...AIRJET_ATTRS, heat_power: 0, filter_power: 0 });
  await airjet.handler.setTargetHeatingState(Characteristic.TargetHeatingCoolingState.HEAT);
  assert.deepEqual(airjet.platform.bestway.lastWrite.attrs, { heat_power: 1 });
  // The pump starts circulating by itself, so the filter switch follows immediately.
  assert.equal(airjet.handler.getFilterOn(), true);
  assert.equal(airjet.accessory.getService(Service.Thermostat).valueOf(Characteristic.TargetHeatingCoolingState),
    Characteristic.TargetHeatingCoolingState.HEAT);

  const hydrojet = build({ ...HYDROJET_ATTRS, heat: 0, filter: 0 }, { productName: 'Hydrojet' });
  await hydrojet.handler.setTargetHeatingState(Characteristic.TargetHeatingCoolingState.HEAT);
  assert.deepEqual(hydrojet.platform.bestway.lastWrite.attrs, { heat: 3 });
  assert.equal(hydrojet.handler.getFilterOn(), true);
});

test('turning the heater off leaves the filter running', async () => {
  const { handler, platform } = build(AIRJET_ATTRS);
  await handler.setTargetHeatingState(Characteristic.TargetHeatingCoolingState.OFF);
  assert.deepEqual(platform.bestway.lastWrite.attrs, { heat_power: 0 });
  assert.equal(handler.getTargetHeatingState(), Characteristic.TargetHeatingCoolingState.OFF);
  assert.equal(handler.getFilterOn(), true);
});

test('turning the filter off also stops the heater', async () => {
  const { handler, platform } = build(HYDROJET_ATTRS, { productName: 'Hydrojet' });
  await handler.setFilterOn(false);
  assert.deepEqual(platform.bestway.lastWrite.attrs, { filter: 0 });
  assert.equal(handler.getFilterOn(), false);
  assert.equal(handler.getTargetHeatingState(), Characteristic.TargetHeatingCoolingState.OFF);
});

test('switches the spa on when the heater is requested while it is powered off', async () => {
  const { handler, platform } = build({ ...AIRJET_ATTRS, power: 0, heat_power: 0, filter_power: 0 });
  await handler.setTargetHeatingState(Characteristic.TargetHeatingCoolingState.HEAT);
  assert.deepEqual(platform.bestway.lastWrite.attrs, { power: 1, heat_power: 1 });
});

test('respects autoPowerOn: false', async () => {
  const { handler, platform } = build(
    { ...AIRJET_ATTRS, power: 0, heat_power: 0 },
    { autoPowerOn: false },
  );
  await handler.setTargetHeatingState(Characteristic.TargetHeatingCoolingState.HEAT);
  assert.deepEqual(platform.bestway.lastWrite.attrs, { heat_power: 1 });
});

test('retries without the power datapoint when a combined write is rejected', async () => {
  const { handler, platform } = build({ ...AIRJET_ATTRS, power: 0, heat_power: 0 });
  platform.bestway.failNext = new Error('rejected');
  await handler.setTargetHeatingState(Characteristic.TargetHeatingCoolingState.HEAT);
  assert.deepEqual(platform.bestway.writes.map((w) => w.attrs), [
    { power: 1, heat_power: 1 },
    { heat_power: 1 },
  ]);
});

test('a failed control request surfaces to HomeKit as a communication failure', async () => {
  const { handler, platform } = build(AIRJET_ATTRS);
  platform.bestway.failNext = new Error('boom');
  await assert.rejects(
    () => handler.setTargetHeatingState(Characteristic.TargetHeatingCoolingState.OFF),
    (err) => err.hapStatus === platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
  );
});

test('setting the target temperature rounds to whole degrees in the spa unit', async () => {
  const { handler, platform } = build(AIRJET_ATTRS);
  await handler.setTargetTemperature(37.4);
  assert.deepEqual(platform.bestway.lastWrite.attrs, { temp_set: 37 });
  assert.equal(handler.getTargetTemperature(), 37);
});

test('clamps a target temperature outside the range the spa accepts', async () => {
  const { handler, platform } = build(AIRJET_ATTRS);
  await handler.setTargetTemperature(45);
  assert.deepEqual(platform.bestway.lastWrite.attrs, { temp_set: 40 });
});

test('converts to and from Fahrenheit for a spa set to imperial units', async () => {
  const { handler, accessory, platform } = build(HYDROJET_FAHRENHEIT_ATTRS, { productName: 'Hydrojet' });

  assert.equal(handler.map.unit, 'F');
  // 88F and 100F, reported to HomeKit in Celsius.
  assert.equal(handler.getCurrentTemperature(), 31.1);
  assert.equal(handler.getTargetTemperature(), 37.8);
  assert.equal(handler.getDisplayUnits(), Characteristic.TemperatureDisplayUnits.FAHRENHEIT);

  const props = accessory.getService(Service.Thermostat)
    .getCharacteristic(Characteristic.TargetTemperature).props;
  assert.deepEqual({ min: props.minValue, max: props.maxValue }, { min: 20, max: 40 });

  await handler.setTargetTemperature(38);
  assert.deepEqual(platform.bestway.lastWrite.attrs, { Tset: 100 });
});

test('reports "no response" while the spa is unreachable', () => {
  const { handler, state, platform } = build(AIRJET_ATTRS);
  state.available = false;
  assert.throws(
    () => handler.getCurrentTemperature(),
    (err) => err.hapStatus === platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
  );
});

test('pushes "off" when the spa becomes unreachable, so the Home app does not flash the last live state', () => {
  const { handler, accessory } = build(AIRJET_ATTRS);
  handler.syncCharacteristics();
  const thermostat = accessory.getService(Service.Thermostat);
  const filter = accessory.getServiceById(Service.Switch, 'filter');
  assert.equal(filter.valueOf(Characteristic.On), true);

  handler.showUnavailable();

  assert.equal(thermostat.valueOf(Characteristic.TargetHeatingCoolingState),
    Characteristic.TargetHeatingCoolingState.OFF);
  assert.equal(thermostat.valueOf(Characteristic.CurrentHeatingCoolingState),
    Characteristic.CurrentHeatingCoolingState.OFF);
  assert.equal(filter.valueOf(Characteristic.On), false);
  assert.equal(thermostat.valueOf(Characteristic.CurrentTemperature), 34);
});

test('a poll that arrives after a local write does not undo it', () => {
  const { handler, state } = build(AIRJET_ATTRS);
  handler.state.applyLocal({ heat_power: 0 });
  // The cloud is still reporting the pre-write state.
  state.mergeRemote(1_700_000_000, AIRJET_ATTRS);
  handler.syncCharacteristics();
  assert.equal(handler.getTargetHeatingState(), Characteristic.TargetHeatingCoolingState.OFF);
});

test('pushes fresh values to HomeKit on a poll', () => {
  const { handler, accessory, state } = build(AIRJET_ATTRS);
  state.mergeRemote(1_700_000_500, { ...AIRJET_ATTRS, temp_now: 36, heat_power: 0, filter_power: 0 });
  handler.syncCharacteristics();

  const thermostat = accessory.getService(Service.Thermostat);
  assert.equal(thermostat.valueOf(Characteristic.CurrentTemperature), 36);
  assert.equal(thermostat.valueOf(Characteristic.TargetHeatingCoolingState),
    Characteristic.TargetHeatingCoolingState.OFF);
  assert.equal(accessory.getServiceById(Service.Switch, 'filter').valueOf(Characteristic.On), false);
});
