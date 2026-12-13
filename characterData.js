const fs = require("node:fs");
const path = require("node:path");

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

module.exports = {
    loadL5RData,
    familiesForClan,
    familyTraitLabel,
    familySelectOptions,
    clanFor,
    basicSchoolsForClan,
    skillsForCategories,
    spellsForElement,
    pageOf,
    selectOptions,
    PAGE_SIZE,
};
