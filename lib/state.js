'use strict';

/**
 * Holds the last known status of one spa.
 *
 * The cloud does not reflect a control request in the next status poll — it can
 * take a minute or more for the pump to report back. Without compensation,
 * a switch flipped in HomeKit springs back to its old position moments later.
 * So a write is applied locally with a fresh timestamp, and any server payload
 * older than that local write is ignored until the device catches up (or the
 * optimistic window expires, in case the write never took effect).
 */

const OPTIMISTIC_WINDOW_MS = 120000;

function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

class DeviceState {
  constructor() {
    this.attrs = {};
    /** datapoint -> time until which a local write outranks polled data */
    this.pending = new Map();
    /** Unix seconds: server's updated_at, or the time of a local write. */
    this.timestamp = 0;
    this.optimisticUntil = 0;
    this.available = false;
    this.lastSuccessfulPoll = 0;
    this.lastError = null;
  }

  get hasData() {
    return this.timestamp > 0 && Object.keys(this.attrs).length > 0;
  }

  /**
   * Merge a status payload from the server.
   * @returns {boolean} true when the local view changed.
   */
  mergeRemote(updatedAt, attrs) {
    if (!updatedAt || !attrs || Object.keys(attrs).length === 0) {
      // updated_at of 0 is how the API reports a device it has no data for.
      return false;
    }

    const optimisticStillValid = Date.now() < this.optimisticUntil;
    if (updatedAt < this.timestamp && optimisticStillValid) {
      return false;
    }

    // Backends whose status carries no timestamp of its own are stamped on
    // arrival, so the comparison above cannot protect a just-written value.
    // Those datapoints are held individually instead, leaving every other
    // field in the payload free to update.
    const next = { ...attrs };
    let heldAny = false;
    for (const [key, until] of this.pending) {
      if (Date.now() >= until) {
        this.pending.delete(key);
      } else if (key in this.attrs) {
        next[key] = this.attrs[key];
        heldAny = true;
      }
    }

    this.attrs = next;
    this.timestamp = updatedAt;
    if (!heldAny) {
      this.optimisticUntil = 0;
    }
    return true;
  }

  /**
   * Apply datapoints that were just written, ahead of the server confirming.
   * @param {object} patch
   * @param {number} [holdMs] how long these datapoints outrank polled data
   */
  applyLocal(patch, holdMs = 0) {
    this.attrs = { ...this.attrs, ...patch };
    this.timestamp = Math.max(this.timestamp + 1, nowSeconds());
    this.optimisticUntil = Date.now() + OPTIMISTIC_WINDOW_MS;

    if (holdMs > 0) {
      const until = Date.now() + holdMs;
      for (const key of Object.keys(patch)) {
        this.pending.set(key, until);
      }
    }
  }
}

module.exports = { DeviceState, OPTIMISTIC_WINDOW_MS, nowSeconds };
