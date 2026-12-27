'use strict';

/**
 * Cup tray heating (firmware 2.2.2 or newer).
 *
 * The status of the machine carries "machine": {heater: {cup_tray_target, preheat_percent}, active_profile}.
 * cup_tray_target is the target temperature of the cup tray in °C, 0 = switched off, null while the machine
 * cannot heat it (asleep, circulating, brewing, steaming). The action set_cup_tray sets it (30 and below
 * switch it off, at most 55). Observed with firmware 2.2.2: a value sent while the machine sleeps is stored
 * and used as soon as it is woken up.
 *
 * Firmware before 2.2.2 sends no "machine" in the status; then the cup tray is not available.
 */

const C = require('./constants');

/** Temperature the adapter sends when it switches the cup tray heating on (°C) */
const CUP_TRAY_LIMITS = { min: 31, max: 55, def: 42 };

/** Values of cupTray.request */
const REQUEST = {
    none: 0,
    pending: 1,
    poweringOn: 2,
    waking: 3,
};

/** Labels of cupTray.request */
const REQUEST_LABELS = {
    [REQUEST.none]: 'no request',
    [REQUEST.pending]: 'pending until the machine is reachable',
    [REQUEST.poweringOn]: 'switching the machine on (power switch)',
    [REQUEST.waking]: 'waking the machine',
};

/** Values of the schedule column "cup tray" */
const SCHEDULE_CUP_TRAY = { machine: 'machine', activate: 'activate' };

/** Behaviour when cupTray.enabled is switched on while the machine sleeps */
const WAKE_MODES = { next: 'next', now: 'now' };

/** How long a schedule entry waits for the machine to report its cup tray before giving up (ms) */
const TERM_WAIT_MS = 15 * 60000;

/**
 * @typedef {object} HeaterInfo
 * @property {boolean} supported - The status carries the heater data (firmware 2.2.2 or newer)
 * @property {number | null} target - Target temperature of the cup tray in °C (0 = off), null = cannot heat now
 * @property {number | null} preheat - Progress of preheating 0-100, null = not preheating
 * @property {string | null | undefined} activeProfile - Active profile, null = none, undefined = not reported
 */

/**
 * Reads the heater data of a status answer or status event.
 *
 * @param {unknown} status - Status object of the API ({status, update, machine})
 * @returns {HeaterInfo} Heater data
 */
function parseMachine(status) {
    const s = /** @type {Record<string, unknown>} */ (status && typeof status === 'object' ? status : {});
    const machine = s.machine;
    if (!machine || typeof machine !== 'object' || Array.isArray(machine)) {
        return { supported: false, target: null, preheat: null, activeProfile: undefined };
    }
    const m = /** @type {Record<string, unknown>} */ (machine);
    const heater = /** @type {Record<string, unknown>} */ (
        m.heater && typeof m.heater === 'object' && !Array.isArray(m.heater) ? m.heater : {}
    );
    const rawTarget = heater.cup_tray_target;
    const target =
        typeof rawTarget === 'number' && Number.isFinite(rawTarget) && rawTarget >= 0 ? Math.round(rawTarget) : null;
    const rawPreheat = heater.preheat_percent;
    const preheat =
        typeof rawPreheat === 'number' && Number.isFinite(rawPreheat)
            ? Math.min(100, Math.max(0, Math.round(rawPreheat)))
            : null;
    /** @type {string | null | undefined} */
    let activeProfile = undefined;
    if ('active_profile' in m) {
        const p = typeof m.active_profile === 'string' ? m.active_profile.trim() : '';
        activeProfile = p && C.PROFILE_ID_RE.test(p) ? p : null;
    }
    return { supported: true, target, preheat, activeProfile };
}

/**
 * Checks a temperature written to cupTray.targetTemperature or set in the settings.
 *
 * @param {unknown} val - Value
 * @returns {{value: number} | {error: string}} Whole degrees within the limits, or the reason
 */
function parseTemperature(val) {
    const n = typeof val === 'string' ? Number(val.trim().replace(',', '.')) : Number(val);
    if (val === null || val === undefined || val === '' || typeof val === 'boolean' || !Number.isFinite(n)) {
        return { error: `"${String(val)}" is no number` };
    }
    const value = Math.round(n);
    if (value < CUP_TRAY_LIMITS.min || value > CUP_TRAY_LIMITS.max) {
        return { error: `${value} °C is outside ${CUP_TRAY_LIMITS.min}-${CUP_TRAY_LIMITS.max} °C` };
    }
    return { value };
}

/**
 * Temperature of the settings for switching the cup tray on (invalid: the default).
 *
 * @param {unknown} val - Value of the settings
 * @returns {number} Temperature in °C
 */
function configTemperature(val) {
    const r = parseTemperature(val);
    return 'value' in r ? r.value : CUP_TRAY_LIMITS.def;
}

/**
 * The value a schedule entry should send to the cup tray: a schedule entry with "activate" switches it on
 * for the time of the entry and restores the previous value afterwards, unless it was changed by hand
 * meanwhile. The previous value can only be read while the machine is awake (asleep the machine reports
 * null), so an entry waits for the first status with a value.
 *
 * Only one term runs at a time: further entries during a term extend it and keep the value from before
 * the first one.
 */
class CupTrayTerm {
    /**
     * @param {() => number} [now] - Clock
     */
    constructor(now) {
        this.now = now || Date.now;
        /** @type {{label: string, temperature: number, previous: number | null, window: boolean, waiting: boolean, until: number} | null} */
        this.term = null;
    }

    /** @returns {boolean} A term is running */
    get active() {
        return this.term !== null;
    }

    /**
     * A schedule entry with "activate" started.
     *
     * @param {string} label - Description of the entry (log)
     * @param {number} temperature - Temperature to send
     * @param {boolean} window - The entry has a keep-warm window (it ends with the window, otherwise when the
     *   machine falls asleep)
     */
    begin(label, temperature, window) {
        if (this.term) {
            this.term.window = this.term.window || window;
            this.term.label = label;
            if (this.term.waiting) {
                this.term.temperature = temperature;
                this.term.until = this.now() + TERM_WAIT_MS;
            }
            return;
        }
        this.term = { label, temperature, previous: null, window, waiting: true, until: this.now() + TERM_WAIT_MS };
    }

    /**
     * The machine reported its cup tray target (not null).
     *
     * @param {number} target - Target temperature reported by the machine
     * @returns {number | null} Temperature to send now, or null
     */
    onTarget(target) {
        const t = this.term;
        if (!t || !t.waiting) {
            return null;
        }
        t.waiting = false;
        t.previous = target;
        return target === t.temperature ? null : t.temperature;
    }

    /**
     * A term still waiting for the machine is given up after TERM_WAIT_MS.
     *
     * @returns {string | null} Label of the dropped term, or null
     */
    expire() {
        const t = this.term;
        if (t && t.waiting && this.now() >= t.until) {
            this.term = null;
            return t.label;
        }
        return null;
    }

    /**
     * The keep-warm window of the term ended.
     *
     * @param {number | null} current - Last cup tray target reported while awake
     * @returns {{label: string, restore: number | null, changed: boolean} | null} Result, null if no term ends
     */
    windowEnded(current) {
        if (!this.term || !this.term.window) {
            return null;
        }
        return this.finish(current);
    }

    /**
     * The machine fell asleep or became unreachable: ends a term without keep-warm window.
     *
     * @param {number | null} current - Last cup tray target reported while awake
     * @returns {{label: string, restore: number | null, changed: boolean} | null} Result, null if no term ends
     */
    machineAsleep(current) {
        if (!this.term || this.term.window) {
            return null;
        }
        return this.finish(current);
    }

    /**
     * Ends the term.
     *
     * @param {number | null} current - Last cup tray target reported while awake
     * @returns {{label: string, restore: number | null, changed: boolean}} restore = value to send (null:
     *   nothing to send), changed = the value was changed by hand meanwhile
     */
    finish(current) {
        const t = /** @type {NonNullable<CupTrayTerm['term']>} */ (this.term);
        this.term = null;
        if (t.waiting || t.previous === null) {
            return { label: t.label, restore: null, changed: false };
        }
        if (current !== t.temperature) {
            return { label: t.label, restore: null, changed: true };
        }
        return { label: t.label, restore: t.previous === t.temperature ? null : t.previous, changed: false };
    }

    /**
     * The cup tray was set by hand: the term ends without restoring.
     *
     * @returns {string | null} Label of the cancelled term, or null
     */
    cancel() {
        const t = this.term;
        this.term = null;
        return t ? t.label : null;
    }
}

module.exports = {
    CUP_TRAY_LIMITS,
    REQUEST,
    REQUEST_LABELS,
    SCHEDULE_CUP_TRAY,
    WAKE_MODES,
    TERM_WAIT_MS,
    parseMachine,
    parseTemperature,
    configTemperature,
    CupTrayTerm,
};
