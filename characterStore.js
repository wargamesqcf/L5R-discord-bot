const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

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

// --- Value cleaners -------------------------------------------------------------

function cleanName(v)
{
    if (typeof v !== "string")
        fail("INVALID", "Character name must be a string");
    const name = v.trim();
    if (name.length < 1 || name.length > 32)
        fail("INVALID", "Character name must be 1-32 characters");
    return name;
}

function cleanOptionalString(v, field)
{
    if (v === null) return null;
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
    const out = { koku: 0, bu: 0, zeni: 0 };
    if (v === null) return out;
    if (typeof v !== "object" || Array.isArray(v))
        fail("INVALID", "money must be an object { koku, bu, zeni }");
    for (const key of ["koku", "bu", "zeni"])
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
        const tech = cleanOptionalString(t.tech, `techs[${i}].tech`);
        if (!tech)
            fail("INVALID", `techs[${i}].tech is required`);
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
        taint: 0,
        wounds: 0,
        money: { koku: 0, bu: 0, zeni: 0 },
        skills: {},
        techs: [],
        spells: [],
        merits: [],
        flaws: [],
        notes: "",
        version: 1,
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
                char.insight = cleanInt(v, "insight", MAX_ATTRIBUTE);
                break;
            case "honor":
            case "glory":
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
        this.data = { characters: {} };
        this.load();
    }

    load()
    {
        this.data = { characters: {} };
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
                    }
                }
            }
        }
        catch (err)
        {
            console.error(`Failed to load characters from ${this.filePath}:`, err);
        }
    }

    save()
    {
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
     * @returns {{max:number, current:number}}
     */
    healthOf(char)
    {
        const max = this.ringsOf(char).earth * 5;
        return { max, current: Math.max(0, max - (Number(char && char.wounds) || 0)) };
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
}

module.exports = {
    CharacterStore,
    CharacterStoreError,
    ATTRIBUTE_KEYS,
    RING_TRAIT_PAIRS,
    STARTING_ATTRIBUTE,
    STARTING_VOID,
    MAX_ATTRIBUTE,
    MAX_CHARACTERS_PER_USER,
};
