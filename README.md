![Logo](admin/maro.png)
# ioBroker.maro

[![NPM version](https://img.shields.io/npm/v/iobroker.maro.svg)](https://www.npmjs.com/package/iobroker.maro)
[![Downloads](https://img.shields.io/npm/dm/iobroker.maro.svg)](https://www.npmjs.com/package/iobroker.maro)
![Number of Installations](https://iobroker.live/badges/maro-installed.svg)
![Current version in stable repository](https://iobroker.live/badges/maro-stable.svg)

**Tests:** ![Test and Release](https://github.com/brewtalist/ioBroker.maro/workflows/Test%20and%20Release/badge.svg)

## MARO Model 1 adapter for ioBroker

**Documentation:** [English documentation](https://github.com/brewtalist/ioBroker.maro/blob/main/doc/en/README.md) | [Deutsche Dokumentation](https://github.com/brewtalist/ioBroker.maro/blob/main/doc/de/README.md)

> This is my very first ioBroker adapter. Feedback and bug reports are very welcome.

Connects a [**MARO Model 1**](https://maro.coffee/en/products/maro-model-1) espresso machine via its **local REST API** (firmware 2.2.0 or newer) to ioBroker.

**Communication is local only.** The adapter talks to the machine directly in your network; no MARO cloud
account and no internet connection are used (for now).

> **Disclaimer:** This is an unofficial community project. It is not affiliated with, endorsed by or
> supported by MARO Coffee Engineering GmbH. "MARO" and "Model 1" are names of their respective owner and are
> used only to describe which device this adapter works with.
>
> Use at your own risk. The adapter was developed carefully to the best of the author's knowledge, tested, and uses only
> the documented local API of the machine. It is, however, provided without any warranty (see [License](#license)). To
> the extent permitted by law, the author accepts no liability for damage to the machine, other devices or data, or for
> any other consequences of its use.

### What the adapter can do

- Read the status of the machine: from firmware 2.2.1 on, the machine reports every change itself (live updates);
  with firmware 2.2.0 the adapter polls it, faster during a brew
- Wake the machine up (preheat) and put it to sleep
- Select the brew profile for the next brew
- Switch the cup tray heating on and off and set its temperature, show the preheating progress (firmware 2.2.2 or
  newer)
- Detect brews: running indicator, start, duration and a counter
- Wake-up schedule: preheats the machine from standby at set times, optionally switches the cup tray heating on, keeps
  it warm for 10–60 min and puts it back to sleep afterwards
- Detect "switched off", "error" and "not configured"
- Switch the machine on via its power switch, using a device of your choice (see ["Switching on via the power switch"](https://github.com/brewtalist/ioBroker.maro/blob/main/doc/en/README.md#switching-on-via-the-power-switch))
- Check the TLS certificate of the machine against the MARO Root CA **before** the API token (your access key) is
  sent

What the local API does **not** offer: switching the machine on (the adapter can only do this with an extra device
at the power switch), starting a brew, changing recipes or
brew temperatures, or reading shot data.

Requirements, configuration, the wake-up schedule, cup tray heating, switching on via the power switch, the states
and known issues are described in the [English documentation](https://github.com/brewtalist/ioBroker.maro/blob/main/doc/en/README.md) and the
[Deutsche Dokumentation](https://github.com/brewtalist/ioBroker.maro/blob/main/doc/de/README.md).

## Changelog
<!--
    Placeholder for the next version (at the beginning of the line):
    ### **WORK IN PROGRESS**
-->
### 0.6.1 (2026-12-28)
* (brewtalist) firmware update: while the machine downloads or installs an update, no command is sent; wake-up times wait at most 10 min, keeping warm pauses, cup tray requests are sent afterwards, manual commands are rejected with a warning
* (brewtalist) new states status.waterEmpty (water tank empty) and status.fault (fault, restart needed), with a line in the log
* (brewtalist) log level debug: changes of the cup tray heating, the active profile, the update phase and the preheating progress (in steps); log level silly: raw data of the machine
* (brewtalist) documentation: status and screen of the machine, its energy options (screen lock, energy-saving mode), preheating progress and water tank as measured with firmware 2.2.2

### 0.6.0 (2026-12-27)
* (brewtalist) firmware 2.2.2: cup tray heating (new channel cupTray: switch on/off, temperature, request waiting for the machine), preheating progress (status.preheatProgress), active profile with every status
* (brewtalist) wake-up schedule: new column "Cup tray" switches the cup tray heating on for an entry and restores the previous setting afterwards
* (brewtalist) new tab "Cup tray heating": temperature for switching it on, optionally wake the MARO at once; greyed out before firmware 2.2.2 (info.cupTraySupported)
* (brewtalist) power switch: clearer option texts, also used before waking the machine for the cup tray heating
* (brewtalist) documentation split: short overview with changelog in the README, the full documentation in English (doc/en) and German (doc/de)
* (brewtalist) documentation: notes on the network outages of the machine, the dialog of its power switch and ioBroker.discovery

### 0.5.0 (2026-12-19)
* (brewtalist) switching on via the power switch: a data point of your choice (e.g. a device that presses the power switch) is used before a wake-up, only if the machine was certainly switched off at its power switch while at rest
* (brewtalist) the adapter recognises when the machine is switched off at its power switch (new states info.switchedOff and info.powerSwitch) and then notices faster when it is switched on again
* (brewtalist) the debug log no longer reports "event stream opened" for a rejected event stream
* (brewtalist) README: link to the German documentation
* (brewtalist) Admin 8.3.15 or newer is required

### 0.4.0 (2026-12-18)
* (brewtalist) firmware 2.2.1: API v1 is used, with automatic fallback to the API of firmware 2.2.0
* (brewtalist) firmware 2.2.1: live updates (server-sent events) instead of polling, timings as in the official MARO python library
* (brewtalist) the certificate is verified via the MARO Root CA; a custom fingerprint is optional, the pinned standard fingerprint is removed from the settings
* (brewtalist) new states info.api, info.machineId, info.appVersion, info.osVersion and status.update
* (brewtalist) the settings show the API in use and grey out the polling intervals while live updates are in use
* (brewtalist) Admin 8.0.9 or newer is required
* (brewtalist) status texts as in the OpenAPI description of the machine
* (brewtalist) README: use at own risk, commands only while the machine is idle, firmware 2.2.1 tested

### 0.3.5 (2026-12-16)
* (brewtalist) German documentation added (doc/de/README.md)
* (brewtalist) README updated: tested versions, how to set a fixed IP address, purpose of the wake-up schedule

### 0.3.4 (2026-12-15)
* (brewtalist) `brew.countReset` only resets the counter when `true` is written
* (brewtalist) status is polled with the interval of the new status right after a command
* (brewtalist) wake-ups that are noticed more than 5 min late (clock jump, paused system) are skipped
* (brewtalist) `info.connection` and `brew.running` are set to false when the adapter stops
* (brewtalist) port of the machine can be set in the settings
* (brewtalist) names of objects changed by the user are kept
* (brewtalist) durations of the wake-up schedule are translated

### 0.3.3 (2026-12-14)
* (brewtalist) names of all channels and states translated into all languages of ioBroker
* (brewtalist) tab bar of the settings dialog readable on small screens

### 0.3.2 (2026-12-14)
* (brewtalist) messages of the settings dialog (connection test, certificate) are shown in all languages of ioBroker
* (brewtalist) unexpected database errors during polling are logged instead of stopping the adapter

### 0.3.1 (2026-12-13)
* (brewtalist) releases are published automatically from GitHub with npm provenance (trusted publishing)
* (brewtalist) older changelog entries moved to CHANGELOG_OLD.md
* (brewtalist) no functional changes

### 0.3.0 (2026-12-13)
* (brewtalist) adapter renamed from maro-community to maro, new npm package iobroker.maro. Existing installations: install maro, enter the settings again, then remove maro-community. Versions up to 0.2.6 were published as iobroker.maro-community.

Older changes (published as iobroker.maro-community) are listed in [CHANGELOG_OLD.md](CHANGELOG_OLD.md).

## License
MIT License

Copyright (c) 2026-2027 brewtalist <brewtalist@hiddessen.de>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
