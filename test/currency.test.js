const test = require("node:test");
const assert = require("node:assert/strict");
const { parseCurrency, breakdown, formatCurrency } = require("../currency");

test("parseCurrency parses valid amounts", () => {
    assert.deepEqual(parseCurrency("1 koku"), { ok: true, fu: 500 });
    assert.deepEqual(parseCurrency("2 koku 3 bu"), { ok: true, fu: 1300 });
    assert.deepEqual(parseCurrency("1k 2b 5z"), { ok: true, fu: 750 });
    assert.deepEqual(parseCurrency("3 ichibukin"), { ok: true, fu: 300 });
    assert.deepEqual(parseCurrency("50 fu"), { ok: true, fu: 50 });
    assert.deepEqual(parseCurrency("1 b"), { ok: true, fu: 100 });
    assert.deepEqual(parseCurrency("5 z"), { ok: true, fu: 50 });
});

test("parseCurrency ignores commas and spaces", () => {
    assert.deepEqual(parseCurrency("1,000 fu"), { ok: true, fu: 1000 });
    assert.deepEqual(parseCurrency("1   koku"), { ok: true, fu: 500 });
});

test("parseCurrency rejects negatives", () => {
    assert.equal(parseCurrency("-1 koku").ok, false);
    assert.equal(parseCurrency("1 -2 bu").ok, false);
});

test("parseCurrency rejects unparseable input", () => {
    assert.equal(parseCurrency("abc").ok, false);
    assert.equal(parseCurrency("").ok, false);
    assert.equal(parseCurrency("   ").ok, false);
    assert.equal(parseCurrency("100").ok, false); // no unit
    assert.equal(parseCurrency("1 koku 5").ok, false); // trailing number
    assert.equal(parseCurrency("1 dragon").ok, false); // unknown unit
    assert.equal(parseCurrency(123).ok, false); // not a string
});

test("breakdown splits into units", () => {
    assert.deepEqual(breakdown(0), { sign: 1, koku: 0, bu: 0, zeni: 0, fu: 0, totalFu: 0 });
    assert.deepEqual(breakdown(500), { sign: 1, koku: 1, bu: 0, zeni: 0, fu: 0, totalFu: 500 });
    assert.deepEqual(breakdown(1530), { sign: 1, koku: 3, bu: 0, zeni: 3, fu: 0, totalFu: 1530 });
    assert.deepEqual(breakdown(7), { sign: 1, koku: 0, bu: 0, zeni: 0, fu: 7, totalFu: 7 });
});

test("formatCurrency formats amounts", () => {
    assert.equal(formatCurrency(0), "0 Fu");
    assert.equal(formatCurrency(0, { compact: true }), "0f");
    assert.equal(formatCurrency(500), "1 Koku");
    assert.equal(formatCurrency(1530), "3 Koku 3 Zeni");
    assert.equal(formatCurrency(-100), "-1 Bu");
    assert.equal(formatCurrency(100, { showSign: true }), "+1 Bu");
});
