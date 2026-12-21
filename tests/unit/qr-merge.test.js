const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { QrMergeCodec } = require('../../scripts/app-qr-merge.js');
const qrcode = require('../../scripts/vendor/qrcode-generator.js');
const jsQR = require('../../scripts/vendor/jsQR.js');

function sampleBytes(n) {
  // Somewhat repetitive, like real Yjs updates, so compression has something to do.
  const out = new Uint8Array(n);
  let x = 12345;
  for (let i = 0; i < n; i++) { x = (x * 1103515245 + 12345) >>> 0; out[i] = (x >>> 16) % 61; }
  return out;
}

async function collectAll(frames, order) {
  const c = QrMergeCodec.createCollector();
  let done = null;
  for (const i of order) {
    const r = c.add(frames[i]);
    if (r.state === 'complete') { done = r; }
  }
  return done && await done.bytes;
}

describe('QR merge codec', () => {
  it('round-trips bytes in any order, compressed', async () => {
    const bytes = sampleBytes(20000);
    const frames = await QrMergeCodec.encode(bytes, { messageId: 'abcd1234' });
    assert.ok(frames.length >= 2);
    assert.ok(frames.every((f) => f.startsWith('PBEQR1|abcd1234|z|')), 'compressed frames');
    const order = frames.map((_, i) => i).reverse();
    assert.deepEqual([...await collectAll(frames, order)], [...bytes]);
  });

  it('reports progress, ignores other codes and duplicates, and restarts on a new message', async () => {
    const one = await QrMergeCodec.encode(sampleBytes(5000), { messageId: 'aaaaaaaa', chunkChars: 200 });
    const two = await QrMergeCodec.encode(sampleBytes(3000), { messageId: 'bbbbbbbb', chunkChars: 200 });
    const c = QrMergeCodec.createCollector();
    assert.equal(c.add('https://example.org').state, 'ignored');
    assert.equal(c.add('PBEQR1|x|q|1|1|').state, 'ignored');
    let r = c.add(one[0]);
    assert.deepEqual([r.state, r.have, r.count], ['progress', 1, one.length]);
    r = c.add(one[0]);
    assert.equal(r.have, 1, 'duplicate not counted');
    r = c.add(two[0]);
    assert.deepEqual([r.state, r.have, r.count], ['progress', 1, two.length]);
    let done = null;
    for (const f of two.slice(1)) { const x = c.add(f); if (x.state === 'complete') { done = x; } }
    assert.deepEqual([...await done.bytes], [...sampleBytes(3000)]);
  });

  it('falls back to raw frames when compression would not help', async () => {
    const random = new Uint8Array(300);
    for (let i = 0; i < random.length; i++) { random[i] = (i * 2654435761) >>> 24; }
    const frames = await QrMergeCodec.encode(random, { messageId: 'cccccccc' });
    const bytes = await collectAll(frames, frames.map((_, i) => i));
    assert.deepEqual([...bytes], [...random]);
  });

  it('makes codes the bundled QR reader can read back', async () => {
    const frames = await QrMergeCodec.encode(sampleBytes(4000), { messageId: 'dddddddd' });
    const c = QrMergeCodec.createCollector();
    let done = null;
    for (const frame of frames) {
      const qr = qrcode(0, 'L');
      qr.addData(frame, 'Byte');
      qr.make();
      const cell = 4, margin = 4 * cell, n = qr.getModuleCount();
      const size = n * cell + margin * 2;
      const px = new Uint8ClampedArray(size * size * 4).fill(255);
      for (let r = 0; r < n; r++) {
        for (let col = 0; col < n; col++) {
          if (!qr.isDark(r, col)) { continue; }
          for (let y = 0; y < cell; y++) {
            for (let x = 0; x < cell; x++) {
              const o = ((margin + r * cell + y) * size + margin + col * cell + x) * 4;
              px[o] = px[o + 1] = px[o + 2] = 0;
            }
          }
        }
      }
      const read = jsQR(px, size, size, { inversionAttempts: 'dontInvert' });
      assert.ok(read, 'code decodes');
      assert.equal(read.data, frame);
      const r = c.add(read.data);
      if (r.state === 'complete') { done = r; }
    }
    assert.deepEqual([...await done.bytes], [...sampleBytes(4000)]);
  });
});

describe('QR merge: what a device shows', () => {
  it('shows the whole quiz first, then only changes since the last finished showing', () => {
    const Y = require('yjs');
    const { QrMergeUI } = require('../../scripts/app-qr-merge.js');
    const store = {};
    const doc = new Y.Doc();
    Object.assign(global, {
      Y,
      getSessionDoc: () => doc,
      exportSession: () => Y.encodeStateAsUpdate(doc),
      localStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } }
    });
    try {
      const m = doc.getMap('m');
      for (let i = 0; i < 200; i++) { m.set('q' + i, i); }
      const first = QrMergeUI.bytesFor('s1', 'changes');
      assert.equal(first.bytes.length, Y.encodeStateAsUpdate(doc).length, 'no saved point yet: whole quiz');

      // The other device merged the first codes; this device saves the point it showed.
      const other = new Y.Doc();
      Y.applyUpdate(other, first.bytes);
      store['pbe-qr-shown:s1'] = QrMergeCodec.toBase64(first.vector);

      m.set('q200', 200);
      m.set('q5', 'changed');
      const next = QrMergeUI.bytesFor('s1', 'changes');
      assert.ok(next.bytes.length < first.bytes.length / 4, 'only the changes');
      Y.applyUpdate(other, next.bytes);
      assert.equal(JSON.stringify(Object.entries(other.getMap('m').toJSON()).sort()), JSON.stringify(Object.entries(m.toJSON()).sort()));

      const all = QrMergeUI.bytesFor('s1', 'all');
      assert.equal(all.bytes.length, Y.encodeStateAsUpdate(doc).length);
    } finally {
      delete global.getSessionDoc; delete global.exportSession; delete global.localStorage; delete global.Y;
    }
  });
});
