'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { PLATFORM_NAME, PLUGIN_NAME, ACCESSORY_SEED } = require('./settings');
const {
  BestwayApi, BestwayAuthError, BestwayOfflineError, BestwayUserDoesNotExistError,
} = require('./api');
const { SmartSpaApi } = require('./smartspa-api');
const { DeviceState } = require('./state');
const { SpaAccessory } = require('./spa-accessory');
const protocol = require('./protocol');

const DEFAULT_POLL_INTERVAL = 60;
const MIN_POLL_INTERVAL = 15;
// How often to re-read the device list, to pick up newly paired spas.
const BINDINGS_TTL_MS = 15 * 60 * 1000;

class LayZSpaPlatform {
  constructor(log, config, api) {
    this.log = log;
    this.config = config || {};
    this.api = api;
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;

    /** @type {Map<string, import('homebridge').PlatformAccessory>} */
    this.cachedAccessories = new Map();
    /** @type {Map<string, SpaAccessory>} */
    this.handlers = new Map();
    /** @type {Map<string, DeviceState>} */
    this.states = new Map();

    this.lastBindingsRefresh = 0;
    this.pollTimer = null;
    this.polling = false;

    if (!this.config.username || !this.config.password) {
      this.log.error(
        'Missing "username" and/or "password" — set the same credentials you use in the Bestway app, '
        + 'then restart Homebridge.',
      );
      return;
    }

    this.region = String(this.config.region || 'eu').toLowerCase();
    this.backend = String(this.config.backend || 'gizwits').toLowerCase();
    if (!['gizwits', 'smartspa'].includes(this.backend)) {
      this.log.error('Unknown backend "%s" (expected "gizwits" or "smartspa")', this.backend);
      return;
    }
    this.pollInterval = Math.max(MIN_POLL_INTERVAL, Number(this.config.pollInterval) || DEFAULT_POLL_INTERVAL);
    this.autoPowerOn = this.config.autoPowerOn !== false;

    this.tokenFile = path.join(
      api.user.storagePath(),
      `.${ACCESSORY_SEED}-${crypto.createHash('sha1')
        .update(`${this.config.username}:${this.region}:${this.backend}`).digest('hex').slice(0, 12)}.json`,
    );

    const credentials = {
      username: this.config.username,
      password: this.config.password,
      region: this.region,
      token: this.loadToken(),
      onToken: (token) => this.saveToken(token),
      log: this.log,
    };

    this.bestway = this.backend === 'smartspa'
      ? new SmartSpaApi(credentials)
      : new BestwayApi({ ...credentials, appId: this.config.appId });

    this.log.info('Using the %s backend (%s)', this.backend, this.bestway.apiRoot);

    this.api.on('didFinishLaunching', () => {
      this.start().catch((err) => this.log.error('Startup failed: %s', err.message));
    });
    this.api.on('shutdown', () => {
      if (this.pollTimer) {
        clearInterval(this.pollTimer);
        this.pollTimer = null;
      }
    });
  }

  /** Homebridge restores accessories from its cache through this. */
  configureAccessory(accessory) {
    this.log.debug('Restoring cached accessory %s', accessory.displayName);
    this.cachedAccessories.set(accessory.UUID, accessory);
  }

  loadToken() {
    try {
      const raw = fs.readFileSync(this.tokenFile, 'utf8');
      const token = JSON.parse(raw);
      if (token && token.token) {
        this.log.debug('Reusing the stored auth token');
        return token;
      }
    } catch (err) {
      if (err.code !== 'ENOENT') {
        this.log.debug('Could not read the stored token: %s', err.message);
      }
    }
    return null;
  }

  saveToken(token) {
    try {
      fs.writeFileSync(this.tokenFile, JSON.stringify(token), { mode: 0o600 });
    } catch (err) {
      this.log.debug('Could not store the auth token: %s', err.message);
    }
  }

  async start() {
    try {
      await this.discover();
    } catch (err) {
      if (err instanceof BestwayUserDoesNotExistError) {
        this.log.error(
          'The Gizwits cloud has no account "%s" in the "%s" region. Bestway keeps accounts on separate '
          + 'servers per backend and region, so both have to match the app that signed you up - newer '
          + 'Bestway Connect accounts live on the "smartspa" backend and do not exist on Gizwits at all. '
          + 'Run `layzspa-probe --username <email> --password <password> --discover` to find the right pair.',
          this.config.username, this.region,
        );
      } else if (err instanceof BestwayAuthError) {
        this.log.error('Could not sign in to the Bestway cloud: %s', err.message);
      } else {
        this.log.error('Could not read the device list: %s', err.message);
      }
      this.log.info('Will retry on the next poll, in %ds', this.pollInterval);
    }

    await this.poll();
    this.pollTimer = setInterval(() => {
      this.poll().catch((err) => this.log.debug('Poll failed: %s', err.message));
    }, this.pollInterval * 1000);
    this.pollTimer.unref?.();
  }

  async discover() {
    const devices = await this.bestway.listDevices();
    this.lastBindingsRefresh = Date.now();

    if (devices.length === 0) {
      this.log.warn(
        'The account has no devices on the %s backend in the "%s" region. Bestway registers an account '
        + 'separately per backend and region, and the wrong one signs in fine but lists nothing. '
        + 'Run `layzspa-probe --username <email> --password <password> --discover` to find the right pair.',
        this.backend, this.region,
      );
      return;
    }

    const spas = devices.filter((device) => (
      this.bestway.allProductsAreSpas
      || protocol.isSpaProduct(device.productName)
      || this.config.includeUnknownDevices === true
    ));

    if (spas.length === 0) {
      this.log.warn(
        'None of the devices on the account look like a spa (found: %s). Set "includeUnknownDevices": true '
        + 'to try anyway.',
        devices.map((device) => `${device.alias} [${device.productName}]`).join(', '),
      );
      return;
    }

    const activeUuids = new Set();

    for (const device of spas) {
      const uuid = this.api.hap.uuid.generate(`${ACCESSORY_SEED}:${device.deviceId}`);
      activeUuids.add(uuid);

      if (!this.states.has(device.deviceId)) {
        this.states.set(device.deviceId, new DeviceState());
      }
      const state = this.states.get(device.deviceId);

      let accessory = this.cachedAccessories.get(uuid);
      if (accessory) {
        accessory.displayName = device.alias;
        accessory.context.device = device;
        this.api.updatePlatformAccessories([accessory]);
        if (!this.handlers.has(device.deviceId)) {
          this.log.info('Restored spa "%s" (%s)', device.alias, device.productName);
          this.handlers.set(device.deviceId, new SpaAccessory(this, accessory, device, state));
        }
      } else {
        this.log.info('Adding spa "%s" (%s)', device.alias, device.productName);
        accessory = new this.api.platformAccessory(device.alias, uuid);
        accessory.context.device = device;
        this.cachedAccessories.set(uuid, accessory);
        this.handlers.set(device.deviceId, new SpaAccessory(this, accessory, device, state));
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      }

      if (!device.online) {
        this.log.warn('"%s" is reported as offline by the Bestway cloud', device.alias);
      }
    }

    // Drop accessories for spas that are no longer on the account.
    for (const [uuid, accessory] of this.cachedAccessories) {
      if (activeUuids.has(uuid)) {
        continue;
      }
      this.log.info('Removing "%s", which is no longer on the account', accessory.displayName);
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      this.cachedAccessories.delete(uuid);
    }
  }

  async poll() {
    if (this.polling) {
      return;
    }
    this.polling = true;
    try {
      if (Date.now() - this.lastBindingsRefresh > BINDINGS_TTL_MS) {
        try {
          await this.discover();
        } catch (err) {
          this.log.debug('Could not refresh the device list: %s', err.message);
        }
      }

      await Promise.all([...this.handlers.entries()].map(
        ([deviceId, handler]) => this.pollDevice(deviceId, handler),
      ));
    } finally {
      this.polling = false;
    }
  }

  async pollDevice(deviceId, handler) {
    const state = this.states.get(deviceId);
    try {
      const { updatedAt, attrs } = await this.bestway.getLatestData(deviceId);
      if (!updatedAt) {
        this.markUnavailable(handler, state, 'the cloud has no data for it (it is probably offline)');
        return;
      }

      state.mergeRemote(updatedAt, attrs);
      state.available = true;
      state.lastSuccessfulPoll = Date.now();
      if (state.lastError) {
        this.log.info('"%s" is reachable again', handler.device.alias);
        state.lastError = null;
      }
      this.log.debug('%s: %s', handler.device.alias, JSON.stringify(state.attrs));
      handler.syncCharacteristics();
    } catch (err) {
      const reason = err instanceof BestwayOfflineError ? 'it is offline' : err.message;
      this.markUnavailable(handler, state, reason);
    }
  }

  markUnavailable(handler, state, reason) {
    state.available = false;
    if (state.lastError !== reason) {
      state.lastError = reason;
      this.log.warn('"%s" is unavailable: %s', handler.device.alias, reason);
      handler.showUnavailable();
    } else {
      this.log.debug('"%s" is still unavailable: %s', handler.device.alias, reason);
    }
  }
}

module.exports = { LayZSpaPlatform, PLATFORM_NAME, PLUGIN_NAME };
