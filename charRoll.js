/**
 * charRoll.js - Resolve a character's skill into an L5R 4e dice-pool spec.
 *
 * Rules source: http://talesofrokugan.com/mechanics/
 *
 *  - Skill Roll: pool = Skill Rank + Trait, keep = Trait.
 *  - Unskilled Roll: dice never explode; effectively a Trait roll. We keep
 *    floor(Trait/2) and set explodeOn = 11 (no explosion), TN 1 by default.
 *  - TN for a skill roll is task-defined; callers may pass a custom TN. The
 *    default here uses a simple formula (5 + 5 * (rank - 1)) as a neutral base.
 */

const { CharacterStore } = require("./characterStore");
const l5r = require("./characterData");

// Attribute shorthand aliases (e.g. "sta" -> "stamina").
const ATTR_ALIASES = {
    sta: "stamina", st: "stamina", stamina: "stamina",
    wil: "willpower", will: "willpower", willpower: "willpower",
    ref: "reflexes", reflexes: "reflexes",
    awa: "awareness", awareness: "awareness",
    str: "strength", strength: "strength",
    per: "perception", perception: "perception",
    agi: "agility", agility: "agility",
    int: "intelligence", intelligence: "intelligence",
    void: "void",
};

// Normalize a skill token: lowercase and strip spaces/punctuation so "Lore: History"
// and "lore_history" and "Lore (History)" all compare equal.
function normToken(t) {
    return String(t || "")
        .toLowerCase()
        .replace(/[^a-z0-9]/g, "");
}

// Find a skill id in the data pack by token or by human name.
function skillIdForToken(data, token) {
    if (!data || !token) return null;
    const nt = normToken(token);
    const list = data.skills || [];
    // exact id match
    const byId = list.find(s => s && normToken(s.id) === nt);
    if (byId) return byId;
    // exact name match
    const byName = list.find(s => s && normToken(s.name) === nt);
    if (byName) return byName;
    return null;
}

// Default TN for a skill of a given rank (neutral base; callers can override).
function defaultSkillTn(rank) {
    return 5 + 5 * (Math.max(1, Number(rank) || 1) - 1);
}

/**
 * Resolve a character skill roll.
 *
 * @param {object} store CharacterStore instance
 * @param {object} data loaded L5R data (from loadL5RData())
 * @param {string} userId owner of the character
 * @param {string} charName character name
 * @param {string} skillToken skill id/name, or attribute alias for an unskilled roll
 * @param {number} [customTn] optional explicit TN override
 * @returns {object} { ok, pool, kept, explodeOn, emphasis, keepHigh, tn, raises,
 *                     skilled, character, skill, trait, note, error? }
 */
function resolveCharRoll(store, data, userId, charName, skillToken, customTn) {
    const character = store.find(userId, charName);
    if (!character)
        return { ok: false, error: `No character named "${charName}".` };

    const attrs = character.attributes || {};
    const traitOf = (k) => Math.max(0, Math.min(10, Math.round(attrs[k] || 0)));
    const skills = character.skills || {};

    if (!skillToken)
        return { ok: false, error: `Provide a skill (or attribute) to roll for "${character.name}".` };

    const token = skillToken.trim();

    // Unskilled roll: the token is an attribute (trait roll).
    const alias = ATTR_ALIASES[normToken(token)];
    if (alias) {
        const val = traitOf(alias);
        const woundPenalty = store.woundTNPenalty(character);
        // Unskilled: dice never explode (explodeOn 11 disables explosions).
        return {
            ok: true,
            skilled: false,
            pool: val,
            kept: Math.max(1, Math.floor(val / 2)),
            explodeOn: 11,
            emphasis: false,
            keepHigh: true,
            tn: customTn != null ? customTn : 1,
            raises: 0,
            character,
            trait: alias,
            traitValue: val,
            skill: null,
            woundPenalty,
            note: `unskilled (${alias} ${val})${woundPenalty > 0 ? `, wound TN +${woundPenalty}` : ""}`,
        };
    }

    // Skilled roll.
    const def = skillIdForToken(data, token);
    if (!def)
        return { ok: false, error: `Skill "${token}" not found.` };

    const entry = skills[def.id] || {};
    const rank = Math.max(1, Number(entry.rank) || 1);
    const trait = def.trait;
    const traitValue = traitOf(trait);
    const pool = rank + traitValue;
    const woundPenalty = store.woundTNPenalty(character);

    return {
        ok: true,
        skilled: true,
        pool,
        kept: traitValue,
        explodeOn: 10,
        emphasis: false,
        keepHigh: true,
        tn: customTn != null ? customTn : defaultSkillTn(rank),
        raises: 0,
        character,
        skill: def,
        skillRank: rank,
        trait,
        traitValue,
        woundPenalty,
        note: `${def.name} ${rank} (${trait} ${traitValue})${woundPenalty > 0 ? `, wound TN +${woundPenalty}` : ""}`,
    };
}

module.exports = {
    resolveCharRoll,
    skillIdForToken,
    normToken,
    defaultSkillTn,
    ATTR_ALIASES,
};
