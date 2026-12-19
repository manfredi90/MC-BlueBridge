// BlueBridge Bluetooth LE management transport (Web Bluetooth).
//
// Carries the same BB1 line protocol as the USB serial port:
//   request  BB1|<id>|<COMMAND>|<args...>\n
//   response BB1|<id>|OK|<payload>\n   or   BB1|<id>|ERR|<reason>\n
//
// The adapter advertises this service only while no controller is connected and
// pairing is off, and closes the link as soon as a controller connects.
//
// Usage:
//   const bb = new BlueBridgeBle();
//   await bb.connect();                       // must run from a user gesture
//   const hello = await bb.command('HELLO');  // { ok: true, payload: '{...}', json: {...} }
//   await bb.command('OUTPUT_SET', 6);
//   bb.disconnect();

export const BLUEBRIDGE_SERVICE = '7b1e0001-4f5c-4b8e-9d2a-8c3e5b6a1f00';
export const BLUEBRIDGE_RX = '7b1e0002-4f5c-4b8e-9d2a-8c3e5b6a1f00';   // write: commands
export const BLUEBRIDGE_TX = '7b1e0003-4f5c-4b8e-9d2a-8c3e5b6a1f00';   // notify: responses

const WRITE_CHUNK = 500;          // the adapter accepts long writes up to 512 bytes
const DEFAULT_TIMEOUT_MS = 10000;

export class BlueBridgeBle extends EventTarget {
  constructor() {
    super();
    this.device = null;
    this.rx = null;
    this.tx = null;
    this.nextId = 1;
    this.pending = new Map();      // id -> { resolve, reject, timer, lines }
    this.buffer = '';
    this.queue = Promise.resolve();
    this.decoder = new TextDecoder();
    this.encoder = new TextEncoder();
    this.onNotify = this.onNotify.bind(this);
    this.onGattDisconnected = this.onGattDisconnected.bind(this);
  }

  static get supported() {
    return typeof navigator !== 'undefined' && !!navigator.bluetooth;
  }

  get connected() {
    return !!(this.device && this.device.gatt && this.device.gatt.connected && this.rx);
  }

  async connect() {
    if (!BlueBridgeBle.supported) throw new Error('Web Bluetooth is not available in this browser');
    this.device = await navigator.bluetooth.requestDevice({ filters: [{ services: [BLUEBRIDGE_SERVICE] }] });
    this.device.addEventListener('gattserverdisconnected', this.onGattDisconnected);
    const server = await this.device.gatt.connect();
    const service = await server.getPrimaryService(BLUEBRIDGE_SERVICE);
    this.rx = await service.getCharacteristic(BLUEBRIDGE_RX);
    this.tx = await service.getCharacteristic(BLUEBRIDGE_TX);
    this.tx.addEventListener('characteristicvaluechanged', this.onNotify);
    await this.tx.startNotifications();
    this.buffer = '';
    this.dispatchEvent(new Event('connect'));
    return this.device.name || 'BlueBridge';
  }

  disconnect() {
    if (this.device && this.device.gatt && this.device.gatt.connected) this.device.gatt.disconnect();
    else this.onGattDisconnected();
  }

  // Sends one command and resolves with its response. Commands are serialised:
  // the adapter runs one at a time.
  command(name, ...args) {
    const run = () => this.send(name, args);
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => {});
    return result;
  }

  async send(name, args, timeoutMs = DEFAULT_TIMEOUT_MS) {
    if (!this.connected) throw new Error('Not connected');
    const id = String(this.nextId++);
    const line = ['BB1', id, name, ...args.map(String)].join('|') + '\n';
    const response = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${name}: no answer`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, lines: [] });
    });
    const bytes = this.encoder.encode(line);
    try {
      for (let off = 0; off < bytes.length; off += WRITE_CHUNK) {
        await this.rx.writeValueWithResponse(bytes.slice(off, off + WRITE_CHUNK));
      }
    } catch (error) {
      const entry = this.pending.get(id);
      if (entry) { clearTimeout(entry.timer); this.pending.delete(id); }
      throw error;
    }
    return response;
  }

  onNotify(event) {
    const value = event.target.value;
    this.buffer += this.decoder.decode(new Uint8Array(value.buffer, value.byteOffset, value.byteLength), { stream: true });
    let newline;
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, newline).replace(/\r$/, '');
      this.buffer = this.buffer.slice(newline + 1);
      this.onLine(line);
    }
  }

  onLine(line) {
    this.dispatchEvent(new CustomEvent('line', { detail: line }));
    const parts = line.split('|');
    if (parts.length < 3 || parts[0] !== 'BB1') return;
    const [, id, status] = parts;
    const payload = parts.slice(3).join('|');
    const entry = this.pending.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pending.delete(id);
    let json;
    try { json = JSON.parse(payload); } catch { json = undefined; }
    entry.resolve({ ok: status === 'OK', status, payload, json });
  }

  onGattDisconnected() {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error('Disconnected'));
    }
    this.pending.clear();
    if (this.tx) this.tx.removeEventListener('characteristicvaluechanged', this.onNotify);
    this.rx = null;
    this.tx = null;
    this.buffer = '';
    this.dispatchEvent(new Event('disconnect'));
  }
}
