'use strict';

/*
 * Switching the machine on via its power switch (e.g. a device that presses the button of the machine).
 *
 * The API of the machine cannot switch it on. Pressing the power switch of a machine that is switched ON
 * opens a dialog with a 14 s countdown that switches it off without input (also in standby). So the power
 * switch is only used when it is certain that the machine was switched off at its power switch:
 *
 * Observed with firmware 2.2.1 (three switch-off cycles): the API stops first while the machine is still in
 * the network (the open connection is reset, then its web server answers HTTP 503), a few seconds later the
 * machine disappears from the network (EHOSTUNREACH). A WLAN dropout looks different: the machine disappears
 * without answering 503 before (no data, then EHOSTUNREACH). Only the 503 answer counts as proof that the API
 * stopped: a reset or a refused connection alone can also have other causes. The machine does not send the
 * status "shutting_down" when it is switched off.
 */

/** Statuses at rest: only after them the power switch may be used (allow-list, unknown statuses block) */
const REST_STATUSES = ['sleeping', 'idle', 'preheating', 'preheated'];

/** Values of the state info.powerSwitch */
const POWER_SWITCH_LABELS = {
    '': 'machine not switched off',
    ready: 'switched off at its power switch, can be switched on',
    blockedStatus: 'switched off while busy, not switched on automatically',
    blockedUpdate: 'switched off during a firmware update, switch it on at the machine',
    notSwitchedOff: 'not switched off at its power switch (power failure or network problem?)',
    triggered: 'power switch pressed, waiting for the machine',
    failed: 'machine not reachable after pressing the power switch',
};

const POWER_TIMING = {
    /** the API must stop and the machine disappear from the network within this time */
    detectWindowMs: 180000,
    /** after pressing the power switch: the machine needs about this time to start */
    bootWaitMs: 50000,
    /** after the boot wait: try every 5 s ... */
    fastRetryMs: 5000,
    /** ... for at most 3 min */
    fastWindowMs: 180000,
    /** switched off at its power switch: try every 10 s, so switching on by hand is noticed fast */
    offRetryMs: 10000,
};

/** Errors that show the machine is not in the network */
const NETWORK_LOSS_CODES = ['EHOSTUNREACH', 'ENETUNREACH', 'EHOSTDOWN', 'ETIMEDOUT'];

/**
 * @param {{kind?: string, code?: string, status?: number, message?: string}} err - Failed request or stream
 * @returns {boolean} The web server of the machine answered, but its API stopped (HTTP 502, 503 or 504)
 */
function isApiStop(err) {
    return !!err && err.kind === 'unreachable' && (err.status === 502 || err.status === 503 || err.status === 504);
}

/**
 * @param {{kind?: string, code?: string, status?: number, message?: string}} err - Failed request or stream
 * @returns {boolean} The machine is not in the network (or does not answer at all)
 */
function isNetworkLoss(err) {
    if (!err || err.kind !== 'unreachable' || err.status) {
        return false;
    }
    if (err.code && NETWORK_LOSS_CODES.includes(err.code)) {
        return true;
    }
    // no connection within the request timeout: nothing answers at the address
    return /^Timeout after \d+ ms/.test(String(err.message || ''));
}

/**
 * Decides whether the power switch may be used after the machine was switched off.
 *
 * @param {{status: string | null, update: string | null}} before - Last status and update state before
 * @returns {'ready'|'blockedStatus'|'blockedUpdate'} Value for info.powerSwitch
 */
function decide(before) {
    if (before.update) {
        return 'blockedUpdate';
    }
    if (!before.status || !REST_STATUSES.includes(before.status)) {
        return 'blockedStatus';
    }
    return 'ready';
}

/**
 * Recognises that the machine was switched off at its power switch: first the API stops while the machine is
 * still in the network, then the machine disappears from the network within `detectWindowMs`.
 */
class SwitchOffDetector {
    /**
     * @param {() => number} [now] - Clock
     */
    constructor(now) {
        this.now = now || Date.now;
        /** @type {{at: number, status: string | null, update: string | null} | null} */
        this.apiStopped = null;
    }

    /** The machine answered: start again */
    reset() {
        this.apiStopped = null;
    }

    /** @returns {boolean} The API stopped, waiting whether the machine disappears */
    get pending() {
        return !!this.apiStopped && this.now() - this.apiStopped.at <= POWER_TIMING.detectWindowMs;
    }

    /**
     * @param {{kind?: string, code?: string, status?: number, message?: string}} err - Failed request or stream
     * @param {{status: string | null, update: string | null}} machine - Last known status and update state
     * @returns {{status: string | null, update: string | null} | null} Status before switching off, once it is detected
     */
    failure(err, machine) {
        const now = this.now();
        if (this.apiStopped && now - this.apiStopped.at > POWER_TIMING.detectWindowMs) {
            this.apiStopped = null; // the API stopped, but the machine stayed: no switch-off
        }
        if (isApiStop(err)) {
            if (!this.apiStopped) {
                this.apiStopped = { at: now, status: machine.status, update: machine.update };
            }
            return null;
        }
        if (isNetworkLoss(err) && this.apiStopped) {
            const before = { status: this.apiStopped.status, update: this.apiStopped.update };
            this.apiStopped = null;
            return before;
        }
        return null;
    }
}

/**
 * Normalizes the value list of a state (common.states as object, array or "1:on;0:off").
 *
 * @param {unknown} states - common.states
 * @returns {Array<{value: string, label: string}>} Entries
 */
function stateEntries(states) {
    /** @type {Array<{value: string, label: string}>} */
    const list = [];
    const text = v => {
        if (v && typeof v === 'object') {
            const o = /** @type {Record<string, unknown>} */ (v);
            return String(o.en || Object.values(o)[0] || '');
        }
        return String(v);
    };
    if (typeof states === 'string') {
        for (const part of states.split(';')) {
            const i = part.indexOf(':');
            if (i > 0) {
                list.push({ value: part.slice(0, i).trim(), label: part.slice(i + 1).trim() });
            }
        }
    } else if (Array.isArray(states)) {
        states.forEach((v, i) => list.push({ value: String(i), label: text(v) }));
    } else if (states && typeof states === 'object') {
        for (const [k, v] of Object.entries(states)) {
            list.push({ value: k, label: text(v) });
        }
    }
    return list.filter(e => e.value !== '');
}

/**
 * Describes a state that shall switch the machine on.
 *
 * @param {ioBroker.Object | null | undefined} obj - Object of the state
 * @returns {{error: string, vars?: Record<string, unknown>} | {type: 'boolean'|'number'|'string', role: string, options: Array<{value: string, label: string}>, min?: number, max?: number}} Description or error key
 */
function describeTarget(obj) {
    if (!obj) {
        return { error: 'psNotFound' };
    }
    if (obj.type !== 'state') {
        return { error: 'psNotState' };
    }
    const common = /** @type {Record<string, unknown>} */ (obj.common || {});
    if (common.write === false) {
        return { error: 'psReadOnly' };
    }
    const raw = String(common.type || 'mixed');
    if (!['boolean', 'number', 'string', 'mixed'].includes(raw)) {
        return { error: 'psUnsupported', vars: { type: raw } };
    }
    const type = raw === 'mixed' ? 'string' : /** @type {'boolean'|'number'|'string'} */ (raw);
    let options = stateEntries(common.states);
    if (type === 'boolean') {
        const labels = Object.fromEntries(options.map(o => [o.value, o.label]));
        options = ['true', 'false'].map(v => ({ value: v, label: labels[v] ? `${v} (${labels[v]})` : v }));
    } else {
        options = options.map(o => ({
            value: o.value,
            label: o.label && o.label !== o.value ? `${o.value} (${o.label})` : o.value,
        }));
    }
    /** @type {{type: 'boolean'|'number'|'string', role: string, options: Array<{value: string, label: string}>, min?: number, max?: number}} */
    const res = { type, role: String(common.role || ''), options };
    if (type === 'number') {
        if (typeof common.min === 'number' && Number.isFinite(common.min)) {
            res.min = common.min;
        }
        if (typeof common.max === 'number' && Number.isFinite(common.max)) {
            res.max = common.max;
        }
    }
    return res;
}

/**
 * Converts the configured value into the type of the state.
 *
 * @param {ReturnType<typeof describeTarget>} target - Description of the state
 * @param {unknown} raw - Configured value (a string from the dialog)
 * @returns {{value: ioBroker.StateValue} | {error: string, vars?: Record<string, unknown>}} Value or error key
 */
function parseValue(target, raw) {
    if ('error' in target) {
        return target;
    }
    const s = raw === undefined || raw === null ? '' : String(raw).trim();
    if (s === '') {
        return { error: 'psValueMissing' };
    }
    if (target.type !== 'boolean' && target.options.length && !target.options.some(o => o.value === s)) {
        return { error: 'psValueNotListed' };
    }
    if (target.type === 'boolean') {
        if (s !== 'true' && s !== 'false') {
            return { error: 'psValueBoolean' };
        }
        return { value: s === 'true' };
    }
    if (target.type === 'number') {
        const n = Number(s.replace(',', '.'));
        if (!Number.isFinite(n)) {
            return { error: 'psValueNumber' };
        }
        if (target.min !== undefined && n < target.min) {
            return { error: 'psValueMin', vars: { min: target.min } };
        }
        if (target.max !== undefined && n > target.max) {
            return { error: 'psValueMax', vars: { max: target.max } };
        }
        return { value: n };
    }
    return { value: s };
}

module.exports = {
    REST_STATUSES,
    POWER_SWITCH_LABELS,
    POWER_TIMING,
    isApiStop,
    isNetworkLoss,
    decide,
    SwitchOffDetector,
    stateEntries,
    describeTarget,
    parseValue,
};
