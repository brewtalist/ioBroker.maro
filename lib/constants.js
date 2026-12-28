'use strict';

/**
 * MARO Root CA. Every machine's API certificate is issued by it; MARO recommends to trust only this CA,
 * because the API certificate may change without notice. Published by MARO at
 * https://cloud.maro.coffee/maro-root-ca.crt and in the OpenAPI description of firmware 2.2.1
 * (SHA-256 fingerprint 51:0F:C8:...:58:C6). Name constraints: it may only issue certificates for "maro-api".
 */
const MARO_ROOT_CA = `-----BEGIN CERTIFICATE-----
MIICDTCCAZKgAwIBAgIUSkubkV+uXfPPi83G6ZoebHIF6zEwCgYIKoZIzj0EAwMw
FzEVMBMGA1UEAwwMTUFSTyBSb290IENBMCAXDTI2MTIwNDE4NTQyOVoYDzIxMjYx
MjA1MTg1NDI5WjAXMRUwEwYDVQQDDAxNQVJPIFJvb3QgQ0EwdjAQBgcqhkjOPQIB
BgUrgQQAIgNiAARyIoCBlw3S8e+EHg0oy2WAu8OUdx5ZwqcPLz1JhDZdWD/It+l1
6x8vEu0K6lshBde9w1ymtvQ1Y2Do9kA2X51e97b/D7HtPpa4zbUffcOJQsY/GgB7
BNgod7ystx3FNnujgZwwgZkwHwYDVR0jBBgwFoAU4jvVXYGWUjgoJnpbTUfXQ8DX
ogswEgYDVR0TAQH/BAgwBgEB/wIBADAOBgNVHQ8BAf8EBAMCAQYwMwYDVR0eAQH/
BCkwJ6AlMAqCCG1hcm8tYXBpMAuCCWxvY2FsaG9zdDAKhwh/AAAB/////zAdBgNV
HQ4EFgQU4jvVXYGWUjgoJnpbTUfXQ8DXogswCgYIKoZIzj0EAwMDaQAwZgIxAJ6F
m3+GnHw6u/ICMRdJzY884Lzdb5mgaB8L/qHrG+nmmHSqckW6X3KXiWO+sNJYjAIx
AP+5BUnVZp0L5nxkuQVZjztRYIW2t2WBObY9VWVK/byUbtueD5afvvZFfVH4CZ3s
og==
-----END CERTIFICATE-----
`;

/** SHA-256 fingerprint of MARO_ROOT_CA (checked by a unit test) */
const MARO_ROOT_CA_FINGERPRINT =
    '51:0F:C8:5E:B6:AB:CD:26:D7:13:EA:D3:83:91:06:65:BA:75:8B:8C:43:C5:C1:28:BC:6F:A8:D5:2E:2A:58:C6';

/**
 * SHA-256 fingerprint of the API certificate of firmware 2.2.0 and 2.2.1 (CN "MARO Model 1 REST API",
 * issued by the MARO Root CA). Before 0.4.0 it was the pinned default; a configuration that still holds it
 * is treated as "no custom fingerprint", because the certificate is verified by the root CA anyway.
 */
const DEFAULT_FINGERPRINT =
    '65:7B:DD:8D:FC:77:53:1A:E9:A4:9C:7D:C5:AC:60:1F:F2:02:36:31:64:85:E9:83:3E:72:46:15:87:A6:42:2E';

/**
 * Base paths of the API: firmware 2.2.1 and newer serve /api/v1 (the old paths answer 308),
 * firmware 2.2.0 serves the paths without version.
 */
const API_BASE = { v1: '/api/v1', legacy: '/api' };

/**
 * How the adapter talks to the machine (state info.api):
 *  - events:     API v1 with live updates (server-sent events), no polling
 *  - v1-polling: API v1, live updates not available at the moment, polling
 *  - legacy:     API without version (firmware 2.2.0), polling
 */
const API_MODES = ['events', 'v1-polling', 'legacy'];

/** Labels for common.states of info.api */
const API_MODE_LABELS = {
    events: 'API v1 with live updates (firmware 2.2.1 or newer)',
    'v1-polling': 'API v1, polling (live updates not available)',
    legacy: 'API without version (firmware 2.2.0), polling',
};

/** Values of "update" in the status of API v1 ('' = no update on its way) */
const UPDATE_STATES = ['downloading', 'ready', 'installing'];

/**
 * Update phases in which no command is sent to the machine: it downloads in the background or installs and
 * restarts. "ready" only waits for the confirmation at the machine and blocks nothing.
 */
const UPDATE_BLOCKING_STATES = ['downloading', 'installing'];

/** Labels for common.states of status.update */
const UPDATE_LABELS = {
    '': 'no update',
    downloading: 'update is being downloaded',
    ready: 'update ready, install it at the machine',
    installing: 'update is being installed',
};

/** Host name inside the certificate, used as TLS server name (SNI). */
const SERVERNAME = 'maro-api';

/** Status values of the local API (OpenAPI description of the machine). */
const API_STATUSES = [
    'sleeping',
    'starting',
    'idle',
    'circulating',
    'brewing',
    'cleaning',
    'hotwater',
    'steaming',
    'cooling',
    'flushing',
    'water_empty',
    'water_full',
    'preheating',
    'preheated',
    'panic',
    'shutting_down',
    'service',
];

/** Status values set by the adapter itself. */
const STATUS_OFFLINE = 'offline';
const STATUS_ERROR = 'error';
const STATUS_UNCONFIGURED = 'unconfigured';

/** Labels for common.states of status.state */
const STATUS_LABELS = {
    sleeping: 'sleeping (heating off, screen may be on)',
    starting: 'starting',
    idle: 'idle (ready)',
    circulating: 'circulating (heating the brew path)',
    brewing: 'brewing',
    cleaning: 'cleaning',
    hotwater: 'hot water',
    steaming: 'steaming',
    cooling: 'cooling (after steam)',
    flushing: 'flushing (system flush after start or refill)',
    water_empty: 'water tank empty',
    water_full: 'water tank refilled (confirm at the machine)',
    preheating: 'preheating (screen locked)',
    preheated: 'preheated (screen locked)',
    panic: 'panic (fault, restart needed)',
    shutting_down: 'shutting down',
    service: 'service',
    [STATUS_OFFLINE]: 'offline (not reachable)',
    [STATUS_ERROR]: 'error (see info.lastError)',
    [STATUS_UNCONFIGURED]: 'not configured',
};

const ASLEEP_STATUSES = ['sleeping', 'shutting_down'];
/** Per OpenAPI description: "the screen is locked" in these states (remote wake-up). */
const LOCKED_STATUSES = ['preheating', 'preheated'];
const BREWING_STATUS = 'brewing';
/** The water tank is empty (the API reports neither "almost empty" nor a removed tank) */
const WATER_EMPTY_STATUS = 'water_empty';
/** A fault stopped the machine, it needs a restart */
const FAULT_STATUS = 'panic';

const PROFILE_ID_RE = /^[0-9]+\/[0-9]+\/[0-9]+$/;

/** Limits and defaults of the configuration (seconds). */
const LIMITS = {
    pollBrewSec: { min: 1, max: 5, def: 1 },
    pollAwakeSec: { min: 2, max: 20, def: 2 },
    pollSleepSec: { min: 10, max: 300, def: 30 },
    pollFaultSec: { min: 10, max: 60, def: 30 },
    minBrewSec: { min: 3, max: 60, def: 5 },
};

/** Fixed values (not configurable). */
const FIXED = {
    profilesIntervalMs: 60000,
    toleratedFailures: 3,
    timeoutMs: 10000, // per request, as the MARO python library (REQUEST_TIMEOUT)
    retryDelayMs: 250,
    slowAnswerMs: 2000, // a status answer slower than this slows polling down
    fastAnswerMs: 1000, // answers faster than this bring polling back step by step
    maxSlowFactor: 32,
    maxSlowedPollMs: 60000, // slowed-down polling never waits longer than this
    minGapMs: 500, // minimum gap between two requests to the machine
    coolDownMs: 5000, // pause after a request failed because the machine was not reachable
    maxQueueLength: 10, // maximum number of waiting requests
    profilesMinDistanceMs: 5000, // no second profile request within this time
    // live updates, the same values as the MARO python library (maro-api, client.py):
    keepAliveMs: 60000, // the machine resends the status every 60 s
    streamReadTimeoutMs: 150000, // 2.5 x keep-alive without data: the stream is regarded as dead
    reconnectMinMs: 1000, // first reconnect after 1 s ...
    reconnectMaxMs: 60000, // ... doubled after every failure, at most 60 s, each with a random factor 0.5 to 1
    // own values:
    streamRetryMs: 300000, // live updates not available although the machine answers: retry every 5 min
};

module.exports = {
    MARO_ROOT_CA,
    MARO_ROOT_CA_FINGERPRINT,
    DEFAULT_FINGERPRINT,
    API_BASE,
    API_MODES,
    API_MODE_LABELS,
    UPDATE_STATES,
    UPDATE_BLOCKING_STATES,
    UPDATE_LABELS,
    SERVERNAME,
    API_STATUSES,
    STATUS_OFFLINE,
    STATUS_ERROR,
    STATUS_UNCONFIGURED,
    STATUS_LABELS,
    ASLEEP_STATUSES,
    LOCKED_STATUSES,
    BREWING_STATUS,
    WATER_EMPTY_STATUS,
    FAULT_STATUS,
    PROFILE_ID_RE,
    LIMITS,
    FIXED,
};
