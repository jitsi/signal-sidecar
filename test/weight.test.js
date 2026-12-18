'use strict';

// Tests for the WEIGHT_PARTICIPANTS weight. Uses only node builtins and the
// built module: run `npm run build` first, or use `npm run test:weight`.

const assert = require('assert');
const { test } = require('node:test');

const { participantWeight } = require('../dist/weight');

const MAX = 5000;

test('an empty node gets the full weight', () => {
    assert.strictEqual(participantWeight(0, MAX), 100);
});

test('the weight falls with the share of PARTICIPANT_MAX in use', () => {
    assert.strictEqual(participantWeight(1000, MAX), 80);
    assert.strictEqual(participantWeight(2500, MAX), 50);
    assert.strictEqual(participantWeight(4000, MAX), 20);
});

test('exact percentages are not lost to float rounding', () => {
    // 2900 / 5000 * 100 is 57.99999999999999 in floating point, which would floor to 57
    assert.strictEqual(participantWeight(2900, MAX), 40);
});

test('the weight moves in steps of 5%', () => {
    // 1234 of 5000 is 24.68% used, so 76% free, which rounds to 75%
    assert.strictEqual(participantWeight(1234, MAX), 75);
    // 49 of 5000 is 0.98% used: floored to 0%, so still 100%
    assert.strictEqual(participantWeight(49, MAX), 100);
    for (let participants = 0; participants < MAX; participants += 37) {
        const weight = participantWeight(participants, MAX);
        assert.ok(weight === 1 || weight % 5 === 0, `${participants} participants gave ${weight}`);
    }
});

test('the weight never increases as participants are added', () => {
    let previous = participantWeight(0, MAX);
    for (let participants = 1; participants <= MAX * 2; participants++) {
        const weight = participantWeight(participants, MAX);
        assert.ok(weight <= previous, `${participants} participants gave ${weight}, more than ${previous}`);
        previous = weight;
    }
});

test('a full or overfull node gets 1%, never 0', () => {
    assert.strictEqual(participantWeight(4999, MAX), 1);
    assert.strictEqual(participantWeight(MAX, MAX), 1);
    assert.strictEqual(participantWeight(MAX * 3, MAX), 1);
});
