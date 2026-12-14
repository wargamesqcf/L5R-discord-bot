const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
    loadL5RData,
    familiesForClan,
    basicSchoolsForClan,
    pageOf,
    selectOptions,
    skillsForCategories,
    spellsForElement,
    heritageTableForClan,
    rollHeritage,
    schoolMagic,
    PAGE_SIZE,
} = require("../characterData");

const CLANS = [
    { id: "crane", name: "Crane" },
    { id: "scorpion", name: "Scorpion" },
    { id: "various", name: "Various" },
];
const FAMILIES = [
    { id: "crane_doji", name: "Doji", clanid: "crane", trait: "awareness" },
    { id: "crane_kakita", name: "Kakita", clanid: "crane", trait: "agility" },
    { id: "scorpion_kitsune", name: "Kitsune", clanid: "scorpion", trait: "perception" },
];
const SCHOOLS = [
    { id: "crane_kakita_bushi_school", name: "Kakita Bushi School", clanid: "crane", basic: true },
    { id: "crane_kenshinzen", name: "Kenshinzen", clanid: "crane", basic: false },
    { id: "crane_asahina_shugenja_school", name: "Asahina Shugenja School", clanid: "crane", basic: true },
    { id: "scorpion_kitsune_spy_school", name: "Kitsune Spy School", clanid: "scorpion", basic: true },
];

function makeDataDir({ clans = CLANS, families = FAMILIES, schools = SCHOOLS } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "l5r-data-test-"));
    fs.writeFileSync(path.join(dir, "clans.json"), JSON.stringify(clans));
    fs.writeFileSync(path.join(dir, "families.json"), JSON.stringify(families));
    fs.writeFileSync(path.join(dir, "schools.json"), JSON.stringify(schools));
    return dir;
}

test("familiesForClan: filters by clanid and sorts by name", () => {
    const d = { families: FAMILIES };
    assert.deepEqual(familiesForClan(d, "crane").map(f => f.id),
        ["crane_doji", "crane_kakita"]);
    assert.deepEqual(familiesForClan(d, "scorpion").map(f => f.id),
        ["scorpion_kitsune"]);
    assert.deepEqual(familiesForClan(d, "various"), []);
    assert.deepEqual(familiesForClan(d, "nope"), []);
    assert.deepEqual(familiesForClan(null, "crane"), []);
    assert.deepEqual(familiesForClan({ families: null }, "crane"), []);
});

test("basicSchoolsForClan: filters by clanid and excludes non-basic schools", () => {
    const d = { schools: SCHOOLS };
    assert.deepEqual(basicSchoolsForClan(d, "crane").map(s => s.id),
        ["crane_asahina_shugenja_school", "crane_kakita_bushi_school"]);
    assert.deepEqual(basicSchoolsForClan(d, "scorpion").map(s => s.id),
        ["scorpion_kitsune_spy_school"]);
    assert.deepEqual(basicSchoolsForClan(d, "various"), []);
    assert.ok(basicSchoolsForClan(
        { schools: [{ id: "x", name: "X", clanid: "crane" }] }, "crane")
        .some(s => s.id === "x"));
});

test("pageOf: paginates at 25 and clamps pages", () => {
    const items = Array.from({ length: 60 }, (_, i) => ({ id: `s${i}`, name: `S${i}` }));

    const p1 = pageOf(items, 1);
    assert.equal(p1.count, 3);
    assert.equal(p1.options.length, PAGE_SIZE);
    assert.equal(p1.options[0].id, "s0");
    assert.equal(p1.options[24].id, "s24");
    assert.equal(p1.hasPrev, false);
    assert.equal(p1.hasNext, true);

    const p3 = pageOf(items, 3);
    assert.equal(p3.options.length, 10);
    assert.equal(p3.options[0].id, "s50");
    assert.equal(p3.hasPrev, true);
    assert.equal(p3.hasNext, false);

    assert.equal(pageOf(items, 0).page, 1);
    assert.equal(pageOf(items, "99").page, 3);
    assert.equal(pageOf(items, undefined).page, 1);

    const small = pageOf(items.slice(0, 25), 1);
    assert.equal(small.count, 1);
    assert.equal(small.options.length, 25);
    assert.equal(small.hasNext, false);
    assert.equal(pageOf([], 1).count, 1);
});

test("selectOptions: maps records to Discord options and clamps labels", () => {
    assert.deepEqual(selectOptions([{ id: "crane", name: "Crane" }],),
        [{ value: "crane", label: "Crane" }]);
    const [o] = selectOptions([{ id: "a", name: "x".repeat(200) }]);
    assert.equal(o.label.length, 98);
    assert.ok(o.label.endsWith("…"));
    assert.deepEqual(selectOptions(null), []);
    assert.deepEqual(selectOptions("nope"), []);
});

test("loadL5RData: ok with a valid dir, graceful failure otherwise", () => {
    const good = makeDataDir({ clans: CLANS, families: FAMILIES, schools: SCHOOLS });
    const d = loadL5RData(good);
    assert.equal(d.ok, true);
    assert.deepEqual(d.clans.map(c => c.id), CLANS.map(c => c.id));
    assert.equal(d.families.length, FAMILIES.length);
    assert.equal(d.schools.length, SCHOOLS.length);
    assert.deepEqual(d.skills, []);
    assert.deepEqual(d.spells, []);
    assert.deepEqual(d.merits, []);
    assert.deepEqual(d.flaws, []);

    const missing = fs.mkdtempSync(path.join(os.tmpdir(), "l5r-missing-"));
    const bad = loadL5RData(missing);
    assert.equal(bad.ok, false);
    assert.match(bad.reason, /clans\.json/);

    const corrupt = makeDataDir({ clans: CLANS, families: FAMILIES, schools: SCHOOLS });
    fs.writeFileSync(path.join(corrupt, "families.json"), "{not json");
    assert.equal(loadL5RData(corrupt).ok, false);
});

test("skillsForCategories / spellsForElement: filter by type / element", () => {
    const d = {
        skills: [
            { id: "kenjutsu", name: "Kenjutsu", type: "bugei" },
            { id: "etiquette", name: "Etiquette", type: "high" },
            { id: "commerce", name: "Commerce", type: "merchant" },
        ],
        spells: [
            { id: "a1", name: "Air Spell", element: "air" },
            { id: "e1", name: "Earth Spell", element: "earth" },
            { id: "f1", name: "Fire Spell", element: "fire" },
        ],
    };
    assert.deepEqual(skillsForCategories(d, ["bugei"]).map(s => s.id), ["kenjutsu"]);
    assert.deepEqual(skillsForCategories(d, ["high", "merchant"]).map(s => s.id), ["etiquette", "commerce"]);
    // "any" returns all skills.
    assert.equal(skillsForCategories(d, ["any"]).length, 3);
    // Unknown category → empty, never fabricated matches.
    assert.deepEqual(skillsForCategories(d, ["craft"]), []);
    assert.deepEqual(skillsForCategories(d, []), []);
    assert.deepEqual(skillsForCategories(d, null), []);
    // Spells by element; "any"/missing returns all.
    assert.deepEqual(spellsForElement(d, "air").map(s => s.id), ["a1"]);
    assert.equal(spellsForElement(d, "any").length, 3);
    assert.equal(spellsForElement(d, null).length, 3);
    assert.deepEqual(spellsForElement(d, "void"), []);
});

test("heritage: clan table mapping and deterministic rolls", () => {
    const real = loadL5RData();
    assert.equal(real.ok, true);
    // Great Clan mapping.
    assert.equal(heritageTableForClan(real, "crab"), "crab");
    assert.equal(heritageTableForClan(real, "crane"), "crane");
    assert.equal(heritageTableForClan(real, "spider"), "shadowlands");
    // Minor clan -> shared minor table.
    assert.equal(heritageTableForClan(real, "sparrow"), "minor");
    // No table for gaijin / various.
    assert.equal(heritageTableForClan(real, "gaijin"), null);

    // Deterministic roll: crab initial 5 (illustrious) + result 7.
    const r = rollHeritage(real, "crab", [5, 7]);
    assert.equal(r.ok, true);
    assert.equal(r.subtable, "Illustrious Past");
    assert.match(r.text, /hero/);
    // Lion initial 2 (shameful) + result 0 (10).
    const r2 = rollHeritage(real, "lion", [2, 0]);
    assert.equal(r2.subtable, "Shameful Past");
    // Spider -> shadowlands Omens & Portents on initial 8.
    const r3 = rollHeritage(real, "spider", [8, 3]);
    assert.equal(r3.subtable, "Omens & Portents");
});

test("schoolMagic: resolves shugenja affinity/deficiency by school", () => {
    const d = loadL5RData();
    const byId = schoolMagic(d, "phoenix_isawa_shugenja_school");
    assert.equal(byId.affinity, "fire");
    assert.equal(byId.deficiency, "water");
    const byName = schoolMagic(d, null, "Isawa Shugenja School");
    assert.equal(byName.affinity, "fire");
    // non-shugenja / unknown returns null.
    assert.equal(schoolMagic(d, null, "Some Bushi School"), null);
    assert.equal(schoolMagic(d, "no_such_school"), null);
});
