'use strict';

/**
 * SHA-256 fingerprint of the fleet-wide certificate of MARO Model 1 firmware 2.2
 * (CN "MARO Model 1 REST API", SAN "maro-api", issued by "MARO Root CA").
 */
const DEFAULT_FINGERPRINT =
    '65:7B:DD:8D:FC:77:53:1A:E9:A4:9C:7D:C5:AC:60:1F:F2:02:36:31:64:85:E9:83:3E:72:46:15:87:A6:42:2E';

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
    circulating: 'circulating',
    brewing: 'brewing',
    cleaning: 'cleaning',
    hotwater: 'hot water',
    steaming: 'steaming',
    cooling: 'cooling',
    flushing: 'flushing',
    water_empty: 'water tank low/empty',
    water_full: 'water tank full',
    preheating: 'preheating (screen locked)',
    preheated: 'preheated (screen locked)',
    panic: 'panic',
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
    timeoutMs: 8000,
    retryDelayMs: 250,
    slowAnswerMs: 2000, // a status answer slower than this slows polling down
    fastAnswerMs: 1000, // answers faster than this bring polling back step by step
    maxSlowFactor: 32,
    maxSlowedPollMs: 60000, // slowed-down polling never waits longer than this
    minGapMs: 500, // minimum gap between two requests to the machine
    coolDownMs: 5000, // pause after a request failed because the machine was not reachable
    maxQueueLength: 10, // maximum number of waiting requests
    profilesMinDistanceMs: 5000, // no second profile request within this time
};

module.exports = {
    DEFAULT_FINGERPRINT,
    SERVERNAME,
    API_STATUSES,
    STATUS_OFFLINE,
    STATUS_ERROR,
    STATUS_UNCONFIGURED,
    STATUS_LABELS,
    ASLEEP_STATUSES,
    LOCKED_STATUSES,
    BREWING_STATUS,
    PROFILE_ID_RE,
    LIMITS,
    FIXED,
};
