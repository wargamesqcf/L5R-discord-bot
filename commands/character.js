const {
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    StringSelectMenuBuilder,
    EmbedBuilder,
} = require("discord.js");
const { CharacterStore, MAX_CHARACTERS_PER_USER } = require("../characterStore");
const l5r = require("../characterData");

const NS = "ch";

module.exports = (robot) => {
    const prefix = robot.config.prefix;
    const store = new CharacterStore();

    const pending = new Map();
    let cachedData = null;

    function data() {
        if (!cachedData || !cachedData.ok) cachedData = l5r.loadL5RData();
        return cachedData;
    }

    function dataNotice() {
        const d = data();
        return `⚠️ **L5R data is not loaded** (${d.reason}).\n`
            + "Ask the admin to run `python3 tools/exportL5R.py` and try again.";
    }

    function getState(userId) {
        const st = pending.get(String(userId));
        return st && typeof st === "object" ? st : null;
    }

    function clearPending(userId) {
        pending.delete(String(userId));
    }

    function checkName(userId, rawName) {
        const name = String(rawName || "").trim();
        if (name.length < 1 || name.length > 32)
            return { ok: false, message: "Character name must be 1-32 characters." };
        const list = store.list(userId);
        if (list.some(c => String(c.name).toLowerCase() === name.toLowerCase()))
            return { ok: false, message: `You already have a character named "${name}".` };
        if (list.length >= MAX_CHARACTERS_PER_USER)
            return { ok: false, message: `You can have at most ${MAX_CHARACTERS_PER_USER} characters. Delete one before creating another.` };
        return { ok: true, name };
    }

    function nameModal() {
        const modal = new ModalBuilder().setCustomId(`${NS}:create:name`).setTitle("New Character - Name");
        const input = new TextInputBuilder()
            .setCustomId(`${NS}:name`)
            .setLabel("Character name")
            .setPlaceholder("1-32 characters")
            .setStyle(TextInputStyle.Short)
            .setMinLength(1)
            .setMaxLength(32)
            .setRequired(true);
        modal.addComponents(new ActionRowBuilder().addComponents(input));
        return modal;
    }

    function cancelButton() {
        return new ButtonBuilder().setCustomId(`${NS}:cancel`).setLabel("Cancel").setStyle(ButtonStyle.Danger);
    }

    function progressLine(st) {
        return `**${st.name || "…"}** · ${st.clanName || "…"} · ${st.familyName || "…"} · ${st.schoolName || "…"}`;
    }

    function selectStepFor(st) {
        switch (st.step) {
            case "clan":
                return { ctx: "clan", title: "Choose a **Clan**", items: data().clans };
            case "family":
                return {
                    ctx: "family",
                    title: `**${st.clanName}** - choose a **Family**`,
                    items: l5r.familiesForClan(data(), st.clanId),
                };
            case "school":
                return {
                    ctx: "school",
                    title: `**${st.clanName}** - choose a **School** _(clan schools; your family is tracked separately)_`,
                    items: l5r.basicSchoolsForClan(data(), st.clanId),
                };
            default: return null;
        }
    }

    function renderSelect(interaction, st) {
        const step = selectStepFor(st);
        if (!step || step.items.length === 0) {
            clearPending(interaction.user.id);
            interaction.editReply({ content: "No options are available for that selection, so creation was cancelled." });
            return;
        }

        const view = l5r.pageOf(step.items, st.page || 1);
        st.page = view.page;

        const menu = new StringSelectMenuBuilder()
            .setCustomId(`${NS}:create:${step.ctx}`)
            .setPlaceholder(view.count > 1 ? `Page ${view.page}/${view.count} - pick one…` : "Pick one…")
            .addOptions(step.ctx === "family"
                ? l5r.familySelectOptions(view.options)
                : l5r.selectOptions(view.options));

        // A select menu must live in its own ActionRow; buttons go in a second
        // row (Discord allows only one component type per row).
        const rows = [new ActionRowBuilder().addComponents(menu)];
        const btnRow = new ActionRowBuilder();
        if (view.count > 1) {
            btnRow.addComponents(
                new ButtonBuilder().setCustomId(`${NS}:create:page:${step.ctx}:${view.page - 1}`).setLabel("‹ Prev").setStyle(ButtonStyle.Secondary).setDisabled(!view.hasPrev),
                new ButtonBuilder().setCustomId(`${NS}:create:page:${step.ctx}:${view.page + 1}`).setLabel("Next ›").setStyle(ButtonStyle.Secondary).setDisabled(!view.hasNext),
            );
        }
        btnRow.addComponents(cancelButton());
        rows.push(btnRow);

        // For the clan step, surface the selected clan's lore as a footer/context
        // line once one has been chosen (we only know the description after pick).
        let context = step.title;
        const d = data();
        if (st.clanId && st.clanName) {
            const clan = l5r.clanFor(d, st.clanId);
            if (clan && clan.description) context += `\n\n_${clan.description}_`;
        }

        interaction.editReply({
            content: `${context}\n${progressLine(st)}\n_Pick one, or **Cancel** to start over._`,
            components: rows,
        });
    }

    function schoolOf(d, st) {
        if (st.schoolData) return st.schoolData;
        return (((d && d.schools) || []).find(s => s.id === st.schoolId) || null);
    }

    // Build a flat queue of skill/spell slots the user must (optionally) pick.
    function buildPostQueue(st, d) {
        const school = schoolOf(d, st);
        const queue = [];
        if (!school) return queue;
        for (const [i, wc] of (school.skillsPC || []).entries()) {
            queue.push({ kind: "skill", ref: i, rank: Math.max(1, Number(wc.rank) || 1), categories: wc.wildcards || [] });
        }
        for (const [j, sp] of (school.spellsPC || []).entries()) {
            const n = Math.max(1, Number(sp.count) || 1);
            for (let k = 0; k < n; k++) {
                queue.push({ kind: "spell", ref: j, slot: k, element: sp.element || "any" });
            }
        }
        return queue;
    }

    // Test whether a single skill matches a set of wildcard categories
    // (exact `type` match OR name-keyword match, mirroring skillsForCategories).
    function skillsForCategoriesMatch(d, skill, categories) {
        if (!skill) return false;
        const cats = (Array.isArray(categories) ? categories : []).map(c => String(c).toLowerCase());
        if (cats.length === 0 || cats.includes("any")) return true;
        const type = String(skill.type || "").toLowerCase();
        const name = String(skill.name || "").toLowerCase();
        return cats.some(c => type === c || name.includes(c));
    }

    function startPostCreationUI(interaction, userId, st) {
        const d = data();
        if (!d.ok) {
            clearPending(userId);
            interaction.editReply({ content: dataNotice() });
            return;
        }
        st.step = "done";
        st.schoolData = schoolOf(d, st);
        st.customSkills = [];
        st.customSpells = [];
        st.queue = buildPostQueue(st, d);
        st.queueIndex = 0;
        st.postPage = 1;
        renderPostCreation(interaction, st, d);
    }

    // Render ONE post-creation slot (skill or spell), or the save screen at the end.
    function renderPostCreation(interaction, st, d) {
        const queue = st.queue || [];
        const idx = st.queueIndex || 0;

        if (idx >= queue.length) {
            renderSaveScreen(interaction, st);
            return;
        }

        const slot = queue[idx];
        const candidates = slot.kind === "skill"
            ? l5r.skillsForCategories(d, slot.categories)
            : l5r.spellsForElement(d, slot.element);

        const view = l5r.pageOf(candidates, st.postPage || 1);
        st.postPage = view.page;

        const rows = [];
        if (candidates.length > 0) {
            const menu = new StringSelectMenuBuilder()
                .setCustomId(`${NS}:post:pick`)
                .setPlaceholder(view.count > 1 ? `Page ${view.page}/${view.count} - pick one…` : "Pick one…")
                .addOptions(l5r.selectOptions(view.options));
            // Select menu lives in its own row; Prev/Next go in a second buttons row.
            rows.push(new ActionRowBuilder().addComponents(menu));
            if (view.count > 1) {
                rows.push(new ActionRowBuilder().addComponents(
                    new ButtonBuilder().setCustomId(`${NS}:post:page:${view.page - 1}`).setLabel("‹ Prev").setStyle(ButtonStyle.Secondary).setDisabled(!view.hasPrev),
                    new ButtonBuilder().setCustomId(`${NS}:post:page:${view.page + 1}`).setLabel("Next ›").setStyle(ButtonStyle.Secondary).setDisabled(!view.hasNext),
                ));
            }
        }

        const btnRow = new ActionRowBuilder();
        // For skill slots, offer a free-text "Custom…" button (opens a modal).
        if (slot.kind === "skill") {
            btnRow.addComponents(
                new ButtonBuilder().setCustomId(`${NS}:post:custom`).setLabel("Custom…").setStyle(ButtonStyle.Primary),
            );
        }
        btnRow.addComponents(
            new ButtonBuilder().setCustomId(`${NS}:post:skip`).setLabel("Skip slot").setStyle(ButtonStyle.Secondary),
            new ButtonBuilder().setCustomId(`${NS}:post:save`).setLabel("Finish & Save").setStyle(ButtonStyle.Success),
            cancelButton()
        );
        rows.push(btnRow);

        const slotLabel = slot.kind === "skill"
            ? `${slot.rank} rank${slot.rank > 1 ? "s" : ""} of: ${slot.categories.join(", ")}`
            : `${slot.element} spell`;
        const content = candidates.length === 0
            ? `**${st.schoolName}** — Slot ${idx + 1}/${queue.length}: ${slotLabel}\n_No matching entry found. **Custom…** to type your own, **Skip slot**, or **Finish & Save**._`
            : `**${st.schoolName}** — Slot ${idx + 1}/${queue.length}: ${slotLabel}`;

        interaction.editReply({ content, components: rows });
    }

    // Advance past the current slot without choosing anything.
    function advancePost(interaction, st, d) {
        st.queueIndex = (st.queueIndex || 0) + 1;
        st.postPage = 1;
        renderPostCreation(interaction, st, d);
    }

    // The final confirmation screen before writing the character to disk.
    function renderSaveScreen(interaction, st) {
        const skillNames = (st.customSkills || []).map(s => {
            if (s && s.name) return s.name;
            const def = (data().skills || []).find(x => x.id === s.id);
            return def ? def.name : s.id;
        });
        const spellNames = (st.customSpells || []).map(s => s.spell);
        const lines = [];
        lines.push(`**Name:** ${st.name}`);
        lines.push(`**Clan:** ${st.clanName || "—"} · **Family:** ${st.familyName || "—"} · **School:** ${st.schoolName || "—"}`);
        if (skillNames.length) lines.push(`**Bonus skills:** ${skillNames.join(", ")}`);
        if (spellNames.length) lines.push(`**Bonus spells:** ${spellNames.join(", ")}`);
        if (!skillNames.length && !spellNames.length) lines.push("_(no bonus selections)_");

        const row = new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`${NS}:post:save`).setLabel("Save Character").setStyle(ButtonStyle.Success),
            cancelButton()
        );
        interaction.editReply({ content: `**Ready to save ${st.name}?**\n${lines.join("\n")}`, components: [row] });
    }

    // Free-text modal for a skill slot: lets the player type in any skill they want.
    function customSkillModal(st) {
        const slot = (st.queue || [])[st.queueIndex || 0] || {};
        const modal = new ModalBuilder()
            .setCustomId(`${NS}:post:custom:skill`)
            .setTitle(`Custom skill — ${st.schoolName || "character"}`);
        const input = new TextInputBuilder()
            .setCustomId(`${NS}:post:custom:name`)
            .setLabel("Skill name (e.g. Lore: History)")
            .setPlaceholder(slot.categories && slot.categories.length ? `Picking a custom ${slot.categories.join("/")} skill…` : "Type the skill name…")
            .setStyle(TextInputStyle.Short)
            .setMinLength(1)
            .setMaxLength(60)
            .setRequired(true);
        modal.addComponents(new ActionRowBuilder().addComponents(input));
        return modal;
    }

    // Actually persist the character via the store.
    function persistCharacter(interaction, userId, st) {
        const d = data();
        const school = schoolOf(d, st);
        const spec = {
            name: st.name,
            clan: st.clanName || null,
            family: st.familyName || null,
            school: st.schoolName || null,
            skills: {},
            spells: [],
            techs: [],
        };

        // Base school skills (rank + emphasis).
        for (const sk of (school && school.skills) || []) {
            spec.skills[sk.id] = { rank: Number(sk.rank) || 1, emphasis: sk.emphasis || null };
        }
        // Bonus skills chosen during post-creation.
        for (const cs of st.customSkills || []) {
            const base = spec.skills[cs.id];
            spec.skills[cs.id] = {
                rank: (base ? base.rank : 0) + (cs.rank || 1),
                emphasis: (base ? base.emphasis : null) ?? cs.emphasis ?? null,
            };
        }

        // Base school spells + bonus spells.
        const allSpells = d.spells || [];
        for (const sp of (school && school.spells) || []) {
            const def = allSpells.find(x => x.id === sp.id);
            spec.spells.push({ spell: (def && def.name) || sp.id, element: (def && def.element) || null, rank: 1 });
        }
        for (const cs of st.customSpells || []) {
            spec.spells.push({ spell: cs.spell, element: cs.element || null, rank: cs.rank || 1 });
        }

        // School techs.
        for (const t of (school && school.techs) || []) {
            spec.techs.push({ rank: Number(t.rank) || 1, tech: t.name || t.id });
        }

        // Starting purse from the school's outfit.
        const o = (school && school.outfit) || {};
        spec.money = { koku: Number(o.koku) || 0, bu: Number(o.bu) || 0, zeni: Number(o.zeni) || 0 };

        let char;
        try {
            char = store.add(userId, spec);
        } catch (err) {
            const code = (err && err.code) || "";
            const msg = code === "TOO_MANY"
                ? `You can have at most ${MAX_CHARACTERS_PER_USER} characters. Delete one first.`
                : code === "DUPLICATE_NAME"
                    ? `You already have a character named "${st.name}".`
                    : `Could not save the character: ${(err && err.message) || err}`;
            clearPending(userId);
            interaction.editReply({ content: `❌ ${msg}` });
            return;
        }
        clearPending(userId);
        interaction.editReply({ content: `✅ **${char.name}** saved!` });
    }

    const characterHelpTopic = `__Character Sheet__
Function: create and manage your L5R characters (clan, family, school, stats, skills).
Form: \`${prefix}character\`
Commands:
\t\`${prefix}character\` - show your roster and start a new character
Notes: the creation flow asks for Name, Clan, Family, School; you can cancel at any step. Editing/deleting existing characters is a separate (3A) task.`;

    robot.registerHelpTopic(/\bcharacter\b/i, characterHelpTopic);

    robot.registerCommand(
        /\bcharacter(?:\s+([\s\S]*))?$/i,
        `\`${prefix}character\`: __Character Sheet__ - view your L5R characters and start a new one.`,
        async (message, match) => {
            try {
                const userId = message.author.id;
                const d = data();
                if (!d.ok) {
                    await message.reply(dataNotice());
                    return;
                }

                const chars = store.list(userId);
                const embed = new EmbedBuilder()
                    .setColor(0x7a1f1f)
                    .setTitle(`${message.author.username}'s Characters (${chars.length}/${MAX_CHARACTERS_PER_USER})`);
                embed.setDescription(chars.length
                    ? chars.map(c => `**${c.name}** - ${c.clan || "?"} / ${c.family || "—"} / ${c.school || "—"}`).join("\n")
                    : "You have no characters yet.");

                const row = new ActionRowBuilder().addComponents(
                    new ButtonBuilder()
                        .setCustomId(`${NS}:new`)
                        .setLabel("New Character")
                        .setStyle(ButtonStyle.Primary),
                    new ButtonBuilder()
                        .setCustomId(`${NS}:close`)
                        .setLabel("Close")
                        .setStyle(ButtonStyle.Secondary)
                );
                if (pending.has(userId)) row.addComponents(cancelButton());

                await message.reply({ embeds: [embed], components: [row], ephemeral: true });
            } catch (err) {
                console.error("Error in character command:", err);
                await message.reply("Something went wrong processing that character command.").catch(() => {});
            }
        }
    );

    robot.on("interactionCreate", async (interaction) => {
        try {
            if (!interaction.customId || !interaction.customId.startsWith(`${NS}:`)) return;

            const userId = String(interaction.user.id);
            const id = interaction.customId;

            if (interaction.isButton()) {
                if (id === `${NS}:new`) {
                    const d = data();
                    if (!d.ok) {
                        await interaction.deferReply({ ephemeral: true });
                        await interaction.editReply({ content: dataNotice() });
                        return;
                    }
                    clearPending(userId);
                    pending.set(userId, { step: "name", page: 1 });
                    await interaction.showModal(nameModal());
                    return;
                }

                // Dismiss the roster panel (and any pending creation state).
                if (id === `${NS}:close`) {
                    clearPending(userId);
                    try { await interaction.deferUpdate(); } catch {}
                    try { await interaction.deleteReply(); } catch {}
                    return;
                }

                // Free-text skill entry: show a modal (must be the first reply).
                if (id === `${NS}:post:custom`) {
                    const st = getState(userId);
                    if (!st || st.step !== "done") {
                        await interaction.reply({ content: "No post-creation flow is active.", ephemeral: true });
                        return;
                    }
                    const slot = (st.queue || [])[st.queueIndex || 0];
                    if (!slot || slot.kind !== "skill") {
                        await interaction.reply({ content: "This slot is not a skill slot.", ephemeral: true });
                        return;
                    }
                    await interaction.showModal(customSkillModal(st));
                    return;
                }

                await interaction.deferReply({ ephemeral: true });

                if (id === `${NS}:cancel`) {
                    const had = !!getState(userId);
                    clearPending(userId);
                    await interaction.editReply({ content: had ? "Character creation cancelled." : "Nothing to cancel." });
                    return;
                }

                const pageMatch = id.match(new RegExp(`^${NS}:create:page:(clan|family|school):(\\d+)$`));
                if (pageMatch) {
                    const st = getState(userId);
                    if (!st || (st.step !== "clan" && st.step !== "family" && st.step !== "school")) {
                        await interaction.editReply({
                            content: "No matching selection is in progress for you.",
                        });
                        return;
                    }
                    const d = data();
                    if (!d.ok) {
                        clearPending(userId);
                        await interaction.editReply({ content: dataNotice() });
                        return;
                    }
                    st.page = Number(pageMatch[2]);
                    renderSelect(interaction, st, d);
                    return;
                }

                // Post-creation pagination buttons.
                const postPageMatch = id.match(new RegExp(`^${NS}:post:page:(\\d+)$`));
                if (postPageMatch) {
                    const st = getState(userId);
                    if (!st || st.step !== "done") {
                        await interaction.editReply({ content: "No post-creation flow is active." });
                        return;
                    }
                    const d = data();
                    if (!d.ok) {
                        clearPending(userId);
                        await interaction.editReply({ content: dataNotice() });
                        return;
                    }
                    st.postPage = Number(postPageMatch[1]);
                    renderPostCreation(interaction, st, d);
                    return;
                }

                // Post-creation skip/save buttons.
                if (id === `${NS}:post:skip` || id === `${NS}:post:save`) {
                    const st = getState(userId);
                    if (!st || st.step !== "done") {
                        await interaction.editReply({ content: "No post-creation flow is active." });
                        return;
                    }
                    const d = data();
                    if (!d.ok) {
                        clearPending(userId);
                        await interaction.editReply({ content: dataNotice() });
                        return;
                    }
                    if (id === `${NS}:post:skip`) {
                        advancePost(interaction, st, d);
                    } else {
                        persistCharacter(interaction, userId, st);
                    }
                    return;
                }

                await interaction.editReply({ content: "Unknown button." });
                return;
            }

            if (interaction.isStringSelectMenu()) {
                await interaction.deferReply({ ephemeral: true });

                const st = getState(userId);
                const d = data();
                if (!d.ok) {
                    clearPending(userId);
                    await interaction.editReply({ content: dataNotice() });
                    return;
                }

                // Post-creation: picking a skill/spell candidate for the current slot.
                if (st && st.step === "done" && id === `${NS}:post:pick`) {
                    const slot = (st.queue || [])[st.queueIndex || 0];
                    if (!slot) {
                        await interaction.editReply({ content: "No pending post-creation slot." });
                        return;
                    }
                    const pickedId = interaction.values && interaction.values[0];
                    if (slot.kind === "skill") {
                        const def = (d.skills || []).find(x => x.id === pickedId);
                        st.customSkills.push({ id: pickedId, rank: slot.rank || 1, emphasis: null });
                        // merge bonus into base skill rank in persistCharacter
                        if (def) {
                            st.customSkills[st.customSkills.length - 1].name = def.name;
                        }
                    } else {
                        const def = (d.spells || []).find(x => x.id === pickedId);
                        st.customSpells.push({
                            spell: (def && def.name) || pickedId,
                            element: (def && def.element) || slot.element || null,
                            rank: 1,
                        });
                    }
                    st.queueIndex = (st.queueIndex || 0) + 1;
                    st.postPage = 1;
                    renderPostCreation(interaction, st, d);
                    return;
                }

                if (!st || (st.step !== "clan" && st.step !== "family" && st.step !== "school")) {
                    await interaction.editReply({
                        content: "No character creation is in progress.\nPress **New Character** on `~character` to start.",
                    });
                    return;
                }

                const value = interaction.values && interaction.values[0];

                if (id === `${NS}:create:clan`) {
                    const clan = d.clans.find(c => c.id === value);
                    if (!clan) {
                        clearPending(userId);
                        await interaction.editReply({ content: "That clan is no longer in the data. Creation cancelled." });
                        return;
                    }
                    st.clanId = clan.id;
                    st.clanName = clan.name;
                    st.page = 1;
                    if (l5r.familiesForClan(d, clan.id).length === 0) {
                        st.familyId = null;
                        st.familyName = null;
                        st.step = "school";
                    } else {
                        st.step = "family";
                    }

                    if (st.step === "school" && l5r.basicSchoolsForClan(d, clan.id).length === 0) {
                        clearPending(userId);
                        await interaction.editReply({
                            content: `The **${clan.name}** clan has no basic schools in the data yet.\nStart over: \`~character\` → **New Character** → pick another clan.`,
                        });
                        return;
                    }
                    renderSelect(interaction, st, d);
                    return;
                }

                if (id === `${NS}:create:family`) {
                    const fam = l5r.familiesForClan(d, st.clanId).find(f => f.id === value);
                    if (!fam) {
                        clearPending(userId);
                        await interaction.editReply({ content: "That family is no longer in the data. Creation cancelled." });
                        return;
                    }
                    st.familyId = fam.id;
                    st.familyName = fam.name;
                    st.step = "school";
                    st.page = 1;
                    if (l5r.basicSchoolsForClan(d, st.clanId).length === 0) {
                        clearPending(userId);
                        await interaction.editReply({
                            content: `No basic schools are listed for the **${st.clanName}** clan.\nStart over: \`~character\` → **New Character** → pick another clan.`,
                        });
                        return;
                    }
                    renderSelect(interaction, st, d);
                    return;
                }

                if (id === `${NS}:create:school`) {
                    const sch = l5r.basicSchoolsForClan(d, st.clanId).find(s => s.id === value);
                    if (!sch) {
                        clearPending(userId);
                        await interaction.editReply({ content: "That school is no longer in the data. Creation cancelled." });
                        return;
                    }
                    st.schoolId = sch.id;
                    st.schoolName = sch.name;
                    // startPostCreationUI owns the single reply for this interaction.
                    startPostCreationUI(interaction, userId, st);
                    return;
                }
            }

            if (interaction.isModalSubmit()) {
                // Free-text custom skill submitted from a post-creation skill slot.
                if (id === `${NS}:post:custom:skill`) {
                    await interaction.deferReply({ ephemeral: true });
                    const st = getState(userId);
                    if (!st || st.step !== "done") {
                        await interaction.editReply({ content: "No post-creation flow is active." });
                        return;
                    }
                    const d = data();
                    if (!d.ok) {
                        clearPending(userId);
                        await interaction.editReply({ content: dataNotice() });
                        return;
                    }
                    const slot = (st.queue || [])[st.queueIndex || 0];
                    if (!slot || slot.kind !== "skill") {
                        await interaction.editReply({ content: "This slot is no longer a skill slot. Skipping it." });
                        advancePost(interaction, st, d);
                        return;
                    }
                    const rawName = interaction.fields.getTextInputValue(`${NS}:post:custom:name`).trim();
                    if (!rawName) {
                        await interaction.editReply({ content: "You must enter a skill name. Try again." });
                        return;
                    }

                    // Resolve to an existing skill by (case-insensitive) name if we can.
                    const lc = rawName.toLowerCase();
                    const def = (d.skills || []).find(s => String(s.name).toLowerCase() === lc);
                    const rank = slot.rank || 1;
                    if (def) {
                        // Enforce category when the slot has specific categories.
                        if (slot.categories.length && !slot.categories.includes("any")
                            && !skillsForCategoriesMatch(d, def, slot.categories)) {
                            await interaction.editReply({
                                content: `❌ \"${def.name}\" is not a ${slot.categories.join("/")} skill. Choose a matching skill or type your own.`,
                            });
                            return;
                        }
                        st.customSkills.push({ id: def.id, rank, emphasis: null, name: def.name });
                    } else {
                        // Free-form skill not present in the data pack.
                        const slug = "custom_" + rawName.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "") || "custom_skill";
                        st.customSkills.push({ id: slug, rank, emphasis: null, name: rawName, custom: true });
                    }

                    advancePost(interaction, st, d);
                    return;
                }

                if (id !== `${NS}:create:name`) return;

                await interaction.deferReply({ ephemeral: true });

                const st = getState(userId);
                if (!st || st.step !== "name") {
                    await interaction.editReply({
                        content: "No character creation is in progress.\nPress **New Character** on `~character` to start.",
                    });
                    return;
                }

                const chk = checkName(userId, interaction.fields.getTextInputValue(`${NS}:name`));
                if (!chk.ok) {
                    clearPending(userId);
                    await interaction.editReply({
                        content: `❌ ${chk.message}\nStart again: \`~character\` → **New Character**.`,
                    });
                    return;
                }

                st.name = chk.name;
                st.step = "clan";
                st.page = 1;

                const d = data();
                if (!d.ok) {
                    clearPending(userId);
                    await interaction.editReply({ content: dataNotice() });
                    return;
                }
                if (d.clans.length === 0) {
                    clearPending(userId);
                    await interaction.editReply({ content: "No clans in the L5R data. Creation cancelled." });
                    return;
                }
                renderSelect(interaction, st, d);
                return;
            }

            // Post-creation (`post:pick`, `post:skip`, `post:save`, `post:page:<n>`)
            // is handled by the button + string-select handlers above.

        } catch (err) {
            console.error("Error in character interaction:", err);
            try {
                await interaction.followUp({ content: "Something went wrong with that character command.", ephemeral: true });
            } catch {}
        }
    });
};
