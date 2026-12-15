const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { CharacterStore, EMPHASIS_XP_COST } = require("../characterStore");

function makeStore() {
    const f = path.join(os.tmpdir(), `emph-${Date.now()}-${Math.random()}.json`);
    const s = new CharacterStore(f);
    return { s, cleanup: () => fs.rmSync(f, { force: true }) };
}

test("emphasisCost: flat 2 XP, 0 for blank/same", () => {
    assert.equal(EMPHASIS_XP_COST, 2);
    assert.equal(CharacterStore.emphasisCost(null, "Notice"), 2);
    assert.equal(CharacterStore.emphasisCost("Notice", "Search"), 2);
    assert.equal(CharacterStore.emphasisCost("Notice", "notice"), 0);
    assert.equal(CharacterStore.emphasisCost(null, ""), 0);
    assert.equal(CharacterStore.emphasisCost(null, "   "), 0);
});

test("spendXpEmphasis: deducts 2 XP and sets emphasis", () => {
    const { s, cleanup } = makeStore();
    try {
        const c = s.add("u1", { name: "Emp", skills: { investigation: { rank: 1, emphasis: null } } });
        assert.equal(c.xp, 40);
        const u = s.spendXpEmphasis("u1", c.id, "investigation", "Notice");
        assert.equal(u.xp, 38);
        assert.equal(u.skills.investigation.emphasis, "Notice");
        assert.equal(u.skills.investigation.rank, 1, "rank is untouched");
    } finally { cleanup(); }
});

test("spendXpEmphasis: rejects blank, duplicate, unknown skill, insufficient XP", () => {
    const { s, cleanup } = makeStore();
    try {
        const c = s.add("u1", { name: "Emp2", xp: 1, skills: { investigation: { rank: 1, emphasis: "Notice" } } });
        assert.throws(() => s.spendXpEmphasis("u1", c.id, "investigation", "Notice"), /already has/);
        assert.throws(() => s.spendXpEmphasis("u1", c.id, "investigation", ""), /blank/);
        assert.throws(() => s.spendXpEmphasis("u1", c.id, "stealth", "Sneaking"), /does not have that skill/);
        assert.throws(() => s.spendXpEmphasis("u1", c.id, "investigation", "Search"), /Needs 2 XP/);
        assert.equal(s.get("u1", c.id).xp, 1, "failed purchases leave XP untouched");
    } finally { cleanup(); }
});

// ---- UI flow through the character command panel ----
function makeHarness(seed) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "emphem-"));
    const tmpFile = path.join(tmpDir, "characters.json");
    fs.writeFileSync(tmpFile, JSON.stringify({ characters: { "9300": [seed] } }));
    delete require.cache[require.resolve("../characterStore")];
    const storeMod = require("../characterStore");
    const Real = storeMod.CharacterStore;
    storeMod.CharacterStore = class extends Real { constructor() { super(tmpFile); } };
    delete require.cache[require.resolve("../commands/character")];
    const Robot = require("../robot");
    const robot = new Robot();
    robot.config = { ...require("../config.json"), boss: "1067" };
    require("../commands/character")(robot);
    const listener = robot.listeners("interactionCreate")[0];
    const USER = { id: "9300", username: "emph" };
    const panel = { payload: null, edit: async p => { panel.payload = p; return panel; }, delete: async () => {}, createMessageComponentCollector: () => ({ on() {} }) };
    const command = async (content) => {
        const spec = { content, author: USER, reply: async p => { panel.payload = p; return panel; }, channel: { send: async p => { panel.payload = p; return panel; } } };
        for (const [re, fn] of robot.commands) { const m = content.match(re); if (m) { await fn(spec, m); break; } }
        await new Promise(r => setImmediate(r));
    };
    const interact = async (customId, { fields = null, values = null } = {}) => {
        const i = { customId, user: USER, values, fields, isButton: () => !fields && !values, isStringSelectMenu: () => !!values, isModalSubmit: () => !!fields,
            deferUpdate: async () => {}, deferReply: async () => {}, reply: async p => { i._reply = p; }, editReply: async p => { i._edit = p; }, showModal: async m => { i._modal = m; }, followUp: async () => {}, deleteReply: async () => {}, channel: { send: async () => panel } };
        await listener(i); return i;
    };
    const comps = () => (panel.payload?.components || []).flatMap(r => (r.toJSON ? r.toJSON() : r).components || []);
    const fresh = () => new (require("../characterStore").CharacterStore)();
    return { robot, panel, command, interact, comps, fresh, cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }) };
}
const F = m => ({ getTextInputValue: k => m[k] ?? "" });

test("Skills view shows + Emphasis button; flow buys emphasis for 2 XP", async () => {
    const seed = { id: "seed-emp", userId: "9300", name: "Emph Guy", clan: "Crane", family: "Doji", school: "Doji Courtier School",
        attributes: { stamina: 2, willpower: 2, reflexes: 2, awareness: 2, strength: 2, perception: 2, agility: 2, intelligence: 2 }, void: 2,
        xp: 10, skills: { investigation: { rank: 2, emphasis: null } }, money: { koku: 0, bu: 0, zeni: 0, fu: 0 } };
    const h = makeHarness(seed);
    try {
        const cid = seed.id;
        await h.command("~character");
        await h.interact("ch:manage");
        const mp = h.comps().find(x => x.custom_id === "ch:manage:pick");
        await h.interact("ch:manage:pick", { values: [mp.options[0].value] });
        await h.interact("ch:skills:" + cid);
        const ids = h.comps().map(x => x.custom_id);
        assert.ok(ids.includes(`ch:skills:emph:${cid}`), "Skills view should offer the + Emphasis button");
        const emphLabel = h.comps().find(x => x.custom_id === `ch:skills:emph:${cid}`).label;
        assert.match(emphLabel, /Emphasis \(2 XP\)/);
        assert.match(h.panel.payload.embeds[0].data.description, /10 XP/);

        // pick emphasis -> picker
        await h.interact("ch:skills:emph:" + cid);
        const picker = h.comps().find(x => x.custom_id === `ch:skills:pickEmph:${cid}`);
        assert.ok(picker, "skill picker should be shown");
        assert.match(h.panel.payload.content, /costs \*\*2 XP\*\*/);

        // pick the skill -> modal
        let it = await h.interact("ch:skills:pickEmph:" + cid, { values: [picker.options[0].value] });
        assert.equal(it._modal?.data?.custom_id, `ch:skills:emphModal:${cid}:investigation`);

        // submit modal -> XP deducted, emphasis set
        it = await h.interact(`ch:skills:emphModal:${cid}:investigation`, { fields: F({ "ch:skills:emphasis": "Notice" }) });
        assert.match(it._edit.content, /Notice/);
        assert.match(it._edit.content, /−2 XP/);
        const after = h.fresh().get("9300", cid);
        assert.equal(after.xp, 8);
        assert.equal(after.skills.investigation.emphasis, "Notice");
        assert.equal(after.skills.investigation.rank, 2);
    } finally { h.cleanup(); }
});

test("Rank edit modal no longer sets emphasis for free", async () => {
    const seed = { id: "seed-r", userId: "9300", name: "Rank Guy", clan: "Crane", skills: { etiquette: { rank: 1, emphasis: null } }, attributes: {}, void: 2, xp: 10, money: {} };
    const h = makeHarness(seed);
    try {
        const cid = seed.id;
        const it = await h.interact(`ch:skills:editModal:${cid}:etiquette`, { fields: F({ "ch:skills:rank": "3", "ch:skills:emphasis": "Sneaky" }) });
        const after = h.fresh().get("9300", cid);
        assert.equal(after.skills.etiquette.rank, 3);
        assert.equal(after.skills.etiquette.emphasis, null, "emphasis can only be set through the XP purchase");
    } finally { h.cleanup(); }
});
