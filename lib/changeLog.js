'use strict';

/**
 * Texts for the debug log of changes the machine reports besides its status (firmware 2.2.2: cup tray heating,
 * preheating progress). The preheating progress comes once per percent, during a warm start several times a
 * second, so only its start, every quarter and its end are logged.
 */

/** Steps of the preheating progress that are logged (%) */
const PROGRESS_STEPS = [25, 50, 75];

/**
 * @param {number | null} target - Cup tray target in °C, 0 = off, null = not reported
 * @returns {string} Readable value, e.g. "45 °C", "off", "not reported"
 */
function describeCupTray(target) {
    if (target === null) {
        return 'not reported';
    }
    return target > 0 ? `${target} °C` : 'off';
}

/** Decides which values of the preheating progress are logged */
class ProgressLog {
    /** Starts without a known value */
    constructor() {
        /** @type {number | null} last reported value */
        this.last = null;
        /** highest step logged during this preheating */
        this.step = 0;
    }

    /**
     * @param {number | null} value - Progress in % or null (not preheating)
     * @returns {string | null} Line for the log or null
     */
    next(value) {
        const prev = this.last;
        this.last = value;
        if (value === null) {
            if (prev === null) {
                return null;
            }
            this.step = 0;
            return `Preheating progress: finished (last ${prev} %)`;
        }
        if (prev === null) {
            this.step = PROGRESS_STEPS.filter(s => s <= value).pop() || 0;
            return `Preheating progress: started at ${value} %`;
        }
        const reached = PROGRESS_STEPS.filter(s => s > this.step && s <= value).pop();
        if (reached !== undefined) {
            this.step = reached;
            return `Preheating progress: ${value} %`;
        }
        return null;
    }

    /** The machine is no longer watched (unreachable): the next value starts anew */
    reset() {
        this.last = null;
        this.step = 0;
    }
}

module.exports = { PROGRESS_STEPS, describeCupTray, ProgressLog };
