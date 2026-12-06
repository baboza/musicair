import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Sha256 } from '../public/js/sha256.js';

function hashChunks(buffer, chunkSize) {
  const hasher = new Sha256();
  for (let offset = 0; offset < buffer.length; offset += chunkSize) {
    hasher.update(buffer.subarray(offset, Math.min(offset + chunkSize, buffer.length)));
  }
  return hasher.hex();
}

test('REQ-04: incremental SHA-256 matches Node for empty, 1 MB and 100 MB files', () => {
  const cases = [
    Buffer.alloc(0),
    Buffer.from('abc'),
    Buffer.from('ไฟล์ภาษาไทย 🎵'),
    crypto.randomBytes(1024 * 1024),
    crypto.randomBytes(100 * 1024 * 1024),
  ];
  for (const buffer of cases) {
    const expected = crypto.createHash('sha256').update(buffer).digest('hex');
    assert.equal(hashChunks(buffer, 64 * 1024), expected, `size ${buffer.length}`);
    assert.equal(hashChunks(buffer, 777), expected, `unaligned chunks, size ${buffer.length}`);
  }
});
