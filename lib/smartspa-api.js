'use strict';

const crypto = require('crypto');

const {
  BestwayError,
  BestwayAuthError,
  BestwayUserDoesNotExistError,
  BestwayThrottledError,
} = require('./api');

/**
 * Client for the "SmartSpa" gateway that the Bestway Connect app moved to
 * around July 2026 (`smart-spa-{eu,us,cn}-app.bestwaycorp.com`, served by a
 * React Native "gizwitssuperapprn" front end).
 *
 * It is a third, separate backend: it is neither the classic Gizwits cloud
 * (`*.gizwits.com`, see api.js) nor the AWS IoT one, and it has its own
 * application id — an account registered here does not exist on Gizwits at
 * all, which is why a Gizwits login answers "user does not exist".
 *
 *   Login    POST app/smart_home/login/pwd     -> data.userToken
 *   Devices  GET  app/smart_home/users/devices
 *   State    GET  app/device/shadow/{productKey}/{mac}
 *   Control  POST app/device/control/{productKey}/{mac}
 *
 * The official app signs its requests and encrypts the body, but the gateway
 * accepts a plain JSON body with a Content-MD5 header and the bare token in
 * Authorization — no HMAC signature on these paths.
 *
 * Protocol reverse-engineered and verified against live hardware by the
 * participants of https://github.com/cdpuk/ha-bestway/issues/135 and
 * implemented in that project's PR #142.
 */

const SMARTSPA_APP_ID = '39ef26ff404a4cb1b5652f336d4bc045';

const SMARTSPA_ENDPOINTS = {
  eu: 'https://smart-spa-eu-app.bestwaycorp.com',
  us: 'https://smart-spa-us-app.bestwaycorp.com',
  cn: 'https://smart-spa-cn-app.bestwaycorp.com',
};

// The gateway is slower than the Gizwits one; 10s produced spurious failures.
const DEFAULT_TIMEOUT_MS = 20000;

// Writes are reported as accepted immediately but take 5-10s to show up in the
// shadow, so a poll in between would otherwise undo what HomeKit just did.
const WRITE_SETTLE_MS = 15000;

/** Datapoint names this backend uses, keyed by the normalised name used elsewhere. */
const WRITE_KEYS = {
  heat: 'heater_state',
  filter: 'filter_state',
  power: 'power_state',
  wave: 'wave_state',
  jet: 'hydrojet_state',
  locked: 'locked',
  Tset: 'temperature_setting',
};

/**
 * Endpoints that list an account's devices, in the order they are tried.
 * The first is the one verified against live spas; the second is what the
 * current app (1.3.39) actually calls, and the third is the per-home variant.
 */
const DEVICE_LIST_PATHS = [
  'app/smart_home/users/devices',
  'app/smartHome/v2/users/devices',
  'app/smartHome/homes/deviceListSingle',
];

// Datapoints written as a plain 1/0 regardless of the value the caller used.
const BOOLEAN_DATAPOINTS = new Set([
  'heater_state', 'filter_state', 'power_state', 'wave_state', 'hydrojet_state', 'locked',
]);

function endpointFor(region) {
  const key = String(region || 'eu').toLowerCase();
  const root = SMARTSPA_ENDPOINTS[key];
  if (!root) {
    throw new BestwayError(`Unknown region '${region}' (expected one of: ${Object.keys(SMARTSPA_ENDPOINTS).join(', ')})`);
  }
  return root;
}

function contentMd5(body) {
  return crypto.createHash('md5').update(body, 'utf8').digest('base64');
}

function envelope(data) {
  return { appKey: SMARTSPA_APP_ID, data, version: '1.0' };
}

function firstOf(source, ...keys) {
  for (const key of keys) {
    const value = source[key];
    if (value !== undefined && value !== null && value !== '') {
      return value;
    }
  }
  return undefined;
}

/**
 * Fold the pump's heater state into the three values the rest of the plugin
 * uses (0 off, 3 heating, 4 at temperature).
 *
 * Per the datapoint definition Gizwits publishes for these pumps:
 *   0        off
 *   1        starting up
 *   2, 3     heating, with one or two elements powered
 *   4, 5, 6  holding temperature (elements off, or topping up)
 *   7, 8     winter/frost-protection mode
 *
 * A write is different again: any non-zero value means "on", and the pump
 * decides which of these states it reports back.
 */
function normalizeHeaterState(value) {
  if (!Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return (value >= 4 && value <= 6) ? 4 : 3;
}

/**
 * Translate a device shadow into the datapoint names used by the rest of the
 * plugin, which are the ones the Gizwits "Hydrojet" generation reports.
 * That way the protocol, state and accessory layers need no special cases.
 */
function normalizeShadow(shadow) {
  const attrs = {};

  const water = firstOf(shadow, 'water_temperature');
  if (water !== undefined) {
    attrs.Tnow = water;
  }
  const target = firstOf(shadow, 'temperature_setting');
  if (target !== undefined) {
    attrs.Tset = target;
  }
  if (shadow.temperature_unit !== undefined && shadow.temperature_unit !== null) {
    attrs.Tunit = shadow.temperature_unit;
  }

  if (shadow.heater_state !== undefined && shadow.heater_state !== null) {
    attrs.heat = normalizeHeaterState(Number(shadow.heater_state));
  }

  // The pump raises this the moment the water reaches the set temperature,
  // which is exactly what HomeKit needs to stop showing "Heating".
  if (shadow.warning !== undefined && shadow.warning !== null && shadow.warning !== '') {
    attrs.heat_temp_reach = Number(shadow.warning) === 1 ? 1 : 0;
  }

  if (shadow.error_code !== undefined && shadow.error_code !== null && shadow.error_code !== '') {
    attrs.error = Number(shadow.error_code) || 0;
  }
  if (shadow.filter_state !== undefined && shadow.filter_state !== null) {
    attrs.filter = Number(shadow.filter_state);
  }
  if (shadow.power_state !== undefined && shadow.power_state !== null) {
    attrs.power = Number(shadow.power_state);
  }
  if (shadow.wave_state !== undefined && shadow.wave_state !== null) {
    attrs.wave = Number(shadow.wave_state);
  }
  if (shadow.hydrojet_state !== undefined && shadow.hydrojet_state !== null) {
    attrs.jet = Number(shadow.hydrojet_state);
  }
  if (shadow.locked !== undefined && shadow.locked !== null) {
    attrs.locked = Number(shadow.locked);
  }

  return attrs;
}

class SmartSpaApi {
  /**
   * @param {object} options
   * @param {string} options.username Bestway account email
   * @param {string} options.password
   * @param {string} [options.region] 'eu' (default), 'us' or 'cn'
   * @param {object} [options.token] previously stored { token }
   * @param {(token: object) => void} [options.onToken]
   * @param {object} [options.log]
   * @param {Function} [options.fetchImpl] injectable for tests
   */
  constructor({
    username, password, region = 'eu', token = null, onToken = null, log = null,
    timeoutMs, fetchImpl,
  } = {}) {
    this.username = username;
    this.password = password;
    this.region = String(region || 'eu').toLowerCase();
    this.apiRoot = endpointFor(this.region);
    this.timeoutMs = timeoutMs || DEFAULT_TIMEOUT_MS;
    this.onToken = onToken;
    this.log = log;
    this.token = token && token.token ? token : null;
    this._fetch = fetchImpl || ((...args) => fetch(...args));
    this._loginPromise = null;

    /** Every device this gateway lists is a spa; there is no product filter. */
    this.allProductsAreSpas = true;
    /** How long a local write is held over polled data. See WRITE_SETTLE_MS. */
    this.writeSettleMs = WRITE_SETTLE_MS;

    /** deviceId -> { productKey, mac } */
    this._routing = new Map();
  }

  headersFor(body) {
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json; charset=utf-8',
      Version: '1.0',
      date: 'null',
      'X-Gizwits-Application-Id': SMARTSPA_APP_ID,
    };
    if (body !== null && body !== undefined) {
      headers['Content-MD5'] = contentMd5(body);
    }
    if (this.token) {
      // A bare token, not "Bearer <token>", and in Authorization rather than
      // x-gizwits-user-token, which this gateway answers with code 505.
      headers.Authorization = this.token.token;
    }
    return headers;
  }

  async _send(method, path, bodyObj) {
    const body = bodyObj === undefined ? null : JSON.stringify(bodyObj);
    const url = `${this.apiRoot}/${String(path).replace(/^\//, '')}`;

    let response;
    try {
      response = await this._fetch(url, {
        method,
        headers: this.headersFor(body),
        body: body === null ? undefined : body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      const reason = err.name === 'TimeoutError' ? `timed out after ${this.timeoutMs}ms` : err.message;
      throw new BestwayError(`${method} ${url} failed: ${reason}`);
    }

    if (response.status === 429) {
      throw new BestwayThrottledError();
    }

    const text = await response.text();
    let payload;
    try {
      payload = text ? JSON.parse(text) : {};
    } catch {
      throw new BestwayError(`${method} ${url} returned a response that is not JSON`);
    }

    // An expired token shows up as HTTP 401 or as code 505 in a 200 response.
    const code = String(payload.code !== undefined ? payload.code : (response.status === 401 ? '505' : ''));
    return { code, payload };
  }

  static async login(username, password, region = 'eu', options = {}) {
    const client = new SmartSpaApi({ username, password, region, ...options });
    return client.authenticate(true);
  }

  async authenticate(force = false) {
    if (!force && this.token && this.token.token) {
      return this.token;
    }
    if (this._loginPromise) {
      return this._loginPromise;
    }

    this._loginPromise = (async () => {
      const { code, payload } = await this._send('POST', 'app/smart_home/login/pwd', envelope({
        account: this.username,
        password: this.password,
        lang: 'en',
        refreshToken: true,
      }));

      if (code !== '200' || !payload.data || typeof payload.data !== 'object') {
        const message = payload.message || `code ${code}`;
        // The gateway does not distinguish "no such account" from "wrong
        // password", so report what it said rather than inventing a cause.
        throw new BestwayAuthError(`Login was rejected by the SmartSpa gateway: ${message}`);
      }

      const userToken = payload.data.userToken;
      if (!userToken) {
        throw new BestwayAuthError(
          `Login succeeded but returned no userToken (fields: ${Object.keys(payload.data).join(', ')})`,
        );
      }

      this.token = { token: String(userToken), userId: payload.data.uid || null, expiry: 0 };
      if (this.onToken) {
        this.onToken(this.token);
      }
      return this.token;
    })().finally(() => {
      this._loginPromise = null;
    });

    return this._loginPromise;
  }

  /** Send a request, logging in again once if the gateway rejects the token. */
  async _authed(method, path, bodyObj) {
    await this.authenticate();

    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const { code, payload } = await this._send(method, path, bodyObj);
      if (code === '200') {
        return payload;
      }
      if (code === '505' && attempt === 1) {
        if (this.log) {
          this.log.debug('SmartSpa token rejected, signing in again');
        }
        this.token = null;
        await this.authenticate(true);
        continue;
      }
      throw new BestwayError(`${method} ${path} failed (code ${code}): ${payload.message || 'no message'}`);
    }

    throw new BestwayAuthError('Signing in again did not produce a usable session');
  }

  /** Read one device-list endpoint and return the raw entries it yielded. */
  async _listFrom(path) {
    const payload = await this._authed('GET', path);
    const data = payload.data;

    let entries = [];
    if (Array.isArray(data)) {
      entries = data;
    } else if (data && typeof data === 'object') {
      entries = firstOf(data, 'list', 'devices', 'deviceList', 'records') || [];
    }
    return Array.isArray(entries) ? entries : [];
  }

  async listDevices() {
    // The gateway has carried several device-list endpoints across app
    // versions, and the ones that no longer apply answer with an empty list
    // rather than an error, so try them until one returns something.
    const paths = this._deviceListPath ? [this._deviceListPath] : DEVICE_LIST_PATHS;
    let entries = [];
    let lastError = null;

    for (const path of paths) {
      try {
        entries = await this._listFrom(path);
      } catch (err) {
        lastError = err;
        if (this.log) {
          this.log.debug('Device list via %s failed: %s', path, err.message);
        }
        continue;
      }
      if (entries.length > 0) {
        if (this._deviceListPath !== path && this.log) {
          this.log.debug('Listing devices via %s', path);
        }
        this._deviceListPath = path;
        break;
      }
    }

    if (entries.length === 0 && lastError && !this._deviceListPath) {
      throw lastError;
    }

    const devices = [];
    this._routing.clear();

    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') {
        continue;
      }
      const productKey = firstOf(entry, 'productKey', 'product_key', 'productkey');
      const rawMac = firstOf(entry, 'mac', 'deviceMac', 'device_mac', 'did');
      if (!productKey || !rawMac) {
        if (this.log) {
          this.log.warn('Ignoring a device with no productKey/mac: %s', JSON.stringify(Object.keys(entry)));
        }
        continue;
      }

      // Paths use the lowercase mac.
      const mac = String(rawMac).toLowerCase();
      const onlineFlag = firstOf(entry, 'isOnline', 'is_online', 'online');
      this._routing.set(mac, { productKey: String(productKey), mac });

      devices.push({
        deviceId: mac,
        productName: String(firstOf(entry, 'productName', 'product_name') || productKey),
        alias: String(firstOf(
          entry, 'name', 'alias', 'deviceName', 'device_name', 'nickname', 'remark', 'productName',
        ) || 'Bestway Spa'),
        // This gateway's device list often carries no online flag at all, and
        // an absent one is not the same as offline - the shadow's ConnectType
        // is what actually reports reachability.
        online: onlineFlag === undefined ? true : Boolean(onlineFlag),
        mcuSoftVersion: firstOf(entry, 'mcuversion', 'mcuVersion') || '',
        productKey: String(productKey),
      });
    }

    return devices;
  }

  async getLatestData(deviceId) {
    const route = this._routing.get(deviceId);
    if (!route) {
      throw new BestwayError(`Device '${deviceId}' has not been discovered yet`);
    }

    const payload = await this._authed('GET', `app/device/shadow/${route.productKey}/${route.mac}`);
    const shadow = (payload.data && typeof payload.data === 'object') ? payload.data : {};

    const attrs = normalizeShadow(shadow);
    if (Object.keys(attrs).length === 0) {
      return { updatedAt: 0, attrs: {} };
    }

    if (String(shadow.ConnectType || '').toLowerCase() === 'offline') {
      return { updatedAt: 0, attrs };
    }

    // The shadow carries no timestamp of its own, so it is stamped on arrival.
    // DeviceState holds recently written datapoints for writeSettleMs to stop
    // a poll in that window from reverting them.
    return { updatedAt: Math.floor(Date.now() / 1000), attrs };
  }

  /**
   * Write datapoints, named as the rest of the plugin names them
   * (`heat`, `filter`, `Tset`, ...). The gateway wants 1/0 for the state
   * datapoints, not the 2/3 values the older generations use.
   */
  async control(deviceId, attrs) {
    const route = this._routing.get(deviceId);
    if (!route) {
      throw new BestwayError(`Device '${deviceId}' has not been discovered yet`);
    }

    const datapoints = {};
    for (const [key, value] of Object.entries(attrs)) {
      const name = WRITE_KEYS[key] || key;
      const numeric = typeof value === 'boolean' ? Number(value) : Number(value);
      if (!Number.isFinite(numeric)) {
        continue;
      }
      datapoints[name] = BOOLEAN_DATAPOINTS.has(name) ? (numeric > 0 ? 1 : 0) : Math.round(numeric);
    }

    if (Object.keys(datapoints).length === 0) {
      throw new BestwayError('No datapoints to write');
    }

    // The "data" field has to be a JSON *string*. Passing an object returns
    // HTTP 200 with data:true and silently does nothing.
    const payload = await this._authed(
      'POST',
      `app/device/control/${route.productKey}/${route.mac}`,
      envelope(JSON.stringify(datapoints)),
    );

    return payload;
  }
}

module.exports = {
  SmartSpaApi,
  normalizeHeaterState,
  SMARTSPA_APP_ID,
  SMARTSPA_ENDPOINTS,
  DEVICE_LIST_PATHS,
  WRITE_SETTLE_MS,
  normalizeShadow,
  endpointFor,
  BestwayError,
  BestwayAuthError,
  BestwayUserDoesNotExistError,
};
