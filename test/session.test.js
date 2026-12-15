import test from 'node:test';
import assert from 'node:assert/strict';
import { nextSessionStatus, validateLocation } from '../lib/session.js';

test('sharing controls allow only the intended state transitions', () => {
  assert.equal(nextSessionStatus('pending', 'deny'), 'denied');
  assert.equal(nextSessionStatus('pending', 'stop'), 'stopped');
  assert.equal(nextSessionStatus('active', 'pause'), 'paused');
  assert.equal(nextSessionStatus('paused', 'resume'), 'active');
  assert.equal(nextSessionStatus('active', 'deny'), null);
  assert.equal(nextSessionStatus('stopped', 'resume'), null);
});

test('location validation accepts geographic boundaries and clamps future timestamps', () => {
  assert.deepEqual(validateLocation({
    latitude: 90, longitude: -180, accuracy: 0, timestamp: 1200
  }, 1000), { latitude: 90, longitude: -180, accuracy: 0, timestamp: 1000 });
  assert.equal(validateLocation({ latitude: 91, longitude: 0, accuracy: 1 }), null);
  assert.equal(validateLocation({ latitude: 0, longitude: 181, accuracy: 1 }), null);
  assert.equal(validateLocation({ latitude: 0, longitude: 0, accuracy: -1 }), null);
  assert.equal(validateLocation({ latitude: 0, longitude: 0, accuracy: Infinity }), null);
});
