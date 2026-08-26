'use strict';

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');

const { SmartSpaApi, normalizeShadow, normalizeHeaterState } = require('../lib/smartspa-api');
const { SpaAccessory } = require('../lib/spa-accessory');
const { DeviceState } = require('../lib/state');
const { Characteristic, Service, FakeAccessory, makePlatform } = require('./fake-hap');

/**
 * A shadow in the shape an UltraFit pump reports, per the datapoint
 * definition Gizwits publishes for product key FTEW0E.
 */
const ULTRAFIT_SHADOW = {
  power_state: 1,
  temperature_unit: 1,
  heater_state: 2,
  wave_state: 0,
  filter_state: 2,
  temperature_setting: 38,
  hydrojet_state: 0,
  water_temperature: 31,
  warning: 0,
  error_code: 0,
  ConnectType: 'online',
};

/** Minimal fetch stand-in that replays queued responses and records requests. */
function fakeFetch(handler) {
  const calls = [];
  const impl = async (url, options) => {
    calls.push({
      url,
      method: options.method,
      headers: options.headers,
      body: options.body === undefined ? null : JSON.parse(options.body),
    });
    const result = handler(url, options, calls.length);
    return {
      status: result.status || 200,
      text: async () => JSON.stringify(result.payload),
    };
  };
  impl.calls = calls;
  return impl;
}

function loginResponse() {
  return { payload: { code: '200', message: 'SUCCESS', data: { userToken: 'tok-123', uid: 'u-1' } } };
}

function client(handler, options = {}) {
  const fetchImpl = fakeFetch(handler);
  const api = new SmartSpaApi({
    username: 'someone@example.com',
    password: 'secret',
    region: 'eu',
    fetchImpl,
    ...options,
  });
  return { api, fetchImpl };
}

test('signs in with the envelope the gateway expects', async () => {
  const { api, fetchImpl } = client(() => loginResponse());
  const token = await api.authenticate();

  assert.equal(token.token, 'tok-123');
  const call = fetchImpl.calls[0];
  assert.equal(call.url, 'https://smart-spa-eu-app.bestwaycorp.com/app/smart_home/login/pwd');
  assert.equal(call.method, 'POST');
  assert.deepEqual(call.body, {
    appKey: '39ef26ff404a4cb1b5652f336d4bc045',
    data: {
      account: 'someone@example.com', password: 'secret', lang: 'en', refreshToken: true,
    },
    version: '1.0',
  });
  assert.equal(call.headers['X-Gizwits-Application-Id'], '39ef26ff404a4cb1b5652f336d4bc045');
  // Content-MD5 must be base64(md5(body)) over exactly the bytes that are sent.
  const expected = crypto.createHash('md5').update(JSON.stringify(call.body), 'utf8').digest('base64');
  assert.equal(call.headers['Content-MD5'], expected);
});

test('reports a rejected login as an auth failure', async () => {
  const { api } = client(() => ({ payload: { code: '401', message: 'account or password error' } }));
  await assert.rejects(() => api.authenticate(), /account or password error/);
});

test('lists devices and keys them by the lowercase mac', async () => {
  const { api } = client((url) => {
    if (url.endsWith('/login/pwd')) return loginResponse();
    return {
      payload: {
        code: '200',
        data: [{
          productKey: 'FTEW0E', mac: 'A1B2C3D4E5F6', name: 'Jacuzzi', isOnline: true,
        }],
      },
    };
  });

  const devices = await api.listDevices();
  assert.deepEqual(devices.map((d) => [d.deviceId, d.alias, d.productName, d.online]), [
    ['a1b2c3d4e5f6', 'Jacuzzi', 'FTEW0E', true],
  ]);
});

test('falls through to the next device-list endpoint when one returns nothing', async () => {
  const { api, fetchImpl } = client((url) => {
    if (url.endsWith('/login/pwd')) return loginResponse();
    if (url.endsWith('/app/smart_home/users/devices')) return { payload: { code: '200', data: [] } };
    return {
      payload: { code: '200', data: { list: [{ productKey: 'FTEW0E', mac: 'aabbcc', name: 'Spa' }] } },
    };
  });

  const devices = await api.listDevices();
  assert.equal(devices.length, 1);
  const paths = fetchImpl.calls.map((c) => c.url.split('.com/')[1]);
  assert.deepEqual(paths.slice(1), ['app/smart_home/users/devices', 'app/smartHome/v2/users/devices']);
});

test('normalises an UltraFit shadow into the plugin datapoint names', () => {
  assert.deepEqual(normalizeShadow(ULTRAFIT_SHADOW), {
    Tnow: 31,
    Tset: 38,
    Tunit: 1,
    heat: 3,
    heat_temp_reach: 0,
    error: 0,
    filter: 2,
    power: 1,
    wave: 0,
    jet: 0,
  });
});

test('folds the pump heater states onto off / heating / at temperature', () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 7, 8].map(normalizeHeaterState), [0, 3, 3, 3, 4, 4, 4, 3, 3]);
});

test('treats the pump "target reached" warning as at-temperature', () => {
  const attrs = normalizeShadow({ ...ULTRAFIT_SHADOW, heater_state: 2, warning: 1 });
  assert.equal(attrs.heat, 3);
  assert.equal(attrs.heat_temp_reach, 1);
});

test('reports an offline pump as having no data', async () => {
  const { api } = client((url) => {
    if (url.endsWith('/login/pwd')) return loginResponse();
    if (url.includes('/devices')) {
      return { payload: { code: '200', data: [{ productKey: 'FTEW0E', mac: 'aabbcc' }] } };
    }
    return { payload: { code: '200', data: { ...ULTRAFIT_SHADOW, ConnectType: 'offline' } } };
  });

  await api.listDevices();
  const { updatedAt } = await api.getLatestData('aabbcc');
  assert.equal(updatedAt, 0);
});

test('writes datapoints as a JSON string, translated to the values the pump takes', async () => {
  const { api, fetchImpl } = client((url) => {
    if (url.endsWith('/login/pwd')) return loginResponse();
    if (url.includes('/devices')) {
      return { payload: { code: '200', data: [{ productKey: 'FTEW0E', mac: 'aabbcc' }] } };
    }
    return { payload: { code: '200', data: true } };
  });

  await api.listDevices();
  await api.control('aabbcc', { heat: 3, filter: 2, Tset: 38 });

  const call = fetchImpl.calls[fetchImpl.calls.length - 1];
  assert.equal(call.url, 'https://smart-spa-eu-app.bestwaycorp.com/app/device/control/FTEW0E/aabbcc');
  assert.equal(call.body.appKey, '39ef26ff404a4cb1b5652f336d4bc045');
  // An object here returns 200 and silently does nothing - it has to be a string.
  assert.equal(typeof call.body.data, 'string');
  assert.deepEqual(JSON.parse(call.body.data), {
    heater_state: 1, filter_state: 1, temperature_setting: 38,
  });
});

test('signs in again and retries once when the token is rejected', async () => {
  let rejectOnce = true;
  const { api, fetchImpl } = client((url) => {
    if (url.endsWith('/login/pwd')) return loginResponse();
    if (rejectOnce) {
      rejectOnce = false;
      return { payload: { code: '505', message: 'not logged in' } };
    }
    return { payload: { code: '200', data: [{ productKey: 'FTEW0E', mac: 'aabbcc' }] } };
  });

  const devices = await api.listDevices();
  assert.equal(devices.length, 1);
  const logins = fetchImpl.calls.filter((c) => c.url.endsWith('/login/pwd'));
  assert.equal(logins.length, 2, 'signed in again after the 505');
});

test('drives the HomeKit thermostat end to end from an UltraFit pump', async () => {
  const { api, fetchImpl } = client((url) => {
    if (url.endsWith('/login/pwd')) return loginResponse();
    if (url.includes('/devices')) {
      return {
        payload: {
          code: '200',
          data: [{ productKey: 'FTEW0E', mac: 'a1b2c3d4e5f6', name: 'Jacuzzi', isOnline: true }],
        },
      };
    }
    if (url.includes('/shadow/')) return { payload: { code: '200', data: ULTRAFIT_SHADOW } };
    return { payload: { code: '200', data: true } };
  });

  const [device] = await api.listDevices();
  const { updatedAt, attrs } = await api.getLatestData(device.deviceId);

  const platform = makePlatform();
  platform.bestway = api;
  const accessory = new FakeAccessory(device.alias, 'uuid-ultrafit');
  const state = new DeviceState();
  state.mergeRemote(updatedAt, attrs);
  state.available = true;
  const handler = new SpaAccessory(platform, accessory, device, state);

  assert.equal(handler.getCurrentTemperature(), 31);
  assert.equal(handler.getTargetTemperature(), 38);
  assert.equal(handler.getTargetHeatingState(), Characteristic.TargetHeatingCoolingState.HEAT);
  assert.equal(handler.getCurrentHeatingState(), Characteristic.CurrentHeatingCoolingState.HEAT);
  assert.equal(handler.getFilterOn(), true);

  // Turning the heater off from HomeKit must reach the pump as heater_state: 0.
  await handler.setTargetHeatingState(Characteristic.TargetHeatingCoolingState.OFF);
  assert.deepEqual(
    JSON.parse(fetchImpl.calls[fetchImpl.calls.length - 1].body.data),
    { heater_state: 0 },
  );

  // ...and a poll arriving before the pump has caught up must not undo it.
  state.mergeRemote(Math.floor(Date.now() / 1000) + 1, normalizeShadow(ULTRAFIT_SHADOW));
  handler.syncCharacteristics();
  assert.equal(handler.getTargetHeatingState(), Characteristic.TargetHeatingCoolingState.OFF);
  // Everything else in that poll still lands.
  assert.equal(accessory.getService(Service.Thermostat).valueOf(Characteristic.CurrentTemperature), 31);
});

test('does not report a device as offline just because the list omits the flag', async () => {
  const { api } = client((url) => {
    if (url.endsWith('/login/pwd')) return loginResponse();
    return { payload: { code: '200', data: [{ productKey: 'FTEW0E', mac: 'aabbcc', name: 'Spa' }] } };
  });

  const [device] = await api.listDevices();
  assert.equal(device.online, true);
});

test('still reports a device the list explicitly marks offline', async () => {
  const { api } = client((url) => {
    if (url.endsWith('/login/pwd')) return loginResponse();
    return {
      payload: { code: '200', data: [{ productKey: 'FTEW0E', mac: 'aabbcc', isOnline: false }] },
    };
  });

  const [device] = await api.listDevices();
  assert.equal(device.online, false);
});
