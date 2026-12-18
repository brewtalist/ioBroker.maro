'use strict';

/**
 * Parser for server-sent events (text/event-stream) as specified by WHATWG:
 * https://html.spec.whatwg.org/multipage/server-sent-events.html#event-stream-interpretation
 *
 * Port of the parser of the MARO python library maro-api (src/maro_api/sse.py,
 * https://github.com/MARO-COFFEE/maro-python-api), published under the following license:
 *
 * MIT License
 *
 * Copyright (c) 2026 MARO Coffee Engineering GmbH and the respective collaborators
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

const LINE_END = /\r\n|\r|\n/g;

/**
 * @typedef {object} ServerSentEvent
 * @property {string} event - Event name ("message" if the stream sends none)
 * @property {string} data - Data lines joined with "\n"
 * @property {string} id - Last event id
 */

/** Incremental parser: feed() the received chunks, it returns the completed events */
class EventStreamParser {
    /** Creates an empty parser for one stream */
    constructor() {
        this.decoder = new TextDecoder('utf-8', { fatal: false });
        this.started = false;
        this.pending = '';
        this.skipLf = false;
        this.event = '';
        /** @type {string[]} */
        this.data = [];
        this.lastEventId = '';
        /** @type {number | null} reconnection time requested by the server (not used by the adapter) */
        this.retry = null;
    }

    /**
     * Feeds a chunk of the stream.
     *
     * @param {Buffer | Uint8Array | string} chunk - Received bytes (or text)
     * @returns {ServerSentEvent[]} Events completed by this chunk
     */
    feed(chunk) {
        let text = typeof chunk === 'string' ? chunk : this.decoder.decode(chunk, { stream: true });
        if (!this.started && text) {
            this.started = true;
            if (text.startsWith('﻿')) {
                text = text.slice(1);
            }
        }
        if (this.skipLf && text) {
            this.skipLf = false;
            if (text.startsWith('\n')) {
                text = text.slice(1);
            }
        }
        const buffer = this.pending + text;
        /** @type {ServerSentEvent[]} */
        const events = [];
        let start = 0;
        LINE_END.lastIndex = 0;
        let m;
        while ((m = LINE_END.exec(buffer)) !== null) {
            if (m[0] === '\r' && m.index + 1 === buffer.length) {
                // a CR ending the chunk may be the first half of a CRLF
                this.skipLf = true;
            }
            const ev = this.line(buffer.slice(start, m.index));
            if (ev) {
                events.push(ev);
            }
            start = m.index + m[0].length;
        }
        this.pending = buffer.slice(start);
        return events;
    }

    /**
     * @param {string} line - One line without line end
     * @returns {ServerSentEvent | null} Completed event (empty line) or null
     */
    line(line) {
        if (!line) {
            return this.dispatch();
        }
        if (line.startsWith(':')) {
            return null; // comment
        }
        const colon = line.indexOf(':');
        const name = colon < 0 ? line : line.slice(0, colon);
        let value = colon < 0 ? '' : line.slice(colon + 1);
        if (value.startsWith(' ')) {
            value = value.slice(1);
        }
        if (name === 'event') {
            this.event = value;
        } else if (name === 'data') {
            this.data.push(value);
        } else if (name === 'id' && !value.includes('\0')) {
            this.lastEventId = value;
        } else if (name === 'retry' && /^[0-9]+$/.test(value)) {
            this.retry = Number(value);
        }
        return null;
    }

    /** @returns {ServerSentEvent | null} The collected event, null if it has no data */
    dispatch() {
        const event = this.event || 'message';
        const data = this.data;
        this.event = '';
        this.data = [];
        if (!data.length) {
            return null;
        }
        return { event, data: data.join('\n'), id: this.lastEventId };
    }
}

module.exports = { EventStreamParser };
