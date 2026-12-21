const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { CharacterStore } = require("../characterStore");

function makeStore() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "charstore-"));
    const file = path.join(dir, "characters.json");
    return { store: new CharacterStore(file), file, dir };
}

function baseChar(skills = {}) {
    return {
        attributes: {
            stamina: 2, willpower: 2,
            reflexes: 2, awareness: 2,
            strength: 2, perception: 2,
            agility: 2, intelligence: 2,
        },
        void: 2,
        skills,
    };
}

test("insight thresholds and rank 8 cap", () => {
    const cases = [
        [0, 1], [149, 1], [150, 2], [174, 2], [175, 3], [199, 3],
        [200, 4], [224, 4], [225, 5], [249, 5], [250, 6], [274, 6],
        [275, 7], [299, 7], [300, 8], [324, 8], [325, 8], [400, 8], [9999, 8],
    ];
    for (const [insight, rank] of cases) {
        assert.equal(CharacterStore.insightRank(insight), rank, `insight ${insight}`);
    }
});

test("insight = 10*rings + skills + Courtier/Etiquette mastery bonuses", () => {
    const { store } = makeStore();
    // 5 rings at 2 = 100, no skills
    assert.equal(store.insightOf(baseChar()), 100);
    // Courtier 3: +3 ranks +3 Insight
    assert.equal(store.insightOf(baseChar({ courtier: { rank: 3 } })), 106);
    // Courtier 7: +7 ranks +3 +7 Insight
    assert.equal(store.insightOf(baseChar({ courtier: { rank: 7 } })), 117);
    // Etiquette 3: +3 ranks +3 Insight
    assert.equal(store.insightOf(baseChar({ etiquette: { rank: 3 } })), 106);
    // Both at 3: 100 + 6 ranks + 6 Insight
    assert.equal(store.insightOf(baseChar({
        courtier: { rank: 3 }, etiquette: { rank: 3 },
    })), 112);
});

test("insight bonus resolver only adds non-builtin skills", () => {
    const { store } = makeStore();
    CharacterStore.setInsightBonusResolver((c) => {
        const sp = c.skills && c.skills.lore;
        return sp && sp.rank >= 5 ? 5 : 0;
    });
    try {
        assert.equal(store.insightOf(baseChar({
            courtier: { rank: 3 }, lore: { rank: 5 },
        })), 100 + 8 + 3 + 5);
    } finally {
        CharacterStore.setInsightBonusResolver(null);
    }
});

test("corrupt data file is backed up and never overwritten", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "charstore-"));
    const file = path.join(dir, "characters.json");
    fs.writeFileSync(file, "{not json");
    const store = new CharacterStore(file);
    assert.equal(store.loadFailed, true);
    store.save();
    assert.equal(fs.readFileSync(file, "utf8"), "{not json");
    const backups = fs.readdirSync(dir).filter((f) => f.startsWith("characters.json.corrupt-"));
    assert.equal(backups.length, 1);
});

test("table snapshots round-trip through the store", () => {
    const { file } = makeStore();
    const store = new CharacterStore(file);
    store.saveTable("chan1", { phase: "betting", shooter: { id: "u1", name: "A" } });
    store.recordBankerSettlement(10, 5);

    const reloaded = new CharacterStore(file);
    assert.equal(reloaded.listTables().length, 1);
    assert.deepEqual(reloaded.listTables()[0].snapshot.shooter, { id: "u1", name: "A" });
    assert.deepEqual(reloaded.getBankerStats(), { netFu: 5, collectedFu: 10, paidFu: 5 });

    reloaded.removeTable("chan1");
    assert.equal(reloaded.listTables().length, 0);
});
