const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { CharacterStore } = require("../characterStore");
const { FortuneAndWindsTable } = require("../fortuneTable");
const FortuneAndWinds = require("../fortuneandwinds");

function makeTable() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fwt-"));
    const store = new CharacterStore(path.join(dir, "characters.json"));
    return { table: new FortuneAndWindsTable("chan1", store), store };
}

test("standard bet deducts stake + Lord Moon; atomic re-stake never creates free money", () => {
    const { table, store } = makeTable();
    assert.equal(store.getBalance("u1", "Alice"), 5000);
    assert.equal(table.placeStandardBet("u1", "Alice", 1000).ok, true);
    assert.equal(store.getBalance("u1", "Alice"), 3000);

    // Simulate balance drop while a bet is on the board.
    store.setBalance("u1", "Alice", 500);
    const res = table.placeStandardBet("u1", "Alice", 2000); // needs 4000, has 500+2000
    assert.equal(res.ok, false);
    assert.equal(store.getBalance("u1", "Alice"), 500);          // no refund leaked
    assert.equal(table.bets.standard.get("u1").amountFu, 1000);  // old bet intact
});

test("side bet odds guards", () => {
    const { table } = makeTable();
    assert.equal(table.placeSideBet("win", "u2", "Bob", 3).ok, false);   // must be divisible by 2
    assert.equal(table.placeSideBet("lose", "u2", "Bob", 2).ok, false);  // must be divisible by 3
    assert.equal(table.placeSideBet("win", "u2", "Bob", 2).ok, true);
});

test("snapshot round-trip preserves pending bets and refunds interrupted turns", () => {
    const { table, store } = makeTable();
    table.placeStandardBet("u1", "Alice", 1000);
    const snap = table.toSnapshot();
    assert.equal(store.getBalance("u1", "Alice"), 3000);

    const restored = FortuneAndWindsTable.fromSnapshot("chan1", store, { ...snap, phase: "rolling" });
    assert.equal(restored.phase, "betting"); // mid-roll turns restart at betting
    assert.equal(restored.bets.standard.get("u1").amountFu, 1000);

    const refunded = restored.refundAllPendingBetsUnsafely();
    assert.equal(refunded, 2000);
    assert.equal(store.getBalance("u1", "Alice"), 5000);
});

test("winning hand table has no dead singular Fortune keys", () => {
    assert.equal(FortuneAndWinds.winningHands["North East West South Fortune"], undefined);
    assert.equal(FortuneAndWinds.winningHands["Earth Water Fire Air Fortune"], undefined);
    assert.equal(FortuneAndWinds.winningHands["North East West South Fortunes"].payout, 4);
});
