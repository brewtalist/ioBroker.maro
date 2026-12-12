'use strict';

const path = require('node:path');
const { expect } = require('chai');
const { tests } = require('@iobroker/testing');
const { MaroSimulator, makeCertificate } = require('./lib/maroSimulator');
const { DEFAULT_FINGERPRINT } = require('../lib/constants');

const TOKEN = 'INTEGRATION-TOKEN';
const NS = 'maro-community.0';

const sleep = ms => new Promise(r => setTimeout(r, ms));

/**
 * Waits until a condition is true.
 *
 * @param {() => Promise<boolean>} fn - Condition
 * @param {number} timeoutMs - Maximum wait
 * @param {string} what - Description for the error
 */
async function waitFor(fn, timeoutMs, what) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
        if (await fn()) {
            return;
        }
        await sleep(200);
    }
    throw new Error(`Timeout waiting for ${what}`);
}

// Run integration tests - See https://github.com/ioBroker/testing for a detailed explanation and further options
tests.integration(path.join(__dirname, '..'), {
    defineAdditionalTests({ suite }) {
        /** @type {{cert: string, key: string, fingerprint: string}} */
        let good;
        /** @type {{cert: string, key: string, fingerprint: string}} */
        let other;
        /** @type {MaroSimulator} */
        let sim;

        const baseNative = () => ({
            host: '127.0.0.1',
            port: sim.port,
            token: TOKEN,
            certFingerprint: good.fingerprint,
            pollBrewSec: 1,
            pollAwakeSec: 2,
            pollSleepSec: 10,
            pollFaultSec: 10,
            minBrewSec: 3,
        });

        before(async function () {
            this.timeout(30000);
            good = await makeCertificate();
            other = await makeCertificate();
            sim = new MaroSimulator({ token: TOKEN, certificate: good });
            await sim.start();
        });

        after(async () => {
            await sim.stop();
        });

        suite('Not configured', getHarness => {
            it('starts, reports "unconfigured" and stays yellow', async function () {
                this.timeout(60000);
                const harness = getHarness();
                await harness.changeAdapterConfig('maro-community', { native: { host: '', token: '' } });
                await harness.startAdapterAndWait();
                await waitFor(
                    async () => (await harness.states.getStateAsync(`${NS}.status.state`))?.val === 'unconfigured',
                    15000,
                    'status unconfigured',
                );
                expect((await harness.states.getStateAsync(`${NS}.info.connection`)).val).to.equal(false);
                expect(harness.hasLog(/Not configured/, 'error')).to.equal(true);
                expect(sim.requests).to.equal(0);
            });
        });

        suite('Normal operation', getHarness => {
            let harness;
            const st = async id => (await harness.states.getStateAsync(`${NS}.${id}`)) || {};
            const write = (id, val) => harness.states.setStateAsync(`${NS}.${id}`, { val, ack: false });

            before(async function () {
                this.timeout(90000);
                sim.reset();
                harness = getHarness();
                await harness.changeAdapterConfig('maro-community', {
                    common: { loglevel: 'debug' },
                    native: baseNative(),
                });
                await harness.startAdapterAndWait(true);
            });

            it('connects, reads status and profiles', async function () {
                this.timeout(20000);
                await waitFor(async () => (await st('profile.activeName')).val === 'Espresso', 15000, 'profiles');
                expect((await st('info.connection')).val).to.equal(true);
                expect((await st('status.state')).val).to.equal('idle');
                expect((await st('status.awake')).val).to.equal(true);
                expect((await st('status.screenLocked')).val).to.equal(false);
                expect((await st('info.certificate')).val).to.equal('custom');
                const obj = await harness.objects.getObjectAsync(`${NS}.profile.active`);
                expect(obj.common.states).to.deep.equal({
                    '0/0/1': 'Roaster X · Blend A: Espresso',
                    '0/0/2': 'Roaster X · Blend A: Lungo',
                });
                expect(JSON.parse((await st('profile.list')).val)).to.have.length(2);
                // token stored encrypted
                const inst = await harness.objects.getObjectAsync('system.adapter.maro-community.0');
                expect(inst.native.token).to.not.equal(TOKEN);
            });

            it('writes states with quality "good" and logs request times', async function () {
                this.timeout(10000);
                expect((await st('info.certificate')).q).to.equal(0);
                expect((await st('status.state')).q).to.equal(0);
                expect(harness.hasLog(/GET \/api\/status: HTTP 200 in \d+ ms/, 'debug')).to.equal(true);
            });

            it('slows polling down on slow answers and returns to normal', async function () {
                this.timeout(90000);
                harness.clearLogs();
                sim.delayMs = 2500;
                await waitFor(
                    async () => harness.hasLog(/polling slowed down by factor 2/, 'debug'),
                    20000,
                    'slowed down',
                );
                sim.delayMs = 10;
                await waitFor(async () => harness.hasLog(/polling back to normal/, 'debug'), 60000, 'back to normal');
                expect((await st('info.connection')).val).to.equal(true);
            });

            it('puts the machine to sleep and wakes it up (screen locked)', async function () {
                this.timeout(20000);
                // status.awake and status.screenLocked are written a few ms after status.state
                await write('status.awake', false);
                await waitFor(
                    async () => {
                        const awake = await st('status.awake');
                        return (
                            (await st('status.state')).val === 'sleeping' && awake.val === false && awake.ack === true
                        );
                    },
                    10000,
                    'sleeping, acknowledged',
                );
                await write('status.awake', true);
                await waitFor(
                    async () => {
                        const awake = await st('status.awake');
                        return (
                            (await st('status.state')).val === 'preheated' &&
                            awake.val === true &&
                            awake.ack === true &&
                            (await st('status.screenLocked')).val === true
                        );
                    },
                    10000,
                    'preheated, acknowledged, screen locked',
                );
                expect(sim.log.filter(l => l.url === '/api/action').map(l => JSON.parse(l.body).action)).to.deep.equal([
                    'sleep',
                    'preheat',
                ]);
            });

            it('acknowledges a repeated command with the same value', async function () {
                this.timeout(10000);
                await write('status.awake', true);
                await waitFor(async () => (await st('status.awake')).ack === true, 8000, 'ack');
                expect((await st('status.awake')).val).to.equal(true);
            });

            it('selects a profile and rejects invalid or unknown ids', async function () {
                this.timeout(20000);
                await write('profile.active', '0/0/2');
                await waitFor(async () => (await st('profile.activeName')).val === 'Lungo', 10000, 'profile 0/0/2');
                expect((await st('profile.active')).ack).to.equal(true);
                expect(sim.active).to.equal('0/0/2');

                await write('profile.active', 'nonsense');
                await waitFor(async () => (await st('profile.active')).ack === true, 8000, 'reset invalid');
                expect((await st('profile.active')).val).to.equal('0/0/2');

                await write('profile.active', '9/9/9');
                await waitFor(async () => (await st('profile.active')).ack === true, 8000, 'reset unknown');
                expect((await st('profile.active')).val).to.equal('0/0/2');
                expect(sim.active).to.equal('0/0/2');
            });

            it('rejects a command while the machine is busy (409) and restores the state', async function () {
                this.timeout(15000);
                sim.busy = true;
                harness.clearLogs();
                await write('status.awake', false);
                await waitFor(async () => harness.hasLog(/machine busy \(409\)/, 'warn'), 10000, 'busy warning');
                await waitFor(async () => (await st('status.awake')).ack === true, 8000, 'ack');
                expect((await st('status.awake')).val).to.equal(true);
                sim.busy = false;
            });

            it('counts a brew and measures its duration', async function () {
                this.timeout(30000);
                const before = Number((await st('brew.count')).val || 0);
                sim.status = 'brewing';
                await waitFor(async () => (await st('brew.running')).val === true, 6000, 'brew running');
                const requestsAtStart = sim.requests;
                await sleep(5000);
                // polled about every second while brewing
                expect(sim.requests - requestsAtStart).to.be.within(3, 6);
                sim.status = 'idle';
                await waitFor(async () => (await st('brew.running')).val === false, 6000, 'brew finished');
                // brew.count is written last, a few ms after brew.running
                await waitFor(async () => (await st('brew.count')).val === before + 1, 5000, 'brew counted');
                const duration = (await st('brew.lastDuration')).val;
                expect(duration).to.be.within(4, 8);
                expect((await st('brew.lastStart')).val).to.be.above(Date.now() - 30000);
            });

            it('does not count a brewing phase shorter than the minimum', async function () {
                this.timeout(30000);
                const before = (await st('brew.count')).val;
                sim.status = 'brewing';
                await waitFor(async () => (await st('brew.running')).val === true, 6000, 'brew running');
                sim.status = 'idle';
                await waitFor(async () => (await st('brew.running')).val === false, 6000, 'brew finished');
                expect((await st('brew.count')).val).to.equal(before);
            });

            it('resets the brew counter', async function () {
                this.timeout(10000);
                await write('brew.countReset', true);
                await waitFor(async () => (await st('brew.count')).val === 0, 8000, 'counter reset');
            });

            it('reports a rejected token as "error" (not offline) and recovers', async function () {
                this.timeout(60000);
                harness.clearLogs();
                sim.token = 'CHANGED';
                await waitFor(async () => (await st('status.state')).val === 'error', 15000, 'status error');
                expect((await st('info.connection')).val).to.equal(false);
                expect((await st('status.awake')).val).to.equal(true); // unchanged
                expect((await st('info.lastError')).val).to.match(/401/);
                await sleep(12000); // one more retry
                expect(harness.getLogs('warn').filter(l => /401/.test(l.message))).to.have.length(1);
                expect(harness.hasLog(/switched off/)).to.equal(false);
                sim.token = TOKEN;
                // info.connection is written a few ms after status.state
                await waitFor(
                    async () => (await st('status.state')).val === 'idle' && (await st('info.connection')).val === true,
                    15000,
                    'recovered',
                );
            });

            it('ignores commands while in error state', async function () {
                this.timeout(30000);
                sim.token = 'CHANGED';
                await waitFor(async () => (await st('status.state')).val === 'error', 15000, 'status error');
                const actions = sim.log.filter(l => l.url === '/api/action').length;
                await write('status.awake', false);
                await waitFor(async () => (await st('status.awake')).ack === true, 8000, 'ack');
                expect((await st('status.awake')).val).to.equal(true);
                expect(sim.log.filter(l => l.url === '/api/action').length).to.equal(actions);
                sim.token = TOKEN;
                await waitFor(async () => (await st('status.state')).val === 'idle', 15000, 'recovered');
            });

            it('detects a switched-off machine and its return', async function () {
                this.timeout(90000);
                harness.clearLogs();
                const port = sim.port;
                await sim.stop();
                // status.awake is written a few ms after status.state
                await waitFor(
                    async () =>
                        (await st('status.state')).val === 'offline' && (await st('status.awake')).val === false,
                    45000,
                    'offline',
                );
                expect((await st('info.connection')).val).to.equal(false);
                expect(harness.getLogs('warn')).to.have.length(0);
                expect(harness.getLogs('info').filter(l => /unreachable/.test(l.message))).to.have.length(1);
                sim.port = port;
                await sim.start();
                // info.connection is written a few ms after status.state
                await waitFor(
                    async () => (await st('status.state')).val === 'idle' && (await st('info.connection')).val === true,
                    30000,
                    'back',
                );
                // the log line is written a few ms after the state change
                await waitFor(async () => harness.hasLog(/reachable again/, 'info'), 5000, 'log line');
            });

            it('answers the dialog: test connection', async function () {
                this.timeout(20000);
                await harness.enableSendTo();
                const ask = (cmd, msg) => new Promise(resolve => harness.sendTo(NS, cmd, msg, resolve));
                const ok = await ask('testConnection', {
                    host: '127.0.0.1',
                    port: String(sim.port),
                    token: TOKEN,
                    fingerprint: good.fingerprint,
                });
                expect(ok.result).to.match(/idle/);
                const wrongToken = await ask('testConnection', {
                    host: '127.0.0.1',
                    port: String(sim.port),
                    token: 'X',
                    fingerprint: good.fingerprint,
                });
                expect(wrongToken.error).to.match(/401/);
                const noToken = await ask('testConnection', {
                    host: '127.0.0.1',
                    token: '',
                    fingerprint: good.fingerprint,
                });
                expect(noToken.error).to.be.a('string');
            });

            it('answers the dialog: show, adopt and reset the certificate', async function () {
                this.timeout(20000);
                const ask = (cmd, msg) => new Promise(resolve => harness.sendTo(NS, cmd, msg, resolve));
                const shown = await ask('fetchCertificate', {
                    host: '127.0.0.1',
                    port: String(sim.port),
                    fingerprint: other.fingerprint,
                });
                // that no token is sent is verified in test/testMaroClient.js (no HTTP request at all)
                expect(shown.native._certFp.replace(/:/g, '')).to.equal(good.fingerprint.replace(/:/g, ''));
                expect(shown.native._certInfo).to.match(/MARO Model 1 REST API/);
                expect(shown.native._certConfirm).to.equal(false);
                expect(shown.native._certIsDefault).to.equal(false);

                const refused = await ask('adoptCertificate', {
                    fingerprint: shown.native._certFp,
                    confirmed: 'false',
                });
                expect(refused.error).to.be.a('string');
                const adopted = await ask('adoptCertificate', { fingerprint: shown.native._certFp, confirmed: 'true' });
                expect(adopted.native.certFingerprint).to.equal(shown.native._certFp);
                expect(adopted.native.certCustomSince).to.match(/^\d{4}-\d{2}-\d{2}$/);

                const standard = await ask('adoptCertificate', { fingerprint: DEFAULT_FINGERPRINT, confirmed: 'true' });
                expect(standard.error).to.be.a('string');

                const reset = await ask('resetCertificate', {});
                expect(reset.native.certFingerprint).to.equal(DEFAULT_FINGERPRINT);
                expect(reset.native.certCustomSince).to.equal('');
            });

            it('stops cleanly', async function () {
                this.timeout(20000);
                await harness.stopAdapter();
                const requests = sim.requests;
                await sleep(3000);
                expect(sim.requests).to.equal(requests);
            });
        });

        suite('Wrong certificate', getHarness => {
            it('does not send the token and reports error', async function () {
                this.timeout(60000);
                sim.reset();
                const harness = getHarness();
                await harness.changeAdapterConfig('maro-community', {
                    native: { ...baseNative(), certFingerprint: other.fingerprint },
                });
                await harness.startAdapterAndWait();
                await waitFor(
                    async () => (await harness.states.getStateAsync(`${NS}.status.state`))?.val === 'error',
                    15000,
                    'status error',
                );
                expect(sim.authSeen).to.equal(0);
                expect(harness.hasLog(/Certificate mismatch, token NOT sent/, 'warn')).to.equal(true);
                await harness.stopAdapter();
            });
        });

        suite('Brew already running at start', getHarness => {
            it('does not count a brew whose start was not observed', async function () {
                this.timeout(60000);
                sim.reset();
                sim.status = 'brewing';
                const harness = getHarness();
                await harness.changeAdapterConfig('maro-community', { native: baseNative() });
                await harness.startAdapterAndWait(true);
                const st = async id => (await harness.states.getStateAsync(`${NS}.${id}`)) || {};
                await waitFor(async () => (await st('brew.running')).val === true, 10000, 'brew running');
                await sleep(4500);
                sim.status = 'idle';
                await waitFor(async () => (await st('brew.running')).val === false, 6000, 'brew finished');
                expect(Number((await st('brew.count')).val || 0)).to.equal(0);
                await harness.stopAdapter();
            });
        });

        /** Start time on the next full minute at least 15 s from now, as HH:mm:ss (local time) */
        const nextMinute = () => {
            const t = new Date(Math.ceil((Date.now() + 15000) / 60000) * 60000);
            const p2 = n => String(n).padStart(2, '0');
            return { at: t.getTime(), time: `${p2(t.getHours())}:${p2(t.getMinutes())}:00` };
        };

        suite('Wake-up schedule with keep warm', getHarness => {
            let harness;
            let start;
            const st = async id => (await harness.states.getStateAsync(`${NS}.${id}`)) || {};
            const write = (id, val) => harness.states.setStateAsync(`${NS}.${id}`, { val, ack: false });

            before(async function () {
                this.timeout(60000);
                sim.reset();
                sim.status = 'sleeping';
                start = nextMinute();
                harness = getHarness();
                await harness.changeAdapterConfig('maro-community', {
                    native: {
                        ...baseNative(),
                        scheduleEnabled: true,
                        schedule: [
                            {
                                enabled: true,
                                days: 'daily',
                                time: start.time,
                                keepAwake: true,
                                duration: 10,
                                sleepAfter: true,
                            },
                            { enabled: true, days: 'nonsense', time: '07:00:00' },
                        ],
                    },
                });
                await harness.startAdapterAndWait(true);
            });

            it('reports the next start and ignores an invalid entry with a warning', async function () {
                this.timeout(15000);
                await waitFor(async () => (await st('schedule.next')).val === start.at, 12000, 'schedule.next');
                expect((await st('schedule.enabled')).val).to.equal(true);
                expect((await st('schedule.active')).val).to.equal(false);
                expect(harness.hasLog(/row 2: invalid days/, 'warn')).to.equal(true);
            });

            it('wakes the sleeping machine at the start time', async function () {
                this.timeout(120000);
                await waitFor(async () => sim.status === 'preheated', 100000, 'wake-up');
                expect(Date.now()).to.be.at.least(start.at);
                // schedule.current is written a few ms after schedule.active
                await waitFor(
                    async () =>
                        (await st('schedule.active')).val === true &&
                        /10 min/.test(String((await st('schedule.current')).val)),
                    15000,
                    'schedule.active and schedule.current',
                );
                await waitFor(async () => harness.hasLog(/machine woken up/, 'info'), 5000, 'log line');
            });

            it('wakes it again when it falls asleep during the window', async function () {
                this.timeout(90000);
                sim.status = 'sleeping';
                await waitFor(async () => sim.status === 'preheated', 80000, 'second wake-up');
                await waitFor(async () => harness.hasLog(/woken up again \(keep warm\)/, 'info'), 5000, 'log line');
            });

            it('respects a sleep command during the window', async function () {
                this.timeout(90000);
                await write('status.awake', false);
                await waitFor(async () => sim.status === 'sleeping', 10000, 'sleep');
                await sleep(55000);
                expect(sim.status).to.equal('sleeping');
                expect(harness.hasLog(/keeping warm paused/, 'info')).to.equal(true);
            });

            it('can be switched off via schedule.enabled without restart', async function () {
                this.timeout(30000);
                await write('schedule.enabled', false);
                await waitFor(async () => (await st('schedule.enabled')).ack === true, 10000, 'ack');
                // schedule.next is written a few ms after schedule.active
                await waitFor(
                    async () => (await st('schedule.active')).val === false && (await st('schedule.next')).val === 0,
                    15000,
                    'inactive, no next start',
                );
                await harness.stopAdapter();
            });
        });

        suite('Wake-up schedule skipped once', getHarness => {
            it('skips the next start and resets skipNext', async function () {
                this.timeout(150000);
                sim.reset();
                sim.status = 'sleeping';
                const start = nextMinute();
                const harness = getHarness();
                await harness.changeAdapterConfig('maro-community', {
                    native: {
                        ...baseNative(),
                        scheduleEnabled: true,
                        schedule: [{ enabled: true, days: 'daily', time: start.time }],
                    },
                });
                await harness.startAdapterAndWait(true);
                await harness.states.setStateAsync(`${NS}.schedule.skipNext`, { val: true, ack: false });
                await waitFor(
                    async () => (await harness.states.getStateAsync(`${NS}.schedule.skipNext`))?.ack === true,
                    10000,
                    'ack',
                );
                await waitFor(async () => Date.now() > start.at + 25000, 100000, 'start passed');
                expect(sim.status).to.equal('sleeping');
                expect((await harness.states.getStateAsync(`${NS}.schedule.skipNext`)).val).to.equal(false);
                expect(harness.hasLog(/skipped once/, 'info')).to.equal(true);
                await harness.stopAdapter();
            });
        });

        suite('Machine switched off at start', getHarness => {
            it('goes offline without warnings', async function () {
                this.timeout(60000);
                const harness = getHarness();
                await harness.changeAdapterConfig('maro-community', { native: { ...baseNative(), port: 1 } });
                await harness.startAdapterAndWait();
                await waitFor(
                    async () => (await harness.states.getStateAsync(`${NS}.status.state`))?.val === 'offline',
                    20000,
                    'offline',
                );
                expect(harness.getLogs('warn')).to.have.length(0);
                await harness.stopAdapter();
            });
        });
    },
});
