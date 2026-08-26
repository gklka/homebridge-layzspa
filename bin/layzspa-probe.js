#!/usr/bin/env node
'use strict';

/**
 * Setup and diagnostic helper.
 *
 *   layzspa-probe --username you@example.com --password 'secret' [options]
 *
 * Bestway runs more than one cloud, and an account exists on exactly one of
 * them: the classic Gizwits one, or the SmartSpa gateway the Bestway Connect
 * app moved to in July 2026 - each with its own regional servers. Signing in
 * to the wrong one either fails as "user does not exist" or succeeds and lists
 * no devices, so --discover tries every combination and reports what works.
 */

const readline = require('readline');
const { BestwayApi, BestwayError, BestwayUserDoesNotExistError } = require('../lib/api');
const { SmartSpaApi } = require('../lib/smartspa-api');
const protocol = require('../lib/protocol');

const BACKENDS = {
  gizwits: (options) => new BestwayApi(options),
  smartspa: (options) => new SmartSpaApi(options),
};

const REGIONS = ['eu', 'us', 'cn'];

function parseArgs(argv) {
  const args = { region: 'eu', backend: 'gizwits' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--watch') {
      args.watch = true;
    } else if (arg === '--json') {
      args.json = true;
    } else if (arg === '--discover') {
      args.discover = true;
    } else if (arg === '--help' || arg === '-h') {
      args.help = true;
    } else if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) {
        args[key] = true;
      } else {
        args[key] = value;
        i += 1;
      }
    }
  }
  return args;
}

function prompt(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

function describeDevice(device, updatedAt, attrs) {
  const map = protocol.describe(attrs, device.productName);
  const age = updatedAt ? `${Math.max(0, Math.floor(Date.now() / 1000) - updatedAt)}s ago` : 'never';

  console.log(`\n  ${device.alias}  (${device.productName})`);
  console.log(`    device id     ${device.deviceId}`);
  console.log(`    online        ${device.online ? 'yes' : 'no'}   last report: ${age}`);

  if (!map) {
    console.log('    NOT RECOGNISED - no temperature datapoints in the payload.');
    console.log(`    raw           ${JSON.stringify(attrs)}`);
    return;
  }

  const current = protocol.readCurrentTemp(attrs, map);
  const target = protocol.readTargetTemp(attrs, map);
  console.log(`    temperature   ${current}°${map.unit}  ->  target ${target}°${map.unit}`);
  console.log(`    heater        ${protocol.readHeat(attrs, map) ? 'on' : 'off'}`
    + `${protocol.readAtTarget(attrs, map) ? ' (at target, idling)' : ''}`
    + `   [${map.heatKey}=${attrs[map.heatKey]}]`);
  console.log(`    filter pump   ${protocol.readFilter(attrs, map) ? 'on' : 'off'}`
    + `   [${map.filterKey}=${attrs[map.filterKey]}]`);
  const power = protocol.readPower(attrs, map);
  console.log(`    spa power     ${power === null ? 'n/a' : (power ? 'on' : 'off')}`);
  if (attrs.error) {
    console.log(`    ERROR CODE    E${String(attrs.error).padStart(2, '0')} - check the pump`);
  }
  console.log(`    raw           ${JSON.stringify(attrs)}`);
}

async function applySet(api, device, attrs, expression) {
  const map = protocol.describe(attrs, device.productName);
  if (!map) {
    throw new BestwayError('Cannot write to a device whose datapoints were not recognised');
  }

  const [nameRaw, valueRaw] = String(expression).split('=');
  const name = (nameRaw || '').trim().toLowerCase();
  const value = (valueRaw || '').trim();
  const on = ['on', 'true', '1', 'yes'].includes(value.toLowerCase());

  let patch;
  if (name === 'heat' || name === 'heater') {
    patch = { [map.heatKey]: on ? map.heatValues.on : map.heatValues.off };
  } else if (name === 'filter') {
    patch = { [map.filterKey]: on ? map.filterValues.on : map.filterValues.off };
  } else if (name === 'power') {
    patch = { [map.powerKey]: on ? 1 : 0 };
  } else if (name === 'temp' || name === 'target') {
    patch = { [map.targetTempKey]: protocol.clampSetpoint(Number(value), map) };
  } else {
    throw new BestwayError(`Unknown setting '${name}' (expected heat, filter, power or temp)`);
  }

  console.log(`\n  writing ${JSON.stringify(patch)} to ${device.alias}`);
  await api.control(device.deviceId, patch);
  console.log('  accepted - the pump takes 5-10s to report the new state back');
}

/** Every backend/region pair to try, with the configured one first. */
function candidates(args) {
  const backend = String(args.backend || 'gizwits').toLowerCase();
  const region = String(args.region || 'eu').toLowerCase();

  if (!args.discover) {
    return [{ backend, region }];
  }

  const list = [{ backend, region }];
  for (const b of Object.keys(BACKENDS)) {
    for (const r of REGIONS) {
      if (b !== backend || r !== region) {
        list.push({ backend: b, region: r });
      }
    }
  }
  return list;
}

/**
 * Sign in and fetch the device list.
 *
 * The device list is what actually proves a pair is right: signing in to the
 * wrong region can succeed and simply return nothing.
 */
async function signIn(username, password, args) {
  const list = candidates(args);
  const configured = list[0];
  let lastError = null;
  let emptyMatch = null;

  for (const { backend, region } of list) {
    const api = BACKENDS[backend]({ username, password, region, appId: args['app-id'] });
    process.stdout.write(`  ${`${backend}/${region}`.padEnd(14)} ${api.apiRoot.padEnd(42)} ... `);

    try {
      await api.authenticate();
      const devices = await api.listDevices();

      if (devices.length === 0) {
        console.log('signed in, but no devices here');
        if (!emptyMatch) {
          emptyMatch = { api, backend, region };
        }
        if (args.discover) {
          continue;
        }
        return { api, devices, backend, region };
      }

      console.log(`signed in, ${devices.length} device(s)`);
      if (backend !== configured.backend || region !== configured.region) {
        console.log(`\n  ==> In the Homebridge plugin settings set "backend": "${backend}"`
          + ` and "region": "${region}".`);
      }
      return { api, devices, backend, region };
    } catch (err) {
      console.log(err instanceof BestwayUserDoesNotExistError ? 'no such account here' : err.message);
      lastError = err;
    }
  }

  if (emptyMatch) {
    console.log(`\n  The account exists on ${emptyMatch.backend}/${emptyMatch.region}, but has no devices`
      + ' there. If the spa is shared with you rather than registered to this account, the invitation'
      + ' has to be accepted in the app first.');
    return { api: emptyMatch.api, devices: [], backend: emptyMatch.backend, region: emptyMatch.region };
  }

  if (!args.discover) {
    console.log('\n  Re-run with --discover to try the other backends and regions.');
  }
  throw lastError || new BestwayError('Could not sign in anywhere');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.help) {
    console.log(`Usage: layzspa-probe --username <email> --password <password> [options]

  --backend <name>   gizwits (Lay-Z-Spa / Smart Hub app) or smartspa
                     (Bestway Connect, July 2026 onwards).  Default: gizwits
  --region eu|us|cn  which regional server to use.  Default: eu
  --discover         try every backend and region, and report which one works
  --app-id <id>      override the Gizwits application id (from a traffic capture)
  --watch            keep polling every 30 seconds
  --set <expr>       write a datapoint, e.g. --set heat=on, --set filter=off, --set temp=38
  --json             print the raw API payloads only
`);
    return;
  }

  const username = args.username || await prompt('Bestway account email: ');
  const password = args.password || await prompt('Bestway account password: ');

  console.log('\nSigning in...');
  const { api, devices } = await signIn(username, password, args);

  if (devices.length === 0) {
    return;
  }

  const report = async () => {
    for (const device of devices) {
      const { updatedAt, attrs } = await api.getLatestData(device.deviceId);
      if (args.json) {
        console.log(JSON.stringify({ device, updatedAt, attrs }, null, 2));
      } else {
        describeDevice(device, updatedAt, attrs);
      }
      if (args.set) {
        await applySet(api, device, attrs, args.set);
      }
    }
  };

  await report();

  if (args.watch) {
    console.log('\nWatching - press Ctrl+C to stop.');
    setInterval(() => {
      report().catch((err) => console.error(`  error: ${err.message}`));
    }, 30000);
  }
}

main().catch((err) => {
  console.error(`\nFailed: ${err.message}`);
  process.exitCode = 1;
});
