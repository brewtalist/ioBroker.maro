'use strict';

/**
 * Keeps the event stream of a machine open and reconnects after it ended, as the MARO python library
 * does (maro-api, client.py, listen()): the first event of a stream counts as "connected" and resets the
 * failures; after an end the next attempt waits min(max, min * 2^failures), multiplied by a random factor
 * between 0.5 and 1. The caller decides per end whether to retry, retry slowly (maximum delay) or stop.
 */
class EventStreamRunner {
    /**
     * @param {object} opts - Options
     * @param {(handlers: import('./maroClient').StreamHandlers) => {close: () => void}} opts.open - Opens one stream
     * @param {import('./maroClient').Timers} opts.timers - Timer functions
     * @param {number} opts.minDelayMs - First delay before a reconnect
     * @param {number} opts.maxDelayMs - Maximum delay before a reconnect
     * @param {() => number} [opts.random] - Random number 0..1 (tests)
     * @param {() => void} opts.onConnected - First event of a stream
     * @param {(ev: import('./sseParser').ServerSentEvent) => void} opts.onEvent - Every event
     * @param {(err: import('./maroClient').MaroError, wasConnected: boolean) => 'retry'|'slow'|'stop'} opts.onEnd - The stream ended; decides how to go on
     * @param {() => number | null} [opts.delayOverride] - Fixed delay instead of the growing one (e.g. after the
     *   machine was switched off at its power switch), null = normal delay; not used for a slow retry
     */
    constructor(opts) {
        this.opts = opts;
        this.random = opts.random || Math.random;
        this.running = false;
        this.failures = 0;
        /** an event of the current stream arrived */
        this.connected = false;
        /** @type {{close: () => void} | null} */
        this.handle = null;
        /** @type {unknown} */
        this.timer = undefined;
    }

    /** Opens the stream (does nothing if already running) */
    start() {
        if (this.running) {
            return;
        }
        this.running = true;
        this.failures = 0;
        this.connect();
    }

    /** Closes the stream and stops reconnecting; no handler is called afterwards */
    stop() {
        this.running = false;
        if (this.timer !== undefined) {
            this.opts.timers.clearTimeout(this.timer);
            this.timer = undefined;
        }
        if (this.handle) {
            const h = this.handle;
            this.handle = null;
            h.close();
        }
        this.connected = false;
    }

    /**
     * Delay before the next attempt; counts the failure.
     *
     * @param {boolean} slow - Use the maximum delay
     * @returns {number} Delay in ms
     */
    nextDelay(slow) {
        const { minDelayMs, maxDelayMs } = this.opts;
        const base = slow ? maxDelayMs : Math.min(maxDelayMs, minDelayMs * 2 ** this.failures);
        this.failures++;
        const fixed = !slow && this.opts.delayOverride ? this.opts.delayOverride() : null;
        if (typeof fixed === 'number' && fixed >= 0) {
            return Math.round(fixed);
        }
        return Math.round(base * (0.5 + 0.5 * this.random()));
    }

    /** A waiting reconnect is planned again (the delay override changed); does nothing while a stream is open */
    reschedule() {
        if (!this.running || this.timer === undefined) {
            return;
        }
        this.opts.timers.clearTimeout(this.timer);
        this.timer = undefined;
        const fixed = this.opts.delayOverride ? this.opts.delayOverride() : null;
        this.wait(typeof fixed === 'number' && fixed >= 0 ? Math.round(fixed) : 0);
    }

    /**
     * Waits, then opens the next stream.
     *
     * @param {number} delay - Delay in ms
     */
    wait(delay) {
        this.timer = this.opts.timers.setTimeout(() => {
            this.timer = undefined;
            this.connect();
        }, delay);
        if (this.timer === undefined) {
            // no timer possible (adapter stopping)
            this.running = false;
        }
    }

    /** Opens one stream */
    connect() {
        if (!this.running) {
            return;
        }
        this.connected = false;
        this.handle = this.opts.open({
            onEvent: ev => {
                if (!this.running) {
                    return;
                }
                if (!this.connected) {
                    this.connected = true;
                    this.failures = 0;
                    this.opts.onConnected();
                }
                this.opts.onEvent(ev);
            },
            onEnd: err => {
                this.handle = null;
                if (!this.running) {
                    return;
                }
                const wasConnected = this.connected;
                this.connected = false;
                const how = this.opts.onEnd(err, wasConnected);
                if (how === 'stop' || !this.running) {
                    this.running = false;
                    return;
                }
                this.wait(this.nextDelay(how === 'slow'));
            },
        });
    }
}

module.exports = { EventStreamRunner };
