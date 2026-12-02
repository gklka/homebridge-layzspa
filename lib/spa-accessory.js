'use strict';

const protocol = require('./protocol');
const { BestwayOfflineError } = require('./api');

/**
 * Exposes one spa as a Thermostat (current temperature, target temperature,
 * heater on/off) plus a Switch for the filter pump.
 */
class SpaAccessory {
  constructor(platform, accessory, device, state) {
    this.platform = platform;
    this.log = platform.log;
    this.accessory = accessory;
    this.device = device;
    this.state = state;
    this.map = null;
    this.appliedUnit = null;

    const { Service, Characteristic } = platform;
    this.Characteristic = Characteristic;

    const info = accessory.getService(Service.AccessoryInformation)
      || accessory.addService(Service.AccessoryInformation);
    info
      .setCharacteristic(Characteristic.Manufacturer, 'Bestway')
      .setCharacteristic(Characteristic.Model, device.productName || 'Lay-Z-Spa')
      .setCharacteristic(Characteristic.SerialNumber, device.deviceId)
      .setCharacteristic(Characteristic.FirmwareRevision, String(device.mcuSoftVersion || '1.0.0'));

    this.thermostat = accessory.getService(Service.Thermostat)
      || accessory.addService(Service.Thermostat, device.alias);
    this.thermostat.setCharacteristic(Characteristic.Name, device.alias);

    this.thermostat.getCharacteristic(Characteristic.TargetHeatingCoolingState)
      .setProps({
        validValues: [
          Characteristic.TargetHeatingCoolingState.OFF,
          Characteristic.TargetHeatingCoolingState.HEAT,
        ],
      })
      .onGet(() => this.getTargetHeatingState())
      .onSet((value) => this.setTargetHeatingState(value));

    this.thermostat.getCharacteristic(Characteristic.CurrentHeatingCoolingState)
      .onGet(() => this.getCurrentHeatingState());

    this.thermostat.getCharacteristic(Characteristic.CurrentTemperature)
      .onGet(() => this.getCurrentTemperature());

    this.thermostat.getCharacteristic(Characteristic.TargetTemperature)
      .onGet(() => this.getTargetTemperature())
      .onSet((value) => this.setTargetTemperature(value));

    this.thermostat.getCharacteristic(Characteristic.TemperatureDisplayUnits)
      .onGet(() => this.getDisplayUnits())
      .onSet(() => {
        // The spa's own unit is a device setting; HomeKit's is a display
        // preference. Accept the write and keep reporting the spa's unit.
      });

    const filterName = `${device.alias} Filter`;
    this.filterSwitch = accessory.getServiceById(Service.Switch, 'filter')
      || accessory.addService(Service.Switch, filterName, 'filter');
    this.filterSwitch.setCharacteristic(Characteristic.Name, filterName);
    this.filterSwitch.getCharacteristic(Characteristic.On)
      .onGet(() => this.getFilterOn())
      .onSet((value) => this.setFilterOn(value));

    this.refreshMap();
  }

  get attrs() {
    return this.state.attrs;
  }

  /** Re-resolve the datapoint names, and re-apply the temperature range if the unit changed. */
  refreshMap() {
    if (!this.state.hasData) {
      return null;
    }
    const map = protocol.describe(this.attrs, this.device.productName);
    if (!map) {
      return null;
    }
    const isFirst = this.map === null;
    this.map = map;

    if (isFirst) {
      this.log.info(
        '%s: %s protocol, reading %s/%s in °%s, heater via "%s", filter via "%s"',
        this.device.alias, map.productName, map.currentTempKey, map.targetTempKey,
        map.unit, map.heatKey || 'n/a', map.filterKey || 'n/a',
      );
      if (!map.heatKey) {
        this.log.warn('%s: no heater datapoint found, heating control will not work', this.device.alias);
      }
      if (!map.filterKey) {
        this.log.warn('%s: no filter datapoint found, the filter switch will not work', this.device.alias);
      }
    }

    if (this.appliedUnit !== map.unit) {
      this.appliedUnit = map.unit;
      // HomeKit always works in Celsius, so convert the spa's own limits.
      const min = Math.round(protocol.toCelsius(map.limits.min, map) * 10) / 10;
      const max = Math.round(protocol.toCelsius(map.limits.max, map) * 10) / 10;
      const characteristic = this.thermostat.getCharacteristic(this.Characteristic.TargetTemperature);

      // Narrowing the range trips HAP's validation while the characteristic
      // still holds HomeKit's default of 10°C, so move it into a value that is
      // legal under both the old and the new range first.
      const safeLow = Math.max(characteristic.props.minValue, min);
      const safeHigh = Math.min(characteristic.props.maxValue, max);
      if (characteristic.value === null || characteristic.value < safeLow || characteristic.value > safeHigh) {
        characteristic.updateValue(safeLow);
      }

      characteristic.setProps({
        minValue: min,
        maxValue: max,
        minStep: map.unit === 'F' ? 0.5 : 1,
      });

      const target = protocol.readTargetTemp(this.attrs, map);
      if (target !== null) {
        characteristic.updateValue(this.clampToHomeKit(protocol.toCelsius(target, map)));
      }
    }
    return map;
  }

  /** Guard used by every getter: HomeKit shows "No Response" rather than a wrong value. */
  assertReady() {
    if (!this.state.available || !this.refreshMap()) {
      throw new this.platform.api.hap.HapStatusError(
        this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
      );
    }
  }

  getCurrentTemperature() {
    this.assertReady();
    const raw = protocol.readCurrentTemp(this.attrs, this.map);
    if (raw === null) {
      return 0;
    }
    return Math.round(protocol.toCelsius(raw, this.map) * 10) / 10;
  }

  getTargetTemperature() {
    this.assertReady();
    const raw = protocol.readTargetTemp(this.attrs, this.map);
    if (raw === null) {
      return protocol.toCelsius(this.map.limits.min, this.map);
    }
    return this.clampToHomeKit(protocol.toCelsius(raw, this.map));
  }

  clampToHomeKit(celsius) {
    const characteristic = this.thermostat.getCharacteristic(this.Characteristic.TargetTemperature);
    const { minValue, maxValue } = characteristic.props;
    const clamped = Math.min(maxValue, Math.max(minValue, celsius));
    return Math.round(clamped * 10) / 10;
  }

  getTargetHeatingState() {
    this.assertReady();
    const { TargetHeatingCoolingState } = this.Characteristic;
    return protocol.readHeat(this.attrs, this.map)
      ? TargetHeatingCoolingState.HEAT
      : TargetHeatingCoolingState.OFF;
  }

  getCurrentHeatingState() {
    this.assertReady();
    const { CurrentHeatingCoolingState } = this.Characteristic;
    const heating = protocol.readHeat(this.attrs, this.map)
      && !protocol.readAtTarget(this.attrs, this.map);
    return heating ? CurrentHeatingCoolingState.HEAT : CurrentHeatingCoolingState.OFF;
  }

  getDisplayUnits() {
    const { TemperatureDisplayUnits } = this.Characteristic;
    const unit = this.map ? this.map.unit : 'C';
    return unit === 'F' ? TemperatureDisplayUnits.FAHRENHEIT : TemperatureDisplayUnits.CELSIUS;
  }

  getFilterOn() {
    this.assertReady();
    return protocol.readFilter(this.attrs, this.map);
  }

  async setTargetHeatingState(value) {
    this.assertReady();
    const map = this.map;
    if (!map.heatKey) {
      throw new this.platform.api.hap.HapStatusError(
        this.platform.api.hap.HAPStatus.READ_ONLY_CHARACTERISTIC,
      );
    }

    const on = value === this.Characteristic.TargetHeatingCoolingState.HEAT;
    const patch = { [map.heatKey]: on ? map.heatValues.on : map.heatValues.off };
    this.log.info('%s: turning the heater %s', this.device.alias, on ? 'on' : 'off');

    const optimistic = { ...patch };
    if (on) {
      // The pump has to circulate for the heater to run; the spa starts the
      // filter itself, so reflect that straight away.
      if (map.filterKey) {
        optimistic[map.filterKey] = map.filterValues.on;
      }
      if (map.powerKey) {
        optimistic[map.powerKey] = 1;
      }
    }

    await this.write(patch, optimistic, on);
    this.syncCharacteristics();
  }

  async setFilterOn(value) {
    this.assertReady();
    const map = this.map;
    if (!map.filterKey) {
      throw new this.platform.api.hap.HapStatusError(
        this.platform.api.hap.HAPStatus.READ_ONLY_CHARACTERISTIC,
      );
    }

    const on = Boolean(value);
    const patch = { [map.filterKey]: on ? map.filterValues.on : map.filterValues.off };
    this.log.info('%s: turning the filter pump %s', this.device.alias, on ? 'on' : 'off');

    const optimistic = { ...patch };
    if (on) {
      if (map.powerKey) {
        optimistic[map.powerKey] = 1;
      }
    } else if (map.heatKey) {
      // Without circulation the heater stops too.
      optimistic[map.heatKey] = map.heatValues.off;
    }

    await this.write(patch, optimistic, on);
    this.syncCharacteristics();
  }

  async setTargetTemperature(value) {
    this.assertReady();
    const map = this.map;
    const target = protocol.clampSetpoint(protocol.toDeviceTemp(value, map), map);
    this.log.info('%s: setting the target temperature to %d°%s', this.device.alias, target, map.unit);

    await this.write({ [map.targetTempKey]: target }, { [map.targetTempKey]: target }, false);
    this.syncCharacteristics();
  }

  /**
   * Send datapoints to the spa and record them locally.
   * @param {object} patch datapoints to write
   * @param {object} optimistic what the spa's state becomes as a result
   * @param {boolean} needsPower whether to switch the spa on in the same write
   */
  async write(patch, optimistic, needsPower) {
    const map = this.map;
    let payload = patch;

    if (needsPower && this.platform.autoPowerOn && map.powerKey) {
      const power = protocol.readPower(this.attrs, map);
      if (power === false) {
        this.log.debug('%s: the spa is off, powering it on as part of this request', this.device.alias);
        payload = { [map.powerKey]: 1, ...patch };
      }
    }

    try {
      await this.platform.bestway.control(this.device.deviceId, payload);
    } catch (err) {
      let failure = err;
      if (payload !== patch && !(err instanceof BestwayOfflineError)) {
        // Some firmware only accepts a single datapoint per request.
        this.log.debug('%s: combined write failed (%s), retrying without the power datapoint',
          this.device.alias, err.message);
        try {
          await this.platform.bestway.control(this.device.deviceId, patch);
          failure = null;
        } catch (retryErr) {
          failure = retryErr;
        }
      }
      if (failure) {
        this.log.error('%s: control request failed: %s', this.device.alias, failure.message);
        throw new this.platform.api.hap.HapStatusError(
          this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
        );
      }
    }

    this.state.applyLocal(optimistic, this.platform.bestway.writeSettleMs || 0);
  }

  /**
   * Push "off" to HomeKit when the spa becomes unreachable.
   *
   * Reads fail with "No Response" while the spa is unreachable, and the Home
   * app then falls back to showing everything as off. But it first draws the
   * tile from the last values it was sent, which would otherwise be the spa's
   * last live state (heater on, say), so that state flashes briefly every
   * time the app opens. Sending "off" up front makes the two agree.
   * Temperatures are left alone. The next successful poll restores everything.
   */
  showUnavailable() {
    const { Characteristic } = this.platform;
    this.thermostat.updateCharacteristic(
      Characteristic.TargetHeatingCoolingState,
      Characteristic.TargetHeatingCoolingState.OFF,
    );
    this.thermostat.updateCharacteristic(
      Characteristic.CurrentHeatingCoolingState,
      Characteristic.CurrentHeatingCoolingState.OFF,
    );
    this.filterSwitch.updateCharacteristic(Characteristic.On, false);
  }

  /** Push the current state to HomeKit, after a poll or a write. */
  syncCharacteristics() {
    const { Characteristic } = this.platform;

    if (!this.state.available || !this.refreshMap()) {
      return;
    }

    const current = protocol.readCurrentTemp(this.attrs, this.map);
    if (current !== null) {
      this.thermostat.updateCharacteristic(
        Characteristic.CurrentTemperature,
        Math.round(protocol.toCelsius(current, this.map) * 10) / 10,
      );
    }

    const target = protocol.readTargetTemp(this.attrs, this.map);
    if (target !== null) {
      this.thermostat.updateCharacteristic(
        Characteristic.TargetTemperature,
        this.clampToHomeKit(protocol.toCelsius(target, this.map)),
      );
    }

    const heating = protocol.readHeat(this.attrs, this.map);
    this.thermostat.updateCharacteristic(
      Characteristic.TargetHeatingCoolingState,
      heating ? Characteristic.TargetHeatingCoolingState.HEAT : Characteristic.TargetHeatingCoolingState.OFF,
    );
    this.thermostat.updateCharacteristic(
      Characteristic.CurrentHeatingCoolingState,
      heating && !protocol.readAtTarget(this.attrs, this.map)
        ? Characteristic.CurrentHeatingCoolingState.HEAT
        : Characteristic.CurrentHeatingCoolingState.OFF,
    );
    this.thermostat.updateCharacteristic(Characteristic.TemperatureDisplayUnits, this.getDisplayUnits());

    this.filterSwitch.updateCharacteristic(
      Characteristic.On,
      protocol.readFilter(this.attrs, this.map),
    );
  }
}

module.exports = { SpaAccessory };
