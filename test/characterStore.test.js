const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
    CharacterStore,
    CharacterStoreError,
    ATTRIBUTE_KEYS,
    MAX_CHARACTERS_PER_USER,
} = require("../characterStore");

function makeStore()
{
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "character-store-test-"));
    const filePath = path.join(tmpDir, "characters.json");
    return { tmpDir, filePath, store: new CharacterStore(filePath) };
}

const USER_A = "111";
const USER_B = "222";

test("add: creates a character with L5R starting defaults", () =>
{
    const { store } = makeStore();
    const char = store.add(USER_A, { name: "Brother Ronin" });

    assert.ok(char.id);
    assert.equal(char.userId, USER_A);
    assert.equal(char.name, "Brother Ronin");
    assert.equal(char.clan, null);
    assert.equal(char.void, 2);
    assert.equal(char.insight, 0);
    for (const key of ATTRIBUTE_KEYS)
        assert.equal(char.attributes[key], 2, `starting ${key} should be 2`);
    assert.deepEqual(char.money, { koku: 0, bu: 0, zeni: 0, fu: 0 });
    assert.deepEqual(char.skills, {});
    assert.deepEqual(char.techs, []);
    assert.deepEqual(char.spells, []);
    assert.deepEqual(char.merits, []);
    assert.deepEqual(char.flaws, []);
});

test("add: rejects missing or duplicate names", () =>
{
    const { store } = makeStore();
    store.add(USER_A, { name: "Ronin" });

    assert.throws(() => store.add(USER_A, {}),
        err => err instanceof CharacterStoreError && err.code === "INVALID");
    assert.throws(() => store.add(USER_A, { name: "  RONIN " }),
        err => err instanceof CharacterStoreError && err.code === "DUPLICATE_NAME");
    // Duplicate names are per-user: B may reuse the name.
    assert.ok(store.add(USER_B, { name: "ronin" }));
});

test("add: respects the per-user character cap", () =>
{
    const { store } = makeStore();
    for (let i = 0; i < MAX_CHARACTERS_PER_USER; i++)
        store.add(USER_A, { name: `Char ${i}` });
    assert.throws(() => store.add(USER_A, { name: "One too many" }),
        err => err instanceof CharacterStoreError && err.code === "TOO_MANY");
});

test("list/get/find return deep copies (mutation-safe)", () =>
{
    const { store } = makeStore();
    const char = store.add(USER_A, { name: "Ronin" });
    const seen = store.get(USER_A, char.id);
    seen.attributes.stamina = 9;
    seen.name = "Hacked";
    assert.equal(store.get(USER_A, char.id).attributes.stamina, 2);
    assert.equal(store.find(USER_A, "ronin").name, "Ronin");
    assert.equal(store.list(USER_A).length, 1);
});

test("find: case-insensitive", () =>
{
    const { store } = makeStore();
    const char = store.add(USER_A, { name: "Lord Iron" });
    assert.equal(store.find(USER_A, "LORD IRON").id, char.id);
    assert.equal(store.find(USER_A, "nobody"), null);
});

test("update: merges attributes, validates, and merges skills", () =>
{
    const { store } = makeStore();
    const char = store.add(USER_A, { name: "Ronin" });
    const updated = store.update(USER_A, char.id, {
        attributes: { stamina: 5, willpower: 4 },
        insight: 1,
        honor: 0.5,
        money: { koku: 1, bu: 2, zeni: 3 },
        skills: { archery: { rank: 3, emphasis: "hunting" } },
        spells: [{ spell: "fireball", element: "fire", rank: 2 }],
        techs: [{ rank: 1, tech: "flurry" }],
        merits: ["mentor"],
        flaws: ["impetuous"],
        wounds: 1,
        notes: "a wandering warrior",
    });

    assert.equal(updated.attributes.stamina, 5);
    assert.equal(updated.attributes.willpower, 4);
    assert.equal(updated.attributes.agility, 2); // untouched default survives
    assert.equal(updated.insight, 1);
    assert.equal(updated.honor, 0.5);
    assert.deepEqual(updated.money, { koku: 1, bu: 2, zeni: 3, fu: 0 });
    assert.deepEqual(updated.skills.archery, { rank: 3, emphasis: "hunting" });
    assert.deepEqual(updated.spells, [{ spell: "fireball", element: "fire", rank: 2 }]);
    assert.deepEqual(updated.techs, [{ rank: 1, tech: "flurry" }]);
    assert.deepEqual(updated.merits, ["mentor"]);
    assert.deepEqual(updated.flaws, ["impetuous"]);
    assert.equal(updated.wounds, 1);

    // Partial skill merge keeps the previous rank.
    const again = store.update(USER_A, char.id, { skills: { archery: { emphasis: "target" } } });
    assert.deepEqual(again.skills.archery, { rank: 3, emphasis: "target" });

    // Renaming must not collide with another of the user's characters.
    store.add(USER_A, { name: "Second" });
    assert.throws(() => store.update(USER_A, char.id, { name: "Second" }),
        err => err instanceof CharacterStoreError && err.code === "DUPLICATE_NAME");
});

test("update: rejects out-of-range values and unknown fields", () =>
{
    const { store } = makeStore();
    const char = store.add(USER_A, { name: "Ronin" });
    assert.throws(() => store.update(USER_A, char.id, { attributes: { stamina: 11 } }),
        err => err instanceof CharacterStoreError && err.code === "INVALID");
    assert.throws(() => store.update(USER_A, char.id, { honor: -1 }),
        err => err instanceof CharacterStoreError && err.code === "INVALID");
    assert.throws(() => store.update(USER_A, char.id, { hp: 5 }),
        err => err instanceof CharacterStoreError && err.code === "INVALID");
});

test("ownership: a user cannot touch another user's character", () =>
{
    const { store } = makeStore();
    const char = store.add(USER_B, { name: "Theirs" });
    assert.equal(store.canAccess(USER_A, char), false);
    assert.equal(store.canAccess(USER_B, char), true);
    assert.equal(store.get(USER_A, char.id), null);
    assert.equal(store.find(USER_A, "Theirs"), null);
    assert.throws(() => store.update(USER_A, char.id, { insight: 5 }),
        err => err instanceof CharacterStoreError && err.code === "NOT_FOUND");
    assert.equal(store.remove(USER_A, char.id), false);
    assert.equal(store.get(USER_B, char.id).name, "Theirs"); // untouched
});

test("remove: deletes the character", () =>
{
    const { store } = makeStore();
    const char = store.add(USER_A, { name: "Ronin" });
    assert.equal(store.remove(USER_A, char.id), true);
    assert.equal(store.get(USER_A, char.id), null);
    assert.equal(store.remove(USER_A, char.id), false);
});

test("persistence: mutations are written atomically and reload", () =>
{
    const { filePath, store } = makeStore();
    const char = store.add(USER_A, { name: "Ronin", attributes: { agility: 4 } });

    const onDisk = JSON.parse(fs.readFileSync(filePath, "utf8"));
    assert.equal(onDisk.characters[USER_A][0].name, "Ronin");
    assert.equal(onDisk.characters[USER_A][0].attributes.agility, 4);
    assert.ok(!fs.existsSync(`${filePath}.tmp`), "no temp file should be left behind");

    // A fresh store instance re-reads the data.
    const reloaded = new CharacterStore(filePath);
    const found = reloaded.find(USER_A, "ronin");
    assert.equal(found.id, char.id);
    assert.equal(found.attributes.agility, 4);
});

test("persistence: a corrupt file falls back to empty state", () =>
{
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "character-store-test-"));
    const filePath = path.join(tmpDir, "characters.json");
    fs.writeFileSync(filePath, "{ not json", "utf8");
    const store = new CharacterStore(filePath);
    assert.deepEqual(store.list(USER_A), []);
    // The store must still be able to write valid data afterwards.
    store.add(USER_A, { name: "Ronin" });
    assert.equal(JSON.parse(fs.readFileSync(filePath, "utf8")).characters[USER_A].length, 1);
});

test("ringsOf / healthOf: rings derive from attributes", () =>
{
    const { store } = makeStore();
    const char = store.add(USER_A, {
        name: "Ronin",
        attributes: { stamina: 2, willpower: 5, reflexes: 3, awareness: 4,
                      strength: 2, perception: 1, agility: 2, intelligence: 2 },
    });
    assert.deepEqual(store.ringsOf(char), { earth: 2, air: 3, water: 1, fire: 2, void: 2 });
    // Healthy level = Earth * 5.
    assert.deepEqual(store.healthOf(char), { max: 10, current: 10 });
    char.wounds = 4;
    assert.deepEqual(store.healthOf(char), { max: 10, current: 6 });
});

test("add: persists a fully-populated post-creation character spec (regression)", () =>
{
    const { store, filePath } = makeStore();
    const spec = {
        name: "TestShugenja",
        clan: "Phoenix",
        family: "Agasha",
        school: "Agasha Shugenja School",
        attributes: { intelligence: 3 },
        skills: {
            calligraphy: { rank: 1, emphasis: "Cipher" },
            defense: { rank: 1, emphasis: null },
            craft: { rank: 1, emphasis: null },
        },
        spells: [
            { spell: "Commune", element: "air", rank: 1 },
            { spell: "Sense", element: "air", rank: 1 },
        ],
        techs: [{ rank: 1, tech: "Elements of All Thing" }],
        money: { koku: 5, bu: 0, zeni: 0 },
    };
    const char = store.add(USER_A, spec);
    assert.ok(char.id);
    assert.equal(char.name, "TestShugenja");
    assert.equal(char.money.koku, 5);
    assert.equal(char.skills.craft.rank, 1);
    assert.equal(char.techs[0].tech, "Elements of All Thing");
    // It must be on disk, not just in memory.
    const onDisk = JSON.parse(fs.readFileSync(filePath, "utf8"));
    assert.equal(onDisk.characters[USER_A].length, 1);
    assert.equal(onDisk.characters[USER_A][0].spells.length, 2);
});

test("woundRanks: follows L5R 4e wound-rank rules (Earth x5 healthy, x2 else)", () =>
{
    const { store } = makeStore();
    // Earth = min(stamina, willpower) = 3
    const char = store.add(USER_A, {
        name: "Ronin",
        attributes: { stamina: 3, willpower: 3 },
    });
    const wr = store.woundRanks(char);
    assert.equal(wr.earth, 3);
    // Healthy = Earth*5 = 15; each later rank = Earth*2 = 6.
    assert.equal(wr.ranks[0].max, 15);
    assert.equal(wr.ranks[0].name, "Healthy");
    assert.equal(wr.ranks[1].max - wr.ranks[0].max, 6);
    assert.equal(wr.total, 15 + 6 * 7);
    // TN penalties.
    assert.equal(wr.ranks[1].tnPenalty, 3);  // Nicked
    assert.equal(wr.ranks[2].tnPenalty, 5);  // Grazed
    assert.equal(wr.ranks[3].tnPenalty, 10); // Hurt
    assert.equal(wr.ranks[6].tnPenalty, 40); // Down
    // Current rank resolves from wounds (Earth=3: Healthy 0-15, Nicked 15-21).
    const c = store.add(USER_A, { name: "Wounded", attributes: { stamina: 3, willpower: 3 } });
    c.wounds = 16;
    assert.equal(store.woundRanks(c).current.name, "Nicked");
});

test("setActive/getActive/activeCharacter: persists an active default character", () =>
{
    const { store, filePath } = makeStore();
    const a = store.add(USER_A, { name: "Alice" });
    const b = store.add(USER_A, { name: "Bob" });

    assert.equal(store.getActive(USER_A), null);
    assert.equal(store.activeCharacter(USER_A), null);

    assert.equal(store.setActive(USER_A, b.id), true);
    assert.equal(store.getActive(USER_A), b.id);
    assert.equal(store.activeCharacter(USER_A).name, "Bob");

    // Persisted to disk.
    assert.equal(JSON.parse(fs.readFileSync(filePath, "utf8")).active[USER_A], b.id);

    // Cannot set an id the user doesn't own.
    assert.equal(store.setActive(USER_A, "not-mine"), false);
    assert.equal(store.getActive(USER_A), b.id);

    // setActive fails for a character owned by another user.
    const other = store.add(USER_B, { name: "Carol" });
    assert.equal(store.setActive(USER_A, other.id), false);
});

test("locate: global lookup by id across all users; deep copy; null when unknown", () =>
{
    const { store } = makeStore();
    const a = store.add(USER_A, { name: "Alice" });
    const b = store.add(USER_B, { name: "Bob" });

    const hitA = store.locate(a.id);
    assert.equal(hitA.userId, USER_A);
    assert.equal(hitA.character.name, "Alice");

    const hitB = store.locate(b.id);
    assert.equal(hitB.userId, USER_B);
    assert.equal(hitB.character.name, "Bob");

    // Deep-copy safety.
    hitA.character.name = "Hacked";
    assert.equal(store.get(USER_A, a.id).name, "Alice");

    assert.equal(store.locate("does-not-exist"), null);
    assert.equal(store.locate(""), null);
    assert.equal(store.locate(null), null);
});

test("manageAs: owner or boss may act; boss acts as the owner's userId", () =>
{
    const { store } = makeStore();
    const char = store.add(USER_A, { name: "Alice" });

    assert.equal(store.manageAs(char, USER_A, undefined), USER_A);      // owner
    assert.equal(store.manageAs(char, USER_B, []), null);               // stranger
    assert.equal(store.manageAs(char, USER_B, "999"), null);            // boss elsewhere
    assert.equal(store.manageAs(char, "999", "999"), USER_A);           // boss (string) -> owner
    assert.equal(store.manageAs(char, "999", [USER_B, "999"]), USER_A); // boss (array) -> owner
    assert.equal(store.manageAs(null, USER_A, "999"), null);            // no char
});

test("experience: insight, insight rank, and XP cost formulas (L5R 4e)", () =>
{
    const { store } = makeStore();
    const c = store.add(USER_A, { name: "Ronin" }); // all traits 2, void 2, no skills
    // Insight = (5 rings * 2) * 10 + 0 skills = 100.
    assert.equal(store.insightOf(c), 100);
    assert.equal(CharacterStore.insightRank(100), 1);

    // Cost formulas.
    assert.equal(CharacterStore.traitCost(2, 3), 12);  // 4 x 3
    assert.equal(CharacterStore.traitCost(2, 4), 28);  // 4x3 + 4x4
    assert.equal(CharacterStore.voidCost(2, 3), 18);   // 6 x 3
    assert.equal(CharacterStore.skillCost(0, 1), 1);   // 1 x 1
    assert.equal(CharacterStore.skillCost(1, 3), 5);   // 2 + 3
});

test("experience: earn XP and spend on traits/skills persists", () =>
{
    const { store, filePath } = makeStore();
    const c = store.add(USER_A, { name: "Ronin" }); // starts with 40 XP (default)
    let updated = store.spendXpTrait(USER_A, c.id, "stamina", 3); // 12 XP
    assert.equal(store.xpOf(updated), 28);
    assert.equal(updated.attributes.stamina, 3);

    updated = store.spendXpSkill(USER_A, c.id, "kenjutsu", 1); // 1 XP
    assert.equal(store.xpOf(updated), 27);
    assert.equal(updated.skills.kenjutsu.rank, 1);

    // Not enough XP -> throws and does not change.
    assert.throws(() => store.spendXpTrait(USER_A, c.id, "agility", 5), /Needs .* XP/);
    assert.equal(store.get(USER_A, c.id).xp, 27);

    // Persisted to disk.
    const onDisk = JSON.parse(fs.readFileSync(filePath, "utf8")).characters[USER_A][0];
    assert.equal(onDisk.xp, 27);
});

test("money: fu field is supported alongside koku/bu/zeni", () =>
{
    const { store } = makeStore();
    const c = store.add(USER_A, { name: "Ronin", money: { koku: 2, bu: 3, zeni: 4, fu: 9 } });
    assert.deepEqual(c.money, { koku: 2, bu: 3, zeni: 4, fu: 9 });
    // Missing fu defaults to 0.
    const c2 = store.add(USER_B, { name: "Bob", money: { koku: 1 } });
    assert.equal(c2.money.fu, 0);
});

test("merits/flaws: add and remove ids via update", () =>
{
    const { store } = makeStore();
    const c = store.add(USER_A, { name: "Ronin", merits: ["absolute_direction"], flaws: ["antisocial"] });
    const u1 = store.update(USER_A, c.id, { merits: ["absolute_direction", "sage"], flaws: [] });
    assert.deepEqual(u1.merits, ["absolute_direction", "sage"]);
    assert.deepEqual(u1.flaws, []);
    const u2 = store.update(USER_A, c.id, { merits: [] });
    assert.deepEqual(u2.merits, []);
});

test("katas: learn/purchase and remove, spendXp enforces cost", () =>
{
    const { store } = makeStore();
    const c = store.add(USER_A, { name: "Ronin", katas: ["striking_as_earth"] }); // starts with 40 XP
    // spendXp deducts and enforces.
    let u = store.spendXp(USER_A, c.id, 3);
    assert.equal(store.xpOf(u), 37);
    assert.throws(() => store.spendXp(USER_A, c.id, 99), /Needs 99 XP/);
    // remove a kata via update.
    u = store.update(USER_A, c.id, { katas: [] });
    assert.deepEqual(u.katas, []);
});

test("kiho: add/remove and spendXp enforces cost", () =>
{
    const { store } = makeStore();
    const c = store.add(USER_A, { name: "Monk", school: "Monk School" }); // starts with 40 XP
    store.update(USER_A, c.id, { kiho: ["air_fist"] });
    store.spendXp(USER_A, c.id, 3);
    assert.equal(store.xpOf(store.get(USER_A, c.id)), 37);
    const u = store.update(USER_A, c.id, { kiho: [] });
    assert.deepEqual(u.kiho, []);
});

test("spells: add/memorize and remove, spendXp enforces cost", () =>
{
    const { store } = makeStore();
    const c = store.add(USER_A, { name: "Isawa", school: "Isawa Shugenja School" }); // starts with 40 XP
    store.update(USER_A, c.id, { spells: [{ spell: "Armor Of Earth", element: "earth", rank: 1 }] });
    store.spendXp(USER_A, c.id, 1);
    assert.equal(store.xpOf(store.get(USER_A, c.id)), 39);
    const u = store.update(USER_A, c.id, { spells: [] });
    assert.deepEqual(u.spells, []);
});
