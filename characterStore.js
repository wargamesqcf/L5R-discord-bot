const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { FU_PER_KOKU, FU_PER_BU, FU_PER_ZENI, breakdown } = require("./currency");

/**
 * Character persistence for the `~character` command.
 *
 * Modeled on PurseStore: JSON file on disk, in-memory mirror, atomic
 * (tmp + rename) writes after every mutation, tolerant load().
 *
 * Disk format (data/characters.json):
 *
 *     {
 *       "characters": {
 *         "<discordUserId>": [ {char}, {char}, ... ]
 *       }
 *     }
 *
 * The character shape mirrors l5r-character-manager-3's AdvancedPcModel:
 * 8 core attributes, a stored Void ring, insight/honor/glory/taint,
 * wounds, money (koku/bu/zeni), and asset lists (skills/techs/spells/
 * merits/flaws). Rings are derived, never stored.
 *
 * Ownership: all operations are scoped to the userId argument, so a
 * user can only ever see or mutate their own characters. Admin
 * overrides (config.boss) are resolved in the command layer, which
 * then calls the store with the character's own userId.
 */

// --- Constants -------------------------------------------------------------

const STARTING_ATTRIBUTE = 2;
const STARTING_VOID = 2;
const MAX_ATTRIBUTE = 10;
const MAX_CHARACTERS_PER_USER = 10;
const DEFAULT_STARTING_BALANCE_FU = 5000; // `~purse reset` default (10 Koku) in Fu

// --- Money helpers -----------------------------------------------------------
// Every purse is a character's `money` field, stored as integer Fu
// (1 Koku = 500 Fu, 1 Bu = 100 Fu, 1 Zeni = 10 Fu). characters.json is the
// single source of truth — there are no separate wallet records.
const EMPHASIS_XP_COST = 2; // L5R 4e: a skill emphasis costs a flat 2 XP

// Attribute pairs that form each ring (L5R 4e). Void is stored, not derived.
const RING_TRAIT_PAIRS = {
    earth: ["stamina", "willpower"],
    air: ["reflexes", "awareness"],
    water: ["strength", "perception"],
    fire: ["agility", "intelligence"],
};
const ATTRIBUTE_KEYS = [
    "stamina", "willpower",
    "reflexes", "awareness",
    "strength", "perception",
    "agility", "intelligence",
];

// Normalize techs to ensure they have the { rank, tech } format.
// This handles edge cases where techs might be stored in a different format.
function normalizeTechs(techs)
{
    if (!Array.isArray(techs)) return [];
    return techs.map(t => {
        if (typeof t === "string") return { rank: 1, tech: t };
        if (t && typeof t === "object" && !Array.isArray(t)) {
            return { rank: Number(t.rank) || 1, tech: String(t.tech || t.name || "").trim() || "Unnamed Tech" };
        }
        return { rank: 1, tech: "Unnamed Tech" };
    });
}

// Skill Mastery abilities that grant extra Insight (L5R 4e).
// Courtier and Etiquette: Rank 3 gives +3 Insight, Rank 7 gives +7 more.
// Keyed by normalized skill id; entries are [minimum rank, bonus Insight].
const BUILTIN_INSIGHT_MASTERY = {
    courtier: [[3, 3], [7, 7]],
    etiquette: [[3, 3], [7, 7]],
};

// --- Errors ------------------------------------------------------------------

class CharacterStoreError extends Error
{
    /**
     * @param {string} code INVALID | DUPLICATE_NAME | NOT_FOUND | TOO_MANY
     * @param {string} message
     */
    constructor(code, message)
    {
        super(message);
        this.name = "CharacterStoreError";
        this.code = code;
    }
}

function fail(code, message)
{
    throw new CharacterStoreError(code, message);
}

function clone(obj)
{
    return JSON.parse(JSON.stringify(obj));
}

function moneyToFu(money)
{
    const m = money || {};
    return (Math.max(0, Number(m.koku) || 0)) * FU_PER_KOKU
         + (Math.max(0, Number(m.bu) || 0)) * FU_PER_BU
         + (Math.max(0, Number(m.zeni) || 0)) * FU_PER_ZENI
         + (Math.max(0, Number(m.fu) || 0));
}

function fuToMoney(fu)
{
    const b = breakdown(Math.max(0, Math.trunc(fu)));
    return { koku: b.koku, bu: b.bu, zeni: b.zeni, fu: b.fu };
}

// --- Value cleaners -------------------------------------------------------------

/** Strip Discord markdown control chars so a user-chosen name can't mangle other players' formatting. */
function stripMarkdown(v)
{
    return typeof v === "string" ? v.replace(/[*_~`]/g, "").trim() : "";
}

function cleanName(v)
{
    if (typeof v !== "string")
        fail("INVALID", "Character name must be a string");
    const name = stripMarkdown(v);
    if (name.length < 1 || name.length > 32)
        fail("INVALID", "Character name must be 1-32 characters");
    return name;
}

function cleanOptionalString(v, field)
{
    if (v === null || v === undefined) return null;
    if (typeof v !== "string")
        fail("INVALID", `${field} must be a string or null`);
    const s = v.trim();
    return s.length ? s : null;
}

function cleanAttributeInt(v, field)
{
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0 || n > MAX_ATTRIBUTE)
        fail("INVALID", `${field} must be an integer 0-${MAX_ATTRIBUTE}`);
    return n;
}

function cleanInt(v, field, max = Infinity)
{
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0 || n > max)
        fail("INVALID", `${field} must be a non-negative integer`);
    return n;
}

function cleanNonNegative(v, field)
{
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0)
        fail("INVALID", `${field} must be a non-negative number`);
    return n;
}

function mergeAttributes(existing, patch)
{
    if (typeof patch !== "object" || patch === null || Array.isArray(patch))
        fail("INVALID", "attributes must be an object keyed by attribute name");
    const out = { ...existing };
    for (const key of ATTRIBUTE_KEYS)
        if (patch[key] !== undefined)
            out[key] = cleanAttributeInt(patch[key], `attributes.${key}`);
    return out;
}

function cleanMoney(v)
{
    const out = { koku: 0, bu: 0, zeni: 0, fu: 0 };
    if (v === null) return out;
    if (typeof v !== "object" || Array.isArray(v))
        fail("INVALID", "money must be an object { koku, bu, zeni, fu }");
    for (const key of ["koku", "bu", "zeni", "fu"])
        if (v[key] !== undefined)
            out[key] = cleanInt(v[key], `money.${key}`);
    return out;
}

function cleanSkillEntry(id, raw, base)
{
    const out = { rank: 1, emphasis: null };
    if (base)
    {
        out.rank = base.rank;
        out.emphasis = base.emphasis;
    }
    if (typeof raw !== "object" || raw === null || Array.isArray(raw))
        fail("INVALID", `skills.${id} must be an object { rank, emphasis }`);
    if (raw.rank !== undefined)
        out.rank = cleanAttributeInt(raw.rank, `skills.${id}.rank`);
    if (raw.emphasis !== undefined)
        out.emphasis = cleanOptionalString(raw.emphasis, `skills.${id}.emphasis`);
    return out;
}

function mergeSkills(existing, patch)
{
    if (typeof patch !== "object" || patch === null || Array.isArray(patch))
        fail("INVALID", "skills must be an object keyed by skill id");
    const out = { ...existing };
    for (const [id, raw] of Object.entries(patch))
        out[id] = cleanSkillEntry(id, raw, existing[id]);
    return out;
}

function cleanTechs(v)
{
    if (v === null) return [];
    if (!Array.isArray(v))
        fail("INVALID", "techs must be an array of { rank, tech }");
    return v.map((t, i) =>
    {
        if (typeof t === "string") t = { tech: t };
        if (typeof t !== "object" || t === null || Array.isArray(t))
            fail("INVALID", `techs[${i}] must be an object { rank, tech }`);
        const tech = cleanOptionalString(t.tech, `techs[${i}].tech`) || cleanOptionalString(t.name, `techs[${i}].name`) || `Unknown Tech ${i + 1}`;
        const rank = t.rank === undefined ? 1 : cleanInt(t.rank, `techs[${i}].rank`);
        return { rank, tech };
    });
}

function cleanSpells(v)
{
    if (v === null) return [];
    if (!Array.isArray(v))
        fail("INVALID", "spells must be an array of { spell, element, rank }");
    return v.map((s, i) =>
    {
        if (typeof s === "string") s = { spell: s };
        if (typeof s !== "object" || s === null || Array.isArray(s))
            fail("INVALID", `spells[${i}] must be an object { spell, element, rank }`);
        const spell = cleanOptionalString(s.spell, `spells[${i}].spell`);
        if (!spell)
            fail("INVALID", `spells[${i}].spell is required`);
        const element = cleanOptionalString(s.element, `spells[${i}].element`);
        const rank = s.rank === undefined ? 1 : cleanInt(s.rank, `spells[${i}].rank`);
        return { spell, element, rank };
    });
}

function cleanIdList(v, field)
{
    if (v === null) return [];
    if (!Array.isArray(v))
        fail("INVALID", `${field} must be an array of ids`);
    return v.map((id, i) =>
    {
        const s = cleanOptionalString(id, `${field}[${i}]`);
        if (!s)
            fail("INVALID", `${field}[${i}] must be a non-empty id`);
        return s;
    });
}

// --- Character model --------------------------------------------------------

function defaultCharacter(userId)
{
    const attributes = {};
    for (const key of ATTRIBUTE_KEYS)
        attributes[key] = STARTING_ATTRIBUTE;
    return {
        id: crypto.randomUUID(),
        userId: String(userId),
        name: "",
        clan: null,
        family: null,
        school: null,
        attributes,
        void: STARTING_VOID,
        insight: 0,
        honor: 0,
        glory: 0,
        infamy: 0,
        status: 0,
        taint: 0,
        wounds: 0,
        money: { koku: 0, bu: 0, zeni: 0, fu: 0 },
        xp: 40,              // unspent experience points (L5R 4e: 40 XP for customization)
        skills: {},
        techs: [],
        spells: [],
        merits: [],
        flaws: [],
        katas: [],        // learned kata ids
        kiho: [],         // learned kiho ids
        nameMagic: [],    // learned Nezumi Name Magic spell ids
        memorySticks: [], // active Nezumi Memory Sticks
        paths: [],        // alternate path / advanced school ids taken on advancement
        xpDiscounts: {},   // heritage/other XP discounts, keyed by advantage id
        notes: "",
        version: 2,
    };
}

/**
 * Apply a validated patch to a character (mutates it in place).
 * Semantics: scalars replace, attributes/skills merge, list fields replace.
 */
function applyPatch(char, patch)
{
    if (typeof patch !== "object" || patch === null)
        return;
    for (const key of Object.keys(patch))
    {
        if (patch[key] === undefined) continue; // absent/undefined = no change
        const v = patch[key];
        switch (key)
        {
            case "name":
                char.name = cleanName(v);
                break;
            case "clan":
            case "family":
            case "school":
                char[key] = cleanOptionalString(v, key);
                break;
            case "attributes":
                char.attributes = mergeAttributes(char.attributes, v);
                break;
            case "void":
                char.void = cleanAttributeInt(v, "void");
                break;
            case "insight":
                char.insight = cleanInt(v, "insight");
                break;
            case "xp":
                char.xp = cleanInt(v, "xp");
                break;
            case "honor":
            case "glory":
            case "infamy":
            case "status":
                char[key] = cleanNonNegative(v, key);
                break;
            case "taint":
                char.taint = cleanInt(v, "taint");
                break;
            case "wounds":
                char.wounds = cleanInt(v, "wounds");
                break;
            case "money":
                char.money = cleanMoney(v);
                break;
            case "skills":
                char.skills = mergeSkills(char.skills, v);
                break;
            case "techs":
                char.techs = cleanTechs(v);
                // Additional normalization to handle any edge cases
                char.techs = normalizeTechs(char.techs);
                break;
            case "spells":
                char.spells = cleanSpells(v);
                break;
            case "merits":
                char.merits = cleanIdList(v, "merits");
                break;
            case "flaws":
                char.flaws = cleanIdList(v, "flaws");
                break;
            case "katas":
                char.katas = cleanIdList(v, "katas");
                break;
            case "kiho":
                char.kiho = cleanIdList(v, "kiho");
                break;
            case "nameMagic":
                char.nameMagic = cleanIdList(v, "nameMagic");
                break;
            case "memorySticks":
                char.memorySticks = cleanIdList(v, "memorySticks");
                break;
            case "paths":
                char.paths = cleanIdList(v, "paths");
                break;
            case "xpDiscounts":
                if (typeof v !== "object" || v === null || Array.isArray(v))
                    fail("INVALID", "xpDiscounts must be an object keyed by advantage id");
                char.xpDiscounts = {};
                for (const [aid, pts] of Object.entries(v))
                    char.xpDiscounts[aid] = cleanInt(pts, `xpDiscounts.${aid}`);
                break;
            case "notes":
                char.notes = String(v);
                break;
            default:
                fail("INVALID", `Unknown character field "${key}"`);
        }
    }
}

// --- Store --------------------------------------------------------------------

class CharacterStore
{
    /**
     * @param {string} [filePath] default: <repo>/data/characters.json
     */
    constructor(filePath = path.join(__dirname, "data", "characters.json"))
    {
        this.filePath = filePath;
        this.data = { characters: {}, active: {} };
        this.load();
    }

    load()
    {
        this.data = { characters: {}, active: {} };
        this.loadFailed = false;
        try
        {
            if (fs.existsSync(this.filePath))
            {
                const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
                const chars = parsed && typeof parsed === "object" ? parsed.characters : null;
                if (chars && typeof chars === "object")
                {
                    for (const [userId, list] of Object.entries(chars))
                    {
                        // Tolerate a legacy single-object shape per user.
                        this.data.characters[userId] = Array.isArray(list)
                            ? list
                            : (list && typeof list === "object" ? [list] : []);
                        // Combine legacy taken/healed into the single `wounds`
                        // variable (net wounds); persisted on next save().
                        for (const c of this.data.characters[userId])
                        {
                            // Legacy data may hold markdown-mangled names; clean on load.
                            if (c && typeof c === "object" && typeof c.name === "string")
                                c.name = stripMarkdown(c.name) || c.name;
                            if (c && typeof c === "object" && "woundsHealed" in c)
                            {
                                c.wounds = Math.max(0, (Number(c.wounds) || 0) - (Number(c.woundsHealed) || 0));
                                delete c.woundsHealed;
                            }
                        }
                    }
                }
                const act = parsed && typeof parsed === "object" ? parsed.active : null;
                if (act && typeof act === "object")
                    this.data.active = { ...act };
                const b = parsed && typeof parsed === "object" ? parsed.banker : null;
                if (b && typeof b === "object")
                    this.data.banker = { ...b };
                const t = parsed && typeof parsed === "object" ? parsed.tables : null;
                if (t && typeof t === "object")
                    this.data.tables = { ...t };
            }
        }
        catch (err)
        {
            console.error(`Failed to load characters from ${this.filePath}:`, err);
            // Keep a backup of the unreadable file so a later save() cannot
            // silently wipe the user's characters.
            this.loadFailed = true;
            try
            {
                const backup = `${this.filePath}.corrupt-${Date.now()}`;
                fs.copyFileSync(this.filePath, backup);
                console.error(`Corrupt data backed up to ${backup}`);
            }
            catch { /* best effort */ }
        }
    }

    save()
    {
        if (this.loadFailed)
        {
            // Never overwrite a file that failed to parse; that would destroy
            // the user's characters.
            console.error(`Refusing to save over unreadable file ${this.filePath}`);
            return;
        }
        const dir = path.dirname(this.filePath);
        fs.mkdirSync(dir, { recursive: true });
        const tempPath = `${this.filePath}.tmp`;
        fs.writeFileSync(tempPath, JSON.stringify(this.data, null, 2), "utf8");
        fs.renameSync(tempPath, this.filePath);
    }

    /** Live list for a user, created lazily. Does not persist on its own. */
    rawList(userId)
    {
        const key = String(userId);
        if (!Array.isArray(this.data.characters[key]))
            this.data.characters[key] = [];
        return this.data.characters[key];
    }

    rawFind(userId, id)
    {
        const list = this.data.characters[String(userId)];
        if (!Array.isArray(list)) return null;
        return list.find(c => c && c.id === id) || null;
    }

    /**
     * Mark a character as the user's active/default character. The id must belong
     * to a character the user owns; otherwise returns false and makes no change.
     * @param {string} userId
     * @param {string} id
     * @returns {boolean}
     */
    setActive(userId, id)
    {
        const key = String(userId);
        if (!this.rawFind(key, id)) return false;
        this.data.active[key] = String(id);
        this.save();
        return true;
    }

    /** @returns {string|null} the active character id for a user */
    getActive(userId)
    {
        const id = this.data.active[String(userId)];
        return id ? String(id) : null;
    }

    /**
     * The user's active character, as a deep copy (or null if none).
     * @returns {object|null}
     */
    activeCharacter(userId)
    {
        const id = this.getActive(userId);
        if (!id) return null;
        return this.get(userId, id);
    }

    /** Clear the active marker for a user. @returns {boolean} */
    clearActive(userId)
    {
        const key = String(userId);
        if (this.data.active[key] === undefined) return false;
        delete this.data.active[key];
        this.save();
        return true;
    }

    // --- Reads (all return deep copies) ---------------------------------------

    /** @param {string} userId @returns {Array<object>} */
    list(userId)
    {
        return this.rawList(userId).map(c => clone(c));
    }

    /** @returns {object|null} */
    get(userId, id)
    {
        const raw = this.rawFind(userId, id);
        return raw ? clone(raw) : null;
    }

    /**
     * Every character across all users (deep copies), with the owning userId.
     * @returns {Array<{userId:string, character:object}>}
     */
    allCharacters()
    {
        const out = [];
        for (const [userId, list] of Object.entries(this.data.characters))
        {
            if (!Array.isArray(list)) continue;
            for (const c of list)
                if (c) out.push({ userId: String(userId), character: clone(c) });
        }
        return out;
    }

    /** Case-insensitive name lookup. @returns {object|null} */
    find(userId, name)
    {
        if (name === null || name === undefined) return null;
        const target = String(name).trim().toLowerCase();
        if (!target) return null;
        const list = this.data.characters[String(userId)];
        if (!Array.isArray(list)) return null;
        const hit = list.find(c => c && String(c.name).toLowerCase() === target) || null;
        return hit ? clone(hit) : null;
    }

    // --- Writes ---------------------------------------------------------------

    /**
     * Create a character. `spec.name` is required; all other fields are
     * optional and validated.
     * @returns {object} the created character (copy)
     * @throws {CharacterStoreError} INVALID | DUPLICATE_NAME | TOO_MANY
     */
    add(userId, spec = {})
    {
        const list = this.rawList(userId);
        const name = cleanName(spec.name);
        if (list.some(c => String(c.name).toLowerCase() === name.toLowerCase()))
            fail("DUPLICATE_NAME", `You already have a character named "${name}"`);
        if (list.length >= MAX_CHARACTERS_PER_USER)
            fail("TOO_MANY", `A user can have at most ${MAX_CHARACTERS_PER_USER} characters`);
        const char = defaultCharacter(userId);
        applyPatch(char, spec);
        list.push(char);
        this.save();
        return clone(char);
    }

    /**
     * Update a character owned by userId.
     * @returns {object} the updated character (copy)
     * @throws {CharacterStoreError} NOT_FOUND | DUPLICATE_NAME | INVALID
     */
    update(userId, id, patch = {})
    {
        const list = this.data.characters[String(userId)];
        const char = Array.isArray(list)
            ? (list.find(c => c && c.id === id) || null)
            : null;
        if (!char)
            fail("NOT_FOUND", "Character not found");
        if (patch.name !== undefined)
        {
            const newName = String(patch.name).trim().toLowerCase();
            if (list.some(c => c !== char && String(c.name).toLowerCase() === newName))
                fail("DUPLICATE_NAME", `You already have a character named "${String(patch.name).trim()}"`);
        }
        applyPatch(char, patch);
        // Normalize techs to ensure they have the { rank, tech } format
        if (char.techs) char.techs = normalizeTechs(char.techs);
        this.save();
        return clone(char);
    }

    /** @returns {boolean} true if a character was removed */
    remove(userId, id)
    {
        const list = this.data.characters[String(userId)];
        if (!Array.isArray(list)) return false;
        const idx = list.findIndex(c => c && c.id === id);
        if (idx === -1) return false;
        list.splice(idx, 1);
        this.save();
        return true;
    }

    // --- Derived values ---------------------------------------------------------

    /**
     * Derive the five ring ranks from a character's attributes.
     * @param {object} char any character object from this store
     * @returns {{earth:number, air:number, water:number, fire:number, void:number}}
     */
    ringsOf(char)
    {
        const a = (char && char.attributes) || {};
        const rings = { void: Number(char && char.void) || 0 };
        for (const [ring, pair] of Object.entries(RING_TRAIT_PAIRS))
            rings[ring] = Math.min(
                Number(a[pair[0]]) || 0,
                Number(a[pair[1]]) || 0,
            );
        return rings;
    }

    /**
     * Wound model: healthy level = Earth * 5 (L5R 4e).
     * @returns {{max:number, current:number, netWounds:number}}
     */
    healthOf(char)
    {
        const max = this.ringsOf(char).earth * 5;
        const netWounds = this.netWounds(char);
        return { max, current: Math.max(0, max - netWounds), netWounds };
    }

    /**
     * Wounds on the character (the single `wounds` variable: damage adds
     * to it, healing subtracts from it). A character's wound rank is
     * determined by this value.
     * @param {object} char any character object from this store
     * @returns {number} wounds (>= 0)
     */
    netWounds(char)
    {
        return Math.max(0, Number(char && char.wounds) || 0);
    }

    /**
     * TN penalty from the character's current wound rank (L5R 4e).
     * @param {object} char any character object from this store
     * @returns {number} TN penalty to add to all rolls
     */
    woundTNPenalty(char)
    {
        return this.woundRanks(char).current.tnPenalty;
    }

    /**
     * Inflict damage on a character (delta-based). Adds to wounds.
     * @param {string} userId owner of the character
     * @param {string} id character id
     * @param {number} amount damage to inflict (must be >= 0)
     * @returns {object} updated character
     * @throws CharacterStoreError NOT_FOUND | INVALID
     */
    inflictDamage(userId, id, amount)
    {
        const raw = this.rawFind(userId, id);
        if (!raw) fail("NOT_FOUND", "Character not found");
        const dmg = cleanInt(amount, "damage");
        if (dmg < 0) fail("INVALID", "Damage must be non-negative");
        raw.wounds = (Number(raw.wounds) || 0) + dmg;
        this.save();
        return clone(raw);
    }

    /**
     * Heal damage on a character (delta-based). Subtracts from wounds,
     * but never below 0.
     * @param {string} userId owner of the character
     * @param {string} id character id
     * @param {number} amount healing to apply (must be >= 0)
     * @returns {object} updated character
     * @throws CharacterStoreError NOT_FOUND | INVALID
     */
    healDamage(userId, id, amount)
    {
        const raw = this.rawFind(userId, id);
        if (!raw) fail("NOT_FOUND", "Character not found");
        const heal = cleanInt(amount, "healing");
        if (heal < 0) fail("INVALID", "Healing must be non-negative");
        raw.wounds = Math.max(0, this.netWounds(raw) - heal);
        this.save();
        return clone(raw);
    }

    /**
     * Full L5R 4e wound-rank model.
     *
     * Rules (talesofrokugan.com/mechanics/#Wounds): the Healthy rank holds
     * Earth*5 wounds; every subsequent rank holds Earth*2 wounds. Each rank has
     * a TN penalty when the character is within that rank.
     *
     * Wound ranks are determined by the character's `wounds` value.
     *
     * @param {object} char
     * @returns {{
     *   earth:number,
     *   ranks:Array<{name:string, tnPenalty:number, max:number, min:number}>,
     *   current: {name:string, tnPenalty:number},
     *   netWounds:number,
     *   total:number
     * }}
     */
    woundRanks(char)
    {
        const earth = this.ringsOf(char).earth;
        const healthyMax = earth * 5;
        const woundVal = earth * 2;
        const base = [
            { name: "Healthy", tnPenalty: 0, cap: healthyMax },
            { name: "Nicked", tnPenalty: 3, cap: woundVal },
            { name: "Grazed", tnPenalty: 5, cap: woundVal },
            { name: "Hurt", tnPenalty: 10, cap: woundVal },
            { name: "Injured", tnPenalty: 15, cap: woundVal },
            { name: "Crippled", tnPenalty: 20, cap: woundVal },
            { name: "Down", tnPenalty: 40, cap: woundVal },
            { name: "Out", tnPenalty: 0, cap: woundVal },
        ];
        let cumulative = 0;
        const ranks = base.map(r => {
            const min = cumulative;
            cumulative += r.cap;
            return { name: r.name, tnPenalty: r.tnPenalty, min, max: cumulative };
        });
        // Cap cumulative so a wound value past Out still resolves to Out.
        const total = cumulative;
        const wounds = this.netWounds(char);
        let current = ranks[0];
        for (const r of ranks)
            if (wounds >= r.min && wounds < r.max) { current = r; break; }
        if (wounds >= total) current = ranks[ranks.length - 1];
        return { earth, ranks, current, total, netWounds: wounds };
    }

    /**
     * Ownership check for the command layer: the acting Discord user must
     * be the character's owner. Boss overrides are resolved in the command layer
     * (config.boss), which then calls the store with the character's own userId.
     * @param {string} actorId
     * @param {object} char
     * @returns {boolean}
     */
    canAccess(actorId, char)
    {
        return char !== null && char !== undefined && String(actorId) === String(char.userId);
    }

    /**
     * Global lookup of a character by id across all users.
     * @returns {{userId:string, character:object}|null} deep copy of the character
     */
    locate(id)
    {
        const target = String(id || "").trim();
        if (!target) return null;
        for (const [userId, list] of Object.entries(this.data.characters))
        {
            if (!Array.isArray(list)) continue;
            const raw = list.find(c => c && c.id === target);
            if (raw) return { userId: String(userId), character: this.get(userId, target) };
        }
        return null;
    }

    /**
     * Which userId may act on `char` on behalf of `actorId`. A boss acts AS THE
     * OWNER (returns the character's own userId); otherwise null when denied.
     * @param {object} char
     * @param {string} actorId
     * @param {string|string[]|null} bossIds config.boss
     * @returns {string|null}
     */
    manageAs(char, actorId, bossIds)
    {
        if (!char) return null;
        const actor = String(actorId || "").trim();
        if (String(char.userId) === actor) return actor;
        const bosses = bossIds == null ? [] : (Array.isArray(bossIds) ? bossIds : [bossIds]);
        if (bosses.some(b => String(b).trim() === actor))
            return String(char.userId);
        return null;
    }

    // --- Experience & Advancement ----------------------------------------------

    // L5R 4e cost tables (source: lycaon.fi/l5r/chargen.html).
    static traitXpCost(newRank) { return 4 * newRank; }
    static voidXpCost(newRank) { return 6 * newRank; }
    static skillXpCost(newRank) { return newRank; } // 1 x new rank

    /**
     * XP cost for a skill emphasis. L5R 4e: a flat 2 XP per emphasis.
     * Returns 0 when the requested emphasis is blank/already held.
     */
    static emphasisCost(currentEmphasis, newEmphasis)
    {
        const cur = String(currentEmphasis || "").trim().toLowerCase();
        const next = String(newEmphasis || "").trim().toLowerCase();
        if (!next || next === cur) return 0;
        return EMPHASIS_XP_COST;
    }

    /**
     * Total (unspent) XP held by a character.
     * @param {object} char
     */
    xpOf(char)
    {
        return Math.max(0, Number(char && char.xp) || 0);
    }

    /**
     * Insight = (10 x sum of all Ring Ranks) + (sum of all Skill Ranks)
     *        + bonus Insight from Skill Mastery abilities (L5R 4e).
     * Rings are derived from the lower Trait of each pair, plus stored Void.
     *
     * The extra Insight is read from `char.insightBonuses` (a flat number, or
     * an array/map of entries `{ name?, amount, rank }` /
     * `{ <id|name>: { amount, rank } }`), from `char.skills[id].insight`, and
     * from the optional mastery resolver set with `setInsightBonusResolver`.
     *
     * @param {object} char
     */
    insightOf(char)
    {
        const rings = this.ringsOf(char); // {earth, air, water, fire, void}
        const ringSum = (rings.earth || 0) + (rings.air || 0) + (rings.water || 0) + (rings.fire || 0) + (rings.void || 0);
        let skillSum = 0;
        for (const id of Object.keys((char && char.skills) || {}))
            skillSum += Math.max(0, Number((char.skills[id] && char.skills[id].rank) || 0));
        const base = ringSum * 10 + skillSum;
        return base + CharacterStore.insightBonusOf(char);
    }

    /**
     * Extra Insight from Skill Mastery abilities (e.g. Courtier Rank 3: +3,
     * Etiquette Rank 3: +3, Rank 7: +7 cumulative). The rules-data layer
     * (skills.json `mastery`) is consulted when available; `char.insightBonuses`
     * and `char.skills[id].insight` are also honoured.
     *
     * @param {object} char
     * @returns {number}
     */
    static insightBonusOf(char)
    {
        const c = (char && char.attributes) ? char : (char && char.skills ? char : null);
        if (!c) return 0;
        let total = 0;

        // 1) Flat or structured `char.insightBonuses`.
        const ib = c.insightBonuses;
        const add = (entry) => {
            if (entry === undefined || entry === null) return;
            if (typeof entry === "number") { total += Math.max(0, Math.trunc(entry)); return; }
            if (typeof entry !== "object") return;
            const amount = Number(entry.amount !== undefined ? entry.amount : entry.insight);
            if (Number.isFinite(amount)) total += Math.max(0, Math.trunc(amount));
        };
        if (typeof ib === "number" && Number.isFinite(ib)) total += Math.max(0, Math.trunc(ib));
        else if (ib && typeof ib === "object")
        {
            if (Array.isArray(ib)) for (const e of ib) add(e);
            else for (const [k, e] of Object.entries(ib))
            {
                if (typeof e === "number") add(e);
                else if (e && typeof e === "object")
                {
                    const rank = e.rank === undefined ? Infinity : Number(e.rank);
                    const skillRank = Number((c.skills && c.skills[k] && c.skills[k].rank) || 0);
                    if (!Number.isFinite(rank) || skillRank === 0 || skillRank >= rank) add(e);
                }
            }
        }

        // 2) Per-skill bonus recorded on the skill entry.
        for (const id of Object.keys(c.skills || {}))
        {
            const spec = c.skills[id];
            if (spec && spec.insight !== undefined) add(spec.insight);
        }

        // 3) Built-in Mastery abilities that grant Insight: Courtier and
        // Etiquette (Rank 3: +3, Rank 7: +7, cumulative). Always applied so
        // these work without any data pack.
        const covered = new Set();
        for (const [id, spec] of Object.entries(c.skills || {}))
        {
            const rank = Number((spec && spec.rank) || 0);
            if (BUILTIN_INSIGHT_MASTERY[id])
            {
                covered.add(id);
                for (const [mr, bonus] of BUILTIN_INSIGHT_MASTERY[id])
                    if (rank >= mr) total += bonus;
            }
        }

        // 4) Optional data-driven Mastery resolver for any *other* skills
        // (e.g. extra skills added by future data packs). Built-in skills are
        // already counted above, so the resolver should ignore them to avoid
        // double counting.
        if (typeof CharacterStore._masteryInsightBonus === "function")
        {
            try { total += Math.max(0, Number(CharacterStore._masteryInsightBonus(c)) || 0); }
            catch { /* data unavailable -> ignore */ }
        }

        return total;
    }

    /**
     * Configure the optional L5R data resolver used by `insightBonusOf` to
     * pick up skill Mastery abilities that grant extra Insight (Courtier /
     * Etiquette: Rank 3 +3, Rank 7 +7 cumulative).
     *
     * The resolver receives the character and must return the extra Insight
     * as a number. Passing `null`/`undefined` disables the hook.
     *
     * @param {((char:object)=>number)|null} fn
     */
    static setInsightBonusResolver(fn)
    {
        CharacterStore._masteryInsightBonus = typeof fn === "function" ? fn : null;
    }

    /**
     * Insight Rank from an Insight score (L5R 4e).
     * 0-149 -> 1, 150-174 -> 2, 175-199 -> 3, 200-224 -> 4, 225-249 -> 5,
     * then +25 per rank. Ranks are capped at 8 (Insight 350+), the highest
     * rank published in the L5R 4e core rules.
     */
    static insightRank(insight)
    {
        const i = Math.max(0, Number(insight) || 0);
        if (i < 150) return 1;
        return Math.min(8, Math.floor((i - 100) / 25));
    }

    /**
     * How much XP is required to raise a Trait/Void from current to new rank.
     */
    static traitCost(current, next)
    {
        const c = Math.max(0, Number(current) || 0);
        const n = Math.max(0, Number(next) || 0);
        if (n <= c) return 0;
        let total = 0;
        for (let r = c + 1; r <= n; r++) total += CharacterStore.traitXpCost(r);
        return total;
    }

    static voidCost(current, next)
    {
        const c = Math.max(0, Number(current) || 0);
        const n = Math.max(0, Number(next) || 0);
        if (n <= c) return 0;
        let total = 0;
        for (let r = c + 1; r <= n; r++) total += CharacterStore.voidXpCost(r);
        return total;
    }

    /**
     * How much XP is required to raise a Skill from current to next rank.
     */
    static skillCost(current, next)
    {
        const c = Math.max(0, Number(current) || 0);
        const n = Math.max(0, Number(next) || 0);
        if (n <= c) return 0;
        let total = 0;
        for (let r = c + 1; r <= n; r++) total += CharacterStore.skillXpCost(r);
        return total;
    }

    /**
     * Earn XP for a character (e.g. after a session). Mutates and persists.
     * @returns {object} updated character
     */
    earnXp(userId, id, amount)
    {
        const raw = this.rawFind(userId, id);
        if (!raw) fail("NOT_FOUND", "Character not found");
        const amt = cleanInt(amount, "xp");
        raw.xp = (Number(raw.xp) || 0) + amt;
        this.save();
        return clone(raw);
    }

    /**
     * Deduct XP (e.g. to learn a kata/emphasis). Fails if insufficient.
     * @returns {object} updated character
     * @throws CharacterStoreError NOT_FOUND | INSUFFICIENT_XP
     */
    spendXp(userId, id, amount)
    {
        const raw = this.rawFind(userId, id);
        if (!raw) fail("NOT_FOUND", "Character not found");
        const amt = cleanInt(amount, "xp");
        const cur = Number(raw.xp) || 0;
        if (amt > cur) fail("INSUFFICIENT_XP", `Needs ${amt} XP; you have ${cur}.`);
        raw.xp = cur - amt;
        this.save();
        return clone(raw);
    }

    /**
     * Spend XP to advance a Trait (by attribute name or void).
     * @returns {object} updated character
     * @throws CharacterStoreError NOT_FOUND | INVALID | INSUFFICIENT_XP
     */
    spendXpTrait(userId, id, attr, newRank)
    {
        const raw = this.rawFind(userId, id);
        if (!raw) fail("NOT_FOUND", "Character not found");
        const rank = cleanAttributeInt(newRank, "new rank");
        const key = String(attr || "").toLowerCase();
        if (key === "void")
        {
            const current = Number(raw.void) || 0;
            const cost = CharacterStore.voidCost(current, rank);
            if (cost <= 0) fail("INVALID", `Void is already at rank ${rank}`);
            if (cost > (Number(raw.xp) || 0)) fail("INSUFFICIENT_XP", `Needs ${cost} XP to raise Void to ${rank}; you have ${raw.xp}.`);
            raw.void = rank;
            raw.xp -= cost;
        }
        else
        {
            if (!ATTRIBUTE_KEYS.includes(key))
                fail("INVALID", `Unknown attribute "${attr}"`);
            const current = Number(raw.attributes[key]) || 0;
            const cost = CharacterStore.traitCost(current, rank);
            if (cost <= 0) fail("INVALID", `${key} is already at rank ${rank}`);
            if (cost > (Number(raw.xp) || 0)) fail("INSUFFICIENT_XP", `Needs ${cost} XP to raise ${key} to ${rank}; you have ${raw.xp}.`);
            raw.attributes[key] = rank;
            raw.xp -= cost;
        }
        this.save();
        return clone(raw);
    }

    /**
     * Spend XP to raise (or learn) a skill. Cost is 1 x new rank.
     * @returns {object} updated character
     */
    spendXpSkill(userId, id, skillId, newRank)
    {
        const raw = this.rawFind(userId, id);
        if (!raw) fail("NOT_FOUND", "Character not found");
        const rank = cleanAttributeInt(newRank, "new rank");
        const current = Number((raw.skills[skillId] && raw.skills[skillId].rank) || 0);
        const cost = CharacterStore.skillCost(current, rank);
        if (cost <= 0) fail("INVALID", `Skill is already at rank ${rank}`);
        if (cost > (Number(raw.xp) || 0)) fail("INSUFFICIENT_XP", `Needs ${cost} XP to raise ${skillId} to ${rank}; you have ${raw.xp}.`);
        raw.skills[skillId] = { rank, emphasis: (raw.skills[skillId] && raw.skills[skillId].emphasis) || null };
        raw.xp -= cost;
        this.save();
        return clone(raw);
    }

    /**
     * Buy an emphasis for a skill the character already owns. L5R 4e: a
     * flat EMPHASIS_XP_COST (2) XP. Setting the same emphasis already held
     * is rejected; a different emphasis replaces it (also costs 2 XP).
     * @returns {object} updated character
     * @throws CharacterStoreError NOT_FOUND | INVALID | INSUFFICIENT_XP
     */
    spendXpEmphasis(userId, id, skillId, emphasis)
    {
        const raw = this.rawFind(userId, id);
        if (!raw) fail("NOT_FOUND", "Character not found");
        const sid = String(skillId || "").trim();
        const entry = raw.skills && raw.skills[sid];
        if (!entry) fail("INVALID", "That character does not have that skill.");
        const text = String(emphasis || "").trim();
        if (!text) fail("INVALID", "Emphasis cannot be blank.");
        const cost = CharacterStore.emphasisCost(entry.emphasis, text);
        if (cost <= 0) fail("INVALID", `That skill already has the "${text}" emphasis.`);
        if (cost > (Number(raw.xp) || 0))
            fail("INSUFFICIENT_XP", `Needs ${cost} XP for the "${text}" emphasis; you have ${raw.xp}.`);
        entry.emphasis = text;
        raw.xp -= cost;
        this.save();
        return clone(raw);
    }

    /**
     * Apply a heritage roll's structured effects to a character.
     * Effects come from a heritage result's `effects` object. Numeric fields
     * (honor, glory, infamy, status, taint, money, xp) adjust the current value;
     * skills/merits/flaws/notes are appended/merged.
     *
     * @param {string} userId
     * @param {string} id
     * @param {object} roll heritage roll object (from rollHeritage) with `.effects`
     * @returns {{ok:boolean, character:object, applied:Array<string>}}
     */
    applyHeritage(userId, id, roll)
    {
        const raw = this.rawFind(userId, id);
        if (!raw) fail("NOT_FOUND", "Character not found");
        const eff = (roll && roll.effects) || {};
        const applied = [];

        const addNum = (key, delta) => {
            if (delta === undefined || delta === null) return;
            const cur = Number(raw[key]) || 0;
            raw[key] = Math.max(0, cur + Number(delta));
            applied.push(`${key} ${Number(delta) >= 0 ? "+" : ""}${delta}`);
        };
        for (const key of ["honor", "glory", "infamy", "status", "taint"])
            addNum(key, eff[key]);

        // Money adjustment (whole or {koku,bu,zeni}).
        if (eff.money !== undefined) {
            const m = raw.money || {};
            if (typeof eff.money === "number") m.koku = Math.max(0, (m.koku || 0) + eff.money);
            else {
                m.koku = Math.max(0, (m.koku || 0) + (Number(eff.money.koku) || 0));
                m.bu = Math.max(0, (m.bu || 0) + (Number(eff.money.bu) || 0));
                m.zeni = Math.max(0, (m.zeni || 0) + (Number(eff.money.zeni) || 0));
            }
            raw.money = m;
            applied.push("money");
        }

        // XP grant (negative = cost).
        if (eff.xp !== undefined) {
            raw.xp = Math.max(0, (Number(raw.xp) || 0) + Number(eff.xp));
            applied.push(`xp ${eff.xp >= 0 ? "+" : ""}${eff.xp}`);
        }

        // Skills: grant free ranks.
        for (const [skillId, spec] of Object.entries(eff.skills || {})) {
            const cur = raw.skills[skillId] || { rank: 0, emphasis: null };
            const bonus = Number((spec && spec.rank) || 1);
            raw.skills[skillId] = {
                rank: (cur.rank || 0) + bonus,
                emphasis: (spec && spec.emphasis) || cur.emphasis || null,
            };
            applied.push(`skill ${skillId} +${bonus}`);
        }

        // Merits / flaws: append ids (no duplicates).
        for (const key of ["merits", "flaws"]) {
            const list = eff[key] || [];
            for (const entry of (Array.isArray(list) ? list : [list])) {
                if (entry && !raw[key].includes(entry)) raw[key].push(entry);
            }
            if (list.length) applied.push(`${key} +${Array.isArray(list) ? list.length : 1}`);
        }

        // XP discounts on advantages (e.g. "Take X for 2 less XP").
        for (const [aid, pts] of Object.entries(eff.discounts || {})) {
            raw.xpDiscounts[aid] = (raw.xpDiscounts[aid] || 0) + Math.max(0, Number(pts) || 0);
            applied.push(`discount ${aid} -${pts} XP`);
        }

        if (eff.notes) raw.notes = [raw.notes, eff.notes].filter(Boolean).join("\n");
        this.save();
        return { ok: true, character: clone(raw), applied };
    }

    // --- Money & betting (Fortune & Winds) -------------------------------------
    // A user's purse is their ACTIVE CHARACTER's money field. Bets are drawn
    // from and paid back to that character; there is no separate wallet.

    /** The user's active character as a LIVE reference (or null). Internal mutation hook only — reads should use the cloning accessors. */
    rawActiveCharacter(userId)
    {
        const id = this.getActive(userId);
        if (!id) return null;
        const list = this.data.characters[String(userId)];
        if (!Array.isArray(list)) return null;
        return list.find((c) => c && c.id === id) || null;
    }

    /** The user's purse, or null when they have no active character. */
    purseOf(userId)
    {
        const char = this.activeCharacter(userId);
        if (!char) return null;
        return { userId: String(userId), charId: char.id, charName: char.name, fu: moneyToFu(char.money) };
    }

    /** Set the active character's purse to exactly `fu` Fu. */
    setPurseFu(userId, fu)
    {
        const char = this.rawActiveCharacter(userId);
        if (!char) return { ok: false, error: "No active character — create and select one first." };
        if (!Number.isSafeInteger(fu) || fu < 0) return { ok: false, error: "Purse amount must be a non-negative whole number of Fu." };
        char.money = fuToMoney(fu);
        this.save();
        return { ok: true, balanceFu: fu };
    }

    /** Add `deltaFu` Fu to the active character's purse (never below 0). */
    adjustPurseFu(userId, deltaFu)
    {
        const char = this.rawActiveCharacter(userId);
        if (!char) return { ok: false, error: "No active character — create and select one first." };
        if (!Number.isSafeInteger(deltaFu)) return { ok: false, error: "Purse amount must be a whole number of Fu." };
        const fu = Math.max(0, moneyToFu(char.money) + deltaFu);
        char.money = fuToMoney(fu);
        this.save();
        return { ok: true, balanceFu: fu };
    }

    /** Deduct `amountFu` from the active character's purse. */
    deductPurseFu(userId, amountFu)
    {
        const char = this.rawActiveCharacter(userId);
        if (!char) return { ok: false, error: "No active character — create and select one first." };
        const balance = moneyToFu(char.money);
        if (!Number.isSafeInteger(amountFu) || amountFu <= 0 || balance < amountFu)
            return { ok: false, error: "Insufficient funds.", balanceFu: balance };
        char.money = fuToMoney(balance - amountFu);
        this.save();
        return { ok: true, balanceFu: balance - amountFu };
    }

    /** Credit `amountFu` to the active character's purse (payouts / refunds). */
    creditPurseFu(userId, amountFu)
    {
        const char = this.rawActiveCharacter(userId);
        if (!char) return { ok: false, error: "NO_CHARACTER", balanceFu: 0 }; // e.g. character deleted mid-game
        if (!Number.isSafeInteger(amountFu) || amountFu <= 0) return { ok: true, balanceFu: moneyToFu(char.money) };
        const fu = moneyToFu(char.money) + amountFu;
        char.money = fuToMoney(fu);
        this.save();
        return { ok: true, balanceFu: fu };
    }

    /** Purses of every user's active character, richest first. */
    purseLeaderboard(limit = 10)
    {
        const rows = [];
        for (const [userId, list] of Object.entries(this.data.characters))
        {
            if (!Array.isArray(list)) continue;
            const activeId = this.data.active[userId];
            const ch = activeId ? list.find((c) => c && c.id === activeId) : null;
            if (!ch) continue; // no active character → no purse to rank
            rows.push({ userId, charName: ch.name, fu: moneyToFu(ch.money) });
        }
        rows.sort((a, b) => b.fu - a.fu);
        return limit > 0 ? rows.slice(0, limit) : rows;
    }

    /** Move a character from one user to another (used by ~xpgrant reassignment). */
    reparent(fromUserId, id, toUserId)
    {
        const fromKey = String(fromUserId || "");
        const toKey = String(toUserId || "");
        if (!fromKey || !toKey)
            fail("INVALID", "Both the current owner's and the new owner's user id are required.");

        const list = this.data.characters[fromKey];
        if (!Array.isArray(list))
            fail("NOT_FOUND", `No characters found for user ${fromKey}.`);

        const idx = list.findIndex((c) => c && c.id === id);
        if (idx === -1)
            fail("NOT_FOUND", `Character ${id} not found for user ${fromKey}.`);

        const char = list[idx];
        list.splice(idx, 1);
        const target = this.rawList(toKey);
        char.userId = toKey;
        target.push(char);

        // A character that was the actor's active one is no longer theirs.
        if (this.data.active[fromKey] === id) delete this.data.active[fromKey];

        this.save();
        return clone(char);
    }

    recordBankerSettlement(collectedFromPlayersFu, paidToPlayersFu)
    {
        const b = this.data.banker || (this.data.banker = { netFu: 0, collectedFu: 0, paidFu: 0 });
        b.collectedFu += collectedFromPlayersFu;
        b.paidFu += paidToPlayersFu;
        b.netFu += collectedFromPlayersFu - paidToPlayersFu;
        this.save();
    }

    getBankerStats() { return { ...(this.data.banker || { netFu: 0, collectedFu: 0, paidFu: 0 }) }; }

    // --- Active table snapshots (Fortunes & Winds persistence) -----------------

    /**
     * Save the per-channel table snapshot (shooter, phase, players, pending
     * bets) so pending wagers survive a restart instead of vanishing with the
     * in-memory table. Each snapshot is a plain object produced by
     * `FortuneAndWindsTable.toSnapshot()`.
     */
    saveTable(channelId, snapshot)
    {
        if (!this.data.tables || typeof this.data.tables !== "object")
            this.data.tables = {};
        this.data.tables[String(channelId)] = snapshot;
        this.save();
    }

    removeTable(channelId)
    {
        if (!this.data.tables) return;
        if (!(String(channelId) in this.data.tables)) return;
        delete this.data.tables[String(channelId)];
        this.save();
    }

    listTables()
    {
        if (!this.data.tables || typeof this.data.tables !== "object") return [];
        return Object.entries(this.data.tables).map(([channelId, snapshot]) => ({ channelId, snapshot }));
    }
}

module.exports = {
    CharacterStore,
    CharacterStoreError,
    stripMarkdown,
    ATTRIBUTE_KEYS,
    RING_TRAIT_PAIRS,
    STARTING_ATTRIBUTE,
    STARTING_VOID,
    MAX_ATTRIBUTE,
    MAX_CHARACTERS_PER_USER,
    DEFAULT_STARTING_BALANCE_FU,
    EMPHASIS_XP_COST,
};
