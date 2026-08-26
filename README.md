# homebridge-layzspa

Homebridge plugin for Wi-Fi enabled **Bestway Lay-Z-Spa / SaluSpa** hot tubs.

Each spa on your Bestway account shows up in HomeKit as:

| HomeKit | What it does |
| --- | --- |
| **Thermostat** – current temperature | The water temperature the pump reports |
| **Thermostat** – mode (Off / Heat) | Turns the heater on and off |
| **Thermostat** – target temperature | Sets the desired water temperature |
| **Switch** – "*name* Filter" | Turns the filter pump on and off |

The thermostat shows *Heating* while the heater is actually working, and *Off*
once the water has reached the target and the pump is idling.

## How it works

The pump has no local API — it talks to a cloud service, the same one the
Bestway app uses. This plugin signs in with your app credentials, polls the
device status and writes datapoints back. So an internet connection is
required, and changes take a moment to be confirmed.

### Two backends

Bestway has moved clouds more than once, and an account exists on exactly one
of them — which is why the wrong choice fails as *"user does not exist"* even
with a perfectly good password.

| `backend` | Cloud | Apps |
| --- | --- | --- |
| `gizwits` (default) | `*.gizwits.com` | Lay-Z-Spa, Bestway Smart Hub |
| `smartspa` | `smart-spa-{eu,us,cn}-app.bestwaycorp.com` | Bestway Connect, from July 2026 |

`layzspa-probe --discover` tries every backend and region and tells you which
pair to configure.

### Datapoints

Bestway has used several namings across generations (`temp_now` / `Tnow`,
`heat_power` / `heat`, and so on). Instead of hard-coding one model, the plugin
reads whatever your pump reports and maps it. That covers:

- **Airjet** — `temp_now` / `temp_set`, `heat_power` 0–1, `filter_power` 0–1
- **Airjet_V01, Hydrojet, Hydrojet Pro** — `Tnow` / `Tset`, `heat` 0/3/4, `filter` 0/2
- **UltraFit / Airjet / Hydrojet on the SmartSpa gateway** — `water_temperature`,
  `temperature_setting`, `heater_state`, `filter_state`, normalised to the above

On the SmartSpa backend the heater reports more than on/off: 0 is off, 1–3 mean
heating with one or two elements running, 4–6 mean holding temperature, and 7–8
are winter mode. A write is different again — any non-zero value means "on".
The pump also raises `warning: 1` the moment the water reaches the set
temperature, which is what the thermostat uses to stop showing *Heating*.

Spas set to Fahrenheit are handled too — HomeKit always works in Celsius, and
setpoints are converted and rounded to whole degrees in the spa's own unit.

**Not supported:** spas that are only reachable through the AWS IoT backend used
by some 2025-era pumps (QR-code "share" pairing, no account login).

## Install

Search for **Lay-Z-Spa** in the Homebridge UI's plugin browser, or install it
from the command line:

```bash
sudo npm install -g --prefix /usr @gklka/homebridge-layzspa
sudo systemctl restart homebridge
```

Adjust `--prefix` to wherever your Homebridge loads global modules from
(`/usr` suits a `hb-service` install on Debian/Ubuntu; plain `npm install -g`
is right for most others).

Then in the Homebridge UI: **Plugins → Lay-Z-Spa → Settings**, and enter the
email address and password you use in the Bestway app. The plugin ships a
config schema, so you get proper form fields rather than raw JSON.

Or in `config.json`:

```json
{
  "platforms": [
    {
      "platform": "LayZSpa",
      "name": "Lay-Z-Spa",
      "username": "you@example.com",
      "password": "your-bestway-password",
      "region": "eu",
      "pollInterval": 60
    }
  ]
}
```

### Options

| Option | Default | Meaning |
| --- | --- | --- |
| `username`, `password` | – | Your Bestway app account. Required. |
| `backend` | `gizwits` | `gizwits` or `smartspa` — which Bestway cloud your account is on. See above. |
| `region` | `eu` | `eu`, `us` or `cn` — which regional server holds your account. See below. |
| `pollInterval` | `60` | Seconds between status polls (minimum 15). The pump only reports every so often, so below 30 gains little. |
| `autoPowerOn` | `true` | If the heater or filter is switched on while the spa is powered off, power it on in the same request. |
| `includeUnknownDevices` | `false` | Try to expose devices whose product name isn't a known spa. For troubleshooting a new model. Ignored on `smartspa`, where every listed device is a spa. |
| `appId` | – | Override the Gizwits application id, read from a capture of the app's traffic. Only needed if sign-in fails everywhere. |

## Checking it before (or instead of) Homebridge

A CLI is included that talks to the same API and prints exactly what your spa
reports:

```bash
layzspa-probe --username you@example.com --password 'secret'
layzspa-probe ... --discover           # try every backend and region, report what works
layzspa-probe ... --backend smartspa   # Bestway Connect accounts
layzspa-probe ... --watch              # keep polling every 30s
layzspa-probe ... --set heat=on        # heat=on|off, filter=on|off, temp=38
layzspa-probe ... --json               # raw API payloads
```

If it prints temperatures, the plugin will work. If it prints
`NOT RECOGNISED`, send the `raw` line — that's everything needed to add support.

### Getting the backend and region right

An account lives on one backend *and* one region, and the app's country picker
does not reliably tell you which — Bestway has been observed registering an
account against a different region than the one selected. Signing in to the
wrong pair fails as *"user does not exist"*, or succeeds and lists no devices,
so `--discover` treats "signed in **and** found a device" as the only proof.

| `region` | `gizwits` | `smartspa` |
| --- | --- | --- |
| `eu` | `euapi.gizwits.com` | `smart-spa-eu-app.bestwaycorp.com` |
| `us` | `usapi.gizwits.com` | `smart-spa-us-app.bestwaycorp.com` |
| `cn` | `api.gizwits.com` | `smart-spa-cn-app.bestwaycorp.com` |


## Notes and quirks

- **The login endpoint is rate limited**, hard. The plugin caches the auth token
  in the Homebridge storage directory and re-logs in at most once a minute.
- **The cloud lags behind.** A change made through HomeKit is not reflected in
  the next status poll for up to a minute. Rather than letting switches spring
  back, the plugin trusts its own write for up to two minutes, until the pump
  confirms it — or until that window expires, in which case the pump wins.
- **The heater needs circulation.** Turning on heat starts the filter pump, and
  turning off the filter stops the heater. HomeKit is updated accordingly.
- **Temperature range** is 20–40 °C (68–104 °F), the range the spa accepts.
- When the spa is unreachable the accessory shows *No Response* rather than a
  stale reading.

## Development

```bash
npm test    # protocol, state and accessory logic, no hardware needed
```

Layout:

| File | Role |
| --- | --- |
| `lib/api.js` | The Gizwits cloud client: login, bindings, status, control. |
| `lib/smartspa-api.js` | The SmartSpa gateway client, normalising its shadow to the same datapoints. |
| `lib/protocol.js` | Maps a status payload to temperature / heater / filter, in either datapoint dialect. |
| `lib/state.js` | Per-device status cache, including the write-ahead behaviour above. |
| `lib/platform.js` | Discovery, polling, accessory lifecycle. |
| `lib/spa-accessory.js` | The HomeKit thermostat and filter switch. |
| `bin/layzspa-probe.js` | Standalone diagnostic CLI. |

Protocol details were derived from the [ha-bestway](https://github.com/cdpuk/ha-bestway)
Home Assistant integration, which documents the datapoints for each generation;
the SmartSpa gateway from its
[issue #135](https://github.com/cdpuk/ha-bestway/issues/135) and
[PR #142](https://github.com/cdpuk/ha-bestway/pull/142); and the per-datapoint
semantics from the definition Gizwits publishes at
`euapi.gizwits.com/app/datapoint?product_key=<key>`.

## License

MIT
