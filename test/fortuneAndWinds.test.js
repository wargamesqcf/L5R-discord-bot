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

// Give userId an active character holding `fu` in the purse — the only way to
// bet now that purses are characters' money (no separate wallets).
function givePurse(store, userId, name, fu) {
    const ch = store.add(userId, { name });
    store.setActive(userId, ch.id);
    assert.equal(store.setPurseFu(userId, fu).ok, true);
}

// Force a finished game state so settleTurn() can be tested deterministically
// (real rolls are random; the accounting is what we're pinning down).
function finishGame(table, { rollsMade, outcome, payout = 0, handName = "Test Hand" }) {
    table.phase = "rolling";
    table.game.rollsMade = rollsMade;
    table.game.outcome = outcome; // "win" | "moon" | "miss" (anything else = loss)
    table.game.lastResult = { name: handName, payout };
}

test("bets require an active character with money", () => {
    const { table } = makeTable();
    const std = table.placeStandardBet("u9", "Nobody", 100);
    assert.equal(std.ok, false);
    assert.match(std.error, /character/i);
    assert.equal(table.bets.standard.size, 0);
    assert.equal(table.placeSideBet("win", "u9", "Nobody", 2).ok, false);
});

test("standard bet deducts stake + Lord Moon; atomic re-stake never creates free money", () => {
    const { table, store } = makeTable();
    givePurse(store, "u1", "Alice", 5000);
    assert.equal(store.purseOf("u1").fu, 5000);
    assert.equal(table.placeStandardBet("u1", "Alice", 1000).ok, true);
    assert.equal(store.purseOf("u1").fu, 3000);

    // Simulate money dropping while a bet is on the board.
    store.setPurseFu("u1", 500);
    const res = table.placeStandardBet("u1", "Alice", 2000); // needs 4000, has 500+2000
    assert.equal(res.ok, false);
    assert.equal(store.purseOf("u1").fu, 500);          // no refund leaked
    assert.equal(table.bets.standard.get("u1").amountFu, 1000);  // old bet intact
});

test("side bet odds guards", () => {
    const { table, store } = makeTable();
    givePurse(store, "u2", "Bob", 5000);
    assert.equal(table.placeSideBet("win", "u2", "Bob", 3).ok, false);   // must be divisible by 2
    assert.equal(table.placeSideBet("lose", "u2", "Bob", 2).ok, false);  // must be divisible by 3
    assert.equal(table.placeSideBet("win", "u2", "Bob", 2).ok, true);
});

test("snapshot round-trip preserves pending bets and refunds interrupted turns", () => {
    const { table, store } = makeTable();
    givePurse(store, "u1", "Alice", 5000);
    table.placeStandardBet("u1", "Alice", 1000);
    const snap = table.toSnapshot();
    assert.equal(store.purseOf("u1").fu, 3000);

    const restored = FortuneAndWindsTable.fromSnapshot("chan1", store, { ...snap, phase: "rolling" });
    assert.equal(restored.phase, "betting"); // mid-roll turns restart at betting
    assert.equal(restored.bets.standard.get("u1").amountFu, 1000);

    const refunded = restored.refundAllPendingBetsUnsafely();
    assert.equal(refunded, 2000);
    assert.equal(store.purseOf("u1").fu, 5000);
});

test("settleTurn: first-roll standard win pays 2x base and returns Lord Moon", () => {
    const { table, store } = makeTable();
    givePurse(store, "u1", "Alice", 5000);
    table.placeStandardBet("u1", "Alice", 1000); // purse: 3000
    finishGame(table, { rollsMade: 1, outcome: "win", payout: 2 });

    const s = table.settleTurn();
    assert.equal(s.shooterWon, true);
    assert.equal(s.firstRollBonus, true);
    // profit = 1000 * (basePayout 2 * first-roll 2) = 4000; return = stake + profit
    assert.equal(store.purseOf("u1").fu, 3000 + 2000 + 4000);
    assert.equal(s.entries[0].betType, "Standard Bet");
    assert.equal(s.entries[0].netFu, 4000);
    // House only pays the profit (stake was already deducted at bet time).
    assert.equal(store.getBankerStats().netFu, -4000);
});

test("settleTurn: non-first-roll win pays base payout", () => {
    const { table, store } = makeTable();
    givePurse(store, "u1", "Alice", 5000);
    table.placeStandardBet("u1", "Alice", 1000); // purse: 3000
    finishGame(table, { rollsMade: 2, outcome: "win", payout: 2 });

    const s = table.settleTurn();
    assert.equal(s.firstRollBonus, false);
    // profit = 1000 * 2 = 2000; purse 3000 + 2000 stake back + 2000 profit
    assert.equal(store.purseOf("u1").fu, 7000);
    assert.equal(s.entries[0].netFu, 2000);
});

test("settleTurn: plain loss keeps the Lord Moon bet", () => {
    const { table, store } = makeTable();
    givePurse(store, "u1", "Alice", 5000);
    table.placeStandardBet("u1", "Alice", 1000); // purse: 3000
    finishGame(table, { rollsMade: 3, outcome: "miss" });

    const s = table.settleTurn();
    assert.equal(s.shooterWon, false);
    assert.equal(store.purseOf("u1").fu, 4000); // Lord Moon stake returned
    assert.equal(s.entries[0].netFu, -1000);
    assert.equal(store.getBankerStats().netFu, 1000);
});

test("settleTurn: Lord Moon outcome takes the whole stake", () => {
    const { table, store } = makeTable();
    givePurse(store, "u1", "Alice", 5000);
    table.placeStandardBet("u1", "Alice", 1000); // purse: 3000
    finishGame(table, { rollsMade: 2, outcome: "moon" });

    const s = table.settleTurn();
    assert.equal(store.purseOf("u1").fu, 3000); // nothing returned
    assert.equal(s.entries[0].netFu, -2000);
    assert.equal(store.getBankerStats().netFu, 2000);
});

test("settleTurn: side bets — win pays 3-for-2, fewer pushes on Bar Fortunes & Winds", () => {
    const { table, store } = makeTable();
    givePurse(store, "u2", "Bob", 5000);
    givePurse(store, "u3", "Cara", 5000);
    assert.equal(table.placeSideBet("win", "u2", "Bob", 10).ok, true);   // purse: 4990
    assert.equal(table.placeSideBet("fewer", "u3", "Cara", 100).ok, true); // purse: 4900
    finishGame(table, { rollsMade: 2, outcome: "win", handName: "Fortunes and Winds" });

    const s = table.settleTurn();
    assert.equal(store.purseOf("u2").fu, 4990 + 10 + 15); // 3-for-2 → +15 profit
    assert.equal(store.purseOf("u3").fu, 5000);           // push: stake returned, net 0
    const winEntry = s.entries.find((e) => e.betType === "Side Bet: Win");
    const fewerEntry = s.entries.find((e) => e.betType === "Side Bet: Fewer");
    assert.equal(winEntry.netFu, 15);
    assert.equal(fewerEntry.netFu, 0);
    assert.match(fewerEntry.status, /PUSH/);
    assert.equal(store.getBankerStats().netFu, -15); // only the win-bet profit came out of the bank
});

test("winning hand table has no dead singular Fortune keys", () => {
    assert.equal(FortuneAndWinds.winningHands["North East West South Fortune"], undefined);
    assert.equal(FortuneAndWinds.winningHands["Earth Water Fire Air Fortune"], undefined);
    assert.equal(FortuneAndWinds.winningHands["North East West South Fortunes"].payout, 4);
});