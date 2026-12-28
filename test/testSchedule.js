'use strict';

const { expect } = require('chai');
const S = require('../lib/schedule');

/** Local time helper: 2026-12-14 is a Monday */
const at = (y, mo, d, h, mi, s = 0) => new Date(y, mo - 1, d, h, mi, s, 0).getTime();
const MON = (h, mi, s) => at(2026, 12, 14, h, mi, s);

/** Fake machine + clock around a ScheduleRunner */
function setup(rows, { status = 'sleeping', reachable = true, start = MON(6, 0), powerOn, powerOnWaitMs } = {}) {
    const env = {
        t: start,
        machine: { reachable, status },
        wakes: 0,
        sleeps: 0,
        failWake: 0,
        failSleep: false,
        skipConsumed: 0,
        logs: [],
        /** @type {Array<string[]>} calls of the cup tray callbacks */
        cup: [],
    };
    const runner = new S.ScheduleRunner({
        now: () => env.t,
        lang: 'de',
        log: {
            info: m => env.logs.push(['info', m]),
            warn: m => env.logs.push(['warn', m]),
            debug: () => undefined,
        },
        getMachine: () => ({ ...env.machine }),
        refresh: async () => undefined,
        wake: async () => {
            if (env.failWake > 0) {
                env.failWake--;
                throw new Error('busy (409)');
            }
            env.wakes++;
            env.machine.status = 'preheated';
        },
        sleep: async () => {
            if (env.failSleep) {
                throw new Error('busy (409)');
            }
            env.sleeps++;
            env.machine.status = 'sleeping';
        },
        onSkipConsumed: () => env.skipConsumed++,
        powerOn,
        powerOnWaitMs,
        cupTrayStart: async (entry, label) => {
            env.cup.push(['start', label, env.machine.status]);
        },
        cupTrayEnd: async label => {
            env.cup.push(['end', label]);
        },
    });
    const { entries, problems } = S.normalizeEntries(rows);
    runner.setEntries(entries);
    runner.setEnabled(true);
    env.runner = runner;
    env.problems = problems;
    /** advance the clock in 10-s ticks */
    env.run = async ms => {
        const end = env.t + ms;
        while (env.t < end) {
            env.t = Math.min(end, env.t + 10000);
            await runner.tick();
        }
    };
    return env;
}

describe('lib/schedule', () => {
    describe('parsing and validation', () => {
        it('parses times', () => {
            expect(S.parseTime('06:30')).to.deep.equal({ h: 6, m: 30 });
            expect(S.parseTime('6:05:00')).to.deep.equal({ h: 6, m: 5 });
            expect(S.parseTime('24:00')).to.equal(null);
            expect(S.parseTime('')).to.equal(null);
            expect(S.parseTime('abc')).to.equal(null);
        });

        it('validates rows, skips disabled ones and ignores duration without keep warm', () => {
            const { entries, problems } = S.normalizeEntries([
                { enabled: true, days: 'mon-fri', time: '06:30', keepAwake: true, duration: 20, sleepAfter: true },
                { enabled: false, days: 'daily', time: '07:00' },
                { enabled: true, days: 'nonsense', time: '07:00' },
                { enabled: true, days: 'sat', time: '' },
                { enabled: true, days: 'sun', time: '09:15', keepAwake: false, duration: 60, sleepAfter: true },
            ]);
            expect(entries).to.have.length(2);
            expect(entries[0]).to.include({ index: 1, keepAwake: true, durationMin: 20, sleepAfter: true });
            expect(entries[1]).to.include({ index: 5, keepAwake: false, durationMin: 0, sleepAfter: false });
            expect(problems).to.have.length(2);
        });

        it('accepts a table stored as object with numeric keys', () => {
            const { entries } = S.normalizeEntries({
                1: { days: 'sun', time: '08:00' },
                0: { days: 'daily', time: '07:00' },
            });
            expect(entries.map(e => e.days)).to.deep.equal(['daily', 'sun']);
        });

        it('describes entries in German and English', () => {
            const { entries } = S.normalizeEntries([
                { days: 'mon-fri', time: '06:30', keepAwake: true, duration: 30 },
                { days: 'sat-sun', time: '9:05' },
            ]);
            expect(S.describe(entries[0], 'de')).to.equal('Mo–Fr 06:30, warm halten 30 min');
            expect(S.describe(entries[1], 'en')).to.equal('Sat+Sun 09:05');
        });

        it('finds starts by weekday, including the day before for windows past midnight', () => {
            const { entries } = S.normalizeEntries([{ days: 'mon-fri', time: '06:30' }]);
            // Saturday morning: no start
            expect(S.startsBetween(entries, at(2026, 12, 19, 6, 0), at(2026, 12, 19, 7, 0))).to.have.length(0);
            // Monday morning
            expect(S.startsBetween(entries, MON(6, 0), MON(7, 0))).to.have.length(1);
            // next start from Friday evening is Monday 06:30
            expect(S.nextStart(entries, at(2026, 12, 18, 20, 0)).start).to.equal(MON(6, 30) + 7 * 86400000);
        });
    });

    describe('runner', () => {
        it('wakes a sleeping machine at the start time', async () => {
            const env = setup([{ days: 'mon-fri', time: '06:30' }]);
            await env.run(29 * 60000);
            expect(env.wakes).to.equal(0);
            await env.run(2 * 60000);
            expect(env.wakes).to.equal(1);
            expect(env.runner.view().active).to.equal(false); // wake-only entries have no window
        });

        it('does nothing on other days', async () => {
            const env = setup([{ days: 'sat-sun', time: '06:30' }]);
            await env.run(60 * 60000);
            expect(env.wakes).to.equal(0);
        });

        it('misses the entry if the machine is not reachable at the start', async () => {
            const env = setup([{ days: 'daily', time: '06:30', keepAwake: true, duration: 30 }], { reachable: false });
            await env.run(31 * 60000);
            env.machine.reachable = true; // switched on later
            await env.run(10 * 60000);
            expect(env.wakes).to.equal(0);
            expect(env.runner.view().active).to.equal(false);
            expect(env.logs.some(l => /missed/.test(l[1]))).to.equal(true);
        });

        describe('switching on via the power switch', () => {
            it('waits for the machine switched on at the start, then wakes it and opens the window', async () => {
                let presses = 0;
                const env = setup([{ days: 'daily', time: '06:30', keepAwake: true, duration: 30 }], {
                    reachable: false,
                    powerOn: async () => {
                        presses++;
                        return true;
                    },
                    powerOnWaitMs: 230000,
                });
                await env.run(31 * 60000 - 60000); // 06:30
                expect(presses).to.equal(1);
                expect(env.wakes).to.equal(0);
                expect(env.logs.some(l => /switched on via its power switch/.test(l[1]))).to.equal(true);
                await env.run(90000); // the machine started
                env.machine.reachable = true;
                await env.run(10000);
                expect(env.wakes).to.equal(1);
                expect(presses).to.equal(1);
                // the window keeps its end (start + 30 min), the late wake-up does not extend it
                expect(env.runner.view().active).to.equal(true);
                await env.run(28 * 60000); // 06:59:40
                expect(env.runner.view().active).to.equal(true);
                await env.run(60000); // 07:00:40
                expect(env.runner.view().active).to.equal(false);
            });

            it('gives up if the machine is not reachable within the wait time', async () => {
                const env = setup([{ days: 'daily', time: '06:30' }], {
                    reachable: false,
                    powerOn: async () => true,
                    powerOnWaitMs: 230000,
                });
                await env.run(31 * 60000 - 60000);
                await env.run(240000);
                env.machine.reachable = true;
                await env.run(60000);
                expect(env.wakes).to.equal(0);
                expect(env.logs.some(l => /not reachable after switching it on/.test(l[1]))).to.equal(true);
            });

            it('misses the start if the power switch is not used', async () => {
                const env = setup([{ days: 'daily', time: '06:30' }], {
                    reachable: false,
                    powerOn: async () => false,
                    powerOnWaitMs: 230000,
                });
                await env.run(31 * 60000);
                env.machine.reachable = true;
                await env.run(5 * 60000);
                expect(env.wakes).to.equal(0);
                expect(env.logs.some(l => /missed, machine not reachable at the start time/.test(l[1]))).to.equal(true);
            });

            it('does not press the power switch while the machine is reachable', async () => {
                let presses = 0;
                const env = setup([{ days: 'daily', time: '06:30' }], {
                    powerOn: async () => {
                        presses++;
                        return true;
                    },
                    powerOnWaitMs: 230000,
                });
                await env.run(31 * 60000);
                expect(presses).to.equal(0);
                expect(env.wakes).to.equal(1);
            });
        });

        it('does not wake a machine that is already awake', async () => {
            const env = setup([{ days: 'daily', time: '06:30' }], { status: 'idle' });
            await env.run(31 * 60000);
            expect(env.wakes).to.equal(0);
        });

        it('repeats a failed wake-up after 1 min, at most 3 times', async () => {
            const env = setup([{ days: 'daily', time: '06:30' }]);
            env.failWake = 2;
            await env.run(30 * 60000 + 10000); // start
            expect(env.wakes).to.equal(0);
            await env.run(65000);
            expect(env.wakes).to.equal(0); // 2nd attempt failed
            await env.run(65000);
            expect(env.wakes).to.equal(1); // 3rd attempt
            const env2 = setup([{ days: 'daily', time: '06:30' }]);
            env2.failWake = 5;
            await env2.run(40 * 60000);
            expect(env2.wakes).to.equal(0);
            expect(env2.logs.filter(l => l[0] === 'warn')).to.have.length(1);
        });

        it('keeps the machine awake during the window and puts it to sleep afterwards', async () => {
            const env = setup([{ days: 'mon-fri', time: '06:30', keepAwake: true, duration: 20, sleepAfter: true }]);
            await env.run(30 * 60000 + 10000);
            expect(env.wakes).to.equal(1);
            const v = env.runner.view();
            expect(v.active).to.equal(true);
            expect(v.current).to.equal('Mo–Fr 06:30, warm halten 20 min');
            env.machine.status = 'sleeping'; // power management
            await env.run(40000);
            expect(env.wakes).to.equal(2);
            await env.run(20 * 60000);
            expect(env.sleeps).to.equal(1);
            expect(env.runner.view().active).to.equal(false);
            expect(env.runner.view().current).to.equal('keiner');
        });

        it('does not wake again faster than every 30 s', async () => {
            const env = setup([{ days: 'daily', time: '06:30', keepAwake: true, duration: 10 }]);
            await env.run(30 * 60000 + 10000);
            env.machine.status = 'sleeping';
            await env.run(10000);
            env.machine.status = 'sleeping';
            await env.run(10000);
            env.machine.status = 'sleeping';
            await env.run(10000);
            expect(env.wakes).to.be.at.most(3);
        });

        it('respects a sleep command during the window', async () => {
            const env = setup([{ days: 'daily', time: '06:30', keepAwake: true, duration: 30, sleepAfter: true }]);
            await env.run(30 * 60000 + 10000);
            expect(env.wakes).to.equal(1);
            env.machine.status = 'sleeping';
            env.runner.userSlept();
            await env.run(35 * 60000);
            expect(env.wakes).to.equal(1);
            expect(env.sleeps).to.equal(0);
        });

        it('waits for an activity to finish before putting the machine to sleep', async () => {
            const env = setup([{ days: 'daily', time: '06:30', keepAwake: true, duration: 10, sleepAfter: true }]);
            await env.run(30 * 60000 + 10000);
            env.machine.status = 'brewing';
            await env.run(10 * 60000);
            expect(env.sleeps).to.equal(0);
            env.machine.status = 'idle';
            await env.run(20000);
            expect(env.sleeps).to.equal(1);
        });

        it('gives up putting to sleep after 15 min of activity', async () => {
            const env = setup([{ days: 'daily', time: '06:30', keepAwake: true, duration: 10, sleepAfter: true }]);
            await env.run(30 * 60000 + 10000);
            env.machine.status = 'steaming';
            await env.run(27 * 60000);
            env.machine.status = 'idle';
            await env.run(60000);
            expect(env.sleeps).to.equal(0);
        });

        it('runs past midnight on the day of the start', async () => {
            // Sunday 23:50 + 20 min, Sunday entry
            const env = setup([{ days: 'sun', time: '23:50', keepAwake: true, duration: 20, sleepAfter: true }], {
                start: at(2026, 12, 13, 23, 40),
            });
            await env.run(11 * 60000);
            expect(env.wakes).to.equal(1);
            env.machine.status = 'sleeping';
            await env.run(60000);
            expect(env.wakes).to.equal(2); // still kept awake after midnight (Monday 00:01)
            await env.run(20 * 60000);
            expect(env.sleeps).to.equal(1);
        });

        it('skips the next start once', async () => {
            const env = setup([{ days: 'daily', time: '06:30' }]);
            env.runner.setSkipNext(true);
            await env.run(31 * 60000);
            expect(env.wakes).to.equal(0);
            expect(env.skipConsumed).to.equal(1);
            await env.run(24 * 3600000);
            expect(env.wakes).to.equal(1);
        });

        it('does not wake late after a jump of the clock', async () => {
            const env = setup([{ days: 'mon-fri', time: '06:30' }]);
            await env.run(10000);
            env.t += 9 * 3600000; // clock jumps from 06:00 to 15:00
            await env.runner.tick();
            expect(env.wakes).to.equal(0);
            expect(env.logs.some(([, m]) => m.includes('missed') && m.includes('too late'))).to.equal(true);
        });

        it('still wakes a few minutes late, e.g. after a short pause of the system', async () => {
            const env = setup([{ days: 'mon-fri', time: '06:30' }]);
            await env.run(10000);
            env.t = MON(6, 33);
            await env.runner.tick();
            expect(env.wakes).to.equal(1);
        });

        it('joins a keep-warm window that is still running after a jump of the clock', async () => {
            const env = setup([{ days: 'mon-fri', time: '06:30', keepAwake: true, duration: 60 }]);
            await env.run(10000);
            env.t = MON(7, 0);
            await env.runner.tick();
            expect(env.wakes).to.equal(1);
            expect(env.runner.view().active).to.equal(true);
        });

        it('does nothing while disabled and reports no next start', async () => {
            const env = setup([{ days: 'daily', time: '06:30' }]);
            env.runner.setEnabled(false);
            await env.run(31 * 60000);
            expect(env.wakes).to.equal(0);
            expect(env.runner.view().next).to.equal(0);
        });

        it('reports the next start', () => {
            const env = setup([
                { days: 'daily', time: '07:00' },
                { days: 'mon', time: '06:45' },
            ]);
            expect(env.runner.view().next).to.equal(MON(6, 45));
        });
    });
    describe('cup tray', () => {
        it('reads the column and describes it', () => {
            const { entries } = S.normalizeEntries([
                { days: 'daily', time: '06:30', cupTray: 'activate' },
                { days: 'daily', time: '07:00', cupTray: 'machine' },
                { days: 'daily', time: '08:00' },
            ]);
            expect(entries.map(e => e.cupTray)).to.deep.equal([true, false, false]);
            expect(S.describe(entries[0], 'de')).to.equal('täglich 06:30, Tassenheizung');
            expect(S.describe(entries[0], 'en')).to.equal('daily 06:30, cup tray');
        });

        it('starts the cup tray after the wake-up', async () => {
            const env = setup([{ days: 'daily', time: '06:30', cupTray: 'activate' }]);
            await env.run(31 * 60000);
            expect(env.wakes).to.equal(1);
            expect(env.cup).to.deep.equal([['start', 'daily 06:30, cup tray', 'preheated']]);
        });

        it('starts the cup tray also when the machine is already awake, not for entries without it', async () => {
            const env = setup(
                [
                    { days: 'daily', time: '06:30', cupTray: 'activate' },
                    { days: 'daily', time: '06:40' },
                ],
                { status: 'idle' },
            );
            await env.run(45 * 60000);
            expect(env.wakes).to.equal(0);
            expect(env.cup).to.deep.equal([['start', 'daily 06:30, cup tray', 'idle']]);
        });

        it('ends the cup tray with the keep-warm window', async () => {
            const env = setup([{ days: 'daily', time: '06:30', cupTray: 'activate', keepAwake: true, duration: 20 }]);
            await env.run(45 * 60000);
            expect(env.cup.map(c => c[0])).to.deep.equal(['start']);
            await env.run(10 * 60000);
            expect(env.cup.map(c => c[0])).to.deep.equal(['start', 'end']);
        });

        it('ends it only after the last overlapping window with cup tray', async () => {
            const env = setup([
                { days: 'daily', time: '06:30', cupTray: 'activate', keepAwake: true, duration: 20 },
                { days: 'daily', time: '06:40', cupTray: 'activate', keepAwake: true, duration: 30 },
            ]);
            await env.run(55 * 60000);
            expect(env.cup.map(c => c[0])).to.deep.equal(['start', 'start']);
            await env.run(20 * 60000);
            expect(env.cup.map(c => c[0])).to.deep.equal(['start', 'start', 'end']);
        });

        it('reports a running cup tray window when the schedule is switched off', async () => {
            const env = setup([{ days: 'daily', time: '06:30', cupTray: 'activate', keepAwake: true, duration: 30 }]);
            await env.run(35 * 60000);
            expect(env.runner.setEnabled(false)).to.equal(true);
            expect(env.runner.setEnabled(false)).to.equal(false);
        });

        it('keeps the schedule running if the cup tray fails', async () => {
            const env = setup([{ days: 'daily', time: '06:30', cupTray: 'activate' }]);
            env.runner.cupTrayStart = async () => {
                throw new Error('broken');
            };
            await env.run(31 * 60000);
            expect(env.wakes).to.equal(1);
            expect(env.logs.some(([lvl, m]) => lvl === 'warn' && m.includes('cup tray failed (broken)'))).to.equal(
                true,
            );
        });

        it('does not start the cup tray for a skipped start', async () => {
            const env = setup([{ days: 'daily', time: '06:30', cupTray: 'activate' }]);
            env.runner.setSkipNext(true);
            await env.run(31 * 60000);
            expect(env.cup).to.deep.equal([]);
        });
    });
    describe('firmware update', () => {
        const has = (env, re, lvl = 'info') => env.logs.some(([l, m]) => l === lvl && re.test(m));

        it('lets a start wait for the end of the update and wakes the machine then', async () => {
            const env = setup([{ days: 'daily', time: '06:30' }]);
            env.machine.update = 'downloading';
            await env.run(30 * 60000); // 06:30
            expect(env.wakes).to.equal(0);
            expect(
                has(
                    env,
                    /firmware update in progress \(downloading\), wake-up waits until it has finished, at most until 06:40/,
                ),
            ).to.equal(true);
            await env.run(4 * 60000); // 06:34
            env.machine.update = null;
            await env.run(10000);
            expect(env.wakes).to.equal(1);
            expect(has(env, /firmware update no longer in progress, wake-up follows/)).to.equal(true);
        });

        it('drops the start 10 min after the start time if the update is still running', async () => {
            const env = setup([{ days: 'daily', time: '06:30', keepAwake: true, duration: 30, cupTray: 'activate' }]);
            env.machine.update = 'installing';
            env.machine.reachable = false; // the machine restarts for the installation
            await env.run(41 * 60000); // 06:41
            expect(env.wakes).to.equal(0);
            expect(
                has(env, /missed, firmware update still in progress \(installing\) 10 min after the start time/),
            ).to.equal(true);
            env.machine.update = null;
            env.machine.reachable = true;
            await env.run(5 * 60000);
            expect(env.wakes).to.equal(0); // keeping warm does not start the entry afterwards
            expect(env.runner.view().active).to.equal(false);
            expect(env.cup).to.deep.equal([]);
        });

        it('waits for an update that started while waiting for the power switch', async () => {
            const env = setup([{ days: 'daily', time: '06:30' }], {
                reachable: false,
                powerOn: async () => true,
                powerOnWaitMs: 230000,
            });
            await env.run(30 * 60000); // 06:30, switched on
            env.machine.reachable = true;
            env.machine.update = 'downloading';
            await env.run(10000);
            expect(env.wakes).to.equal(0);
            env.machine.update = null;
            await env.run(10000);
            expect(env.wakes).to.equal(1);
        });

        it('holds a repeated wake-up during the update', async () => {
            const env = setup([{ days: 'daily', time: '06:30' }]);
            env.failWake = 1;
            await env.run(30 * 60000); // 06:30: fails, retry in 1 min
            env.machine.update = 'downloading';
            await env.run(2 * 60000);
            expect(env.wakes).to.equal(0);
            expect(has(env, /firmware update in progress \(downloading\), wake-up waits\./)).to.equal(true);
            env.machine.update = null;
            await env.run(10000);
            expect(env.wakes).to.equal(1);
        });

        it('pauses keeping warm during the update and continues afterwards', async () => {
            const env = setup([{ days: 'daily', time: '06:30', keepAwake: true, duration: 30 }]);
            await env.run(30 * 60000); // woken at 06:30
            expect(env.wakes).to.equal(1);
            env.machine.update = 'downloading';
            env.machine.status = 'sleeping';
            await env.run(3 * 60000);
            expect(env.wakes).to.equal(1);
            expect(has(env, /keeping warm paused, firmware update in progress \(downloading\)/)).to.equal(true);
            env.machine.update = null;
            await env.run(10000);
            expect(env.wakes).to.equal(2);
            expect(has(env, /firmware update no longer in progress, keeping warm continues/)).to.equal(true);
        });

        it('puts the machine to sleep at the end of the window only after the update', async () => {
            const env = setup([{ days: 'daily', time: '06:30', keepAwake: true, duration: 10, sleepAfter: true }]);
            await env.run(30 * 60000); // woken at 06:30
            env.machine.update = 'installing';
            await env.run(11 * 60000); // window ended 06:40
            expect(env.sleeps).to.equal(0);
            expect(has(env, /putting to sleep waits until the firmware update \(installing\) has finished/)).to.equal(
                true,
            );
            await env.run(20 * 60000); // longer than the normal 15 min wait
            expect(env.sleeps).to.equal(0);
            env.machine.update = null;
            env.machine.status = 'idle';
            await env.run(10000);
            expect(env.sleeps).to.equal(1);
        });

        it('gives up putting to sleep if the update does not finish within 60 min', async () => {
            const env = setup([{ days: 'daily', time: '06:30', keepAwake: true, duration: 10, sleepAfter: true }]);
            await env.run(30 * 60000);
            env.machine.update = 'installing';
            await env.run(75 * 60000);
            expect(has(env, /not put to sleep, firmware update still in progress after 60 min/)).to.equal(true);
            env.machine.update = null;
            await env.run(60000);
            expect(env.sleeps).to.equal(0);
        });
    });
});
