const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { CharacterStore } = require("../characterStore");
const l5r = require("../characterData");
const { resolveCharRoll, normToken, skillIdForToken, defaultSkillTn } = require("../charRoll");

function makeData() {
    const d = l5r.loadL5RData();
    return d;
}

function makeStore() {
    const filePath = path.join(os.tmpdir(), `charroll-${Date.now()}-${Math.random()}.json`);
    return new CharacterStore(filePath);
}

test("normToken: normalizes skill id/name comparisons", () => {
    assert.equal(normToken("Lore: History"), "lorehistory");
    assert.equal(normToken("Lore (History)"), "lorehistory");
    assert.equal(normToken("lore_history"), "lorehistory");
    assert.equal(normToken(""), "");
});

test("skillIdForToken: finds skills by id or human name", () => {
    const d = makeData();
    // Kenjutsu exists in the data pack.
    const byId = skillIdForToken(d, "kenjutsu");
    assert.ok(byId);
    assert.equal(byId.name, "Kenjutsu");
    // By name.
    const byName = skillIdForToken(d, "Kenjutsu");
    assert.ok(byName);
    assert.equal(byName.id, byId.id);
    // Unknown.
    assert.equal(skillIdForToken(d, "nonsense"), null);
});

test("resolveCharRoll: skilled roll uses Skill Rank + Trait pool, keep Trait", () => {
    const s = makeStore();
    const d = makeData();
    // Kenjutsu pairs with Agility (from data). Character has Agility 4 and Kenjutsu 3.
    s.add("U1", {
        name: "Ronin",
        attributes: { agility: 4, reflexes: 4 },
        skills: { kenjutsu: { rank: 3 } },
    });
    const r = resolveCharRoll(s, d, "U1", "Ronin", "kenjutsu");
    assert.equal(r.ok, true);
    assert.equal(r.skilled, true);
    assert.equal(r.pool, 3 + 4);       // rank + trait
    assert.equal(r.kept, 4);           // trait
    assert.equal(r.explodeOn, 10);     // skilled dice explode on 10
    assert.equal(r.trait, "agility");
});

test("resolveCharRoll: unskilled (attribute) roll never explodes, keeps floor(attr/2)", () => {
    const s = makeStore();
    const d = makeData();
    s.add("U1", { name: "Ronin", attributes: { agility: 4, reflexes: 4 } });
    const r = resolveCharRoll(s, d, "U1", "Ronin", "agility");
    assert.equal(r.ok, true);
    assert.equal(r.skilled, false);
    assert.equal(r.pool, 4);                 // trait
    assert.equal(r.kept, 2);                 // floor(4/2)
    assert.equal(r.explodeOn, 11);           // dice never explode
});

test("resolveCharRoll: missing character / unknown skill return clean errors", () => {
    const s = makeStore();
    const d = makeData();
    const noChar = resolveCharRoll(s, d, "U1", "Nobody", "agility");
    assert.equal(noChar.ok, false);
    assert.match(noChar.error, /No character named "Nobody"/);

    s.add("U1", { name: "Ronin" });
    const badSkill = resolveCharRoll(s, d, "U1", "Ronin", "not_a_real_skill");
    assert.equal(badSkill.ok, false);
    assert.match(badSkill.error, /not found/);
});

test("defaultSkillTn: rises with rank", () => {
    assert.equal(defaultSkillTn(1), 5);
    assert.equal(defaultSkillTn(2), 10);
    assert.equal(defaultSkillTn(3), 15);
    assert.equal(defaultSkillTn(0), 5); // clamps to rank 1
});
