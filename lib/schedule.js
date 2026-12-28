'use strict';

/**
 * Wake-up schedule ("Weckzeiten").
 *
 * An entry wakes the machine at its start time if it is reachable and sleeping. If the machine is not reachable
 * at the start time, this wake-up is skipped. With "keep warm" (attribute keepAwake) the machine is woken again whenever it
 * falls asleep during the chosen duration (10-60 min); "sleep afterwards" puts it to sleep at the end.
 * "Cup tray: activate" (firmware 2.2.2 or newer) switches the cup tray heating on for the time of the entry;
 * the adapter restores the previous setting afterwards (see lib/cupTray.js).
 * The day of an entry is the day of its start (an entry may run past midnight).
 * While the machine downloads or installs a firmware update, nothing is sent: a start waits at most
 * `TIMING.updateWaitMaxMs`, keeping warm pauses and "sleep afterwards" waits until the update has finished.
 */

/** Weekday sets, JavaScript getDay(): 0 = Sunday */
const DAY_SETS = {
    daily: [0, 1, 2, 3, 4, 5, 6],
    'mon-fri': [1, 2, 3, 4, 5],
    'sat-sun': [0, 6],
    mon: [1],
    tue: [2],
    wed: [3],
    thu: [4],
    fri: [5],
    sat: [6],
    sun: [0],
};

const DAY_LABELS = {
    en: {
        daily: 'daily',
        'mon-fri': 'Mon–Fri',
        'sat-sun': 'Sat+Sun',
        mon: 'Mon',
        tue: 'Tue',
        wed: 'Wed',
        thu: 'Thu',
        fri: 'Fri',
        sat: 'Sat',
        sun: 'Sun',
    },
    de: {
        daily: 'täglich',
        'mon-fri': 'Mo–Fr',
        'sat-sun': 'Sa+So',
        mon: 'Mo',
        tue: 'Di',
        wed: 'Mi',
        thu: 'Do',
        fri: 'Fr',
        sat: 'Sa',
        sun: 'So',
    },
};

const TEXTS = {
    en: { keepAwake: 'keep warm {min} min', cupTray: 'cup tray', none: '(none)' },
    de: { keepAwake: 'warm halten {min} min', cupTray: 'Tassenheizung', none: 'keiner' },
};

const DURATIONS = [10, 20, 30, 40, 50, 60];

/** Timing of the runner (ms) */
const TIMING = {
    retryMs: 60000, // repeat a failed wake-up after
    maxAttempts: 3, // failed wake-ups in a row before giving up
    keepAwakeMinIntervalMs: 30000, // minimum distance between two wake-ups while keeping warm
    sleepWaitMaxMs: 15 * 60000, // "sleep afterwards": wait at most this long for the machine to finish an activity
    maxLateMs: 5 * 60000, // a start found later than this (clock jump, paused system) is not executed any more
    updateWaitMaxMs: 10 * 60000, // firmware update: a wake-up waits at most this long after the start time
    updateSleepMaxMs: 60 * 60000, // firmware update: "sleep afterwards" gives up after this long
};

/** States in which the machine may be put to sleep ("sleep afterwards") */
const SLEEPABLE = ['idle', 'preheated', 'preheating'];

/**
 * Parses "HH:mm", "HH:mm:ss" or a date string.
 *
 * @param {unknown} val - Value from the configuration
 * @returns {{h: number, m: number} | null} Time or null
 */
function parseTime(val) {
    const s = String(val === undefined || val === null ? '' : val).trim();
    const m = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(s);
    if (m) {
        const h = Number(m[1]);
        const min = Number(m[2]);
        return h <= 23 && min <= 59 ? { h, m: min } : null;
    }
    if (!s) {
        return null;
    }
    const d = new Date(s);
    return isNaN(d.getTime()) ? null : { h: d.getHours(), m: d.getMinutes() };
}

/**
 * @typedef {object} ScheduleEntry
 * @property {number} index - Row number (1-based) in the configuration
 * @property {string} days - Key of DAY_SETS
 * @property {number} h - Start hour
 * @property {number} m - Start minute
 * @property {boolean} keepAwake - Keep awake during durationMin
 * @property {number} durationMin - Duration in minutes (keepAwake only)
 * @property {boolean} sleepAfter - Sleep at the end (keepAwake only)
 * @property {boolean} cupTray - Switch the cup tray heating on for the time of the entry
 */

/**
 * Validates the rows of the configuration. Disabled rows are skipped, invalid rows are reported.
 *
 * @param {unknown} rows - Rows of the configuration table
 * @returns {{entries: ScheduleEntry[], problems: string[]}} Valid entries and problems
 */
function normalizeEntries(rows) {
    /** @type {ScheduleEntry[]} */
    const entries = [];
    /** @type {string[]} */
    const problems = [];
    // A table is stored as array; tolerate an object with numeric keys as well
    let list = [];
    if (Array.isArray(rows)) {
        list = rows;
    } else if (rows && typeof rows === 'object') {
        list = Object.keys(rows)
            .filter(k => /^\d+$/.test(k))
            .sort((x, y) => Number(x) - Number(y))
            .map(k => rows[k]);
    }
    list.forEach((row, i) => {
        const index = i + 1;
        if (!row || typeof row !== 'object' || row.enabled === false) {
            return;
        }
        const days = String(row.days || '');
        if (!DAY_SETS[days]) {
            problems.push(`row ${index}: invalid days "${days}"`);
            return;
        }
        const t = parseTime(row.time);
        if (!t) {
            problems.push(`row ${index}: invalid start time "${row.time}"`);
            return;
        }
        const keepAwake = !!row.keepAwake;
        const duration = Number(row.duration);
        const durationMin = DURATIONS.includes(duration) ? duration : 30;
        entries.push({
            index,
            days,
            h: t.h,
            m: t.m,
            keepAwake,
            durationMin: keepAwake ? durationMin : 0,
            sleepAfter: keepAwake && !!row.sleepAfter,
            cupTray: row.cupTray === 'activate',
        });
    });
    return { entries, problems };
}

/**
 * Start of an entry on the day `dayOffset` days after the day of `ref`, or null if the entry does not apply that day.
 *
 * @param {ScheduleEntry} e - Entry
 * @param {number} ref - Reference time (ms)
 * @param {number} dayOffset - Days relative to the day of ref
 * @returns {number | null} Start time (ms)
 */
function startOn(e, ref, dayOffset) {
    const d = new Date(ref);
    const start = new Date(d.getFullYear(), d.getMonth(), d.getDate() + dayOffset, e.h, e.m, 0, 0);
    return DAY_SETS[e.days].includes(start.getDay()) ? start.getTime() : null;
}

/**
 * Entries whose start lies in (from, to].
 *
 * @param {ScheduleEntry[]} entries - Entries
 * @param {number} from - Exclusive lower bound (ms)
 * @param {number} to - Inclusive upper bound (ms)
 * @returns {Array<{entry: ScheduleEntry, start: number}>} Starts in chronological order
 */
function startsBetween(entries, from, to) {
    const out = [];
    for (const e of entries) {
        for (let off = -1; off <= 1; off++) {
            const s = startOn(e, to, off);
            if (s !== null && s > from && s <= to) {
                out.push({ entry: e, start: s });
            }
        }
    }
    return out.sort((a, b) => a.start - b.start);
}

/**
 * Whether a start found at `now` is still executed. After a jump of the clock or a long pause of
 * the system, starts long ago are skipped; a keep-warm window that is still running is joined.
 *
 * @param {ScheduleEntry} entry - Entry
 * @param {number} start - Start time (ms)
 * @param {number} now - Now (ms)
 * @returns {boolean} true if the start is executed
 */
function isStillDue(entry, start, now) {
    if (now - start <= TIMING.maxLateMs) {
        return true;
    }
    return !!entry.keepAwake && start + entry.durationMin * 60000 > now;
}

/**
 * Next start after `now`.
 *
 * @param {ScheduleEntry[]} entries - Entries
 * @param {number} now - Now (ms)
 * @returns {{entry: ScheduleEntry, start: number} | null} Next start
 */
function nextStart(entries, now) {
    let best = null;
    for (const e of entries) {
        for (let off = 0; off <= 7; off++) {
            const s = startOn(e, now, off);
            if (s !== null && s > now) {
                if (!best || s < best.start) {
                    best = { entry: e, start: s };
                }
                break;
            }
        }
    }
    return best;
}

/**
 * @param {ScheduleEntry} e - Entry
 * @param {string} lang - 'de' or 'en'
 * @returns {string} Readable description, e.g. "Mo–Fr 06:30, warm halten 30 min"
 */
function describe(e, lang) {
    const l = lang === 'de' ? 'de' : 'en';
    const time = `${String(e.h).padStart(2, '0')}:${String(e.m).padStart(2, '0')}`;
    let s = `${DAY_LABELS[l][e.days]} ${time}`;
    if (e.cupTray) {
        s += `, ${TEXTS[l].cupTray}`;
    }
    if (e.keepAwake) {
        s += `, ${TEXTS[l].keepAwake.replace('{min}', String(e.durationMin))}`;
    }
    return s;
}

/**
 * @typedef {object} WakeJob
 * @property {ScheduleEntry} entry - Entry
 * @property {number} start - Start time of the entry
 * @property {number} attempts - Failed attempts so far
 * @property {number} nextTry - Earliest time of the next attempt
 * @property {boolean} updateLogged - The wait for a firmware update was logged
 */

/**
 * @typedef {object} Window
 * @property {ScheduleEntry} entry - Entry
 * @property {number} start - Start time
 * @property {number} end - End of keeping warm
 * @property {boolean} paused - Keeping warm paused until the end (put to sleep by command, failures)
 * @property {boolean} updatePaused - Keeping warm paused during a firmware update
 * @property {number} failures - Failed wake-ups in a row
 * @property {number} nextTry - Earliest time of the next wake-up
 */

/**
 * Runs the schedule. All interaction with the machine goes through the callbacks, so it can be tested with a fake clock.
 */
class ScheduleRunner {
    /**
     * @param {object} opts - Options
     * @param {() => number} [opts.now] - Clock
     * @param {{info: (m: string) => void, warn: (m: string) => void, debug: (m: string) => void}} opts.log - Logger
     * @param {() => {reachable: boolean, status: string | null, update?: string | null}} opts.getMachine - Current
     *   knowledge about the machine; `update` is the firmware update phase while it blocks commands, else null
     * @param {() => Promise<void>} opts.refresh - Reads the status of the machine now
     * @param {() => Promise<void>} opts.wake - Sends preheat (throws on failure)
     * @param {() => Promise<void>} opts.sleep - Sends sleep (throws on failure)
     * @param {() => void} [opts.onSkipConsumed] - Called when skipNext was used
     * @param {() => Promise<boolean>} [opts.powerOn] - Machine unreachable at a start: switch it on via its power
     *   switch; true if it is being switched on (the start then waits until the machine is reachable)
     * @param {number} [opts.powerOnWaitMs] - How long a start waits for the machine after switching it on
     * @param {(entry: ScheduleEntry, label: string) => Promise<void>} [opts.cupTrayStart] - An entry with
     *   "cup tray: activate" started (after its wake-up)
     * @param {(label: string) => Promise<void>} [opts.cupTrayEnd] - The last running keep-warm window of an entry
     *   with "cup tray: activate" ended
     * @param {string} [opts.lang] - Language of the texts
     */
    constructor(opts) {
        this.now = opts.now || Date.now;
        this.log = opts.log;
        this.getMachine = opts.getMachine;
        this.refresh = opts.refresh;
        this.wakeAction = opts.wake;
        this.sleepAction = opts.sleep;
        this.onSkipConsumed = opts.onSkipConsumed || (() => undefined);
        this.powerOn = opts.powerOn;
        this.powerOnWaitMs = opts.powerOnWaitMs || 0;
        this.cupTrayStart = opts.cupTrayStart;
        this.cupTrayEnd = opts.cupTrayEnd;
        this.lang = opts.lang === 'de' ? 'de' : 'en';
        /** @type {ScheduleEntry[]} */
        this.entries = [];
        this.enabled = false;
        this.skipNext = false;
        this.lastTick = this.now();
        /** @type {Array<Window>} */
        this.windows = [];
        /** @type {Array<WakeJob>} wake-ups to repeat after a failure or waiting for a firmware update */
        this.retries = [];
        /** @type {Array<{entry: ScheduleEntry, start: number, until: number}>} starts waiting for a firmware update */
        this.updateWaits = [];
        /** @type {Array<{entry: ScheduleEntry, start: number, until: number}>} starts waiting for the machine after switching it on */
        this.powering = [];
        /** @type {{label: string, until: number, updateUntil?: number} | null} */
        this.pendingSleep = null;
        this.busy = false;
    }

    /** @param {ScheduleEntry[]} entries - Valid entries */
    setEntries(entries) {
        this.entries = entries;
    }

    /**
     * @param {boolean} on - Schedule on/off
     * @returns {boolean} true if switching off ended a keep-warm window of an entry with "cup tray: activate"
     */
    setEnabled(on) {
        this.enabled = !!on;
        let cupTrayEnded = false;
        if (!this.enabled) {
            cupTrayEnded = this.windows.some(w => w.entry.cupTray);
            this.windows = [];
            this.retries = [];
            this.updateWaits = [];
            this.powering = [];
            this.pendingSleep = null;
        }
        return cupTrayEnded;
    }

    /** @param {boolean} on - Skip the next start once */
    setSkipNext(on) {
        this.skipNext = !!on;
    }

    /** The user put the machine to sleep: keeping warm is paused until the end of the running windows. */
    userSlept() {
        let paused = false;
        for (const w of this.windows) {
            if (!w.paused) {
                w.paused = true;
                paused = true;
            }
        }
        this.retries = [];
        this.updateWaits = [];
        if (paused) {
            this.log.info(
                'Schedule: machine put to sleep by command, keeping warm paused until the end of the window.',
            );
        }
    }

    /** @returns {{active: boolean, current: string, next: number}} Values for the states */
    view() {
        const now = this.now();
        const current = this.windows.filter(w => w.end > now).map(w => describe(w.entry, this.lang));
        const next = this.enabled ? nextStart(this.entries, now) : null;
        return {
            active: current.length > 0,
            current: current.length ? current.join('; ') : TEXTS[this.lang].none,
            next: next ? next.start : 0,
        };
    }

    /** Runs due actions. Must be called regularly (e.g. every 10 s). */
    async tick() {
        if (this.busy) {
            return;
        }
        this.busy = true;
        try {
            await this._tick();
        } finally {
            this.busy = false;
        }
    }

    /**
     * One run of tick(): handles due starts, retries of failed wake-ups,
     * the end of windows, keeping warm and the pending sleep at the end of a window.
     */
    async _tick() {
        const now = this.now();
        const from = this.lastTick;
        this.lastTick = now;
        if (!this.enabled) {
            return;
        }

        for (const { entry, start } of startsBetween(this.entries, from, now)) {
            if (isStillDue(entry, start, now)) {
                await this._handleStart(entry, start);
            } else {
                this.log.info(
                    `Schedule ${describe(entry, 'en')}: missed, found ${Math.round((now - start) / 60000)} min too late (clock jump or paused system).`,
                );
            }
        }

        // starts waiting for the machine after switching it on via its power switch
        for (const p of [...this.powering]) {
            const label = describe(p.entry, 'en');
            if (this.getMachine().reachable) {
                this.powering = this.powering.filter(x => x !== p);
                if (this.getMachine().update) {
                    this._waitForUpdate(p.entry, p.start);
                } else {
                    await this._started(p.entry, p.start);
                }
            } else if (this.now() >= p.until) {
                this.powering = this.powering.filter(x => x !== p);
                this.log.info(`Schedule ${label}: missed, machine not reachable after switching it on.`);
            }
        }

        // starts waiting for the end of a firmware update
        for (const u of [...this.updateWaits]) {
            const m = this.getMachine();
            const label = describe(u.entry, 'en');
            if (!m.update && m.reachable) {
                this.updateWaits = this.updateWaits.filter(x => x !== u);
                this.log.info(`Schedule ${label}: firmware update no longer in progress, wake-up follows.`);
                await this._started(u.entry, u.start);
            } else if (this.now() >= u.until) {
                this.updateWaits = this.updateWaits.filter(x => x !== u);
                this.log.info(
                    `Schedule ${label}: missed, ${m.update ? `firmware update still in progress (${m.update})` : 'machine not reachable'} ${TIMING.updateWaitMaxMs / 60000} min after the start time.`,
                );
            }
        }

        // repeated wake-ups after a failure
        for (const r of [...this.retries]) {
            if (this.now() >= r.nextTry) {
                await this._tryWake(r);
            }
        }

        // windows: end and keep warm
        for (const w of [...this.windows]) {
            if (this.now() >= w.end) {
                this.windows = this.windows.filter(x => x !== w);
                this.log.info(`Schedule ${describe(w.entry, 'en')}: window ended.`);
                if (w.entry.sleepAfter && !w.paused && !this.windows.some(x => x.entry.keepAwake && !x.paused)) {
                    this.pendingSleep = { label: describe(w.entry, 'en'), until: this.now() + TIMING.sleepWaitMaxMs };
                }
                const cupTrayEnd = this.cupTrayEnd;
                if (w.entry.cupTray && cupTrayEnd && !this.windows.some(x => x.entry.cupTray)) {
                    await this._callCupTray(() => cupTrayEnd(describe(w.entry, 'en')));
                }
                continue;
            }
            await this._keepAwake(w);
        }

        await this._handlePendingSleep();
    }

    /**
     * @param {ScheduleEntry} entry - Entry
     * @param {number} start - Start time
     */
    async _handleStart(entry, start) {
        const label = describe(entry, 'en');
        if (this.skipNext) {
            this.skipNext = false;
            this.onSkipConsumed();
            this.log.info(`Schedule ${label}: skipped once (skipNext).`);
            return;
        }
        try {
            await this.refresh();
        } catch {
            // the status request decides about reachability
        }
        if (this.getMachine().update) {
            // also while the machine restarts for the installation (unreachable, last phase still known)
            this._waitForUpdate(entry, start);
            return;
        }
        if (!this.getMachine().reachable) {
            if (this.powerOn && (await this.powerOn())) {
                this.powering.push({ entry, start, until: this.now() + this.powerOnWaitMs });
                this.log.info(`Schedule ${label}: machine is switched on via its power switch, wake-up follows.`);
                return;
            }
            this.log.info(`Schedule ${label}: missed, machine not reachable at the start time.`);
            return;
        }
        await this._started(entry, start);
    }

    /**
     * A start during a firmware update: waits until it has finished, at most `TIMING.updateWaitMaxMs` after the
     * start time.
     *
     * @param {ScheduleEntry} entry - Entry
     * @param {number} start - Start time
     */
    _waitForUpdate(entry, start) {
        const label = describe(entry, 'en');
        const until = start + TIMING.updateWaitMaxMs;
        if (this.now() >= until) {
            this.log.info(`Schedule ${label}: missed, firmware update in progress (${this.getMachine().update}).`);
            return;
        }
        this.updateWaits.push({ entry, start, until });
        this.log.info(
            `Schedule ${label}: firmware update in progress (${this.getMachine().update}), wake-up waits until it has finished, at most until ${new Date(until).toTimeString().slice(0, 5)}.`,
        );
    }

    /**
     * A start with a reachable machine: opens the window and wakes the machine.
     *
     * @param {ScheduleEntry} entry - Entry
     * @param {number} start - Start time
     */
    async _started(entry, start) {
        const label = describe(entry, 'en');
        const m = this.getMachine();
        if (entry.keepAwake) {
            this.windows.push({
                entry,
                start,
                end: start + entry.durationMin * 60000,
                paused: false,
                updatePaused: false,
                failures: 0,
                nextTry: 0,
            });
        }
        if (m.status === 'sleeping') {
            /** @type {WakeJob} */
            const r = { entry, start, attempts: 0, nextTry: 0, updateLogged: false };
            await this._tryWake(r);
        } else {
            this.log.info(`Schedule ${label}: machine already awake (${m.status}).`);
        }
        const cupTrayStart = this.cupTrayStart;
        if (entry.cupTray && cupTrayStart) {
            await this._callCupTray(() => cupTrayStart(entry, label));
        }
    }

    /**
     * Calls a cup tray callback; its failure must not stop the schedule.
     *
     * @param {() => Promise<void>} fn - Callback
     */
    async _callCupTray(fn) {
        try {
            await fn();
        } catch (e) {
            this.log.warn(`Schedule: cup tray failed (${e.message}).`);
        }
    }

    /**
     * @param {WakeJob} r - Wake-up job
     */
    async _tryWake(r) {
        const label = describe(r.entry, 'en');
        this.retries = this.retries.filter(x => x !== r);
        const m = this.getMachine();
        if (m.update) {
            if (this.now() < r.start + TIMING.updateWaitMaxMs) {
                if (!r.updateLogged) {
                    r.updateLogged = true;
                    this.log.info(`Schedule ${label}: firmware update in progress (${m.update}), wake-up waits.`);
                }
                r.nextTry = this.now();
                this.retries.push(r);
            } else {
                this.log.info(`Schedule ${label}: wake-up dropped, firmware update still in progress (${m.update}).`);
            }
            return;
        }
        if (!m.reachable) {
            this.log.info(`Schedule ${label}: wake-up dropped, machine not reachable.`);
            return;
        }
        if (m.status !== 'sleeping') {
            return; // awake meanwhile
        }
        r.attempts++;
        try {
            await this.wakeAction();
            this.log.info(`Schedule ${label}: machine woken up.`);
        } catch (e) {
            if (r.attempts < TIMING.maxAttempts) {
                r.nextTry = this.now() + TIMING.retryMs;
                this.retries.push(r);
                this.log.info(`Schedule ${label}: wake-up failed (${e.message}), retry in 1 min.`);
            } else {
                this.log.warn(`Schedule ${label}: wake-up failed ${r.attempts} times, giving up (${e.message}).`);
            }
        }
    }

    /**
     * @param {Window} w - Window
     */
    async _keepAwake(w) {
        if (w.paused) {
            return;
        }
        const m = this.getMachine();
        const label = describe(w.entry, 'en');
        if (m.update) {
            if (!w.updatePaused) {
                w.updatePaused = true;
                this.log.info(`Schedule ${label}: keeping warm paused, firmware update in progress (${m.update}).`);
            }
            return;
        }
        if (w.updatePaused) {
            w.updatePaused = false;
            this.log.info(`Schedule ${label}: firmware update no longer in progress, keeping warm continues.`);
        }
        if (!m.reachable || m.status !== 'sleeping' || this.now() < w.nextTry) {
            return;
        }
        if (this.retries.some(r => r.entry === w.entry)) {
            return; // first wake-up of this entry still being repeated
        }
        w.nextTry = this.now() + TIMING.keepAwakeMinIntervalMs;
        try {
            await this.wakeAction();
            w.failures = 0;
            this.log.info(`Schedule ${label}: machine fell asleep, woken up again (keep warm).`);
        } catch (e) {
            w.failures++;
            if (w.failures >= TIMING.maxAttempts) {
                w.paused = true;
                this.log.warn(`Schedule ${label}: keeping warm failed ${w.failures} times, paused (${e.message}).`);
            } else {
                w.nextTry = this.now() + TIMING.retryMs;
                this.log.info(`Schedule ${label}: wake-up failed (${e.message}), retry in 1 min.`);
            }
        }
    }

    /**
     * Puts the machine to sleep after a window with "sleepAfter" has ended, as soon as it is idle.
     * Gives up if the machine is unreachable, already asleep or still busy after `TIMING.sleepWaitMaxMs`.
     */
    async _handlePendingSleep() {
        const p = this.pendingSleep;
        if (!p) {
            return;
        }
        const m = this.getMachine();
        if (m.update) {
            // nothing is sent during the update; the wait for an idle machine starts again when it has finished
            if (p.updateUntil === undefined) {
                p.updateUntil = this.now() + TIMING.updateSleepMaxMs;
                this.log.info(
                    `Schedule ${p.label}: putting to sleep waits until the firmware update (${m.update}) has finished.`,
                );
            }
            if (this.now() >= p.updateUntil) {
                this.pendingSleep = null;
                this.log.info(
                    `Schedule ${p.label}: not put to sleep, firmware update still in progress after ${TIMING.updateSleepMaxMs / 60000} min.`,
                );
                return;
            }
            p.until = this.now() + TIMING.sleepWaitMaxMs;
            return;
        }
        if (!m.reachable || m.status === 'sleeping' || m.status === 'shutting_down') {
            this.pendingSleep = null;
            return;
        }
        if (m.status && SLEEPABLE.includes(m.status)) {
            this.pendingSleep = null;
            try {
                await this.sleepAction();
                this.log.info(`Schedule ${p.label}: machine put to sleep at the end of the window.`);
            } catch (e) {
                this.log.warn(`Schedule ${p.label}: putting to sleep failed (${e.message}).`);
            }
            return;
        }
        if (this.now() >= p.until) {
            this.pendingSleep = null;
            this.log.info(`Schedule ${p.label}: not put to sleep, machine still busy (${m.status}).`);
        }
    }
}

module.exports = {
    DAY_SETS,
    DURATIONS,
    TIMING,
    parseTime,
    normalizeEntries,
    startsBetween,
    isStillDue,
    nextStart,
    describe,
    ScheduleRunner,
};
