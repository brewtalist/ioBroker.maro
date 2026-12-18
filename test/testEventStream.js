'use strict';

const { expect } = require('chai');
const { EventStreamParser } = require('../lib/sseParser');
const { EventStreamRunner } = require('../lib/eventStream');

describe('lib/sseParser', () => {
    const parseAll = chunks => {
        const p = new EventStreamParser();
        return chunks.flatMap(c => p.feed(Buffer.from(c, 'utf8')));
    };

    it('parses events with LF, CRLF and CR line ends', () => {
        const lf = parseAll(['event: status\ndata: {"status":"idle"}\n\n']);
        const crlf = parseAll(['event: status\r\ndata: {"status":"idle"}\r\n\r\n']);
        const cr = parseAll(['event: status\rdata: {"status":"idle"}\r\r']);
        for (const evs of [lf, crlf, cr]) {
            expect(evs).to.have.length(1);
            expect(evs[0]).to.include({ event: 'status', data: '{"status":"idle"}' });
        }
    });

    it('joins chunks split anywhere, also inside a UTF-8 character and a CRLF', () => {
        const text = 'event: profiles\r\ndata: {"name":"Kaffeerösterei"}\r\n\r\n';
        const bytes = Buffer.from(text, 'utf8');
        const p = new EventStreamParser();
        const evs = [];
        for (let i = 0; i < bytes.length; i++) {
            evs.push(...p.feed(bytes.subarray(i, i + 1)));
        }
        expect(evs).to.have.length(1);
        expect(JSON.parse(evs[0].data).name).to.equal('Kaffeerösterei');
    });

    it('ignores comments, a leading BOM and events without data', () => {
        const evs = parseAll(['﻿: keep-alive\n\nevent: x\n\n', 'data: a\ndata: b\n\n']);
        expect(evs).to.have.length(1);
        expect(evs[0]).to.include({ event: 'message', data: 'a\nb' });
    });

    it('waits for the empty line before it reports an event', () => {
        const p = new EventStreamParser();
        expect(p.feed(Buffer.from('event: status\ndata: 1\n'))).to.have.length(0);
        expect(p.feed(Buffer.from('\n'))).to.have.length(1);
    });

    it('reads the reconnection time and the event id', () => {
        const p = new EventStreamParser();
        const evs = p.feed(Buffer.from('retry: 5000\nid: 7\ndata: x\n\nretry: abc\n\n'));
        expect(p.retry).to.equal(5000);
        expect(evs[0].id).to.equal('7');
    });
});

describe('lib/eventStream', () => {
    /** Timers that run nothing by themselves: due timers are fired with run() */
    const fakeTimers = () => {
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
            run() {
                const t = due.shift();
                if (t) {
                    t.fn();
                }
                return t;
            },
        };
    };

    /**
     * @param {object} [o] - Options
     * @param {() => number} [o.random] - Random number
     * @param {(err: any, wasConnected: boolean) => 'retry'|'slow'|'stop'} [o.onEnd] - Decision
     */
    const setup = (o = {}) => {
        const timers = fakeTimers();
        /** @type {any[]} */
        const streams = [];
        const seen = [];
        const runner = new EventStreamRunner({
            open: handlers => {
                const s = { handlers, closed: false, close: () => (s.closed = true) };
                streams.push(s);
                return s;
            },
            timers: /** @type {any} */ (timers),
            minDelayMs: 1000,
            maxDelayMs: 60000,
            random: o.random || (() => 1),
            onConnected: () => seen.push('connected'),
            onEvent: ev => seen.push(ev.event),
            onEnd: o.onEnd || (() => 'retry'),
        });
        return { runner, timers, streams, seen };
    };
    const end = (s, kind = 'unreachable') => s.handlers.onEnd({ kind, message: kind });
    const ev = (s, event = 'status') => s.handlers.onEvent({ event, data: '{}', id: '' });

    it('waits 1, 2, 4 ... up to 60 s like the MARO library and resets after the first event', () => {
        const { runner, timers, streams, seen } = setup();
        runner.start();
        const delays = [];
        for (let i = 0; i < 9; i++) {
            end(streams[streams.length - 1]);
            delays.push(timers.due[0].ms);
            timers.run();
        }
        expect(delays).to.deep.equal([1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000]);
        ev(streams[streams.length - 1]);
        ev(streams[streams.length - 1], 'profiles');
        expect(seen).to.deep.equal(['connected', 'status', 'profiles']);
        end(streams[streams.length - 1]);
        expect(timers.due[0].ms).to.equal(1000);
    });

    it('spreads the delay between 50 and 100 %', () => {
        const low = setup({ random: () => 0 });
        low.runner.start();
        end(low.streams[0]);
        expect(low.timers.due[0].ms).to.equal(500);
        const mid = setup({ random: () => 0.5 });
        mid.runner.start();
        end(mid.streams[0]);
        expect(mid.timers.due[0].ms).to.equal(750);
    });

    it('waits the maximum after "slow" and stops after "stop"', () => {
        let how = /** @type {'slow'|'stop'} */ ('slow');
        const { runner, timers, streams } = setup({ onEnd: () => how });
        runner.start();
        end(streams[0], 'auth');
        expect(timers.due[0].ms).to.equal(60000);
        timers.run();
        how = 'stop';
        end(streams[1], 'request');
        expect(timers.due).to.have.length(0);
        expect(runner.running).to.equal(false);
    });

    it('tells whether the stream had delivered an event before it ended', () => {
        /** @type {boolean[]} */
        const was = [];
        const { runner, timers, streams } = setup({
            onEnd: (err, wasConnected) => {
                was.push(wasConnected);
                return 'retry';
            },
        });
        runner.start();
        ev(streams[0]);
        end(streams[0]);
        timers.run();
        end(streams[1]);
        expect(was).to.deep.equal([true, false]);
    });

    it('closes the stream and the pending attempt on stop and ignores late callbacks', () => {
        const { runner, timers, streams, seen } = setup();
        runner.start();
        end(streams[0]);
        expect(timers.due).to.have.length(1);
        runner.stop();
        expect(timers.due).to.have.length(0);
        runner.start();
        runner.stop();
        expect(streams[1].closed).to.equal(true);
        ev(streams[1]);
        end(streams[1]);
        expect(seen).to.deep.equal([]);
        expect(timers.due).to.have.length(0);
    });

    it('stops if no timer can be started (adapter stopping)', () => {
        const { runner, timers, streams } = setup();
        timers.setTimeout = () => undefined;
        runner.start();
        end(streams[0]);
        expect(runner.running).to.equal(false);
    });
});
