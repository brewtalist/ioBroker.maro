'use strict';

const { expect } = require('chai');
const PS = require('../lib/powerSwitch');
const { EventStreamRunner } = require('../lib/eventStream');

/** Errors as the client reports them (see the logs of firmware 2.2.1) */
const ERR = {
    reset: { kind: 'unreachable', code: 'ECONNRESET', message: 'ECONNRESET: aborted' },
    unavailable: { kind: 'unreachable', status: 503, message: 'HTTP 503 (service unavailable)' },
    refused: { kind: 'unreachable', code: 'ECONNREFUSED', message: 'connect ECONNREFUSED 192.168.200.17:443' },
    hostUnreachable: { kind: 'unreachable', code: 'EHOSTUNREACH', message: 'connect EHOSTUNREACH 192.168.200.17:443' },
    timeout: { kind: 'unreachable', message: 'Timeout after 10000 ms (event stream)' },
    noData: { kind: 'unreachable', message: 'No data for 150 s (event stream)' },
    auth: { kind: 'auth', status: 401, message: 'Token rejected (401)' },
};

describe('lib/powerSwitch', () => {
    describe('classification of failures', () => {
        it('recognises a stopping API and a machine that left the network', () => {
            expect(PS.isApiStop(ERR.unavailable)).to.equal(true);
            expect(PS.isNetworkLoss(ERR.unavailable)).to.equal(false);
            // a reset or a refused connection alone is no proof (e.g. the machine restarts its network)
            for (const e of [ERR.reset, ERR.refused]) {
                expect(PS.isApiStop(e), e.message).to.equal(false);
                expect(PS.isNetworkLoss(e), e.message).to.equal(false);
            }
            for (const e of [ERR.hostUnreachable, ERR.timeout]) {
                expect(PS.isNetworkLoss(e), e.message).to.equal(true);
                expect(PS.isApiStop(e), e.message).to.equal(false);
            }
            for (const e of [ERR.noData, ERR.auth]) {
                expect(PS.isNetworkLoss(e), e.message).to.equal(false);
                expect(PS.isApiStop(e), e.message).to.equal(false);
            }
        });
    });

    describe('SwitchOffDetector', () => {
        const machine = { status: 'idle', update: null };

        it('detects the switch-off seen with firmware 2.2.1: reset, 503, refused, then gone', () => {
            let t = 0;
            const d = new PS.SwitchOffDetector(() => t);
            expect(d.failure(ERR.reset, machine)).to.equal(null);
            expect(d.pending).to.equal(false);
            t += 1000;
            expect(d.failure(ERR.unavailable, machine)).to.equal(null);
            expect(d.pending).to.equal(true);
            t += 2000;
            expect(d.failure(ERR.refused, { status: null, update: null })).to.equal(null);
            t += 20000;
            // the status before the API stopped counts, not the unknown one afterwards
            expect(d.failure(ERR.hostUnreachable, { status: null, update: null })).to.deep.equal(machine);
            expect(d.pending).to.equal(false);
        });

        it('does not detect a reset connection followed by a lost machine', () => {
            let t = 0;
            const d = new PS.SwitchOffDetector(() => t);
            expect(d.failure(ERR.reset, machine)).to.equal(null);
            t += 10000;
            expect(d.failure(ERR.timeout, machine)).to.equal(null);
            expect(d.failure(ERR.hostUnreachable, machine)).to.equal(null);
        });

        it('does not detect a WLAN dropout (no data, then gone)', () => {
            let t = 0;
            const d = new PS.SwitchOffDetector(() => t);
            expect(d.failure(ERR.noData, machine)).to.equal(null);
            t += 3000;
            expect(d.failure(ERR.hostUnreachable, machine)).to.equal(null);
            t += 60000;
            expect(d.failure(ERR.hostUnreachable, machine)).to.equal(null);
            expect(d.pending).to.equal(false);
        });

        it('does not detect an API that stops while the machine stays in the network', () => {
            let t = 0;
            const d = new PS.SwitchOffDetector(() => t);
            d.failure(ERR.unavailable, machine);
            t += PS.POWER_TIMING.detectWindowMs + 1000;
            expect(d.pending).to.equal(false);
            expect(d.failure(ERR.hostUnreachable, machine)).to.equal(null);
        });

        it('starts again when the machine answered', () => {
            const d = new PS.SwitchOffDetector(() => 0);
            d.failure(ERR.unavailable, machine);
            d.reset();
            expect(d.failure(ERR.hostUnreachable, machine)).to.equal(null);
        });
    });

    describe('decide', () => {
        it('allows the power switch only after a status at rest and without firmware update', () => {
            for (const status of ['sleeping', 'idle', 'preheating', 'preheated']) {
                expect(PS.decide({ status, update: null }), status).to.equal('ready');
            }
            for (const status of ['brewing', 'cleaning', 'steaming', 'flushing', 'water_empty', 'panic', 'service']) {
                expect(PS.decide({ status, update: null }), status).to.equal('blockedStatus');
            }
            expect(PS.decide({ status: null, update: null })).to.equal('blockedStatus');
            expect(PS.decide({ status: 'some_new_status', update: null })).to.equal('blockedStatus');
            for (const update of ['downloading', 'ready', 'installing']) {
                expect(PS.decide({ status: 'idle', update }), update).to.equal('blockedUpdate');
            }
        });
    });

    describe('target data point and value', () => {
        const obj = common => /** @type {any} */ ({ type: 'state', common: { read: true, write: true, ...common } });

        it('offers true and false for a boolean, with the labels of the data point', () => {
            const t = PS.describeTarget(
                obj({ type: 'boolean', role: 'button', states: { true: 'press', false: 'off' } }),
            );
            expect(t).to.deep.include({ type: 'boolean', role: 'button' });
            expect(/** @type {any} */ (t).options).to.deep.equal([
                { value: 'true', label: 'true (press)' },
                { value: 'false', label: 'false (off)' },
            ]);
            expect(PS.parseValue(t, 'true')).to.deep.equal({ value: true });
            expect(PS.parseValue(t, 'false')).to.deep.equal({ value: false });
            expect(PS.parseValue(t, '1')).to.deep.equal({ error: 'psValueBoolean' });
            expect(PS.parseValue(t, '')).to.deep.equal({ error: 'psValueMissing' });
        });

        it('offers the value list of a number or string, also in the old string format', () => {
            const t = PS.describeTarget(obj({ type: 'number', states: '0:off;1:on' }));
            expect(/** @type {any} */ (t).options).to.deep.equal([
                { value: '0', label: '0 (off)' },
                { value: '1', label: '1 (on)' },
            ]);
            expect(PS.parseValue(t, '1')).to.deep.equal({ value: 1 });
            expect(PS.parseValue(t, '2')).to.deep.equal({ error: 'psValueNotListed' });
            const s = PS.describeTarget(obj({ type: 'string', states: { ON: 'switch on', OFF: 'switch off' } }));
            expect(PS.parseValue(s, 'ON')).to.deep.equal({ value: 'ON' });
        });

        it('checks a free number against minimum and maximum', () => {
            const t = PS.describeTarget(obj({ type: 'number', min: 0, max: 100 }));
            expect(/** @type {any} */ (t).options).to.deep.equal([]);
            expect(PS.parseValue(t, '50')).to.deep.equal({ value: 50 });
            expect(PS.parseValue(t, '2,5')).to.deep.equal({ value: 2.5 });
            expect(PS.parseValue(t, 'abc')).to.deep.equal({ error: 'psValueNumber' });
            expect(PS.parseValue(t, '-1')).to.deep.equal({ error: 'psValueMin', vars: { min: 0 } });
            expect(PS.parseValue(t, '101')).to.deep.equal({ error: 'psValueMax', vars: { max: 100 } });
        });

        it('treats mixed as string and rejects unusable data points', () => {
            expect(PS.parseValue(PS.describeTarget(obj({ type: 'mixed' })), ' press ')).to.deep.equal({
                value: 'press',
            });
            expect(PS.describeTarget(null)).to.deep.equal({ error: 'psNotFound' });
            expect(PS.describeTarget(/** @type {any} */ ({ type: 'channel', common: {} }))).to.deep.equal({
                error: 'psNotState',
            });
            expect(PS.describeTarget(obj({ type: 'boolean', write: false }))).to.deep.equal({ error: 'psReadOnly' });
            expect(PS.describeTarget(obj({ type: 'json' }))).to.deep.equal({
                error: 'psUnsupported',
                vars: { type: 'json' },
            });
            expect(PS.parseValue({ error: 'psNotFound' }, 'true')).to.deep.equal({ error: 'psNotFound' });
        });
    });

    describe('fixed reconnect delays of the stream runner', () => {
        const timers = () => {
            /** @type {{fn: () => void, ms: number}[]} */
            const due = [];
            return {
                due,
                setTimeout: (fn, ms) => {
                    const t = { fn, ms };
                    due.push(t);
                    return t;
                },
                clearTimeout: t => {
                    const i = due.indexOf(t);
                    if (i >= 0) {
                        due.splice(i, 1);
                    }
                },
            };
        };

        it('uses the override instead of the growing delay, but not for a slow retry', () => {
            const tm = timers();
            /** @type {number | null} */
            let fixed = null;
            let how = /** @type {'retry'|'slow'} */ ('retry');
            /** @type {any[]} */
            const streams = [];
            const runner = new EventStreamRunner({
                open: h => {
                    const s = { h, close: () => undefined };
                    streams.push(s);
                    return s;
                },
                timers: /** @type {any} */ (tm),
                minDelayMs: 1000,
                maxDelayMs: 60000,
                random: () => 1,
                onConnected: () => undefined,
                onEvent: () => undefined,
                onEnd: () => how,
                delayOverride: () => fixed,
            });
            runner.start();
            streams[0].h.onEnd({ kind: 'unreachable', message: 'x' });
            expect(tm.due[0].ms).to.equal(1000);
            // the override changes while waiting: the waiting attempt is planned again
            fixed = 10000;
            runner.reschedule();
            expect(tm.due).to.have.length(1);
            expect(tm.due[0].ms).to.equal(10000);
            tm.due.shift().fn();
            streams[1].h.onEnd({ kind: 'unreachable', message: 'x' });
            expect(tm.due[0].ms).to.equal(10000);
            tm.due.shift().fn();
            how = 'slow';
            streams[2].h.onEnd({ kind: 'auth', message: 'x' });
            expect(tm.due[0].ms).to.equal(60000);
            runner.stop();
        });
    });
});
