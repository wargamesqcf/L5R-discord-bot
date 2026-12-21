const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { CharacterStore } = require("../characterStore");
const { resolveCharRoll } = require("../charRoll");

// ---- Helper: temp store per test ----
function makeStore() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "char-lifecycle-"));
    const file = path.join(dir, "characters.json");
    return { store: new CharacterStore(file), dir, file };
}

// =======================================================================
// Character lifecycle: creation → manage → active → edit everything
// =======================================================================

test("full character lifecycle: create, set active, edit skills/traits/void/XP/money", () => {
    const { store, dir } = makeStore();
    try {
        const userId = "player1";

        // 1. Create character
        const char = store.add(userId, {
            name: "Ronin",
            clan: "Ronin",
            attributes: { stamina: 3, willpower: 2, reflexes: 3, awareness: 2,
                strength: 2, perception: 2, agility: 3, intelligence: 2 },
            void: 2,
            skills: { kenjutsu: { rank: 3, emphasis: "Katana" }, etiquette: { rank: 2 } },
            money: { koku: 1, bu: 2, zeni: 5 },
        });
        assert.equal(char.name, "Ronin");
        assert.equal(char.userId, userId);
        assert.equal(char.skills.kenjutsu.rank, 3);
        assert.equal(char.skills.kenjutsu.emphasis, "Katana");

        // List shows it
        const list = store.list(userId);
        assert.equal(list.length, 1);

        // 2. Set active
        assert.equal(store.setActive(userId, char.id), true);
        const active = store.activeCharacter(userId);
        assert.equal(active.name, "Ronin");

        // 3. Edit traits (spendXpTrait raises cost: 4 * newRank)
        const beforeXp = store.xpOf(active);
        const raised = store.spendXpTrait(userId, char.id, "agility", 4);
        assert.equal(raised.attributes.agility, 4);
        assert.equal(raised.xp, beforeXp - 16); // 4 ranks * 4 xp = 16

        // 4. Edit Void
        const raisedVoid = store.spendXpTrait(userId, char.id, "void", 3);
        assert.equal(raisedVoid.void, 3);

        // 5. Raise a skill (1 x new rank)
        const raisedSkill = store.spendXpSkill(userId, char.id, "kenjutsu", 4);
        assert.equal(raisedSkill.skills.kenjutsu.rank, 4);

        // 6. Buy an emphasis (flat 2 xp)
        const withEmphasis = store.spendXpEmphasis(userId, char.id, "etiquette", "Court");
        assert.equal(withEmphasis.skills.etiquette.emphasis, "Court");

        // 7. Earn XP
        const earned = store.earnXp(userId, char.id, 10);
        // 40 start - 16 (agility 3->4) - 18 (void 2->3) - 4 (kenjutsu 3->4) - 2 (emphasis) = 0; +10 = 10
        assert.equal(earned.xp, 10);

        // 8. Insight reflects rings + skills + mastery bonuses
        const insight = store.insightOf(earned);
        assert.ok(Number.isInteger(insight) && insight > 0);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("money: parseCurrency round-trips through breakdown/formatCurrency", () => {
    const { parseCurrency, breakdown, formatCurrency } = require("../currency");

    // Valid amounts
    const cases = [
        ["1 koku", 500],
        ["2 koku 3 bu", 1300],
        ["1k 2b 5z", 750],
        ["3 ichibukin", 300],
        ["50 fu", 50],
        ["1 b", 100],
        ["5 z", 50],
    ];
    for (const [input, expectedFu] of cases) {
        const parsed = parseCurrency(input);
        assert.equal(parsed.ok, true, `${input} should parse`);
        assert.equal(parsed.fu, expectedFu, `${input} fu`);
        // round-trip through breakdown + format
        const parts = breakdown(parsed.fu);
        const formatted = formatCurrency(parsed.fu);
        assert.ok(formatted.length > 0, `${input} formats to non-empty`);
    }

    // Negative rejected
    assert.equal(parseCurrency("-1 koku").ok, false);
    assert.equal(parseCurrency("1 -2 bu").ok, false);

    // Unparseable rejected
    assert.equal(parseCurrency("").ok, false);
    assert.equal(parseCurrency("100").ok, false); // no unit
    assert.equal(parseCurrency("1 dragon").ok, false); // unknown unit
    assert.equal(parseCurrency(123).ok, false); // not a string
});

test("purse: set, deduct, credit and pay between users (active character's money)", () => {
    const { store, dir, file } = makeStore();
    try {
        const a = "alice", b = "bob";

        // No active character → no purse, and every purse operation refuses.
        assert.equal(store.purseOf(a), null);
        assert.equal(store.deductPurseFu(a, 200).ok, false);

        store.add(a, { name: "Alice" });
        store.setActive(a, store.list(a)[0].id);
        assert.equal(store.setPurseFu(a, 5000).ok, true);
        store.add(b, { name: "Bob" });
        store.setActive(b, store.list(b)[0].id);
        store.setPurseFu(b, 1000);

        // Alice pays Bob 2 bu (200 fu): deduct from her purse, credit his.
        const pay = store.deductPurseFu(a, 200);
        assert.equal(pay.ok, true);
        assert.equal(pay.balanceFu, 4800);
        assert.equal(store.adjustPurseFu(b, 200).balanceFu, 1200);

        // Refund Alice (e.g. a pulled bet).
        assert.equal(store.creditPurseFu(a, 200).balanceFu, 5000);

        // Insufficient funds rejected, balance unchanged.
        const over = store.deductPurseFu(a, 999999);
        assert.equal(over.ok, false);
        assert.equal(store.purseOf(a).fu, 5000);

        // Purse money persists in the character's money field (koku/bu/zeni/fu).
        const reloaded = new CharacterStore(file);
        assert.equal(reloaded.purseOf(a).fu, 5000);
        assert.deepEqual(reloaded.activeCharacter(a).money, { koku: 10, bu: 0, zeni: 0, fu: 0 });

        // Leaderboard ranks active characters by purse.
        const board = store.purseLeaderboard();
        assert.equal(board[0].charName, "Alice");
        assert.equal(board[0].fu, 5000);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("reparent moves a character to a new owner and clears the old active slot", () => {
    const { store, dir } = makeStore();
    try {
        const a = "alice", b = "bob";
        store.add(a, { name: "Hero" });
        const id = store.list(a)[0].id;
        store.setActive(a, id);
        assert.equal(store.activeCharacter(a).name, "Hero");

        const moved = store.reparent(a, id, b);
        assert.equal(moved.userId, b);
        assert.equal(store.list(a).length, 0);
        assert.equal(store.activeCharacter(a), null); // old owner lost the active slot
        assert.equal(store.purseOf(a), null);

        // The moved character is fully usable under the new owner.
        store.add(b, { name: "Sidekick" });
        store.setActive(b, store.list(b)[store.list(b).length - 1].id);
        const updated = store.earnXp(b, id, 5);
        assert.equal(updated.name, "Hero");
        assert.equal(store.xpOf(updated), 45); // new characters start at 40 XP

        // Reparenting an unknown character throws a typed error, not a crash.
        assert.throws(() => store.reparent(a, "nope", b), { code: "NOT_FOUND" });
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("heritage roll effects apply to character (money, honor, skills, merits)", () => {
    const { store, dir } = makeStore();
    try {
        const char = store.add("p1", { name: "Hero", honor: 10, money: { koku: 0, bu: 0, zeni: 0, fu: 0 } });

        const result = store.applyHeritage("p1", char.id, {
            effects: {
                honor: 2,
                glory: 1,
                money: { koku: 0, bu: 1, zeni: 0 },
                xp: 5,
                skills: { athletics: { rank: 1 } },
                merits: ["Strong"],
            },
        });

        assert.equal(result.ok, true);
        const updated = result.character;
        assert.equal(updated.honor, 12);
        assert.equal(updated.glory, 1);
        assert.equal(updated.money.bu, 1);
        assert.equal(updated.xp, 45); // 40 start + 5
        assert.equal(updated.skills.athletics.rank, 1);
        assert.ok(updated.merits.includes("Strong"));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("duplicate name and max-characters limits enforced", () => {
    const { store, dir } = makeStore();
    try {
        store.add("p1", { name: "Dupe" });
        let dupErr;
        try { store.add("p1", { name: "DUPE" }); } catch (e) { dupErr = e; }
        assert.ok(dupErr, "expected DUPLICATE_NAME error");
        assert.equal(dupErr.code, "DUPLICATE_NAME");

        // Fill to max
        const store2 = new CharacterStore(path.join(dir, "c2.json"));
        for (let i = 0; i < 10; i++) store2.add("p2", { name: `Char${i}` });
        let maxErr;
        try { store2.add("p2", { name: "TooMany" }); } catch (e) { maxErr = e; }
        assert.ok(maxErr, "expected TOO_MANY error");
        assert.equal(maxErr.code, "TOO_MANY");
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("insight rank thresholds and cap", () => {
    const cases = [
        [0, 1], [149, 1], [150, 2], [174, 2], [175, 3], [199, 3],
        [200, 4], [224, 4], [225, 5], [249, 5], [250, 6], [274, 6],
        [275, 7], [299, 7], [300, 8], [324, 8], [325, 8], [400, 8], [9999, 8],
    ];
    for (const [insight, rank] of cases) {
        assert.equal(CharacterStore.insightRank(insight), rank, `insight ${insight}`);
    }
});

test("error reporting: self-tracked vs user-reported kinds distinguished", () => {
    const ERROR_KIND_SELF = "error";
    const ERROR_KIND_USER = "report";

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "char-err-"));
    const log = path.join(dir, "characterErrors.log");
    try {
        // Append helper mirroring commands/character.js
        const append = (kind, entry) => {
            assert.ok(kind === ERROR_KIND_SELF || kind === ERROR_KIND_USER, "invalid kind");
            const line = JSON.stringify({ kind, ...entry }) + "\n";
            fs.mkdirSync(path.dirname(log), { recursive: true });
            fs.appendFileSync(log, line, "utf8");
        };

        // Self-reported (auto-captured by trackError)
        append(ERROR_KIND_SELF, {
            userId: "u1", error: "boom", context: "editPanel", screen: "clan",
            stack: "Error: boom\n    at x", time: Date.now(), timestamp: new Date().toISOString(),
        });
        // User-reported (via Discord UI error-details button)
        append(ERROR_KIND_USER, {
            userId: "u1", screen: "clan", error: "user-described issue",
            description: "I clicked Keep on the earth die and it crashed.",
            context: "renderPostCreation", time: Date.now(), timestamp: new Date().toISOString(),
        });

        const lines = fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map(JSON.parse);
        assert.equal(lines.length, 2);
        assert.equal(lines[0].kind, ERROR_KIND_SELF);
        assert.equal(lines[0].context, "editPanel");
        assert.equal(lines[1].kind, ERROR_KIND_USER);
        assert.equal(lines[1].description, "I clicked Keep on the earth die and it crashed.");

        // Invalid kind rejected
        assert.throws(() => append("bogus", {}), /invalid kind/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

// =======================================================================
// Wound tracking per talesofrokugan.com/rules/#Wounds
// =======================================================================

test("woundRanks uses the single wounds value", () => {
    const { store, dir } = makeStore();
    try {
        const char = store.add("p1", { name: "Hero", attributes: { stamina: 2, willpower: 2, reflexes: 2, awareness: 2, strength: 2, perception: 2, agility: 2, intelligence: 2 } });

        // Earth 2 -> Healthy = 10, each rank = 2
        assert.deepEqual(store.woundRanks(char).current.name, "Healthy");
        assert.equal(store.woundRanks(char).current.tnPenalty, 0);

        // Inflict 5 damage -> still Healthy (Healthy cap = Earth*5 = 10)
        const dmg = store.inflictDamage("p1", char.id, 5);
        assert.equal(store.netWounds(dmg), 5);
        assert.deepEqual(store.woundRanks(dmg).current.name, "Healthy");

        // Inflict 6 more -> wounds = 11, which is Nicked (10-11)
        const dmg2 = store.inflictDamage("p1", char.id, 6);
        assert.equal(store.netWounds(dmg2), 11);
        assert.deepEqual(store.woundRanks(dmg2).current.name, "Nicked");
        assert.equal(store.woundRanks(dmg2).current.tnPenalty, 3);

        // Heal 5 -> wounds = 6, back to Healthy
        const healed = store.healDamage("p1", char.id, 5);
        assert.equal(store.netWounds(healed), 6);
        assert.equal(healed.wounds, 6);
        assert.equal("woundsHealed" in healed, false);
        assert.deepEqual(store.woundRanks(healed).current.name, "Healthy");
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("healDamage never takes wounds below 0", () => {
    const { store, dir } = makeStore();
    try {
        const char = store.add("p1", { name: "Hero", attributes: { stamina: 2, willpower: 2, reflexes: 2, awareness: 2, strength: 2, perception: 2, agility: 2, intelligence: 2 } });
        store.inflictDamage("p1", char.id, 5);

        // Try to heal 100 when only 5 wounds
        const healed = store.healDamage("p1", char.id, 100);
        assert.equal(store.netWounds(healed), 0);
        assert.equal(healed.wounds, 0); // floored at 0
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("legacy wounds/woundsHealed records combine into one wounds value on load", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "char-legacy-wounds-"));
    const file = path.join(dir, "characters.json");
    try {
        fs.writeFileSync(file, JSON.stringify({
            characters: { p1: [{ id: "legacy-1", userId: "p1", name: "loto", wounds: 24, woundsHealed: 10, attributes: { stamina: 3, willpower: 3, reflexes: 3, awareness: 3, strength: 2, perception: 2, agility: 2, intelligence: 2 } }] },
        }));
        const store = new CharacterStore(file);
        const loaded = store.get("p1", "legacy-1");
        assert.equal(loaded.wounds, 14);
        assert.equal("woundsHealed" in loaded, false);
        assert.equal(store.netWounds(loaded), 14);
        store.save();
        assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).characters.p1[0].wounds, 14);
        assert.equal("woundsHealed" in JSON.parse(fs.readFileSync(file, "utf8")).characters.p1[0], false);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("wound TN penalty applies to character rolls", () => {
    const { store, dir } = makeStore();
    try {
        const d = { ok: true, skills: [] }; // no skill defs needed for unskilled
        const char = store.add("p1", { name: "Hero", attributes: { stamina: 2, willpower: 2, reflexes: 2, awareness: 2, strength: 2, perception: 2, agility: 2, intelligence: 2 } });

        // Healthy -> no penalty
        res = resolveCharRoll(store, d, "p1", "Hero", "agility", undefined);
        assert.equal(res.woundPenalty, 0);

        // Inflict enough to be Grazed: Earth=2, Healthy=0-9, Nicked=10-13, Grazed=14-17
        store.inflictDamage("p1", char.id, 14);
        res = resolveCharRoll(store, d, "p1", "Hero", "agility", undefined);
        assert.equal(res.woundPenalty, 5);
        assert.ok(res.note.includes("wound TN +5"));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("wound TN penalty applies to skilled rolls with a custom TN (loto/kyujutsu tn5)", () => {
    const { store, dir } = makeStore();
    try {
        // Earth 3 (sta/wil 3) -> Healthy 0-14, Nicked 15-20, Grazed 21-26 (+5).
        const char = store.add("p1", {
            name: "loto",
            attributes: { stamina: 3, willpower: 3, reflexes: 3, awareness: 3, strength: 2, perception: 2, agility: 2, intelligence: 2 },
            skills: { kyujutsu: { rank: 4, emphasis: "Yumi" } },
        });
        store.inflictDamage("p1", char.id, 24);
        const d = { ok: true, skills: [{ id: "kyujutsu", name: "Kyujutsu", trait: "reflexes" }] };

        // ~char:loto:kyujutsu tn5: base TN stays 5 here; the handler must
        // add woundPenalty (5) -> TN 10, exactly as the sheet lists (+5).
        const res = resolveCharRoll(store, d, "p1", "loto", "kyujutsu", 5);
        assert.equal(res.ok, true);
        assert.equal(res.tn, 5);
        assert.equal(res.woundPenalty, 5);
        assert.ok(res.note.includes("wound TN +5"));

        // Without an explicit TN, the default (rank 4 -> 20) is also reported
        // separately from the penalty, so the handler adds 5 -> TN 25.
        const def = resolveCharRoll(store, d, "p1", "loto", "kyujutsu", undefined);
        assert.equal(def.tn, 20);
        assert.equal(def.woundPenalty, 5);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("healthOf reports net wounds", () => {
    const { store, dir } = makeStore();
    try {
        const char = store.add("p1", { name: "Hero", attributes: { stamina: 2, willpower: 2, reflexes: 2, awareness: 2, strength: 2, perception: 2, agility: 2, intelligence: 2 } });
        // Earth 2 -> max health = 10
        const h = store.healthOf(char);
        assert.equal(h.max, 10);
        assert.equal(h.current, 10);
        assert.equal(h.netWounds, 0);

        const afterDmg = store.inflictDamage("p1", char.id, 3);
        const h2 = store.healthOf(afterDmg);
        assert.equal(h2.current, 7);
        assert.equal(h2.netWounds, 3);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("inflictDamage and healDamage reject negative amounts", () => {
    const { store, dir } = makeStore();
    try {
        const char = store.add("p1", { name: "Hero", attributes: { stamina: 2, willpower: 2, reflexes: 2, awareness: 2, strength: 2, perception: 2, agility: 2, intelligence: 2 } });
        assert.throws(() => store.inflictDamage("p1", char.id, -5), /damage must be a non-negative integer/);
        assert.throws(() => store.healDamage("p1", char.id, -5), /healing must be a non-negative integer/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
