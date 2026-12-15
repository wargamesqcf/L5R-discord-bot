const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function makeHarness() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "charpanel-"));
    const tmpFile = path.join(tmpDir, "characters.json");
    delete require.cache[require.resolve("../characterStore")];
    const storeMod = require("../characterStore");
    const Real = storeMod.CharacterStore;
    const seed = arguments[0] || null;
    if (seed) fs.writeFileSync(tmpFile, JSON.stringify({ characters: { "9300": [seed] } }));
    storeMod.CharacterStore = class extends Real { constructor() { super(tmpFile); } };
    delete require.cache[require.resolve("../commands/character")];
    const Robot = require("../robot");
    const robot = new Robot();
    robot.config = { ...require("../config.json"), boss: "1067" };
    require("../commands/character")(robot);
    const store = new storeMod.CharacterStore();
    const listener = robot.listeners("interactionCreate")[0];
    const USER = { id: "9300", username: "panel" };
    const panel = { payload: null, edit: async p => { panel.payload = p; return panel; }, delete: async () => {}, createMessageComponentCollector: () => ({ on() {} }) };
    async function command(content) {
        const spec = { content, author: USER, reply: async p => { panel.payload = p; return panel; }, channel: { send: async p => { panel.payload = p; return panel; } } };
        for (const [re, fn] of robot.commands) { const m = content.match(re); if (m) { await fn(spec, m); break; } }
        await new Promise(r => setImmediate(r));
    }
    async function interact(customId, { fields = null, values = null } = {}) {
        const i = { customId, user: USER, values, fields, isButton: () => !fields && !values, isStringSelectMenu: () => !!values, isModalSubmit: () => !!fields,
            deferUpdate: async () => {}, deferReply: async () => {}, reply: async p => { i._reply = p; }, editReply: async p => { i._edit = p; }, showModal: async m => { i._modal = m; }, followUp: async () => {}, deleteReply: async () => {}, channel: { send: async () => panel } };
        await listener(i); return i;
    }
    const comps = () => (panel.payload?.components || []).flatMap(r => (r.toJSON ? r.toJSON() : r).components || []);
    const fresh = () => new storeMod.CharacterStore();
    return { robot, panel, command, interact, comps, fresh, USER, cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }) };
}

test("panel character sheet lists Skills", () => {
    const seed = { id: "seed-1", userId: "9300", name: "Sheet Guy", clan: "Crane", family: "Doji", school: "Doji Courtier School", attributes: { stamina: 2, willpower: 2, reflexes: 2, awareness: 2, strength: 2, perception: 2, agility: 2, intelligence: 2 }, void: 2, skills: { etiquette: { rank: 2, emphasis: null }, kenjutsu: { rank: 1, emphasis: null } }, money: { koku: 0, bu: 0, zeni: 0, fu: 0 } };
    const h = makeHarness(seed);
    try {
        const c = h.fresh().list(h.USER.id)[0];
        return (async () => {
            // Render the sheet through the Manage flow.
            await h.command("~character");
            await h.interact("ch:manage");
            await h.interact("ch:manage:pick", { values: [c.id] });
            const embed = h.panel.payload.embeds[0].data;
            const skills = embed.fields.find(f => f.name === "Skills");
            assert.ok(skills, "Skills field should exist on the sheet");
            assert.match(skills.value, /Etiquette/);
            assert.match(skills.value, /Kenjutsu/);
        })().finally(() => h.cleanup());
    } catch (e) { h.cleanup(); throw e; }
});

test("Manage sheet exposes the full button set (Skills/Kata/Kiho/Spells/Promote)", async () => {
    const seed = { id: "seed-2", userId: "9300", name: "Button Guy", clan: "Crane", school: "Doji Courtier School", attributes: { stamina: 2, willpower: 2, reflexes: 2, awareness: 2, strength: 2, perception: 2, agility: 2, intelligence: 2 }, void: 2, skills: {}, money: { koku: 0, bu: 0, zeni: 0, fu: 0 } };
    const h = makeHarness(seed);
    try {
        const c = h.fresh().list(h.USER.id)[0];
        await h.command("~character");
        await h.interact("ch:manage");
        await h.interact("ch:manage:pick", { values: [c.id] });
        const ids = h.comps().map(x => x.custom_id);
        for (const suffix of ["edit", "skills", "assets", "katas", "kiho", "spells", "promote", "xp", "delete"]) {
            assert.ok(ids.includes(`ch:${suffix}:${c.id}`), `missing ch:${suffix}:${c.id}`);
        }
        assert.ok(ids.includes("ch:close"));
    } finally { h.cleanup(); }
});

test("sheet buttons never exceed 5 per action row", async () => {
    const seed = { id: "seed-3", userId: "9300", name: "Rows", clan: "Crane", school: "Nezumi Shaman", attributes: { stamina: 2, willpower: 2, reflexes: 2, awareness: 2, strength: 2, perception: 2, agility: 2, intelligence: 2 }, void: 2, skills: {}, money: { koku: 0, bu: 0, zeni: 0, fu: 0 } };
    const h = makeHarness(seed);
    try {
        const c = h.fresh().list(h.USER.id)[0];
        await h.command("~character");
        await h.interact("ch:manage");
        await h.interact("ch:manage:pick", { values: [c.id] });
        const rows = h.panel.payload.components.map(r => (r.toJSON ? r.toJSON() : r).components);
        for (const row of rows) {
            assert.ok(row.length <= 5, `row has ${row.length} buttons (max 5)`);
        }
    } finally { h.cleanup(); }
});

test("~help lists every registered command and topic lookup is exact", () => {
    const Robot = require("../robot");
    const robot = new Robot();
    const origLog = console.log; console.log = () => {};
    for (const d of ["commands", "guides", "schools"]) robot.load(path.resolve(__dirname, "..", d));
    console.log = origLog;
    return (async () => {
        let dm = null;
        const msg = { content: "~help", author: { id: "u", username: "u", send: async p => { dm = typeof p === "string" ? p : p?.content; return {}; } }, channel: { type: "text", send: async () => ({}) } };
        for (const [re, fn] of robot.commands) { const m = "~help".match(re); if (m) { await fn(msg, m); break; } }
        await new Promise(r => setImmediate(r));
        assert.ok(dm, "help text should be produced");
        // Every help line command should appear in the overview.
        for (const token of ["~character", "~char:", "~xpgrant", "~fw", "~purse", "~guide", "~school", "~battle", "~Opportunity", "~#k#", "~stats", "~dicedump", "~help"]) {
            assert.ok(dm.includes(token), `help overview should mention ${token}`);
        }
        // Unknown topic is rejected, not mis-routed.
        let dm2 = null;
        const msg2 = { content: "~help nonsense", author: { id: "u", username: "u", send: async p => { dm2 = typeof p === "string" ? p : p?.content; return {}; } }, channel: { type: "text", send: async () => ({}) } };
        for (const [re, fn] of robot.commands) { const m = "~help nonsense".match(re); if (m) { await fn(msg2, m); break; } }
        await new Promise(r => setImmediate(r));
        assert.match(dm2, /No prayer named/);
        // xpgrant has its own detailed topic covering allserver + Administrator permission.
        let dm3 = null;
        const msg3 = { content: "~help xpgrant", author: { id: "u", username: "u", send: async p => { dm3 = typeof p === "string" ? p : p?.content; return {}; } }, channel: { type: "text", send: async () => ({}) } };
        for (const [re, fn] of robot.commands) { const m = "~help xpgrant".match(re); if (m) { await fn(msg3, m); break; } }
        await new Promise(r => setImmediate(r));
        assert.match(dm3, /xpgrant allserver/);
        assert.match(dm3, /Administrator/);
    })();
});
