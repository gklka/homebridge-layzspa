'use strict';

/**
 * A small stand-in for the parts of the Homebridge/HAP API this plugin uses,
 * so the accessory logic can be tested without a running Homebridge.
 */

function ident(id, extra = {}) {
  return { id, ...extra };
}

const Characteristic = {
  Manufacturer: ident('Manufacturer'),
  Model: ident('Model'),
  SerialNumber: ident('SerialNumber'),
  FirmwareRevision: ident('FirmwareRevision'),
  Name: ident('Name'),
  ConfiguredName: ident('ConfiguredName'),
  On: ident('On'),
  CurrentTemperature: ident('CurrentTemperature'),
  TargetTemperature: ident('TargetTemperature'),
  CurrentHeatingCoolingState: ident('CurrentHeatingCoolingState', { OFF: 0, HEAT: 1, COOL: 2 }),
  TargetHeatingCoolingState: ident('TargetHeatingCoolingState', { OFF: 0, HEAT: 1, COOL: 2, AUTO: 3 }),
  TemperatureDisplayUnits: ident('TemperatureDisplayUnits', { CELSIUS: 0, FAHRENHEIT: 1 }),
};

const Service = {
  AccessoryInformation: ident('AccessoryInformation'),
  Thermostat: ident('Thermostat'),
  Switch: ident('Switch'),
};

const HAPStatus = {
  SERVICE_COMMUNICATION_FAILURE: -70402,
  READ_ONLY_CHARACTERISTIC: -70404,
};

class HapStatusError extends Error {
  constructor(status) {
    super(`HAP status ${status}`);
    this.hapStatus = status;
  }
}

// Mirrors the defaults real HAP applies, so tests see the same starting ranges.
const DEFAULT_PROPS = {
  TargetTemperature: { minValue: 10, maxValue: 38, minStep: 0.1 },
  CurrentTemperature: { minValue: 0, maxValue: 100, minStep: 0.1 },
};

class FakeCharacteristic {
  constructor(type) {
    this.type = type;
    this.value = null;
    this.props = { minValue: -270, maxValue: 100, minStep: 0.1, ...(DEFAULT_PROPS[type.id] || {}) };
    this.getter = null;
    this.setter = null;
  }

  /** Real HAP rejects a value outside the characteristic's props. */
  updateValue(value) {
    if (typeof value === 'number' && (value < this.props.minValue || value > this.props.maxValue)) {
      throw new Error(
        `${this.type.id}: illegal value ${value}, outside ${this.props.minValue}..${this.props.maxValue}`,
      );
    }
    this.value = value;
    return this;
  }

  setProps(props) {
    Object.assign(this.props, props);
    if (typeof this.value === 'number' && (this.value < this.props.minValue || this.value > this.props.maxValue)) {
      throw new Error(
        `${this.type.id}: value ${this.value} left outside the new range `
        + `${this.props.minValue}..${this.props.maxValue}`,
      );
    }
    return this;
  }

  onGet(fn) {
    this.getter = fn;
    return this;
  }

  onSet(fn) {
    this.setter = fn;
    return this;
  }

  get() {
    return this.getter ? this.getter() : this.value;
  }

  set(value) {
    return this.setter ? this.setter(value) : undefined;
  }
}

class FakeService {
  constructor(type, displayName, subtype) {
    this.type = type;
    this.displayName = displayName;
    this.subtype = subtype;
    this.characteristics = new Map();
  }

  getCharacteristic(type) {
    if (!this.characteristics.has(type.id)) {
      this.characteristics.set(type.id, new FakeCharacteristic(type));
    }
    return this.characteristics.get(type.id);
  }

  setCharacteristic(type, value) {
    this.getCharacteristic(type).value = value;
    return this;
  }

  updateCharacteristic(type, value) {
    this.getCharacteristic(type).updateValue(value);
    return this;
  }

  valueOf(type) {
    return this.getCharacteristic(type).value;
  }
}

class FakeAccessory {
  constructor(displayName, uuid) {
    this.displayName = displayName;
    this.UUID = uuid;
    this.context = {};
    this.services = [];
  }

  getService(type) {
    return this.services.find((service) => service.type === type && !service.subtype) || undefined;
  }

  getServiceById(type, subtype) {
    return this.services.find((service) => service.type === type && service.subtype === subtype) || undefined;
  }

  addService(type, displayName, subtype) {
    const service = new FakeService(type, displayName, subtype);
    this.services.push(service);
    return service;
  }
}

const noopLog = {
  info() {},
  warn() {},
  error() {},
  debug() {},
};

/** Records every control payload the accessory sends. */
class FakeBestway {
  constructor() {
    this.writes = [];
    this.failNext = null;
  }

  async control(deviceId, attrs) {
    if (this.failNext) {
      const err = this.failNext;
      this.failNext = null;
      this.writes.push({ deviceId, attrs, failed: true });
      throw err;
    }
    this.writes.push({ deviceId, attrs });
    return { ok: true };
  }

  get lastWrite() {
    return this.writes[this.writes.length - 1];
  }
}

function makePlatform({ autoPowerOn = true, log = noopLog } = {}) {
  return {
    log,
    Service,
    Characteristic,
    autoPowerOn,
    bestway: new FakeBestway(),
    api: { hap: { HapStatusError, HAPStatus } },
  };
}

module.exports = {
  Characteristic,
  Service,
  HAPStatus,
  HapStatusError,
  FakeAccessory,
  FakeService,
  FakeBestway,
  makePlatform,
  noopLog,
};
