'use strict';

/**
 * Bestway spas expose the same four things under different datapoint names
 * depending on the generation of the pump:
 *
 *   Airjet                       temp_now / temp_set / heat_power / filter_power
 *                                heat_power and filter_power are 0 or 1,
 *                                heat_temp_reach signals the target was reached.
 *
 *   Airjet_V01, Hydrojet,        Tnow / Tset / heat / filter
 *   Hydrojet_Pro                 heat is 0 (off), 3 (heating) or 4 (target reached),
 *                                filter is 0 (off) or 2 (on).
 *
 * Rather than trusting the product name alone, the datapoint names are resolved
 * from the payload the device actually reports. Gizwits datapoints are
 * symmetrical, so the key a device reports is the key it accepts on a write.
 */

const CURRENT_TEMP_KEYS = ['temp_now', 'Tnow'];
const TARGET_TEMP_KEYS = ['temp_set', 'Tset'];
const HEAT_KEYS = ['heat_power', 'heat'];
const FILTER_KEYS = ['filter_power', 'filter'];
const POWER_KEYS = ['power', 'spa_power'];
const UNIT_KEYS = ['temp_set_unit', 'Tunit'];

const HEAT_VALUES = {
  heat_power: { on: 1, off: 0 },
  heat: { on: 3, off: 0 },
};

const FILTER_VALUES = {
  filter_power: { on: 1, off: 0 },
  filter: { on: 2, off: 0 },
};

// Documented operating range of the Lay-Z-Spa range.
const LIMITS = {
  C: { min: 20, max: 40 },
  F: { min: 68, max: 104 },
};

// Product names seen on the bindings endpoint that are spas (as opposed to,
// for example, the standalone "pool filter" pump, which has no heater).
const SPA_PRODUCT_NAMES = ['Airjet', 'Airjet_V01', 'Hydrojet', 'Hydrojet_Pro'];

function firstPresentKey(attrs, keys) {
  return keys.find((key) => attrs[key] !== undefined && attrs[key] !== null) || null;
}

function toNumber(value) {
  const num = typeof value === 'boolean' ? Number(value) : Number(value);
  return Number.isFinite(num) ? num : null;
}

function celsiusToFahrenheit(c) {
  return (c * 9) / 5 + 32;
}

function fahrenheitToCelsius(f) {
  return ((f - 32) * 5) / 9;
}

/**
 * Work out which unit the spa is reporting in.
 *
 * Airjet reports a localised string in temp_set_unit ("摄氏" is Celsius),
 * the newer models report Tunit as 1 for Celsius and 0 for Fahrenheit.
 * If neither is recognisable, fall back to the magnitude of the readings,
 * which separates the two ranges unambiguously in practice.
 */
function resolveUnit(attrs, unitKey) {
  const raw = unitKey ? attrs[unitKey] : undefined;

  if (unitKey === 'Tunit' && raw !== undefined && raw !== null && raw !== '') {
    const num = toNumber(raw);
    if (num !== null) {
      return num ? 'C' : 'F';
    }
  }

  if (typeof raw === 'string' && raw.length) {
    if (raw === '摄氏' || /^c/i.test(raw) || raw.includes('°C')) {
      return 'C';
    }
    if (raw === '华氏' || /^f/i.test(raw) || raw.includes('°F')) {
      return 'F';
    }
  }

  const readings = [...CURRENT_TEMP_KEYS, ...TARGET_TEMP_KEYS]
    .map((key) => toNumber(attrs[key]))
    .filter((value) => value !== null && value > 0);
  if (readings.length && Math.max(...readings) > 50) {
    return 'F';
  }
  return 'C';
}

/**
 * Inspect a status payload and return how to read and write it.
 * Returns null when the payload has no recognisable temperature datapoints.
 */
function describe(attrs, productName) {
  const currentTempKey = firstPresentKey(attrs, CURRENT_TEMP_KEYS);
  const targetTempKey = firstPresentKey(attrs, TARGET_TEMP_KEYS);
  if (!currentTempKey || !targetTempKey) {
    return null;
  }

  const heatKey = firstPresentKey(attrs, HEAT_KEYS);
  const filterKey = firstPresentKey(attrs, FILTER_KEYS);
  const powerKey = firstPresentKey(attrs, POWER_KEYS);
  const unitKey = firstPresentKey(attrs, UNIT_KEYS);
  const unit = resolveUnit(attrs, unitKey);

  return {
    productName: productName || 'Unknown',
    variant: heatKey === 'heat' ? 'hydrojet' : 'airjet',
    currentTempKey,
    targetTempKey,
    heatKey,
    filterKey,
    powerKey,
    unitKey,
    unit,
    heatValues: heatKey ? HEAT_VALUES[heatKey] : null,
    filterValues: filterKey ? FILTER_VALUES[filterKey] : null,
    limits: LIMITS[unit],
  };
}

function readCurrentTemp(attrs, map) {
  return toNumber(attrs[map.currentTempKey]);
}

function readTargetTemp(attrs, map) {
  return toNumber(attrs[map.targetTempKey]);
}

function readHeat(attrs, map) {
  if (!map.heatKey) {
    return false;
  }
  const value = toNumber(attrs[map.heatKey]);
  return value !== null && value > 0;
}

/**
 * True when the heater is enabled but idling because the water is already at
 * the target temperature. HomeKit shows this as "Off" rather than "Heating".
 */
function readAtTarget(attrs, map) {
  // Airjet and the UltraFit pumps report an explicit flag; where there is
  // none, the heater datapoint itself carries the distinction.
  const reached = attrs.heat_temp_reach;
  if (reached !== undefined && reached !== null) {
    return Boolean(toNumber(reached));
  }
  if (map.heatKey === 'heat') {
    return toNumber(attrs.heat) === 4;
  }
  return false;
}

function readFilter(attrs, map) {
  if (!map.filterKey) {
    return false;
  }
  const value = toNumber(attrs[map.filterKey]);
  return value !== null && value > 0;
}

function readPower(attrs, map) {
  if (!map.powerKey) {
    return null;
  }
  const value = toNumber(attrs[map.powerKey]);
  return value === null ? null : value > 0;
}

/** Clamp a setpoint to the range the spa accepts, in the spa's own unit. */
function clampSetpoint(value, map) {
  const rounded = Math.round(value);
  return Math.min(map.limits.max, Math.max(map.limits.min, rounded));
}

/** HomeKit always speaks Celsius; the spa may not. */
function toDeviceTemp(celsius, map) {
  return map.unit === 'F' ? celsiusToFahrenheit(celsius) : celsius;
}

function toCelsius(deviceTemp, map) {
  return map.unit === 'F' ? fahrenheitToCelsius(deviceTemp) : deviceTemp;
}

function isSpaProduct(productName) {
  return SPA_PRODUCT_NAMES.includes(productName);
}

module.exports = {
  describe,
  readCurrentTemp,
  readTargetTemp,
  readHeat,
  readAtTarget,
  readFilter,
  readPower,
  clampSetpoint,
  toDeviceTemp,
  toCelsius,
  celsiusToFahrenheit,
  fahrenheitToCelsius,
  isSpaProduct,
  resolveUnit,
  LIMITS,
  HEAT_VALUES,
  FILTER_VALUES,
  SPA_PRODUCT_NAMES,
};
