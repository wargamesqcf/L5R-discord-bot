const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const FortuneAndWinds = require("../fortuneandwinds");
const { parseCurrency, formatCurrency, breakdown } = require("../currency");
const { CharacterStore } = require("../characterStore");
const { FortuneAndWindsTable } = require("../fortuneTable");
const Robot = require("../robot");

function makeTempPurseStore(startingFu = 5000)
{
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fw-test-"));
    const store = new CharacterStore(path.join(tmpDir, "characters.json"));
    if (startingFu !== 5000) {
        // Set the wallet starting balance for the test's user(s) as needed.
        // The first ensureUser call establishes 5000; tests only use 5000.
    }
    return { tmpDir, store };
}

function stubDiceSequence(game, sequence)
{
    let step = 0;
    const keys = FortuneAndWinds.handOrder;
    for (const key of keys)
    {
        const die = game.dice[key];
        die.roll = function ()
        {
            const faces = sequence[step];
            this.face = faces[key];
            return this.face;
        };
    }
    const origRoll = game.roll.bind(game);
    game.roll = function ()
    {
        const res = origRoll();
        step += 1;
        return res;
    };
}

test("Currency conversion and formatting uses Bu for Ichibukin", () =>
{
    assert.deepEqual(parseCurrency("1 koku"), { ok: true, fu: 500 });
    assert.deepEqual(parseCurrency("1 bu"), { ok: true, fu: 100 });
    assert.deepEqual(parseCurrency("3 ichibukin"), { ok: true, fu: 300 });
    assert.deepEqual(parseCurrency("5 zeni"), { ok: true, fu: 50 });
    assert.deepEqual(parseCurrency("7 fu"), { ok: true, fu: 7 });
    assert.deepEqual(parseCurrency("1k 2b 5z 3f"), { ok: true, fu: 753 });

    assert.equal(formatCurrency(500), "1 Koku");
    assert.equal(formatCurrency(300), "3 Bu");
    assert.equal(formatCurrency(753), "1 Koku 2 Bu 5 Zeni 3 Fu");
    assert.equal(formatCurrency(0), "0 Fu");
    assert.equal(formatCurrency(-250, { showSign: true }), "-2 Bu 5 Zeni");
    assert.equal(formatCurrency(300).includes("Ichibukin"), false);

    assert.deepEqual(breakdown(753), {
        sign: 1,
        koku: 1,
        bu: 2,
        zeni: 5,
        fu: 3,
        totalFu: 753,
    });

    assert.equal(parseCurrency("5").ok, false);
    assert.equal(parseCurrency("-1 koku").ok, false);
});

test("FortuneAndWinds core rules: winning hands, max 3 kept white dice, Moon die non-rerollable", () =>
{
    const game = new FortuneAndWinds();
    assert.equal(game.keep(["earth"]).error !== undefined, true);

    stubDiceSequence(game, [
        { earth: "North", water: "Water", fire: "Fire", air: "Bird", void: "Void" },
        { earth: "North", water: "East", fire: "West", air: "South", void: "Fortunes" },
    ]);

    game.roll();
    assert.equal(game.rollsMade, 1);
    assert.equal(game.finished, false);

    // Attempt to keep 4 white dice + void -> only up to 3 white dice kept, void rejected
    const capCheckGame = new FortuneAndWinds();
    stubDiceSequence(capCheckGame, [
        { earth: "North", water: "Water", fire: "Fire", air: "Bird", void: "Void" },
    ]);
    capCheckGame.roll();
    const keepRes = capCheckGame.keep(["earth", "water", "fire", "air", "void"]);
    assert.equal(keepRes.keep.length, 3);
    assert.equal(keepRes.keep.includes("Moon"), false);

    // Keep only North on earth die, reroll remaining dice to hit Fortunes and Winds
    game.keep(["earth"]);

    // Next roll hits Fortunes and Winds
    game.roll();
    assert.equal(game.finished, true);
    assert.equal(game.outcome, "win");
    assert.equal(game.lastResult.name, "Fortunes and Winds");
    assert.equal(game.lastResult.payout, 4);
    assert.equal(game.getRemainingThrows(), 0);
});

test("Rulebook Example 1: 3-roll miss keeps Lord Moon bet, Side Bet Lose pays 3 to 2", () =>
{
    const { tmpDir, store } = makeTempPurseStore(5000); // 10 Koku each
    try
    {
        const table = new FortuneAndWindsTable("chan-1", store);
        assert.equal(table.placeStandardBet("ginawa", "Ginawa", 500).ok, true); // 1 Koku + 1 Koku Moon = 1000 Fu
        assert.equal(table.placeStandardBet("sanzo", "Sanzo", 500).ok, true);
        assert.equal(table.placeSideBet("lose", "ujikeme", "Ujikeme", 1500).ok, true); // 3 Koku

        // Shooter cannot make side bets
        assert.equal(table.placeSideBet("win", "ginawa", "Ginawa", 500).ok, false);

        stubDiceSequence(table.game, [
            { earth: "North", water: "East", fire: "Fire", air: "Bird", void: "Void" },
            { earth: "North", water: "East", fire: "West", air: "Air", void: "Sun" },
            { earth: "North", water: "East", fire: "West", air: "Air", void: "Fortunes" },
        ]);

        table.rollDice("ginawa", "Ginawa");
        table.keepDice("ginawa", ["earth", "water"]);
        table.rollDice("ginawa", "Ginawa");
        table.keepDice("ginawa", ["fire"]);
        const finalRes = table.rollDice("ginawa", "Ginawa");

        assert.equal(finalRes.finished, true);
        assert.equal(table.phase, "resolved");
        assert.equal(finalRes.settlement.shooterWon, false);

        // Ginawa & Sanzo lost 1 Koku Standard Bet, kept 1 Koku Lord Moon => 4500 Fu (9 Koku)
        assert.equal(store.getBalance("ginawa"), 4500);
        assert.equal(store.getBalance("sanzo"), 4500);
        // Ujikeme bet 3 Koku (1500 Fu) to win 2 Koku (1000 Fu) => 6000 Fu (12 Koku)
        assert.equal(store.getBalance("ujikeme"), 6000);
    }
    finally
    {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("Rulebook Example 2: First-roll Lady's Tears pays double (8 Koku on 2 Koku bet) + 3 Rolls vs Fewer", () =>
{
    const { tmpDir, store } = makeTempPurseStore(5000);
    try
    {
        const table = new FortuneAndWindsTable("chan-2", store);
        assert.equal(table.placeStandardBet("sanzo", "Sanzo", 1000).ok, true); // 2 Koku + 2 Koku Moon
        assert.equal(table.placeSideBet("threeRolls", "ginawa", "Ginawa", 500).ok, true); // 1 Koku
        assert.equal(table.placeSideBet("fewer", "ujikeme", "Ujikeme", 500).ok, true); // 1 Koku
        assert.equal(table.placeSideBet("win", "ujikeme", "Ujikeme", 1000).ok, true); // 2 Koku -> wins 3 Koku

        stubDiceSequence(table.game, [
            { earth: "Earth", water: "Water", fire: "Fire", air: "Air", void: "Sun" },
        ]);

        const res = table.rollDice("sanzo", "Sanzo");
        assert.equal(res.finished, true);
        assert.equal(res.settlement.firstRollBonus, true);

        // Sanzo: started 5000, staked 2000, gets 2000 + (2*2*1000=4000) = 6000 => 9000 Fu (18 Koku, +8 Koku profit)
        assert.equal(store.getBalance("sanzo"), 9000);
        // Ginawa lost 1 Koku (3 Rolls) => 4500 Fu
        assert.equal(store.getBalance("ginawa"), 4500);
        // Ujikeme: won 1 Koku (Fewer) + won 3 Koku (Win 2->3 on 2 Koku) => 5000 + 500 + 1500 = 7000 Fu
        assert.equal(store.getBalance("ujikeme"), 7000);
    }
    finally
    {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("Rulebook Example 3 & Hungry Moon Bar Fortunes&Winds rule", () =>
{
    const { tmpDir, store } = makeTempPurseStore(5000);
    try
    {
        // Case A: Moon on Roll 1
        const t1 = new FortuneAndWindsTable("chan-3", store);
        t1.placeStandardBet("ujikeme", "Ujikeme", 500);
        t1.placeSideBet("fewer", "ginawa", "Ginawa", 1000); // 2 Koku
        t1.placeSideBet("fewer", "sanzo", "Sanzo", 500); // 1 Koku
        stubDiceSequence(t1.game, [
            { earth: "Earth", water: "Water", fire: "Fire", air: "South", void: "Moon" },
        ]);
        t1.rollDice("ujikeme", "Ujikeme");
        // Ujikeme lost BOTH Standard (500) and Lord Moon (500) => 4000 Fu
        assert.equal(store.getBalance("ujikeme"), 4000);
        assert.equal(store.getBalance("ginawa"), 6000);
        assert.equal(store.getBalance("sanzo"), 5500);

        // Case B: Fortunes and Winds on Roll 1 -> Hungry Moon (Fewer) pushes!
        const t2 = new FortuneAndWindsTable("chan-4", store);
        t2.placeStandardBet("ujikeme", "Ujikeme", 500);
        t2.placeSideBet("fewer", "ginawa", "Ginawa", 1000);
        stubDiceSequence(t2.game, [
            { earth: "North", water: "East", fire: "West", air: "South", void: "Fortunes" },
        ]);
        t2.rollDice("ujikeme", "Ujikeme");
        // Ginawa's Fewer bet neither won nor lost -> stayed 6000 Fu
        assert.equal(store.getBalance("ginawa"), 6000);
    }
    finally
    {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("Discord payload builders and Robot command loader work cleanly", () =>
{
    const { tmpDir, store } = makeTempPurseStore(5000);
    try
    {
        const table = new FortuneAndWindsTable("chan-ui", store);
        table.placeStandardBet("p1", "Player1", 500);
        const bettingPayload = table.renderPayload();
        assert.equal(bettingPayload.embeds.length, 1);
        assert.equal(bettingPayload.components.length, 2);

        const embedJson = bettingPayload.embeds[0].toJSON();
        assert.ok(embedJson.fields.some((f) => f.value.includes("BANKER SITS HERE")));
        assert.ok(embedJson.fields.some((f) => f.value.includes("PLAYER SITS HERE")));
        assert.ok(embedJson.fields.some((f) => f.value.includes("Bar Fortunes&Winds")));

        stubDiceSequence(table.game, [
            { earth: "North", water: "Water", fire: "Fire", air: "Air", void: "Void" },
            { earth: "North", water: "East", fire: "West", air: "South", void: "Sun" },
        ]);
        table.rollDice("p1", "Player1");
        const rollingPayload = table.renderPayload();
        assert.equal(rollingPayload.components.length, 2);

        table.rollDice("p1", "Player1");
        const resolvedPayload = table.renderPayload();
        assert.equal(resolvedPayload.components.length, 1);
    }
    finally
    {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // Verify Robot loads commands and routes ~fw / ~purse text commands cleanly
    if (fs.existsSync(path.join(__dirname, "..", "config.json")))
    {
        const robot = new Robot();
        robot.load(path.join(__dirname, "..", "commands"));
        assert.ok(robot.commands.size > 0);
        assert.ok(robot.utils.fortuneAndWinds);

        const sentMessages = [];
        const mockMessage = {
            author: { id: "test-user-1", username: "TestUser", send: async (msg) => sentMessages.push(msg) },
            member: { displayName: "TestUser" },
            channel: { id: "test-chan-1", type: "text", send: async (msg) => { sentMessages.push(msg); return { edit: async () => {} }; } },
            mentions: { users: new Map() },
            content: "~fw rules",
            reply: async (msg) => sentMessages.push(msg),
        };
        robot.processRequest(mockMessage);
        assert.equal(sentMessages.length > 0, true);
        assert.ok(String(sentMessages[0]).includes("Fortunes and Winds"));

        const helpMessages = [];
        robot.processRequest({
            ...mockMessage,
            content: "~fw help",
            reply: async (msg) => helpMessages.push(msg),
        });
        assert.equal(helpMessages.length, 1);
        assert.ok(helpMessages[0].includes("~fw bet <amount>"));
        assert.ok(helpMessages[0].includes("~fw side <win|lose|3rolls|fewer> <amount>"));
        assert.ok(helpMessages[0].includes("~purse"));
        assert.ok(helpMessages[0].includes("~help fw"));
    }
});
