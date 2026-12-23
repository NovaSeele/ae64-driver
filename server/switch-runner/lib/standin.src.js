// Stand-in WebHID keyboard injected as an init script (wrapped in an IIFE with cfg and table).
// Leaves no globals behind and never touches the DOM.
(function (cfg, table) {
  'use strict';
  const boardBytes = [0, 0, 0, 0];
  if (typeof cfg.board === 'string' && /^[0-9a-f]{8}$/i.test(cfg.board)) {
    for (let i = 0; i < 4; i++) {
      boardBytes[i] = parseInt(cfg.board.slice(i * 2, i * 2 + 2), 16);
    }
  }

  let maxPrefixLen = 2;
  const tableKeys = Object.keys(table);
  for (let i = 0; i < tableKeys.length; i++) {
    const len = tableKeys[i].split(' ').length;
    if (len > maxPrefixLen) maxPrefixLen = len;
  }

  const hexByte = (b) => (b & 0xff).toString(16).padStart(2, '0');
  const hexPrefix = (buf, len) => {
    let out = hexByte(buf[0]);
    for (let i = 1; i < len; i++) out += ' ' + hexByte(buf[i]);
    return out;
  };
  const decodeHexInto = (hexStr, target) => {
    if (!hexStr) return;
    const parts = hexStr.split(' ');
    const n = parts.length < 64 ? parts.length : 64;
    for (let i = 0; i < n; i++) target[i] = parseInt(parts[i], 16) & 0xff;
  };

  let granted = false;

  class StandinHIDDevice extends EventTarget {
    constructor() {
      super();
      this.opened = false;
      this.oninputreport = null;
      this.vendorId = cfg.vid;
      this.productId = cfg.pid;
      this.productName = 'Keyboard';
      this.collections = [{
        usagePage: 0xffb0,
        usage: 1,
        type: 1,
        children: [],
        featureReports: [],
        inputReports: [{ reportId: 0, items: [{ reportSize: 8, reportCount: 64 }] }],
        outputReports: [{ reportId: 0, items: [{ reportSize: 8, reportCount: 64 }] }],
      }];
    }
    async open() {
      this.opened = true;
    }
    async close() {
      this.opened = false;
    }
    async forget() {
      this.opened = false;
      granted = false;
    }
    async sendFeatureReport() {}
    async receiveFeatureReport() {
      return new DataView(new ArrayBuffer(64));
    }
    async sendReport(_reportId, data) {
      let src;
      if (data instanceof ArrayBuffer) {
        src = new Uint8Array(data);
      } else if (ArrayBuffer.isView(data)) {
        src = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      } else {
        src = new Uint8Array(0);
      }
      const f = new Uint8Array(64);
      f.set(src.subarray(0, 64));

      // 02 07 00: asked axisList, or silent when null.
      if (f[0] === 0x02 && f[1] === 0x07 && f[2] === 0x00) {
        if (cfg.axisList === null) return;
        const out = new Uint8Array(64);
        out[0] = 0x02;
        out[1] = 0x07;
        out[2] = 0x00;
        const list = Array.isArray(cfg.axisList) ? cfg.axisList : [];
        const n = list.length < 60 ? list.length : 60;
        out[3] = n;
        for (let i = 0; i < n; i++) out[4 + i] = list[i] & 0xff;
        this._dispatchReply(out);
        return;
      }

      const out = new Uint8Array(64);
      let hit = null;
      for (let len = maxPrefixLen; len >= 2; len--) {
        const key = hexPrefix(f, len);
        if (Object.prototype.hasOwnProperty.call(table, key)) {
          hit = table[key];
          break;
        }
      }

      if (hit !== null) {
        decodeHexInto(hit, out);
      } else if (f[0] === 0x10) {
        out[0] = 0x10;
        out[1] = 0xff;
      } else {
        out[0] = f[0];
        out[1] = f[1];
        out[2] = f[2];
        out[3] = f[3];
      }

      if (f[0] === 0x01 && f[1] === 0x02) {
        for (let i = 0; i < 4; i++) out[4 + i] = boardBytes[i];
        for (let i = 17; i <= 28; i++) out[i] = 0;
      }

      this._dispatchReply(out);
    }
    _dispatchReply(out) {
      const dev = this;
      setTimeout(() => {
        const e = new Event('inputreport');
        Object.defineProperty(e, 'data', { value: new DataView(out.buffer) });
        Object.defineProperty(e, 'device', { value: dev });
        Object.defineProperty(e, 'reportId', { value: 0 });
        dev.dispatchEvent(e);
        if (typeof dev.oninputreport === 'function') dev.oninputreport(e);
      }, 2);
    }
  }

  const dev = new StandinHIDDevice();
  const hid = new EventTarget();
  hid.onconnect = null;
  hid.ondisconnect = null;
  hid.getDevices = () => Promise.resolve(granted ? [dev] : []);
  hid.requestDevice = () => {
    granted = true;
    return Promise.resolve([dev]);
  };
  Object.defineProperty(Navigator.prototype, 'hid', {
    get: () => hid,
    configurable: true,
  });
})
