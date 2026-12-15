const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function makeHarness({ characters = {}, guildMembers = [], cache = [] } = {}) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xpgrant-"));
    const tmpFile = path.join(tmpDir, "characters.json");
    fs.writeFileSync(tmpFile, JSON.stringify({ characters }));
    delete require.cache[require.resolve("../characterStore")];
    const storeMod = require("../characterStore");
    const Real = storeMod.CharacterStore;
    storeMod.CharacterStore = class extends Real { constructor() { super(tmpFile); } };
    delete require.cache[require.resolve("../commands/rollDice")];
    const Robot = require("../robot");
    const robot = new Robot();
    robot.config = { ...require("../config.json"), boss: "1067" };
    require("../commands/rollDice")(robot);

    const cached = new Set(cache);
    const fetched = new Set();
    const memberFor = (id, isAdmin) => ({
        id,
        user: { username: `user${id}` },
        permissions: { has: (p) => p === "Administrator" && !!isAdmin },
    });
    const guild = {
        members: {
            cache: { has: (id) => guildMembers.includes(String(id)) || cached.has(String(id)), get: (id) => (guildMembers.includes(String(id)) ? memberFor(String(id), false) : null) },
            fetch: async (id) => {
                if (guildMembers.includes(String(id))) { fetched.add(String(id)); return memberFor(String(id), false); }
                throw new Error("Unknown Member");
            },
        },
    };
    const run = async (content, { authorId = "100", admin = true, inGuild = true } = {}) => {
        let reply = null;
        const message = {
            content,
            author: { id: authorId, username: "admin" },
            member: inGuild ? memberFor(authorId, admin) : null,
            guild: inGuild ? guild : null,
            channel: { send: async p => { reply = p; return {}; } },
            reply: async p => { reply = typeof p === "string" ? p : p?.content; return {}; },
        };
        for (const [re, fn] of robot.commands) {
            const m = content.match(re);
            if (m) { await fn(message, m); break; }
        }
        await new Promise(r => setImmediate(r));
        return reply;
    };
    const store = () => new storeMod.CharacterStore();
    return { run, store, cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }) };
}

const char = (id, name) => ({ id, userId: id, name, clan: "Crane", attributes: {}, skills: {}, money: {}, xp: 0 });

test("xpgrant allserver: server admin grants XP to characters of server members only", async () => {
    const h = makeHarness({
        characters: {
            "100": [char("100", "AdminChar")],
            "200": [char("200", "MemberChar")],
            "300": [char("300", "OutsiderChar")],
        },
        guildMembers: ["100", "200"],
    });
    try {
        const reply = await h.run("~xpgrant allserver 5", { authorId: "100", admin: true });
        assert.match(reply, /Granted \*\*5 XP\*\* to \*\*2\*\* characters/);
        const s = h.store();
        assert.equal(s.list("100")[0].xp, 5);
        assert.equal(s.list("200")[0].xp, 5);
        assert.equal(s.list("300")[0].xp, 0, "outsider's character must not receive XP");
    } finally { h.cleanup(); }
});

test("xpgrant allserver: non-admin server member is denied", async () => {
    const h = makeHarness({
        characters: { "200": [char("200", "MemberChar")] },
        guildMembers: ["200"],
    });
    try {
        const reply = await h.run("~xpgrant allserver 5", { authorId: "200", admin: false });
        assert.match(reply, /Only an admin/);
        assert.equal(h.store().list("200")[0].xp, 0);
    } finally { h.cleanup(); }
});

test("xpgrant allserver: refused in DMs even for boss", async () => {
    const h = makeHarness({ characters: { "1067": [char("1067", "BossChar")] } });
    try {
        const reply = await h.run("~xpgrant allserver 5", { authorId: "1067", admin: false, inGuild: false });
        assert.match(reply, /only be used inside a Discord server/);
        assert.equal(h.store().list("1067")[0].xp, 0);
    } finally { h.cleanup(); }
});

test("xpgrant allserver: boss can grant in a server without Administrator permission", async () => {
    const h = makeHarness({
        characters: { "1067": [char("1067", "BossChar")], "200": [char("200", "MemberChar")] },
        guildMembers: ["1067", "200"],
    });
    try {
        const reply = await h.run("~xpgrant allserver 3", { authorId: "1067", admin: false });
        assert.match(reply, /Granted \*\*3 XP\*\* to \*\*2\*\* characters/);
        assert.equal(h.store().list("1067")[0].xp, 3);
        assert.equal(h.store().list("200")[0].xp, 3);
    } finally { h.cleanup(); }
});

test("xpgrant allserver: fetches uncached members so their characters are included", async () => {
    const h = makeHarness({
        characters: { "200": [char("200", "MemberChar")], "300": [char("300", "OutsiderChar")] },
        guildMembers: ["100", "200"],
    });
    try {
        const reply = await h.run("~xpgrant allserver 2", { authorId: "100", admin: true });
        assert.match(reply, /Granted \*\*2 XP\*\* to \*\*1\*\* character/);
        assert.equal(h.store().list("200")[0].xp, 2);
    } finally { h.cleanup(); }
});

test("xpgrant allserver: positive amount required", async () => {
    const h = makeHarness({ characters: { "200": [char("200", "MemberChar")] }, guildMembers: ["100", "200"] });
    try {
        // regex requires digits, so a 0 is the checkable invalid case
        const reply = await h.run("~xpgrant allserver 0", { authorId: "100", admin: true });
        assert.match(reply, /Amount must be a positive number/);
        assert.equal(h.store().list("200")[0].xp, 0);
    } finally { h.cleanup(); }
});
