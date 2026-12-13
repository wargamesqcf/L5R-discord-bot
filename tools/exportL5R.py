#!/usr/bin/env python3
"""
exportL5R.py - export L5R data packs to JSON for devdicebot.
"""
import json
import os
import sys
import xml.etree.ElementTree as ET

JUNK_DIRS = {".git", ".svn", ".hg", "__pycache__", ".idea", ".vs"}
EXTRACT_TAGS = ("Clan", "Family", "School", "SkillDef", "SpellDef",
                "Merit", "Flaw")

def text(el):
    """Stripped element text, or '' if absent."""
    return (el.text or "").strip() if el is not None and el.text else ""

def iter_packs(packs_dir):
    """Yield (pack_name, [xml paths...]) deterministically; only packs with a manifest."""
    for name in sorted(os.listdir(packs_dir)):
        pdir = os.path.join(packs_dir, name)
        if not os.path.isdir(pdir) or not os.path.isfile(os.path.join(pdir, "manifest")):
            continue
        files = []
        for root, dirs, names in os.walk(pdir):
            dirs[:] = [d for d in sorted(dirs) if d not in JUNK_DIRS]
            for fn in sorted(names):
                if fn.lower().endswith(".xml"):
                    files.append(os.path.join(root, fn))
        if files:
            yield name, files

class Collector:
    """First-wins dedup by id, with deterministic source tracking."""
    KEYS = ("clans", "families", "schools", "skills", "spells", "merits", "flaws")
    def __init__(self):
        self.records = {k: {} for k in self.KEYS}
        self.sources = {k: {} for k in self.KEYS}
        self.dups = 0

    def add(self, key, rid, record, source):
        if not rid: return
        if rid in self.records[key]:
            self.dups += 1
            return
        self.records[key][rid] = record
        self.sources[key][rid] = source

    def write(self, out_dir, filename, key, warn_empty=False):
        records = sorted(self.records[key].values(),
                         key=lambda r: (r.get("name") or "").lower())
        os.makedirs(out_dir, exist_ok=True)
        with open(os.path.join(out_dir, filename), "w", encoding="utf-8") as fp:
            json.dump(records, fp, indent=2, ensure_ascii=False)
            fp.write("\n")

def extract_clan(el, col, source):
    col.add("clans", el.get("id"), {"id": el.get("id"), "name": el.get("name")}, source)

def extract_family(el, col, source):
    col.add("families", el.get("id"), {
        "id": el.get("id"),
        "name": el.get("name"),
        "clanid": el.get("clanid"),
        "trait": text(el.find("Trait")) or None,
    }, source)

def extract_school(el, col, source):
    tags = [x for x in (text(t) for t in el.findall("Tags/Tag")) if x]
    honor = text(el.find("Honor"))
    skills = [{"id": sk.get("id"), "rank": int(sk.get("rank") or 1), "emphasis": sk.get("emphases") or None}
               for sk in el.findall("Skills/Skill")]
    skills_pc = [{"rank": int(pc.get("rank") or 1), "wildcards": [text(w) for w in pc.findall("Wildcard")]}
                 for pc in el.findall("Skills/PlayerChoose")]
    spells = [{"id": sp.get("id")} for sp in el.findall("Spells/Spell")]
    spells_pc = [{"count": int(pc.get("count") or 1), "element": pc.get("element"), "wildcards": [text(w) for w in pc.findall("Wildcard")]}
                 for pc in el.findall("Spells/PlayerChoose")]
    techs = [{"id": t.get("id"), "name": t.get("name"), "rank": int(t.get("rank") or 1)}
             for t in el.findall("Techs/Tech")]
    outfit = None
    o = el.find("Outfit")
    if o is not None:
        outfit = {"koku": int(o.get("koku") or 0), "bu": int(o.get("bu") or 0), "zeni": int(o.get("zeni") or 0)}

    col.add("schools", el.get("id"), {
        "id": el.get("id"),
        "name": el.get("name"),
        "clanid": el.get("clanid"),
        "basic": "advanced" not in tags and "alternate" not in tags,
        "tags": tags,
        "trait": text(el.find("Trait")) or None,
        "honor": float(honor) if honor else None,
        "skills": skills,
        "skillsPC": skills_pc,
        "spells": spells,
        "spellsPC": spells_pc,
        "techs": techs,
        "outfit": outfit,
    }, source)

def extract_skilldef(el, col, source):
    col.add("skills", el.get("id"), {"id": el.get("id"), "name": el.get("name"), "trait": el.get("trait"), "type": el.get("type")}, source)

def extract_spelldef(el, col, source):
    col.add("spells", el.get("id"), {"id": el.get("id"), "name": el.get("name"), "element": el.get("element"), "mastery": el.get("mastery")}, source)

def _extract_perk(el, col, key, source):
    points = {}
    for rank in el.findall("Rank"):
        rid = rank.get("id")
        if not rid: continue
        entry = int(rank.get("value") or 0)
        exceptions = [{"tag": e.get("tag"), "value": int(e.get("value") or 0)} for e in rank.findall("Exception")]
        points[int(rid)] = entry if not exceptions else {"value": entry, "exceptions": exceptions}
    col.add(key, el.get("id"), {"id": el.get("id"), "name": el.get("name"), "type": el.get("type"), "points": points}, source)

def extract_merit(el, col, source): _extract_perk(el, col, "merits", source)
def extract_flaw(el, col, source): _extract_perk(el, col, "flaws", source)

EXTRACTORS = {
    "Clan": extract_clan, "Family": extract_family, "School": extract_school,
    "SkillDef": extract_skilldef, "SpellDef": extract_spelldef, "Merit": extract_merit, "Flaw": extract_flaw,
}

def main(argv):
    packs_root = argv[1] if len(argv) > 1 else "/root/l5rcm-data-packs"
    if os.path.isdir(os.path.join(packs_root, "packs")): packs_dir = os.path.join(packs_root, "packs")
    else: packs_dir = packs_root
    if not os.path.isdir(packs_dir): sys.exit("ERROR: packs dir not found: {}".format(packs_dir))
    out_dir = argv[2] if len(argv) > 2 else os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data", "l5r")

    col = Collector()
    total = 0
    for pack_name, files in iter_packs(packs_dir):
        for fp in files:
            source = "{}/{}".format(pack_name, os.path.relpath(fp, packs_dir))
            try:
                tree = ET.parse(fp)
            except ET.ParseError as exc:
                print("warning: skipping unparseable {}: {}".format(source, exc), file=sys.stderr)
                continue
            for el in tree.getroot():
                if not isinstance(el.tag, str) or el.tag not in EXTRACT_TAGS: continue
                total += 1
                EXTRACTORS[el.tag](el, col, source)

    col.write(out_dir, "clans.json", "clans", warn_empty=True)
    col.write(out_dir, "families.json", "families", warn_empty=True)
    col.write(out_dir, "schools.json", "schools", warn_empty=True)
    col.write(out_dir, "skills.json", "skills")
    col.write(out_dir, "spells.json", "spells")
    col.write(out_dir, "merits.json", "merits")
    col.write(out_dir, "flaws.json", "flaws")

    # Post-process: merge the exotic pack clans into a single Gaijin clan and
    # drop "Any Minor Clan", so hand-edits survive re-exports.
    GAIJIN_SOURCE_IDS = {"medinnat", "ashalan", "senpet", "rashari",
                        "yodatai", "assassins", "ebonites", "jackals"}
    _apply_clan_reorg(out_dir, GAIJIN_SOURCE_IDS)
    _apply_manual_enrichments(out_dir)

    print("done: {} element(s) scanned, {} duplicate id(s) skipped".format(total, col.dups))


def _apply_clan_reorg(out_dir, gaijin_source_ids):
    import json
    from os import path

    def read_json(name):
        p = path.join(out_dir, name)
        try:
            with open(p, "r", encoding="utf-8") as fp:
                return json.load(fp)
        except (IOError, ValueError):
            return []

    def write_json(name, records):
        with open(path.join(out_dir, name), "w", encoding="utf-8") as fp:
            json.dump(records, fp, indent=2, ensure_ascii=False)
            fp.write("\n")

    clans = read_json("clans.json")
    clans = [c for c in clans if c.get("id") != "any_minor_clan"]
    clans = [c for c in clans if c.get("id") not in gaijin_source_ids]
    if not any(c.get("id") == "gaijin" for c in clans):
        clans.append({"id": "gaijin", "name": "Gaijin"})
    clans.sort(key=lambda c: (c.get("name") or "").lower())
    write_json("clans.json", clans)

    for name in ("families.json", "schools.json"):
        records = read_json(name)
        for r in records:
            if r.get("clanid") in gaijin_source_ids:
                r["clanid"] = "gaijin"
            elif r.get("clanid") == "any_minor_clan":
                # Generic minor-clan school (e.g. Minor Clan Defender) -> various.
                r["clanid"] = "various"
        write_json(name, records)


def _apply_manual_enrichments(out_dir):
    """Merge hand-authored clan descriptions and vassal families so they survive
    re-exports. Reads data/l5r/manualEnrichments.json if present."""
    import json
    from os import path

    enrich_path = path.join(out_dir, "manualEnrichments.json")
    if not path.isfile(enrich_path):
        return
    try:
        with open(enrich_path, "r", encoding="utf-8") as fp:
            enrich = json.load(fp)
    except (IOError, ValueError) as exc:
        print("warning: skipping enrichments ({})".format(exc), file=__import__("sys").stderr)
        return

    def read_json(name):
        p = path.join(out_dir, name)
        try:
            with open(p, "r", encoding="utf-8") as fp:
                return json.load(fp)
        except (IOError, ValueError):
            return []

    def write_json(name, records):
        with open(path.join(out_dir, name), "w", encoding="utf-8") as fp:
            json.dump(records, fp, indent=2, ensure_ascii=False)
            fp.write("\n")

    # Clan descriptions.
    clans = read_json("clans.json")
    for c in clans:
        desc = enrich.get("clanDescriptions", {}).get(c.get("id"))
        if desc:
            c["description"] = desc
    write_json("clans.json", clans)

    # Vassal families (add new + modify existing).
    fams = read_json("families.json")
    existing = {f.get("id"): f for f in fams}
    for clan, items in enrich.get("vassalFamilies", {}).items():
        for fid, spec in items.items():
            if fid == "_modify":
                for mid, m in spec.items():
                    if mid in existing:
                        if m.get("vassal"): existing[mid]["vassal"] = True
                        if m.get("parent"): existing[mid]["parent"] = m["parent"]
                        if m.get("name"): existing[mid]["name"] = m["name"]
                continue
            if fid in existing:
                continue
            fams.append({"id": fid, "name": spec.get("name", fid),
                        "clanid": clan, "trait": spec.get("trait"),
                        "vassal": True, "parent": spec.get("parent")})
    fams.sort(key=lambda f: (f.get("name") or "").lower())
    write_json("families.json", fams)

if __name__ == "__main__":
    main(sys.argv)
