const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const PAGE_SIZE = 25;

function defaultDataDir() {
    return path.join(__dirname, "data", "l5r");
}

function loadL5RData(dir = defaultDataDir()) {
    const readArray = (file) => {
        const p = path.join(dir, file);
        if (!fs.existsSync(p)) throw new Error(`${file} is missing`);
        const v = JSON.parse(fs.readFileSync(p, "utf8"));
        if (!Array.isArray(v)) throw new Error(`${file} is not a JSON array`);
        return v;
    };

    try {
        const out = {
            ok: true,
            clans: readArray("clans.json"),
            families: readArray("families.json"),
            schools: readArray("schools.json"),
        };
        if (out.clans.length === 0) throw new Error("clans.json is empty");
        for (const key of ["skills", "spells", "merits", "flaws"]) {
            try { out[key] = readArray(`${key}.json`); } catch { out[key] = []; }
        }
        try {
            const race = JSON.parse(fs.readFileSync(path.join(dir, "raceSpells.json"), "utf8")).spells || [];
            const have = new Set((out.spells || []).map(s => s.id));
            for (const s of race) if (!have.has(s.id)) out.spells.push(s);
        } catch { /* raceSpells.json optional */ }
        try {
            const special = JSON.parse(fs.readFileSync(path.join(dir, "specialSpells.json"), "utf8")).spells || [];
            const have = new Set((out.spells || []).map(s => s.id));
            for (const s of special) if (!have.has(s.id)) out.spells.push(s);
        } catch { /* specialSpells.json optional */ }
        // Tag existing spells that belong to special categories (for access filtering).
        for (const s of out.spells || []) {
            const lower = String(s.name || "") + " " + String(s.id || "");
            s.tags = s.tags || [];
            if (/dragon/i.test(lower)) s.tags.push("dragon");
            if (/kagaku/i.test(lower)) s.tags.push("kagaku");
            if (/fetish/i.test(lower)) s.tags.push("fetish");
            if (/sahir|cokaloi/i.test(lower)) s.tags.push("gaijin");
            if (/jade/i.test(lower)) s.tags.push("jade");
            if (/shadowlands|maho/i.test(lower)) s.tags.push("shadowlands");
        }
        try { out.heritage = JSON.parse(fs.readFileSync(path.join(dir, "heritage.json"), "utf8")); }
        catch { out.heritage = null; }
        try { out.katas = JSON.parse(fs.readFileSync(path.join(dir, "katas.json"), "utf8")).katas || []; }
        catch { out.katas = []; }
        try { out.kiho = JSON.parse(fs.readFileSync(path.join(dir, "kiho.json"), "utf8")).kiho || []; }
        catch { out.kiho = []; }
        try { out.nameMagic = JSON.parse(fs.readFileSync(path.join(dir, "nameMagic.json"), "utf8")).spells || []; }
        catch { out.nameMagic = []; }
        try { out.memorySticks = JSON.parse(fs.readFileSync(path.join(dir, "memorySticks.json"), "utf8")).sticks || []; }
        catch { out.memorySticks = []; }
        try { out.schoolMagic = JSON.parse(fs.readFileSync(path.join(dir, "schoolMagic.json"), "utf8")).affinities || {}; }
        catch { out.schoolMagic = {}; }
        // Merge race (Naga/Nezumi/Tsuno) families and schools.
        try {
            const race = JSON.parse(fs.readFileSync(path.join(dir, "raceSchools.json"), "utf8"));
            if (race && race.families) {
                const haveF = new Set((out.families || []).map(f => f.id));
                for (const list of Object.values(race.families))
                    for (const f of list) if (!haveF.has(f.id)) out.families.push(f);
            }
            if (race && race.schools) {
                const haveS = new Set((out.schools || []).map(s => s.id));
                for (const list of Object.values(race.schools))
                    for (const s of list) if (!haveS.has(s.id)) out.schools.push(s);
            }
        } catch { /* raceSchools.json optional */ }
        return out;
    } catch (err) {
        return { ok: false, reason: String((err && err.message) || err) };
    }
}

function familiesForClan(data, clanId) {
    return ((data && data.families) || [])
        .filter(f => f && f.clanid === clanId)
        .sort((a, b) => {
            // Main families before vassal families, then by name.
            const av = a.vassal ? 1 : 0;
            const bv = b.vassal ? 1 : 0;
            if (av !== bv) return av - bv;
            return String(a.name).localeCompare(String(b.name));
        });
}

// Format a family's trait bonus, e.g. "+1 Strength" or "+1 any Physical".
function familyTraitLabel(f) {
    const t = f && f.trait ? String(f.trait) : null;
    if (!t) return "";
    // Toggle capitalization: "willpower" -> "Willpower".
    const cap = t.charAt(0).toUpperCase() + t.slice(1);
    return `+1 ${cap}`;
}

function basicSchoolsForClan(data, clanId) {
    return ((data && data.schools) || [])
        .filter(s => s && s.clanid === clanId && s.basic !== false)
        .sort((a, b) => String(a.name).localeCompare(String(b.name)));
}

function skillsForCategories(data, categories) {
    const cats = (Array.isArray(categories) ? categories : []).map(c => String(c).toLowerCase());
    if (cats.length === 0) return [];
    const all = (data && data.skills) || [];
    if (cats.includes("any")) return all.slice();
    // Match by exact `type` (high/low/bugei/merchant) OR by name keyword
    // (covers lore/craft/perform/weapon/artisan, which are skill-name prefixes
    // rather than `type` values in the data pack).
    return all.filter(s => {
        if (!s) return false;
        const type = String(s.type || "").toLowerCase();
        const name = String(s.name || "").toLowerCase();
        return cats.some(c => type === c || name.includes(c));
    });
}

function spellsForElement(data, element) {
    const all = (data && data.spells) || [];
    if (!element || String(element).toLowerCase() === "any") return all.slice();
    const el = String(element).toLowerCase();
    return all.filter(s => s && String(s.element || "").toLowerCase() === el);
}

function pageOf(list, page) {
    const items = Array.isArray(list) ? list : [];
    const count = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
    const p = Math.min(Math.max(1, Number(page) || 1), count);
    return {
        options: items.slice((p - 1) * PAGE_SIZE, p * PAGE_SIZE),
        page: p,
        count,
        hasPrev: p > 1,
        hasNext: p < count,
    };
}

function selectOptions(list) {
    return ((Array.isArray(list) ? list : [])).map(x => {
        const label = String(x.name);
        return {
            value: String(x.id),
            label: label.length > 100 ? `${label.slice(0, 97)}…` : label,
        };
    });
}

// Build family picker options with the trait bonus shown and vassal parent noted.
// e.g. "Hida (+1 Strength)" or "Kakeguchi (+1 Agility, vassal of Hida)".
function familySelectOptions(families) {
    return ((Array.isArray(families) ? families : [])).map(f => {
        const trait = familyTraitLabel(f);
        let label = String(f.name);
        if (trait) label += ` (${trait})`;
        if (f.vassal) {
            label += f.parent ? `, vassal of ${f.parent}` : ", vassal family";
        }
        return {
            value: String(f.id),
            label: label.length > 100 ? `${label.slice(0, 97)}…` : label,
        };
    });
}

// Look up a single clan by id.
function clanFor(data, clanId) {
    return (((data && data.clans) || []).find(c => c && c.id === clanId) || null);
}

// Heritage table id used by a given clan id (or null if none).
function heritageTableForClan(data, clanId) {
    const h = data && data.heritage;
    if (!h || !h.clanTable) return null;
    return h.clanTable[clanId] || null;
}

/**
 * Roll on a clan's heritage table.
 * @param {object} data loaded L5R data
 * @param {string} clanId
 * @param {number} [d10] forced d10 result (1-10); defaults to a random roll
 * @returns {{ok:boolean, subtable:string, roll:number, result:string, error?:string}}
 */
function rollHeritage(data, clanId, d10s) {
    const tableId = heritageTableForClan(data, clanId);
    const h = data && data.heritage;
    if (!tableId || !h || !h.tables[tableId])
        return { ok: false, error: `No heritage table is defined for clan "${clanId}".` };
    const table = h.tables[tableId];

    // Two separate d10 rolls: one for the subtable, one for the result.
    // `d10s` may be [initial, result] for deterministic testing.
    const init = d10s ? (Number(d10s[0]) % 10 || 10) : (crypto.randomInt(1, 11));
    const result = d10s ? (Number(d10s[1]) % 10 || 10) : (crypto.randomInt(1, 11));

    // Resolve initial subtable from the clan's range map (keys like "1-3", "8-0").
    let subIdx = 3; // default Mixed
    for (const [range, idx] of Object.entries(table.initial)) {
        const m = range.match(/^(\d+)-(\d+|0)$/);
        if (m) {
            const lo = Number(m[1]);
            const hi = m[2] === "0" ? 10 : Number(m[2]);
            if (init >= lo && init <= hi) { subIdx = Number(idx); break; }
        } else if (String(Number(range)) === String(init)) {
            subIdx = Number(idx);
        }
    }

    const subtable = table.subtables[subIdx - 1] || [];
    // Match the result roll against the subtable's entries (range or single digit keys).
    let entry = subtable.find(e => {
        const k = Object.keys(e)[0];
        const m = k.match(/^(\d+)-(\d+|0)$/);
        if (m) {
            const lo = Number(m[1]);
            const hi = m[2] === "0" ? 10 : Number(m[2]);
            return result >= lo && result <= hi;
        }
        return (Number(k) % 10 || 10) === result;
    });
    const text = entry ? Object.values(entry)[0] : "No result found for this roll.";
    const effects = entry ? entry.effects : undefined;
    return {
        ok: true,
        subtable: table.subtableNames[subIdx - 1] || "",
        init,
        result,
        text,
        effects,
    };
}

// Humanize a slug-ish id into a display label (e.g. "torn_between_two_paths" ->
// "Torn Between Two Paths"). Used as a fallback when an id isn't in the data pack.
function humanizeId(id) {
    return String(id || "")
        .replace(/[_\-]+/g, " ")
        .replace(/\b\w/g, (c) => c.toUpperCase());
}

// A shugenja school's Affinity/Deficiency, looked up by school id, or resolved from name.
function schoolMagic(data, schoolId, schoolName) {
    const m = (data && data.schoolMagic) || {};
    if (schoolId && m[schoolId]) return m[schoolId];
    if (!schoolName) return null;
    // resolve the school name to its data id, then look up magic
    const school = ((data && data.schools) || []).find(s => s.id === schoolId || s.name === schoolName);
    if (!school) return null;
    if (m[school.id]) return m[school.id];
    // fallback: affinity/deficiency may be merged directly on the school record
    if (school.affinity || school.deficiency)
        return { affinity: school.affinity || null, deficiency: school.deficiency || null };
    return null;
}

module.exports = {
    loadL5RData,
    familiesForClan,
    familyTraitLabel,
    familySelectOptions,
    clanFor,
    heritageTableForClan,
    rollHeritage,
    humanizeId,
    schoolMagic,
    basicSchoolsForClan,
    skillsForCategories,
    spellsForElement,
    pageOf,
    selectOptions,
    PAGE_SIZE,
};
