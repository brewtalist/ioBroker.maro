![Logo](admin/maro.png)
# ioBroker.maro

[![NPM version](https://img.shields.io/npm/v/iobroker.maro.svg)](https://www.npmjs.com/package/iobroker.maro)
[![Downloads](https://img.shields.io/npm/dm/iobroker.maro.svg)](https://www.npmjs.com/package/iobroker.maro)
![Number of Installations](https://iobroker.live/badges/maro-installed.svg)
![Current version in stable repository](https://iobroker.live/badges/maro-stable.svg)

**Tests:** ![Test and Release](https://github.com/brewtalist/ioBroker.maro/workflows/Test%20and%20Release/badge.svg)

## MARO Model 1 adapter for ioBroker

> This is my very first ioBroker adapter. Feedback and bug reports are very welcome.

Connects a [**MARO Model 1**](https://maro.coffee/en/products/maro-model-1) espresso machine via its **local REST API** (firmware 2.2.0 or newer) to ioBroker.

**Communication is local only.** The adapter talks to the machine directly in your network; no MARO cloud
account and no internet connection are used (for now).

> **Disclaimer:** This is an unofficial community project. It is not affiliated with, endorsed by or
> supported by MARO Coffee Engineering GmbH. "MARO" and "Model 1" are names of their respective owner and are
> used only to describe which device this adapter works with.

### What the adapter can do

- Read the status of the machine (polling is faster during a brew)
- Wake the machine up (preheat) and put it to sleep
- Select the brew profile for the next brew
- Detect brews: running indicator, start, duration and a counter
- Wake-up schedule: preheats the machine from standby at set times, optionally keeps it warm for 10–60 min and puts it back to sleep afterwards
- Detect "switched off", "error" and "not configured"
- Check the TLS certificate of the machine against a pinned SHA-256 fingerprint **before** the API token (your access
  key) is sent

What the local API does **not** offer: switching the machine on, starting a brew, changing recipes or
temperatures, or reading shot data.

### Requirements

- MARO Model 1 with firmware 2.2.0 or newer
- The API token of the machine. The machine shows its host name or IPv4 address and your personal API token under
  "System Settings/System Info/API Token".
- The machine must be **switched on at the device**. The adapter can wake it up from sleep, but cannot switch it on.
- One adapter instance per machine.
- A fixed IP address for the machine in your router is recommended.
  To do so, read the host name of the MARO under "Settings/WIFI/Details/Hostname"; it starts with "MM1-EG…". Look it
  up in your router, e.g. in a FRITZ!Box under "Netzwerk/Netzwerkverbindungen", and edit the entry (pencil). In
  "Details zum Gerät" under "Heimnetz/IPv4-Adresse" activate the option "IPv4-Adresse dauerhaft zuweisen" (menu names
  of the German FRITZ!OS 8.51; they may differ in other versions and languages).

### Tested with

| Component | Version |
|---|---|
| MARO Model 1 firmware | 2.2.0 |
| js-controller | 7.2.5 |
| Admin | 8.3.15 |
| Node.js | 24.24.0 |

### Configuration

| Tab | Setting | Default |
|---|---|---|
| Connection | Address (IP or host name), required | – |
| Connection | Port (HTTPS) | 443 |
| Connection | API token, required (stored encrypted) | – |
| Connection | Button "Test connection" (reads status and profiles) | |
| Certificate | Certificate fingerprint (SHA-256) | known value of firmware 2.2.0 |
| Certificate | Buttons "Show certificate of the machine", "Adopt fingerprint" (after explicit confirmation), "Reset to MARO standard" | |
| Polling and brews | Polling interval during a brew | 1 s (1–5) |
| Polling and brews | Polling interval while awake | 2 s (2–20) |
| Polling and brews | Polling interval while asleep (heating off) | 30 s (10–300) |
| Polling and brews | Retry interval on faults (switched off or error) | 30 s (10–60) |
| Polling and brews | Minimum duration of a counted brew | 5 s (3–60) |

The longer the polling interval while awake, the later a brew is detected and the shorter its measured duration.

Notes on the behaviour of the machine (firmware 2.2.0):

- It reports `sleeping` as soon as its heating is off, e.g. by its power management, even if the screen is still on.
- About 30 s after the last use it changes from `idle` to `preheated` by itself (heating, screen locked), and some
  minutes later its power management switches the heating off (`sleeping`).

If the WLAN connection of the machine is weak, single requests may time out. The adapter tolerates up to two failed
requests in a row and slows its polling down while the machine answers slowly. Request times are written to the debug
log.

### Wake-up schedule

**Intended use:** activate the energy-saving mode on your MARO and leave the machine switched on permanently. It then
switches the heating of the brew group off by itself after a while when it is not used (you find the settings for this
on your MARO). The wake-up schedule of this adapter makes sure it is preheated at the times you want. Optionally the
adapter keeps it warm for a while afterwards (that is, it wakes it again when the energy-saving mode set on the MARO
takes effect) and puts it back to sleep at the end.

In the tab "Wake-up schedule" you can switch the schedule on and add entries with "+":

| Column | Meaning |
|---|---|
| active | entry on/off |
| Days | daily, Mon–Fri, Sat+Sun or a single weekday |
| Start time | time of the wake-up |
| keep warm | if the machine falls asleep during this time, it is woken again shortly afterwards |
| Duration | 10–60 min (only with "keep warm") |
| sleep afterwards | deliberately put the machine to sleep at the end (only with "keep warm") |

Rules:

- The machine is only woken if it is reachable and asleep (heating off). If it is switched off at the start time,
  this wake-up is skipped. Other entries and the following days are not affected.
- A failed wake-up (e.g. machine busy) is repeated after 1 min, at most 3 times.
- "keep warm" wakes the machine at most every 30 s. If you put the machine to sleep via `status.awake` during the
  window, keeping warm is paused until the end of the window. The adapter cannot tell whether the machine was put to
  sleep at the device or by its power management.
- "sleep afterwards" waits until a running activity (brewing, steam ...) has finished, at most 15 min.
- The time of the ioBroker host applies. The day refers to the start time, so an entry may run past midnight.
- A start that is noticed more than 5 min late (e.g. after a jump of the system clock or a paused system) is skipped.
  A "keep warm" window that is still running at that moment is joined.
- **Every wake-up via the API locks the screen of the machine** (by design of MARO's API). It has to be unlocked at the
  device. With "keep warm" this can happen several times.

The state `schedule.enabled` (see below) can be switched by your own script (e.g. holidays, presence) without
restarting the adapter. The switch in the settings only sets its initial value; changing the switch in the settings
overrides the state.

### States

| State | Type | Access | Description |
|---|---|---|---|
| `info.connection` | boolean | R | machine reachable and requests successful |
| `info.lastError` | string | R | last error message |
| `info.certificate` | string | R | `standard` or `custom` fingerprint in use |
| `status.state` | string | R | status of the machine, plus `offline`, `error`, `unconfigured` set by the adapter |
| `status.awake` | boolean | R/W | `true` = wake up/preheat, `false` = sleep (also `false` while the heating is off) |
| `status.screenLocked` | boolean | R | screen locked (`preheating`/`preheated`): after a remote wake-up, and by the machine itself some time after the last use; unlock at the machine |
| `profile.active` | string | R/W | active profile id, with a list of all profiles |
| `profile.activeName` | string | R | name of the active profile |
| `profile.list` | string | R | all profiles as JSON |
| `brew.running` | boolean | R | a brew is running |
| `brew.lastStart` | number | R | start of the last counted brew (timestamp) |
| `brew.lastDuration` | number | R | duration of the last counted brew in seconds |
| `brew.count` | number | R | number of counted brews (kept across restarts) |
| `brew.countReset` | boolean | W | write `true` to reset `brew.count` (other values are ignored) |
| `schedule.enabled` | boolean | R/W | wake-up schedule on/off (no restart needed) |
| `schedule.skipNext` | boolean | R/W | skip the next wake-up once; resets itself |
| `schedule.active` | boolean | R | a keep-warm window is running |
| `schedule.current` | string | R | running entry as text, e.g. `Mon–Fri 06:30, keep warm 30 min`, otherwise `(none)`; language of the system. Use `schedule.active` in scripts. |
| `schedule.next` | number | R | start of the next wake-up (timestamp), 0 if none |

### Connection indicator

| Situation | Connected to device | `status.state` |
|---|---|---|
| everything fine | yes (green) | e.g. `idle` |
| address or token missing | no (yellow) | `unconfigured` |
| machine switched off or not reachable in the network | no (yellow) | `offline` |
| token rejected, unexpected answer, certificate differs | no (yellow) | `error` |

A differing certificate additionally creates an ioBroker notification. The API token is never sent in this case.

### Security notes

- The machine only offers HTTPS (TLS 1.3) with a certificate of the non-public "MARO Root CA". The adapter
  therefore checks the certificate by its SHA-256 fingerprint and only then sends the API token.
- The same certificate is used by all machines with firmware 2.2.0. Pinning protects against other devices in your
  network pretending to be the machine; it does not protect against someone who has extracted the key of a machine.
- Recommendation: put the machine into a separate IoT/guest network and only allow ioBroker to reach port 443.

### Known issues

**Network reachability of the machine in standby (firmware 2.2.0):** in standby the machine regularly loses its
network connection. In an overnight test **without the adapter** (ping every second) the machine was not reachable
8 times for 20–27 minutes each, from 03:00 on almost exactly every 56 minutes, plus short phases with 1–3 s delay
about every 5 minutes. The adapter has no influence on this. During such a phase:

- `status.state` changes to `offline` and the connection indicator turns yellow,
- wake-up times cannot be carried out (they are skipped and logged),
- commands are not sent.

The adapter recognizes the return of the machine automatically. If you see the same behaviour, please check the
events of your router for the machine; the cause is probably on the side of the machine.

### Requests to the machine

All requests of an instance run strictly one after another, never in parallel, with at least 0.5 s between two
requests and a pause of 5 s after a request that failed because the machine was not reachable. Commands of the same
kind (wake-up/sleep, profile) replace each other while waiting: only the newest one is sent, and a command that waited
longer than 30 s is dropped with a warning. Connections are closed properly after each request.

### Credits

This adapter was written from scratch for ioBroker; no code was taken over. Knowledge about the local API comes from
the OpenAPI description that the machine itself provides. Many thanks to the authors of two Home Assistant
integrations, whose work helped a lot:

- [ressl/maro-model-1](https://github.com/ressl/maro-model-1): the certificate of firmware 2.2.0 used as the
  pinned default fingerprint, experience with retrying requests after short connection resets, and ideas for brew
  detection and morning preheating that led to the brew counter and the wake-up schedule.
- [Zaunei/hass_integration_maro_community](https://github.com/Zaunei/hass_integration_maro_community): the
  local-only approach and the idea of letting the user confirm an unknown certificate.

## Changelog
<!--
    Placeholder for the next version (at the beginning of the line):
    ### **WORK IN PROGRESS**
-->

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

Copyright (c) 2026 brewtalist <brewtalist@hiddessen.de>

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
