// Minimal RFC 6455 WebSocket server — replaces the `ws` npm dependency.
// Supports text/binary frames, fragmentation, ping/pong, close handshake, 64-bit lengths.
// Hardening: per-connection payload cap, message-rate flood guard, heartbeat + idle timeout.
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_PAYLOAD = 16 * 1024 * 1024;

export class WsConnection extends EventEmitter {
  /**
   * @param {import('node:net').Socket} socket
   * @param {{maxPayload?:number, maxMessagesPerSec?:number, idleTimeoutMs?:number}} [opts]
   */
  constructor(socket, opts = {}) {
    super();
    this.socket = socket;
    this.maxPayload = opts.maxPayload ?? MAX_PAYLOAD;
    this.maxRate = opts.maxMessagesPerSec ?? Infinity;
    this.rateWindow = { start: Date.now(), count: 0 };
    this.lastSeen = Date.now();
    if (opts.idleTimeoutMs) {
      this.heartbeat = setInterval(() => {
        if (Date.now() - this.lastSeen > opts.idleTimeoutMs) return this.close(1001, 'idle timeout');
        this.#write(0x9, Buffer.alloc(0)); // ping; browsers answer with pong automatically
      }, Math.min(30000, opts.idleTimeoutMs / 2));
      this.heartbeat.unref?.();
    }
    this.buf = Buffer.alloc(0);
    this.fragments = [];
    this.fragOpcode = 0;
    this.open = true;
    socket.setNoDelay(true);
    socket.on('data', (d) => this.#onData(d));
    socket.on('close', () => this.#closed(1006, ''));
    socket.on('error', () => this.#closed(1006, ''));
  }

  #closed(code, reason) {
    if (!this.open) return;
    this.open = false;
    clearInterval(this.heartbeat);
    this.emit('close', code, reason);
  }

  #onData(chunk) {
    this.lastSeen = Date.now();
    // Unparsed bytes can never legitimately exceed one max frame plus one read chunk.
    if (this.buf.length + chunk.length > 2 * this.maxPayload + 14) return this.close(1009, 'too big');
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    while (this.buf.length >= 2) {
      const b0 = this.buf[0], b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) { if (this.buf.length < 4) return; len = this.buf.readUInt16BE(2); off = 4; }
      else if (len === 127) {
        if (this.buf.length < 10) return;
        const big = this.buf.readBigUInt64BE(2);
        if (big > BigInt(this.maxPayload)) return this.close(1009, 'too big');
        len = Number(big); off = 10;
      }
      if (len > this.maxPayload) return this.close(1009, 'too big');
      const maskLen = masked ? 4 : 0;
      if (this.buf.length < off + maskLen + len) return;
      let payload = this.buf.subarray(off + maskLen, off + maskLen + len);
      if (masked) {
        const mask = this.buf.subarray(off, off + 4);
        const out = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i++) out[i] = payload[i] ^ mask[i & 3];
        payload = out;
      } else {
        payload = Buffer.from(payload);
      }
      this.buf = this.buf.subarray(off + maskLen + len);
      this.#onFrame(fin, opcode, payload);
      if (!this.open) return;
    }
  }

  #onFrame(fin, opcode, payload) {
    const t = Date.now();
    if (t - this.rateWindow.start >= 1000) this.rateWindow = { start: t, count: 0 };
    if (++this.rateWindow.count > this.maxRate) return this.close(1008, 'rate limit');
    if (opcode === 0x8) { // close
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
      const reason = payload.subarray(2).toString('utf8');
      if (this.open) { this.#write(0x8, payload.subarray(0, 2)); this.socket.end(); }
      return this.#closed(code, reason);
    }
    if (opcode === 0x9) return this.#write(0xA, payload); // ping -> pong
    if (opcode === 0xA) return; // pong
    if (opcode === 0x0) { // continuation
      this.fragments.push(payload);
      if (this.fragments.reduce((a, b) => a + b.length, 0) > this.maxPayload) return this.close(1009, 'too big');
      if (fin) {
        const data = Buffer.concat(this.fragments);
        const op = this.fragOpcode;
        this.fragments = []; this.fragOpcode = 0;
        this.#deliver(op, data);
      }
      return;
    }
    if (!fin) { this.fragOpcode = opcode; this.fragments = [payload]; return; }
    this.#deliver(opcode, payload);
  }

  #deliver(opcode, data) {
    if (opcode === 0x1) this.emit('message', data.toString('utf8'), false);
    else if (opcode === 0x2) this.emit('message', data, true);
  }

  #write(opcode, payload) {
    if (this.socket.destroyed) return;
    const len = payload.length;
    let header;
    if (len < 126) { header = Buffer.from([0x80 | opcode, len]); }
    else if (len < 65536) { header = Buffer.alloc(4); header[0] = 0x80 | opcode; header[1] = 126; header.writeUInt16BE(len, 2); }
    else { header = Buffer.alloc(10); header[0] = 0x80 | opcode; header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2); }
    this.socket.write(Buffer.concat([header, payload]));
  }

  send(data) {
    if (!this.open) return;
    if (typeof data === 'string') this.#write(0x1, Buffer.from(data, 'utf8'));
    else this.#write(0x2, Buffer.isBuffer(data) ? data : Buffer.from(data));
  }

  sendJson(obj) { this.send(JSON.stringify(obj)); }

  close(code = 1000, reason = '') {
    if (!this.open) return;
    const r = Buffer.from(reason.slice(0, 120), 'utf8');
    const p = Buffer.alloc(2 + r.length);
    p.writeUInt16BE(code, 0); r.copy(p, 2);
    this.#write(0x8, p);
    this.socket.end();
    this.#closed(code, reason);
  }
}

/** Complete the HTTP upgrade handshake. Returns a WsConnection or null. */
export function acceptUpgrade(req, socket, opts) {
  const key = req.headers['sec-websocket-key'];
  if (!key || String(req.headers.upgrade).toLowerCase() !== 'websocket') {
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    return null;
  }
  const accept = createHash('sha1').update(key + GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  return new WsConnection(socket, opts);
}
