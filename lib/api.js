'use strict';

/**
 * Minimal client for the Gizwits cloud that Bestway's "Lay-Z-Spa" app talks to.
 *
 * Endpoints (all relative to the regional API root):
 *   POST /app/login              -> { uid, token, expire_at }
 *   GET  /app/bindings           -> { devices: [ { did, product_name, dev_alias, ... } ] }
 *   GET  /app/devdata/{did}/latest -> { updated_at, attr: { ... } }
 *   POST /app/control/{did}      <- { attrs: { ... } }
 */

// Gizwits accounts are scoped to the application id, not just to the region:
// the same email registered by an app with a different id is reported as
// "user does not exist". This is the id the Lay-Z-Spa app has long used;
// `appId` in the config overrides it for app versions that use another.
const GIZWITS_APP_ID = '98754e684ec045528b073876c34c7348';

const API_ROOTS = {
  eu: 'https://euapi.gizwits.com',
  us: 'https://usapi.gizwits.com',
  // Gizwits' original/global cluster. Some Bestway accounts live here even for
  // European users, depending on which server the app was set to at sign-up.
  cn: 'https://api.gizwits.com',
};

const ALL_REGIONS = Object.keys(API_ROOTS);

const DEFAULT_TIMEOUT_MS = 10000;

// The login endpoint is rate limited aggressively, so never hammer it.
const MIN_LOGIN_INTERVAL_MS = 60000;

class BestwayError extends Error {}

class BestwayAuthError extends BestwayError {}

class BestwayTokenInvalidError extends BestwayAuthError {
  constructor() {
    super('The server reports the auth token is invalid or has expired');
  }
}

class BestwayUserDoesNotExistError extends BestwayAuthError {
  constructor() {
    super('The server reports this user does not exist');
  }
}

class BestwayIncorrectPasswordError extends BestwayAuthError {
  constructor() {
    super('The server reports the password is incorrect');
  }
}

class BestwayThrottledError extends BestwayError {
  constructor() {
    super('The server is rate limiting sign-in attempts (HTTP 429) - wait a few minutes before retrying');
  }
}

class BestwayOfflineError extends BestwayError {
  constructor() {
    super('The server reports the device is offline');
  }
}

function apiRootFor(region) {
  const key = String(region || 'eu').toLowerCase();
  const root = API_ROOTS[key];
  if (!root) {
    throw new BestwayError(`Unknown region '${region}' (expected one of: ${ALL_REGIONS.join(', ')})`);
  }
  return root;
}

function errorForCode(code, fallback) {
  switch (code) {
    case 9004:
      return new BestwayTokenInvalidError();
    case 9005:
      return new BestwayUserDoesNotExistError();
    case 9020:
      return new BestwayIncorrectPasswordError();
    case 9042:
      return new BestwayOfflineError();
    default:
      return new BestwayError(fallback);
  }
}

/**
 * The API answers with JSON but frequently mislabels it as text/html, so the
 * body is always parsed by hand rather than trusting the content type.
 */
async function requestJson(url, {
  method = 'GET', token, body, timeoutMs = DEFAULT_TIMEOUT_MS, appId = GIZWITS_APP_ID,
} = {}) {
  const headers = {
    'Content-Type': 'application/json; charset=UTF-8',
    'X-Gizwits-Application-Id': appId,
  };
  if (token) {
    headers['X-Gizwits-User-token'] = token;
  }

  let response;
  try {
    response = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const reason = err.name === 'TimeoutError' ? `timed out after ${timeoutMs}ms` : err.message;
    throw new BestwayError(`${method} ${url} failed: ${reason}`);
  }

  const text = await response.text();
  let payload;
  try {
    payload = text ? JSON.parse(text) : {};
  } catch {
    payload = undefined;
  }

  if (!response.ok) {
    const code = payload && typeof payload.error_code === 'number' ? payload.error_code : 0;
    const detail = (payload && (payload.error_message || payload.detail_message)) || text.slice(0, 200);
    throw errorForCode(code, `${method} ${url} returned HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
  }

  if (payload === undefined) {
    throw new BestwayError(`${method} ${url} returned a response that is not JSON`);
  }
  return payload;
}

class BestwayApi {
  /**
   * @param {object} options
   * @param {string} options.username
   * @param {string} options.password
   * @param {string} [options.region] 'eu' (default) or 'us'
   * @param {object} [options.token] previously stored { userId, token, expiry }
   * @param {(token: object) => void} [options.onToken] called whenever a new token is obtained
   * @param {object} [options.log] anything with debug/warn methods
   */
  constructor({
    username, password, region = 'eu', token = null, onToken = null, log = null, timeoutMs,
    appId = GIZWITS_APP_ID,
  } = {}) {
    this.username = username;
    this.password = password;
    this.region = String(region || 'eu').toLowerCase();
    this.apiRoot = apiRootFor(this.region);
    this.timeoutMs = timeoutMs || DEFAULT_TIMEOUT_MS;
    this.appId = appId || GIZWITS_APP_ID;
    this.onToken = onToken;
    this.log = log;
    this.token = token && token.token ? token : null;
    this._loginPromise = null;
    this._lastLoginAttempt = 0;
  }

  /** Log in and return { userId, token, expiry }. */
  static async login(username, password, region = 'eu', timeoutMs = DEFAULT_TIMEOUT_MS, appId = GIZWITS_APP_ID) {
    const data = await requestJson(`${apiRootFor(region)}/app/login`, {
      method: 'POST',
      body: { username, password, lang: 'en' },
      timeoutMs,
      appId,
    });
    return { userId: data.uid, token: data.token, expiry: data.expire_at };
  }

  tokenIsUsable() {
    if (!this.token || !this.token.token) {
      return false;
    }
    // expire_at is a unix timestamp in seconds; renew a little early.
    if (this.token.expiry && this.token.expiry < Math.floor(Date.now() / 1000) + 300) {
      return false;
    }
    return true;
  }

  async authenticate(force = false) {
    if (!force && this.tokenIsUsable()) {
      return this.token;
    }
    if (this._loginPromise) {
      return this._loginPromise;
    }

    const sinceLast = Date.now() - this._lastLoginAttempt;
    if (this._lastLoginAttempt && sinceLast < MIN_LOGIN_INTERVAL_MS) {
      throw new BestwayAuthError(
        `Refusing to log in again for another ${Math.ceil((MIN_LOGIN_INTERVAL_MS - sinceLast) / 1000)}s ` +
        '(the Bestway login endpoint is rate limited)',
      );
    }
    this._lastLoginAttempt = Date.now();

    this._loginPromise = BestwayApi.login(this.username, this.password, this.region, this.timeoutMs, this.appId)
      .then((token) => {
        this.token = token;
        if (this.onToken) {
          this.onToken(token);
        }
        return token;
      })
      .finally(() => {
        this._loginPromise = null;
      });

    return this._loginPromise;
  }

  async _authed(url, options = {}) {
    const token = await this.authenticate();
    try {
      return await requestJson(url, {
        ...options, token: token.token, timeoutMs: this.timeoutMs, appId: this.appId,
      });
    } catch (err) {
      if (!(err instanceof BestwayTokenInvalidError)) {
        throw err;
      }
      if (this.log) {
        this.log.debug('Auth token rejected, logging in again');
      }
      const fresh = await this.authenticate(true);
      return requestJson(url, {
        ...options, token: fresh.token, timeoutMs: this.timeoutMs, appId: this.appId,
      });
    }
  }

  /** All devices bound to the account. */
  async listDevices() {
    const data = await this._authed(`${this.apiRoot}/app/bindings`);
    return (data.devices || []).map((raw) => ({
      deviceId: raw.did,
      productName: raw.product_name,
      alias: raw.dev_alias || raw.product_name,
      online: Boolean(raw.is_online),
      mcuSoftVersion: raw.mcu_soft_version,
      mcuHardVersion: raw.mcu_hard_version,
      wifiSoftVersion: raw.wifi_soft_version,
      protocolVersion: raw.protoc,
    }));
  }

  /** Latest reported state: { updatedAt, attrs }. updatedAt === 0 means "no data". */
  async getLatestData(deviceId) {
    const data = await this._authed(`${this.apiRoot}/app/devdata/${deviceId}/latest`);
    return { updatedAt: data.updated_at || 0, attrs: data.attr || {} };
  }

  /** Write one or more datapoints, e.g. { heat_power: 1 }. */
  async control(deviceId, attrs) {
    return this._authed(`${this.apiRoot}/app/control/${deviceId}`, {
      method: 'POST',
      body: { attrs },
    });
  }
}

module.exports = {
  BestwayApi,
  BestwayError,
  BestwayAuthError,
  BestwayTokenInvalidError,
  BestwayUserDoesNotExistError,
  BestwayIncorrectPasswordError,
  BestwayOfflineError,
  BestwayThrottledError,
  GIZWITS_APP_ID,
  API_ROOTS,
  ALL_REGIONS,
  apiRootFor,
};
