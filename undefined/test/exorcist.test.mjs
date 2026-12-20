import test from 'node:test';
import assert from 'node:assert/strict';
import { clamp } from '../src/math.mjs';
test('lower clamp', () => assert.equal(clamp(-2, 0, 10), 0));
