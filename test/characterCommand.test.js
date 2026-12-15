const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// Wire the command module against a temp store file.
function makeHarness() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "charcmd-"));
    const tmpFile = path.join(tmpDir, "characters.json");
    const storeMod = require("../characterStore");
    const Real = storeMod.CharacterStore;
    storeMod.CharacterStore = class extends Real {
        constructor() { super(tmpFile); }
    };
    // Clear require cache so the command module picks up the patched store.
    delete require.cache[require.resolve("../commands/character")];
    const Robot = require("../robot");
    const robot = new Robot();
    robot.config = { ...require("../config.json"), boss: "1067" };
    require("../commands/character")(robot);
    const store = new storeMod.CharacterStore();
    const listener = robot.listeners("interactionCreate")[0];
    const USER = { id: "9100", username: "charcmd" };

    let panel = { payload: null, edits: [], deleted: false };
    panel.edit = async (p) => { panel.edits.push(p); panel.payload = p; return panel; };
    panel.delete = async () => { panel.deleted = true; };
    panel.createMessageComponentCollector = () => ({ on() {} });

    async function command(content) {
        const spec = { content, author: USER, reply: async (p) => { panel.payload = p; return panel; }, channel: { send: async (p) => { panel.payload = p; return panel; } } };
        for (const [re, fn] of robot.commands) {
            const m = content.match(re);
            if (m) { await fn(spec, m); break; }
        }
        await new Promise(r => setImmediate(r));
        return spec;
    }

    async function interact(customId, { fields = null, values = null } = {}) {
        const inter = {
            customId, user: USER, values, fields,
            isButton: () => !fields && !values,
            isStringSelectMenu: () => !!values,
            isModalSubmit: () => !!fields,
            deferUpdate: async () => { inter._deferred = true; },
            deferReply: async () => {},
            reply: async (p) => { inter._replied = p; },
            editReply: async (p) => { inter._edited = p; },
            showModal: async (m) => { inter._modal = m; },
            followUp: async (p) => { inter._follow = p; },
            deleteReply: async () => {},
            channel: { send: async () => panel },
        };
        await listener(inter);
        return inter;
    }

    function components() {
        return (panel.payload?.components || []).floatMapJson ? [] : (panel.payload?.components || []).flatMap(r => (r.toJSON ? r.toJSON() : r).components || []);
    }

    const fresh = () => new storeMod.CharacterStore();
    return { robot, store: fresh(), fresh, USER, panel, command, interact, components, tmpDir, tmpFile, cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }) };
}

async function createChar(h, name, { clan = "crane", clanGroup = "great", trait = "", skill = "" } = {}) {
    await h.command("~character");
    await h.interact("ch:new");
    await h.interact("ch:create:name", { fields: { getTextInputValue: () => name } });
    await h.interact(`ch:create:clan:${clanGroup}`, { values: [clan] });
    if (h.components().some(c => c.custom_id === "ch:heritage:skip")) await h.interact("ch:heritage:skip");
    const fam = h.components().find(c => c.custom_id === "ch:create:family");
    if (fam) await h.interact("ch:create:family", { values: [fam.options[0].value] });
    const sch = h.components().find(c => c.custom_id === "ch:create:school");
    if (sch) await h.interact("ch:create:school", { values: [sch.options[0].value] });
    // skip every post-creation slot
    for (let g = 0; g < 60; g++) {
        const ids = h.components().map(c => c.custom_id);
        if (ids.includes("ch:post:xp:no")) break;
        await h.interact("ch:post:skip");
    }
    if (trait || skill) {
        await h.interact("ch:post:xp:yes");
        await h.interact("ch:post:xp:submit", { fields: { getTextInputValue: (k) => ({ "ch:xp:trait": trait, "ch:xp:skill": skill }[k] || "") } });
    } else {
        await h.interact("ch:post:xp:no");
    }
    await h.interact("ch:post:save");
    return h.fresh().find(h.USER.id, name);
}

test("~character creation saves a character (persistCharacter reaches store)", async () => {
    const h = makeHarness();
    try {
        const char = await createChar(h, "Save Test");
        assert.ok(char, "character should be saved");
        assert.equal(char.name, "Save Test");
        assert.equal(char.clan, "Crane");
        assert.ok(Object.keys(char.skills).length > 0, "school skills applied");
    } finally { h.cleanup(); }
});

test("creation XP spend is deducted and applied on save", async () => {
    const h = makeHarness();
    try {
        const char = await createChar(h, "XP Test", { trait: "agility 3", skill: "" });
        assert.equal(char.attributes.agility, 3);
        // 40 starting XP - trait 2->3 cost (4*3=12) = 28
        assert.equal(char.xp, 28);
    } finally { h.cleanup(); }
});

test("sub-buttons on the sheet resolve the char id (ch:skills:edit:<id>)", async () => {
    const h = makeHarness();
    try {
        const char = await createChar(h, "Sub Button");
        await h.command("~character");
        await h.interact("ch:manage");
        await h.interact("ch:manage:pick", { values: [char.id] });
        const inter = await h.interact(`ch:skills:edit:${char.id}`);
        assert.equal(inter._edited, undefined, "must not report character-not-found");
        const pick = h.components().find(c => c.custom_id === `ch:skills:pickEdit:${char.id}`);
        assert.ok(pick, "skill edit picker should be shown");
    } finally { h.cleanup(); }
});

test("manage-flow XP spend reports the amount and deducts XP", async () => {
    const h = makeHarness();
    try {
        const char = await createChar(h, "Advance");
        await h.command("~character");
        await h.interact("ch:manage");
        await h.interact("ch:manage:pick", { values: [char.id] });
        await h.interact(`ch:xp:${char.id}`);
        await h.interact(`ch:xp:${char.id}`, {
            fields: { getTextInputValue: (k) => ({ "ch:xp:trait": "", "ch:xp:skill": "kenjutsu 2" }[k] || "") },
        });
        assert.match(h.panel.payload.content, /Spent \*\*\d+ XP\*\*/);
        const after = h.fresh().get(h.USER.id, char.id);
        assert.ok(after.xp < char.xp, "XP should be deducted");
    } finally { h.cleanup(); }
});

test("char roll tags: +2 and -1 parse as modifiers, tn/raise work", async () => {
    const h = makeHarness();
    try {
        h.fresh().add(h.USER.id, {
            name: "Tagged",
            clan: "Crane", family: "Doji", school: "Doji Courtier School",
            skills: { etiquette: { rank: 2, emphasis: null } },
            attributes: { awareness: 3 },
        });
        delete require.cache[require.resolve("../commands/rollDice")];
        require("../commands/rollDice")(h.robot);
        const sent = async (content) => {
            let text = null;
            const msg = { content, author: h.USER, reply: async p => { text = p; }, channel: { send: async p => { text = p; } } };
            for (const [re, fn] of h.robot.commands) {
                const m = content.match(re);
                if (m) { await fn(msg, m); break; }
            }
            await new Promise(r => setImmediate(r));
            return typeof text === "string" ? text : text?.content;
        };
        const plus = await sent("~char:Tagged:Etiquette +2");
        assert.match(plus, /\(\d+ \+2\)/, "+2 modifier should be applied");
        const minus = await sent("~char:Tagged:Etiquette -1");
        assert.match(minus, /\(\d+ -1\)/, "-1 modifier should be applied");
        const tn = await sent("~char:Tagged:Etiquette tn15");
        assert.match(tn, /TN 15/);
        const raise = await sent("~char:Tagged:Etiquette tn15 raise1");
        assert.match(raise, /TN 20 \(15 \+ 1 raises\)/);
        const emph = await sent("~char:Tagged:Etiquette emphasis");
        assert.match(emph, /with Emphasis/, "emphasis tag should reroll ones");
        assert.match(emph, /_Etiquette 2 \(awareness 3\)_/, "emphasis tag should be stripped from the skill name");
    } finally { h.cleanup(); }
});
