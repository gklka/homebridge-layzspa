'use strict';

module.exports = {
  /** Must match the "name" in package.json — Homebridge identifies plugins by it. */
  PLUGIN_NAME: '@gklka/homebridge-layzspa',

  PLATFORM_NAME: 'LayZSpa',

  /**
   * Seed for generated accessory UUIDs and for the token cache filename.
   *
   * Deliberately a fixed string rather than PLUGIN_NAME: HomeKit identifies an
   * accessory by its UUID, so deriving it from the package name would make a
   * rename look like a brand new accessory, losing its room, its name and any
   * automations pointing at it. Never change this.
   */
  ACCESSORY_SEED: 'homebridge-layzspa',
};
