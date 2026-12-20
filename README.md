# homebridge-lg-thinqconnect-ac

[![verified-by-homebridge](https://img.shields.io/badge/homebridge-verified-blueviolet?color=%23491F59&style=for-the-badge&logoColor=%23FFFFFF&logo=homebridge)](https://github.com/homebridge/homebridge/wiki/Verified-Plugins)

Homebridge plugin for LG ThinQ air conditioners using the official [LG ThinQ Connect API](https://connect-pat.lgthinq.com).

## Requirements

- Homebridge v1.8.0 or v2.0.0+
- An LG ThinQ account with at least one air conditioner
- A Personal Access Token from the LG ThinQ Connect Developer Portal

## Getting a Personal Access Token

1. Go to [connect-pat.lgthinq.com](https://connect-pat.lgthinq.com)
2. Sign in with your LG ThinQ account
3. Create a new Personal Access Token
4. Copy the token — you will need it during plugin configuration

## Installation

Install via the **Homebridge UI**:

1. Open the Homebridge UI
2. Go to **Plugins**
3. Search for `homebridge-lg-thinqconnect-ac`
4. Click **Install**

## Configuration

After installation, configure the plugin via the Homebridge UI plugin settings:

| Field | Description | Example |
|-------|-------------|---------|
| Personal Access Token | Token from connect-pat.lgthinq.com | `eyJ...` |
| Country Code | Your two-letter country code | `DE`, `US`, `KR` |
| Enable Matter Support | Opt-in Matter support for Homebridge v2.x (default: `false`) | `false` |

Restart Homebridge after saving the configuration. Your air conditioners will appear automatically in HomeKit.

## Supported Features

- Power on/off
- Mode selection (Cool, Heat, Auto)
- Target temperature, with per-mode ranges read from the device (typically Heat 16-30 °C, Cool/Auto 18-30 °C, 0.5° steps)
- Current temperature (read-only)
- Fan speed, snapped to the device's own named speeds (a Low/Medium/High/Auto unit maps to 25/50/75/100 %)
- Swing

Which of these appear depends on the device: the plugin reads each unit's profile
on startup and only exposes what that unit actually supports.

## Matter Support (Homebridge v2.x)

Matter support is **opt-in** (off by default), so units do not show up twice after an update. When enabled, each air conditioner is also exposed as a Matter **Room Air Conditioner** (`OnOff`, `Thermostat`, and optional `FanControl` clusters), in addition to its HomeKit accessory.

### Setup

Matter has to be enabled in **two** places:

1. **In the plugin settings:** turn on **Enable Matter Support** (`"enableMatter": true`).
2. **On the bridge the plugin runs on:** if the plugin runs on a child bridge, open the plugin's bridge settings in the Homebridge UI and enable Matter there. Enabling Matter in the main Homebridge settings does **not** apply to child bridges. If the plugin runs on the main bridge, enable it in the main Homebridge settings instead.

Restart Homebridge, then pair the bridge in your Matter controller using **that bridge's own Matter code**. This is a separate pairing from HomeKit, and each Matter-enabled bridge has its own code.

In `config.json`, the two settings for a plugin on a child bridge look like this (keep your existing `_bridge` values):

```json
{
  "platform": "LgThinQAc",
  "enableMatter": true,
  "_bridge": {
    "username": "0E:00:00:00:00:00",
    "matter": { "enabled": true }
  }
}
```

### Good to know

- Capabilities (Cooling / Heating / Auto, temperature bounds, and fan speeds) are derived from the same LG ThinQ device profile.
- Supports `Cool`, `Heat`, `Auto`, `Dry` (`AIR_DRY`), and `FanOnly` (`FAN`) modes when reported writable by the unit *(note: which modes appear in the UI depends on your Matter controller, e.g. Apple Home currently displays Off / Cool / Heat / Auto)*.
- **Auto mode setpoint:** LG units have a single target temperature while Matter's Auto mode uses separate heating and cooling setpoints. With a deadband of 0, a range set in a Matter controller (for example 20–24 °C) becomes one LG target temperature, and after the next sync both setpoints show that single value.
- **Auto mode in Apple Home:** selecting `Auto` for a Matter room air conditioner in Apple Home currently sends `Cool` instead, so the unit starts cooling. This is an [Apple Home bug confirmed by Apple](https://developer.apple.com/forums/thread/851099), not a plugin setting. Use the HomeKit accessory or the LG ThinQ app to select Auto.
- Shares the same per-device serialized control queue with HomeKit (HAP), so both can run side-by-side safely. Homebridge v1.8.x and HAP-only installations are unaffected.

## How It Works

The plugin polls the LG ThinQ Connect API every 60 seconds to sync device state to HomeKit. Commands sent from HomeKit are forwarded to LG immediately, one at a time per device — LG's API rejects overlapping control requests, which a HomeKit Scene would otherwise trigger by setting several characteristics at once.

## Supported Regions

| Region | Countries |
|--------|-----------|
| Europe, Middle East & Africa | DE, AT, CH, FR, GB, IT, ES, NL, PL, and all countries not listed below |
| Americas | AG, AR, AW, BB, BO, BR, BS, BZ, CA, CL, CO, CR, CU, DM, DO, EC, GD, GT, GY, HN, HT, JM, KN, LC, MX, NI, PA, PE, PR, PY, SR, SV, TT, US, UY, VC, VE |
| Asia/Pacific | AU, BD, CN, HK, ID, IN, JP, KH, KR, LA, LK, MM, MY, NP, NZ, PH, SG, TH, TW, VN |

## Troubleshooting

**No devices found:** Check that your Personal Access Token is valid and that your LG ThinQ account has air conditioners registered.

**Commands not working:** Ensure your country code matches the region where your LG account is registered.
