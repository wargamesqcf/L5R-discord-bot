const fs = require("node:fs");
const path = require("node:path");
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
const {
    CharacterStore,
    MAX_CHARACTERS_PER_USER,
    ATTRIBUTE_KEYS,
    EMPHASIS_XP_COST,
    STARTING_ATTRIBUTE,
    MAX_ATTRIBUTE,
} = require("../characterStore");
const l5r = require("../characterData");
const { skillIdForToken, ATTR_ALIASES } = require("../charRoll");

const NS = "ch";
const ERROR_LOG_FILE = path.resolve(__dirname, "..", "data", "characterErrors.log");

// Error-log kinds. "error" = self-reported (auto-captured by trackError).
// "report" = user-reported (user clicked the Error Details button and described it).
const ERROR_KIND_SELF = "error";
const ERROR_KIND_USER = "report";

function appendErrorLog(kind, entry) {
    if (kind !== ERROR_KIND_SELF && kind !== ERROR_KIND_USER)
        throw new Error(`appendErrorLog: invalid kind "${kind}" (must be "${ERROR_KIND_SELF}" or "${ERROR_KIND_USER}")`);
    try {
        const line = JSON.stringify({ kind, ...entry }) + "\n";
        fs.mkdir(path.dirname(ERROR_LOG_FILE), { recursive: true }, (dirErr) => {
            if (dirErr) {
                console.error("appendErrorLog mkdir failed:", dirErr.message);
                return;
            }
            fs.appendFile(ERROR_LOG_FILE, line, (err) => {
                if (err) console.error("appendErrorLog write failed:", err.message);
            });
        });
    } catch (err) {
        console.error("appendErrorLog failed:", err && err.message);
    }
}

// --- Robust Error Handling System ---

// Safe interaction response helper that handles already-acknowledged interactions.
async function safeRespond(interaction, payload)
{
    try
    {
        // Don't force ephemeral on editReply (not supported after deferUpdate/deferReply)
        const isEphemeral = payload.ephemeral === true;
        const cleanPayload = { ...payload };
        delete cleanPayload.ephemeral;

        if (interaction.replied || interaction.deferred)
        {
            await interaction.editReply(cleanPayload);
        }
        else
        {
            await interaction.reply({ ...cleanPayload, ephemeral: isEphemeral });
        }
    }
    catch (err)
    {
        try
        {
            await interaction.followUp({ ...payload, ephemeral: true });
        }
        catch (followErr)
        {
            console.error("safeRespond failed (all methods):", followErr && followErr.message);
        }
    }
}

// Safe defer helper.
async function safeDefer(interaction, { update = false, ephemeral = false } = {})
{
    try
    {
        if (update)
        {
            await interaction.deferUpdate();
        }
        else
        {
            await interaction.deferReply({ ephemeral });
        }
        return true;
    }
    catch (err)
    {
        console.error("safeDefer failed:", err && err.message);
        return false;
    }
}

// Wrap an interaction handler with robust error handling.
// Ensures pending state is cleared on error and user gets a clear message.
async function withErrorHandling(interaction, userId, handler, context = "")
{
    try
    {
        await handler();
    }
    catch (err)
    {
        console.error(`Error in character interaction${context ? ` (${context})` : ""}:`, err && err.stack || err);
        clearPending(userId);
        await safeRespond(interaction, { content: "Something went wrong with that character command. Please try again." });
    }
}

module.exports = (robot) => {
    const prefix = robot.config.prefix;
    // One shared store for every command module (store.js singleton); tests may
    // inject an isolated one via robot.store.
    const store = robot.store || require("../store");

    const pending = new Map();
    const panelMessages = new Map(); // userId -> { msg, name } the original ~character Message object + owner name
    const userErrors = new Map(); // userId -> { error: string, context: string, screen: string, stack?: string, time: number }
    const userScreens = new Map(); // userId -> last screen name shown to this user

    // Edit (or create) the original ~character panel message for a user.
    async function editPanel(interaction, userId, payload) {
        const entry = panelMessages.get(String(userId));
        const msg = entry && entry.msg;
        // Clear any existing embeds if the new payload doesn't include them,
        // otherwise a previous embed (e.g. the heritage result) stays stuck.
        const next = { ...payload };
        if (!('embeds' in payload)) next.embeds = [];
        if (!('components' in payload)) next.components = [];
        else next.components = [...payload.components];

        // Discord does not allow mixing buttons (type 2) with select menus (type 3+)
        // in the same ActionRow — a select menu fills the entire row width.
        function appendButtonToRows(rows, btn) {
            const lastRow = rows.length > 0 ? rows[rows.length - 1] : null;
            const lastIsButtonRow = Boolean(
                lastRow &&
                Array.isArray(lastRow.components) &&
                lastRow.components.length > 0 &&
                lastRow.components.length < 5 &&
                lastRow.components.every(c => c && c.data && c.data.type === 2)
            );
            if (lastIsButtonRow) {
                lastRow.components.push(btn);
            } else if (rows.length < 5) {
                rows.push(new ActionRowBuilder().addComponents(btn));
            } else if (lastRow && lastRow.components && lastRow.components.length > 0) {
                // Only replace inside a button row; never overwrite a select menu.
                if (lastRow.components.every(c => c && c.data && c.data.type === 2)) {
                    lastRow.components[lastRow.components.length - 1] = btn;
                }
            }
        }

        // Ensure every panel message has a single combined Cancel / Close button so users can always exit.
        const closeId = `${NS}:close`;
        let hasClose = false;
        for (const row of (next.components || [])) {
            for (const comp of row.components || []) {
                if (comp.data && comp.data.custom_id === closeId) { hasClose = true; break; }
            }
            if (hasClose) break;
        }
        if (!hasClose) {
            const closeBtn = new ButtonBuilder().setCustomId(closeId).setLabel("Cancel / Close").setStyle(ButtonStyle.Secondary);
            appendButtonToRows(next.components, closeBtn);
        }

        // Always add an Error Details button so users can report errors with context.
        const errId = `${NS}:error:details`;
        let hasErrBtn = false;
        for (const row of (next.components || [])) {
            for (const comp of row.components || []) {
                if (comp.data && comp.data.custom_id === errId) { hasErrBtn = true; break; }
            }
            if (hasErrBtn) break;
        }
        if (!hasErrBtn) {
            const errBtn = new ButtonBuilder()
                .setCustomId(errId)
                .setLabel("⚠️ Error Details")
                .setStyle(ButtonStyle.Danger);
            appendButtonToRows(next.components, errBtn);
        }

        // Add error context line to content if a tracked error exists.
        const trackedErr = userErrors.get(String(userId));
        if (trackedErr && typeof next.content === "string") {
            const where = trackedErr.screen && trackedErr.screen !== "unknown" ? ` on screen \`${trackedErr.screen}\`` : "";
            const prefixLine = `⚠️ **An error occurred${where}:** ${trackedErr.error}\n${trackedErr.context ? `*Context: ${trackedErr.context}*\n` : ""}`;
            next.content = (prefixLine + next.content).slice(0, 2000);
        }

        try {
            if (msg) {
                await msg.edit(next);
            } else if (!interaction.replied && !interaction.deferred && typeof interaction.reply === "function") {
                // The tracked panel message is gone (e.g. the bot restarted and
                // the in-memory map was cleared). Re-render ephemerally instead of
                // posting a public duplicate next to the user's stale panel.
                const sent = await interaction.reply({ ...next, ephemeral: true });
                panelMessages.set(String(userId), { msg: sent, name: (entry && entry.name) || String(userId) });
            } else if (interaction.channel && interaction.channel.send) {
                const m = await interaction.channel.send({ ...next, flags: undefined });
                panelMessages.set(String(userId), { msg: m, name: (entry && entry.name) || String(userId) });
            } else {
                await interaction.editReply(next);
            }
        } catch (err) {
            console.error("editPanel failed:", err && err.message);
            trackError(userId, err, "editPanel", "panel");
            // Try multiple fallback methods to notify the user
            try {
                if (interaction.replied || interaction.deferred) {
                    await interaction.editReply({ content: `❌ Panel update failed: ${err.message}`, ephemeral: false });
                } else {
                    await interaction.reply({ content: `❌ Panel update failed: ${err.message}`, ephemeral: true });
                }
            } catch (replyErr) {
                try { await interaction.followUp({ content: `❌ Panel update failed: ${err.message}`, ephemeral: true }); } catch {}
            }
        }
    }
    function panelOwnerName(userId) {
        const entry = panelMessages.get(String(userId));
        return (entry && entry.name) || String(userId);
    }
    let cachedData = null;

    function data() {
        if (!cachedData || !cachedData.ok) cachedData = l5r.loadL5RData();
        if (cachedData && cachedData.ok) CharacterStore.setInsightBonusResolver(insightBonusFromMastery);
        return cachedData;
    }

    // Extra Insight granted by Skill Mastery abilities (L5R 4e). Courtier and
    // Etiquette are covered by the store's built-in table; this resolver adds
    // mastery Insight for any other skill whose mastery text grants it
    // (e.g. from a future data pack).
    const BUILTIN_INSIGHT_IDS = new Set(["courtier", "etiquette"]);
    function insightBonusFromMastery(char) {
        const d = cachedData && cachedData.ok ? cachedData : { skills: [] };
        let total = 0;
        for (const [sid, spec] of Object.entries((char && char.skills) || {})) {
            if (BUILTIN_INSIGHT_IDS.has(String(sid).toLowerCase())) continue;
            const def = (d.skills || []).find(x => x.id === sid);
            const rank = (spec && spec.rank) || 0;
            if (!def || !rank) continue;
            for (const [, text] of masteryFor(def, rank)) {
                if (!/insight/i.test(String(text || ""))) continue;
                // "+3 extra Insight", "another +7 extra Insight", "+N Insight"
                const m = String(text).match(/\+\s*(\d+)\s*(?:extra\s+)?insight/i);
                if (m) total += Number(m[1]) || 0;
            }
        }
        return total;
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

    // --- Screen & error tracking system ---
    function setScreen(userId, screen) {
        if (userId != null && screen) userScreens.set(String(userId), String(screen));
    }

    function getScreen(userId) {
        return userScreens.get(String(userId)) || null;
    }

    function inferScreen(userId, interaction = null) {
        const st = pending.get(String(userId));
        if (st && st.step) {
            if (st.step === "done") {
                const slot = (st.queue || [])[st.queueIndex || 0];
                if (slot) return `post:${slot.kind}`;
                return st.xpPrompted ? "save" : "xp_prompt";
            }
            return st.step;
        }
        const tracked = getScreen(userId);
        if (tracked) return tracked;
        const cid = interaction && interaction.customId;
        if (typeof cid === "string" && cid.startsWith(`${NS}:`)) {
            const parts = cid.split(":");
            if (parts[1] === "create" && parts[2]) return parts[2];
            if (parts[1] === "post" && parts[2]) return `post:${parts[2]}`;
            if (parts[1]) return parts[1];
        }
        return "unknown";
    }

    function trackError(userId, error, context = "", screen = "", interaction = null) {
        const resolvedScreen = screen || inferScreen(userId, interaction);
        const entry = {
            userId: String(userId),
            error: error && error.message ? error.message : String(error),
            context,
            screen: resolvedScreen,
            stack: error && error.stack ? error.stack : undefined,
            time: Date.now(),
            timestamp: new Date().toISOString(),
        };
        userErrors.set(String(userId), entry);
        setScreen(userId, resolvedScreen);
        console.error(`[CHARACTER ERROR] user=${userId} screen="${entry.screen}" context="${context}"`, error && error.stack || error);
        appendErrorLog("error", entry);
    }

    function clearError(userId) {
        userErrors.delete(String(userId));
    }

    function getError(userId) {
        return userErrors.get(String(userId)) || null;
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
        return new ButtonBuilder().setCustomId(`${NS}:close`).setLabel("Cancel / Close").setStyle(ButtonStyle.Secondary);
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

    // After heritage (roll or skip), advance to family/school selection.
    function continueAfterHeritage(interaction, userId, st, d) {
        if (l5r.familiesForClan(d, st.clanId).length === 0) {
            st.familyId = null;
            st.familyName = null;
            st.step = "school";
        } else {
            st.step = "family";
        }
        st.page = 1;
        if (st.step === "school" && l5r.basicSchoolsForClan(d, st.clanId).length === 0) {
            clearPending(interaction.user.id);
            editPanel(interaction, userId, { content: `No basic schools are listed for **${st.clanName}**. Start over: \`~character\` → **New Character**.` });
            return;
        }
        renderSelect(interaction, userId, st, d);
    }

    function renderSelect(interaction, userId, st, d) {
        const step = selectStepFor(st);
        if (!step || step.items.length === 0) {
            clearPending(interaction.user.id);
            editPanel(interaction, userId, { content: "No options are available for that selection, so creation was cancelled." });
            return;
        }

        const view = l5r.pageOf(step.items, st.page || 1);
        st.page = view.page;
        setScreen(userId, step.ctx);

        let rows = [];
        let context = step.title;

        if (step.ctx === "clan") {
            // Group clans by category, one select per group (each visible at once).
            const great = ["crab", "crane", "dragon", "lion", "mantis", "phoenix", "scorpion", "unicorn"];
            const minor = ["badger", "bat", "boar", "dragonfly", "falcon", "fox", "hare", "monkey", "oriole", "ox", "snake", "sparrow", "tiger", "tortoise"];
            const imperial = ["imperial"];
            const ronin = ["ronin"];
            const groups = [
                { key: "great", label: "Great Clans", ids: great },
                { key: "minor", label: "Minor Clans", ids: minor },
                { key: "imperial", label: "Imperial & Ronin", ids: [...imperial, ...ronin] },
                { key: "other", label: "Other", ids: step.items.map(c => c.id).filter(x => !great.includes(x) && !minor.includes(x) && !imperial.includes(x) && !ronin.includes(x)) },
            ];
            rows = [];
            for (const g of groups) {
                const items = g.ids
                    .map(id => step.items.find(c => c.id === id))
                    .filter(Boolean);
                if (!items.length) continue;
                const menu = new StringSelectMenuBuilder()
                    .setCustomId(`${NS}:create:clan:${g.key}`)
                    .setPlaceholder(`${g.label}…`)
                    .addOptions(items.map(c => ({ value: String(c.id), label: String(c.name).slice(0, 100), description: c.description ? String(c.description).slice(0, 100) : undefined })));
                rows.push(new ActionRowBuilder().addComponents(menu));
            }
            rows.push(new ActionRowBuilder().addComponents(cancelButton()));
            context = "**Choose a Clan** — pick from the group below. Each group lists its clans.";
        } else {
            const menu = new StringSelectMenuBuilder()
                .setCustomId(`${NS}:create:${step.ctx}`)
                .setPlaceholder(view.count > 1 ? `Page ${view.page}/${view.count} - pick one…` : "Pick one…")
                .addOptions(step.ctx === "family"
                    ? l5r.familySelectOptions(view.options)
                    : l5r.selectOptions(view.options));

            // A select menu must live in its own ActionRow; buttons go in a second
            // row (Discord allows only one component type per row).
            rows = [new ActionRowBuilder().addComponents(menu)];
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
            if (st.clanId && st.clanName) {
                const clan = l5r.clanFor(d, st.clanId);
                if (clan && clan.description) context += `\n\n_${clan.description}_`;
            }
        }

        editPanel(interaction, userId, {
            content: `${context}\n${progressLine(st)}\n_Pick one, or **Cancel / Close** to start over._`,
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

    async function startPostCreationUI(interaction, userId, st) {
        try {
            const d = data();
            if (!d.ok) {
                clearPending(userId);
                clearError(userId);
                await editPanel(interaction, userId, { content: dataNotice() });
                return;
            }
            st.step = "done";
            st.schoolData = schoolOf(d, st);
            st.customSkills = [];
            st.customSpells = [];
            st.queue = buildPostQueue(st, d);
            st.queueIndex = 0;
            st.postPage = 1;
            clearError(userId);
            await renderPostCreation(interaction, userId, st, d);
        } catch (err) {
            trackError(userId, err, "startPostCreationUI");
            clearPending(userId);
            await safeRespond(interaction, { content: `❌ Error starting post-creation: ${err.message}`, ephemeral: true });
        }
    }

    // Render ONE post-creation slot (skill or spell), or the save screen at the end.
    async function renderPostCreation(interaction, userId, st, d) {
        try {
            const queue = st.queue || [];
            const idx = st.queueIndex || 0;

            if (idx >= queue.length) {
                if (st.xpPrompted) {
                    await renderSaveScreen(interaction, userId, st);
                } else {
                    await renderXpPrompt(interaction, userId, st);
                }
                return;
            }

            const slot = queue[idx];
            setScreen(userId, `post:${slot.kind}`);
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
                rows.push(new ActionRowBuilder().addComponents(menu));
                if (view.count > 1) {
                    rows.push(new ActionRowBuilder().addComponents(
                        new ButtonBuilder().setCustomId(`${NS}:post:page:${view.page - 1}`).setLabel("‹ Prev").setStyle(ButtonStyle.Secondary).setDisabled(!view.hasPrev),
                        new ButtonBuilder().setCustomId(`${NS}:post:page:${view.page + 1}`).setLabel("Next ›").setStyle(ButtonStyle.Secondary).setDisabled(!view.hasNext),
                    ));
                }
            }

            const btnRow = new ActionRowBuilder();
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

            await editPanel(interaction, userId, { content, components: rows });
        } catch (err) {
            trackError(userId, err, "renderPostCreation");
            clearPending(userId);
            await safeRespond(interaction, { content: `❌ Error in post-creation flow: ${err.message}`, ephemeral: true });
        }
    }

    // Advance past the current slot without choosing anything.
    async function advancePost(interaction, userId, st, d) {
        try {
            st.queueIndex = (st.queueIndex || 0) + 1;
            st.postPage = 1;
            await renderPostCreation(interaction, userId, st, d);
        } catch (err) {
            trackError(userId, err, "advancePost");
            clearPending(userId);
            await safeRespond(interaction, { content: `❌ Error advancing post-creation: ${err.message}`, ephemeral: true });
        }
    }

    // The final confirmation screen before writing the character to disk.
    async function renderSaveScreen(interaction, userId, st) {
        try {
            const skillNames = (st.customSkills || []).map(s => {
                if (s && s.name) return s.name;
                const def = (data().skills || []).find(x => x.id === s.id);
                return def ? def.name : s.id;
            });
            const spellNames = (st.customSpells || []).map(s => s.spell);
            const lines = [];
            lines.push(`**Name:** ${st.name}`);
            lines.push(`**Clan:** ${st.clanName || "—"} · **Family:** ${st.familyName || "—"} · **School:** ${st.schoolName || "—"}`);
            if (st.heritage && st.heritage.subtable)
                lines.push(`**Heritage (${st.heritage.subtable}):** ${st.heritage.text}`);
            if (skillNames.length) lines.push(`**Bonus skills:** ${skillNames.join(", ")}`);
            if (spellNames.length) lines.push(`**Bonus spells:** ${spellNames.join(", ")}`);
            if (st.xpSpendResult) lines.push(`\n${st.xpSpendResult}`);
            if (!skillNames.length && !spellNames.length && !st.heritage && !st.xpSpendResult) lines.push("_(no bonus selections)_");

            setScreen(userId, "save");
            const row = new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId(`${NS}:post:save`).setLabel("Save Character").setStyle(ButtonStyle.Success),
                cancelButton()
            );
            await editPanel(interaction, userId, { content: `**Ready to save ${st.name}?**\n${lines.join("\n")}`, components: [row] });
        } catch (err) {
            trackError(userId, err, "renderSaveScreen");
            clearPending(userId);
            await safeRespond(interaction, { content: `❌ Error rendering save screen: ${err.message}`, ephemeral: true });
        }
    }

    // Ask whether the player wants to spend their XP before finalizing the character.
    async function renderXpPrompt(interaction, userId, st) {
        try {
            setScreen(userId, "xp_prompt");
            const row = new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId(`${NS}:post:xp:yes`).setLabel("Yes, spend XP").setStyle(ButtonStyle.Primary),
                new ButtonBuilder().setCustomId(`${NS}:post:xp:no`).setLabel("No, save").setStyle(ButtonStyle.Success),
                cancelButton()
            );
            await editPanel(interaction, userId, {
                content: `**${st.name}** is ready to be created.\nYou have **40 XP** to spend on traits, skills, or other advancements.\nWould you like to spend XP before saving?`,
                components: [row],
            });
        } catch (err) {
            trackError(userId, err, "renderXpPrompt");
            clearPending(userId);
            await safeRespond(interaction, { content: `❌ Error rendering XP prompt: ${err.message}`, ephemeral: true });
        }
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
    async function persistCharacter(interaction, userId, st) {
        try {
            const d = data();
            const school = schoolOf(d, st);
            const spec = {
                name: st.name,
                clan: st.clanName || null,
                family: st.familyName || null,
                school: st.schoolName || null,
                skills: {},
                attributes: {},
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
            // Skills purchased during the creation XP step override the base rank.
            for (const [sid, sspec] of Object.entries(st.skills || {})) {
                spec.skills[sid] = { rank: Number(sspec.rank) || 1, emphasis: sspec.emphasis || (spec.skills[sid] && spec.skills[sid].emphasis) || null };
            }
            // Attributes / void purchased during the creation XP step.
            for (const [k, v] of Object.entries(st.attributes || {})) {
                if (v != null && ATTRIBUTE_KEYS.includes(k)) spec.attributes[k] = v;
            }
            if (st.void != null) spec.void = st.void;
            if (st.xp != null) spec.xp = Math.max(0, Number(st.xp) || 0);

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
                const techName = t.name || t.id || `Unknown Technique`;
                spec.techs.push({ rank: Number(t.rank) || 1, tech: String(techName) });
            }

            // Starting purse from the school's outfit.
            const o = (school && school.outfit) || {};
            spec.money = { koku: Number(o.koku) || 0, bu: Number(o.bu) || 0, zeni: Number(o.zeni) || 0, fu: 0 };

            // Apply heritage roll effects (honor/glory/infamy/status/taint/money/skills/merits/flaws).
            const eff = (st.heritage && st.heritage.effects) || {};
            if (Object.keys(eff).length) {
                const adj = (key, delta) => {
                    if (delta === undefined || delta === null) return;
                    spec[key] = Math.max(0, (Number(spec[key]) || 0) + Number(delta));
                };
                for (const key of ["honor", "glory", "infamy", "status", "taint"])
                    adj(key, eff[key]);
                if (typeof eff.money === "number") {
                    spec.money.koku = Math.max(0, spec.money.koku + eff.money);
                } else if (eff.money) {
                    spec.money.koku = Math.max(0, spec.money.koku + (Number(eff.money.koku) || 0));
                    spec.money.bu = Math.max(0, spec.money.bu + (Number(eff.money.bu) || 0));
                    spec.money.zeni = Math.max(0, spec.money.zeni + (Number(eff.money.zeni) || 0));
                }
                for (const [sid, sspec] of Object.entries(eff.skills || {})) {
                    const base = spec.skills[sid];
                    spec.skills[sid] = {
                        rank: (base ? base.rank : 0) + (Number((sspec && sspec.rank) || 1) || 0),
                        emphasis: base ? base.emphasis : (sspec && sspec.emphasis) || null,
                    };
                }
                spec.merits = [].concat(spec.merits || [], eff.merits || []);
                spec.flaws = [].concat(spec.flaws || [], eff.flaws || []);
                if (eff.discounts) spec.xpDiscounts = { ...(spec.xpDiscounts || {}), ...eff.discounts };
                if (eff.notes) spec.notes = String(spec.notes || "") + (spec.notes ? "\n" : "") + eff.notes;
            }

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
                clearError(userId);
                await editPanel(interaction, userId, { content: `❌ ${msg}` });
                return;
            }
            clearPending(userId);
            clearError(userId);
            await editPanel(interaction, userId, { content: `✅ **${char.name}** saved!` });
            // Close the panel shortly after saving.
            const pmsg = panelMessages.get(String(userId));
            if (pmsg && pmsg.msg) setTimeout(() => { try { pmsg.msg.delete().catch(() => {}); } catch {} }, 2500);
        } catch (err) {
            trackError(userId, err, "persistCharacter");
            clearPending(userId);
            await safeRespond(interaction, { content: `❌ Error saving character: ${err.message}`, ephemeral: true });
        }
    }

    // --- Step 4: Editing & Deletion -------------------------------------------

    function bossIds() {
        return robot.config ? robot.config.boss : undefined;
    }

    // Resolve who may act on a character id.
    function resolveChar(userId, charId) {
        const hit = store.locate(charId);
        if (!hit)
            return { ok: false, reason: "Character not found. It may have been deleted." };
        const target = store.manageAs(hit.character, String(userId), bossIds());
        if (target === null)
            return { ok: false, reason: "Character belongs to someone else. Only its owner or an admin can manage it." };
        return { ok: true, userId: target, character: hit.character, asBoss: target !== String(userId) };
    }

    // Compact one-line-per-skill summary for the sheet: "Kenjutsu 3 (agility)".
    function skillsSummary(char, d) {
        const entries = Object.entries(char.skills || {})
            .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
        if (!entries.length) return "_(no skills)_";
        return entries.map(([sid, spec]) => {
            const def = (d.skills || []).find(x => x.id === sid);
            const name = def ? def.name : l5r.humanizeId(sid);
            const rank = (spec && spec.rank) || 0;
            const emph = spec && spec.emphasis;
            const trait = def ? ` (${def.trait})` : "";
            return `**${name}${emph ? ` (${emph})` : ""}** ${rank}${trait}`;
        }).join("\n");
    }

    // Fit a multi-line block into Discord's 1024-char field limit on line
    // boundaries and tell the reader how many lines were dropped — instead of
    // slicing mid-word (Skills used to) or letting the whole embed get
    // rejected for an over-long field (Mastery/Paths used to).
    function fitField(text, limit = 1024) {
        if (typeof text !== "string" || text.length <= limit) return text;
        const lines = text.split("\n");
        const kept = [];
        let len = 0;
        for (const line of lines) {
            if (len + line.length + 1 > limit - 24) break; // reserve room for the suffix
            kept.push(line);
            len += line.length + 1;
        }
        if (!kept.length) return `${text.slice(0, limit - 1)}…`;
        return `${kept.join("\n")}\n… (+${lines.length - kept.length} more)`;
    }

    function charSheet(char) {
        const a = char.attributes || {};
        const rings = store.ringsOf(char);
        const m = char.money || {};
        const insight = store.insightOf(char);
        const iRank = CharacterStore.insightRank(insight);
        return new EmbedBuilder()
            .setColor(0x7a1f1f)
            .setTitle(char.name)
            .setDescription(`**Clan** ${char.clan || "—"} · **Family** ${char.family || "—"} · **School** ${char.school || "—"}`)
            .addFields(
                { name: "Attributes", value: `Sta ${a.stamina ?? 0} · Will ${a.willpower ?? 0} · Ref ${a.reflexes ?? 0} · Awa ${a.awareness ?? 0}\nStr ${a.strength ?? 0} · Per ${a.perception ?? 0} · Agi ${a.agility ?? 0} · Int ${a.intelligence ?? 0}`, inline: true },
                { name: "Rings", value: `Earth ${rings.earth} · Air ${rings.air} · Water ${rings.water} · Fire ${rings.fire} · Void ${rings.void}`, inline: true },
                { name: "Insight", value: `Insight ${insight} (Rank ${iRank}) · **XP ${store.xpOf(char)}**`, inline: true },
                { name: "Stats", value: `Honor ${char.honor ?? 0} · Glory ${char.glory ?? 0} · Infamy ${char.infamy ?? 0}\nStatus ${char.status ?? 0} · Taint ${char.taint ?? 0}\nWounds: ${store.netWounds(char)} (rank: ${store.woundRanks(char).current.name}, TN penalty: +${store.woundRanks(char).current.tnPenalty})`, inline: true },
                { name: "Money", value: `${m.koku ?? 0} koku · ${m.bu ?? 0} bu · ${m.zeni ?? 0} zeni · ${m.fu ?? 0} fu`, inline: true },
                { name: "Skills", value: fitField(skillsSummary(char, data())), inline: false },
                ...(() => {
                    const mi = magicInfo(char, data());
                    return mi ? [{ name: "Magic", value: fitField(mi), inline: false }] : [];
                })(),
                ...(() => {
                    const mast = masterySummary(char, data());
                    return mast.length
                        ? [{ name: "Mastery Abilities", value: fitField(mast.join("\n")), inline: false }]
                        : [];
                })(),
                ...(() => {
                    const ps = pathsSummary(char, data());
                    return ps ? [{ name: "Paths", value: fitField(ps), inline: false }] : [];
                })(),
                ...(Object.keys(char.xpDiscounts || {}).length
                    ? [{ name: "XP Discounts", value: fitField(Object.entries(char.xpDiscounts).map(([a, p]) => `${a} (−${p} XP)`).join("\n")), inline: false }]
                    : [])
            );
    }

    // Compact mastery-ability summary for the sheet (all qualifying abilities).
    function masterySummary(char, d) {
        const out = [];
        for (const [sid, spec] of Object.entries(char.skills || {})) {
            const def = (d.skills || []).find(x => x.id === sid);
            const mast = masteryFor(def, (spec && spec.rank) || 0);
            for (const [mr, mtxt] of mast)
                out.push(`${def ? def.name : l5r.humanizeId(sid)} R${mr}: ${mtxt}`);
        }
        return out;
    }

    // A character's Ring value by ring name.
    function ringValue(char, ring) {
        return store.ringsOf(char)[ring] || 0;
    }

    // Whether a character is eligible for a given kata (school + ring requirement).
    function kataEligible(char, kata, d) {
        if (!kata) return { ok: false, reason: "Kata not found." };
        const ring = String(kata.ring || "").toLowerCase();
        let req = Number(kata.mastery) || 0;
        // Mirumoto and Kakita bushi reduce the Ring requirement by 1 for the special katas.
        const school = String(char.school || "").toLowerCase();
        if (kata.special && (/mirumoto/i.test(school) || /kakita/i.test(school)))
            req = Math.max(1, req - 1);
        const rv = ringValue(char, ring);
        if (rv < req)
            return { ok: false, reason: `Requires ${ring.charAt(0).toUpperCase() + ring.slice(1)} ${req}; you have ${rv}.` };

        const schools = (kata.schools || []).map(s => String(s).toLowerCase());
        if (schools.includes("any")) return { ok: true, reason: "" };
        // clan-generic eligibility ("Any Crab Bushi", "Any bushi School", etc.)
        if (schools.some(s => /any crab/i.test(s) && /crab/i.test(school)))
            return { ok: true, reason: "" };
        if (schools.some(s => /any crane/i.test(s) && /crane/i.test(school)))
            return { ok: true, reason: "" };
        if (schools.some(s => /any dragon/i.test(s) && /dragon/i.test(school)))
            return { ok: true, reason: "" };
        if (schools.some(s => /any lion/i.test(s) && /lion/i.test(school)))
            return { ok: true, reason: "" };
        if (schools.some(s => /any mantis/i.test(s) && /mantis/i.test(school)))
            return { ok: true, reason: "" };
        if (schools.some(s => /any phoenix/i.test(s) && /phoenix/i.test(school)))
            return { ok: true, reason: "" };
        if (schools.some(s => /any scorpion/i.test(s) && /scorpion/i.test(school)))
            return { ok: true, reason: "" };
        if (schools.some(s => /any unicorn/i.test(s) && /unicorn/i.test(school)))
            return { ok: true, reason: "" };
        if (schools.some(s => /any spider/i.test(s) && /spider/i.test(school)))
            return { ok: true, reason: "" };
        // explicit school name match
        if (schools.some(s => school.includes(s) || s.includes(school)))
            return { ok: true, reason: "" };
        return { ok: false, reason: `Not eligible for this kata (school must be one of: ${(kata.schools || []).join(", ")}).` };
    }

    // Render a character's kata list.
    function kataSheet(char, d) {
        const owned = char.katas || [];
        if (!owned.length) return "_(no kata learned)_";
        const lines = [];
        for (const kid of owned) {
            const k = (d.katas || []).find(x => x.id === kid);
            const name = k ? k.name : l5r.humanizeId(kid);
            const req = k ? `${k.ring} ${k.mastery}` : "";
            lines.push(`**${name}** (${req})${k && k.special ? ` · ${k.special}` : ""}\n\u2003${k ? k.effect : ""}`);
        }
        return lines.join("\n");
    }

    // Kiho cost multiplier by character type (Brotherhood monk 1x, tattoo monk 1.5x, shugenja 2x).
    function kihoCostMultiplier(char) {
        const school = String(char.school || "").toLowerCase();
        const isBrotherhood = /monk/i.test(school) || /brotherhood/i.test(school);
        if (/shugenja/i.test(school) && !isBrotherhood) return 2;
        if (/monk/i.test(school)) return 1;
        return 1; // default
    }

    // Whether a character is eligible to learn a kiho (School Rank + Ring vs Mastery, or Ring only for non-monks).
    function kihoEligible(char, kiho, d) {
        if (!kiho) return { ok: false, reason: "Kiho not found." };
        const ring = String(kiho.ring || "").toLowerCase();
        const req = Number(kiho.mastery) || 0;
        const school = String(char.school || "").toLowerCase();
        const isBrotherhood = /brotherhood|monk/i.test(school);
        const rv = ringValue(char, ring);
        let total;
        if (isBrotherhood) {
            const schoolRank = CharacterStore.insightRank(store.insightOf(char));
            total = schoolRank + rv;
        } else {
            total = rv; // shugenja/non-monks use only their Ring
        }
        if (total < req)
            return { ok: false, reason: `Requires ${ring.charAt(0).toUpperCase() + ring.slice(1)} ${req}${isBrotherhood ? " (School Rank + Ring)" : ""}; you have ${total}.` };
        return { ok: true, reason: "" };
    }

    // Actual XP cost to learn a kiho (Mastery x multiplier).
    function kihoCost(char, kiho) {
        const mult = kihoCostMultiplier(char);
        return Math.round((Number(kiho && kiho.mastery) || 0) * mult);
    }

    // Render a character's kiho list.
    function kihoSheet(char, d) {
        const owned = char.kiho || [];
        if (!owned.length) return "_(no kiho learned)_";
        const lines = [];
        for (const kid of owned) {
            const k = (d.kiho || []).find(x => x.id === kid);
            const name = k ? k.name : l5r.humanizeId(kid);
            const req = k ? `${k.ring} ${k.mastery}` : "";
            lines.push(`**${name}** (${req}, ${k ? k.type : ""})${k && k.atemi ? " · atemi" : ""}\n\u2003${k ? k.effect : ""}`);
        }
        return lines.join("\n");
    }

    // Available spells for a character, filtered by their school's element allowance
    // (affinity/deficiency). If the school has no spell data, return all non-maho spells.
    function spellsForSchool(char, d) {
        const schoolId = (d.schools || []).find(s => s.id === char.schoolId || s.name === char.school) || null;
        const allowed = new Set();
        const specialTags = new Set();
        if (schoolId) {
            for (const sp of (schoolId.spells || [])) allowed.add(sp.element || "any");
            for (const pc of (schoolId.spellsPC || [])) allowed.add(pc.element || "any");
            for (const t of (schoolId.spellTags || [])) specialTags.add(t);
        }
        let all = (d.spells || []).filter(s => !/^\[MAHO\]/i.test(s.name || ""));
        // Maho is available to everyone except Naga and Nezumi (they are immune to
        // the Taint and cannot cast maho).
        const race = String(char.clan || "").toLowerCase();
        if (race === "naga" || race === "nezumi") {
            all = all.filter(s => !/^\[MAHO\]/i.test(s.name || ""));
        }
        // If the school specifies special tags (e.g. dragon), restrict to those categories.
        if (specialTags.size) {
            all = all.filter(s => (s.tags || []).some(t => specialTags.has(t)));
        }
        if (!allowed.size && !specialTags.size) return all;
        if (allowed.has("any")) return all;
        return all.filter(s => allowed.has(String(s.element).toLowerCase()));
    }

    // XP cost to memorize a spell (Mastery Level).
    function spellCost(spell) {
        return Math.max(1, Number(spell && spell.mastery) || 1);
    }

    // Render a character's spell list.
    function spellSheet(char, d) {
        const owned = char.spells || [];
        if (!owned.length) return "_(no spells known)_";
        const lines = [];
        for (const sp of owned) {
            const name = (sp && sp.spell) || "";
            const def = (d.spells || []).find(x => x.name === name || x.id === (sp && sp.id));
            const element = def ? def.element : (sp && sp.element);
            const mastery = def ? def.mastery : (sp && sp.rank);
            lines.push(`**${name}**${element ? ` (${element}, Mastery ${mastery || "?"})` : ""}`);
        }
        return lines.join("\n");
    }

    // A character's Affinity/Deficiency (from their shugenja school).
    function affinityDeficiencyFor(char, d) {
        const magic = l5r.schoolMagic(d, char.schoolId, char.school);
        return magic || null;
    }

    // Extract the character id from a namespaced custom id like "ch:edit:<charId>" (index 2).
    function charIdOf(id) {
        const parts = String(id || "").split(":");
        return parts[parts.length - 1];
    }

    // Resolve ownership for a charId; on failure edits the reply and returns null.
    async function resolveFor(interaction, userId, id) {
        const charId = typeof id === "object" ? (id.charId || "") : charIdOf(id);
        const r = resolveChar(userId, charId);
        if (!r.ok) {
            try { await interaction.editReply({ content: r.reason }); } catch {}
            return null;
        }
        return { ...r, charId };
    }

    // --- Generic list-picker helpers (skills/merits/kata/kiho/spells/namemagic/sticks) ---

    // Render a select menu of available items not yet owned.
    function availableMenu(avail, pickId, placeholder, labelFor) {
        const menu = new StringSelectMenuBuilder()
            .setCustomId(pickId)
            .setPlaceholder(placeholder)
            .addOptions(avail.map(x => ({ value: String(x.id), label: labelFor(x).slice(0, 100) })));
        return new ActionRowBuilder().addComponents(menu);
    }

    // Render the "add" picker for an asset manager (list not yet owned) with pagination and reply.
    async function renderAddMenu(interaction, r, d, cfg, pickId, placeholder, labelFor, page = 1, pagePrefix = null) {
        if (!r) return false;
        const userId = interaction.user && interaction.user.id;
        setScreen(userId, `assets:${cfg.ownedField}`);
        const owned = new Set((r.character[cfg.ownedField] || []));
        const allAvail = (d[cfg.listField] || []).filter(x => !owned.has(x.id));
        if (!allAvail.length) {
            await editPanel(interaction, userId, { content: `No ${cfg.label.toLowerCase()}s available to add (you may have them all).` });
            return false;
        }
        const view = l5r.pageOf(allAvail, page);
        const menuPlaceholder = view.count > 1
            ? `Page ${view.page}/${view.count} - pick one…`
            : placeholder;
        const rows = [availableMenu(view.options, pickId, menuPlaceholder, labelFor)];
        if (pagePrefix && view.count > 1) {
            rows.push(new ActionRowBuilder().addComponents(
                new ButtonBuilder()
                    .setCustomId(`${pagePrefix}:${view.page - 1}`)
                    .setLabel("‹ Prev")
                    .setStyle(ButtonStyle.Secondary)
                    .setDisabled(!view.hasPrev),
                new ButtonBuilder()
                    .setCustomId(`${pagePrefix}:${view.page + 1}`)
                    .setLabel("Next ›")
                    .setStyle(ButtonStyle.Secondary)
                    .setDisabled(!view.hasNext),
            ));
        }
        const content = view.count > 1
            ? `${placeholder} _(Page ${view.page}/${view.count} — ${allAvail.length} available)_`
            : placeholder;
        await editPanel(interaction, userId, { content, components: rows });
        return true;
    }

    // Apply an add: push the picked id into the owned field, optionally spend XP, re-render.
    // costOverride lets variable-cost assets (Gentry, Servant types, etc.)
    // charge exactly the cost they displayed.
    async function applyAddItem(interaction, userId, r, charId, d, cfg, costOverride = null, itemIdOverride = null) {
        const owned = r.character[cfg.ownedField] || (cfg.ownedIsMap ? {} : []);
        const idv = itemIdOverride || (interaction.values && interaction.values[0]);
        const item = (d[cfg.listField] || []).find(x => x.id === idv);
        if (!item && !cfg.allowUnknown) {
            await editPanel(interaction, userId, { content: `${cfg.label} not found.` });
            return null;
        }
        const cost = costOverride !== null ? costOverride : (cfg.costFn ? cfg.costFn(r.character, item, d) : 0);
        if (cost > store.xpOf(r.character)) {
            await editPanel(interaction, userId, { content: `Not enough XP to learn this ${cfg.label.toLowerCase()} (${cost} XP needed).` });
            return null;
        }
        let next;
        if (cfg.ownedIsMap) {
            next = { ...owned, [idv]: cfg.makeEntry ? cfg.makeEntry(idv, item) : { rank: 1, emphasis: null } };
        } else if (cfg.addEntry) {
            next = owned.slice();
            if (!next.some((x) => cfg.entryKey(x) === (cfg.entryId ? cfg.entryId(idv, item) : idv))) next.push(cfg.addEntry(idv, item));
        } else {
            next = owned.slice();
            if (!next.includes(idv)) next.push(idv);
        }
        try {
            let updated = store.update(r.userId, charId, { [cfg.ownedField]: next });
            if (cost > 0) updated = store.spendXp(r.userId, charId, cost);
            else if (cost < 0) updated = store.earnXp(r.userId, charId, -cost);
            await editPanel(interaction, userId, {
                embeds: [new EmbedBuilder()
                    .setColor(0x7a1f1f)
                    .setTitle(`${updated.name} — ${cfg.title}`)
                    .setDescription(`✅ Gained **${item ? item.name : idv}**${cost > 0 ? ` for ${cost} XP` : cost < 0 ? ` (+${-cost} XP)` : ""}.\n\n${cfg.sheet(updated, d)}`)],
                components: rowAfterEdit(charId, updated),
            });
            return updated;
        } catch (err) {
            await editPanel(interaction, userId, { content: `❌ ${(err && err.message) || err}` });
            return null;
        }
    }

    // Apply a remove: filter out the picked id from the owned field, re-render.
    async function applyRemoveItem(interaction, userId, r, charId, d, cfg) {
        const idv = interaction.values && interaction.values[0];
        let next;
        if (cfg.ownedIsMap) {
            next = { ...(r.character[cfg.ownedField] || {}) };
            delete next[idv];
        } else {
            next = (r.character[cfg.ownedField] || []).filter(x => x !== idv);
        }
        try {
            const updated = store.update(r.userId, charId, { [cfg.ownedField]: next });
            await editPanel(interaction, userId, {
                embeds: [new EmbedBuilder()
                    .setColor(0x7a1f1f)
                    .setTitle(`${updated.name} — ${cfg.title}`)
                    .setDescription(cfg.sheet(updated, d))],
                components: rowAfterEdit(charId, updated),
            });
            return updated;
        } catch (err) {
            await editPanel(interaction, userId, { content: `❌ ${(err && err.message) || err}` });
            return null;
        }
    }

    // --- Advantage/disadvantage XP costs -----------------------------------
    // Base cost is points["1"] (characters take advantages/flaws at rank 1).
    // An exception applies when its tag matches the character's clan, family,
    // school type, or an advantage already owned (e.g. blissful_betrothal);
    // when several match, the cheapest applies. Heritage xpDiscounts reduce
    // the cost (floor 0). Flaws grant XP, so their cost is negative.
    function assetTagSet(char, d) {
        const tags = new Set();
        const clan = (d.clans || []).find(c => c.name === char.clan);
        if (clan) tags.add(clan.id);
        const fam = (d.families || []).find(f => f.name === char.family);
        if (fam) tags.add(fam.id);
        const school = (d.schools || []).find(s => s.name === char.school);
        for (const t of (school && school.tags) || []) tags.add(t);
        for (const mid of char.merits || []) tags.add(mid);
        if (clan && clan.id === "phoenix" && tags.has("monk")) tags.add("phoenix_monk");
        return tags;
    }
    function assetBasePoints(char, d, item) {
        const entry = item && item.points && item.points["1"];
        if (typeof entry === "number") return entry;
        if (!entry || typeof entry !== "object") return 0;
        const tags = assetTagSet(char, d);
        // An exception overrides the base value when its tag matches
        // (first match wins; exceptions can be higher or lower).
        for (const ex of entry.exceptions || [])
            if (tags.has(ex.tag)) return ex.value;
        return entry.value || 0;
    }
    function meritCost(char, d, item) {
        if (!item || item.costModel === "variable" || item.costModel === "servantTypes") return 0;
        const discount = (char.xpDiscounts || {})[item.id] || 0;
        return Math.max(0, assetBasePoints(char, d, item) - discount);
    }
    function flawCost(char, d, item) {
        if (!item || item.costModel === "variable" || item.costModel === "servantTypes") return 0;
        const discount = (char.xpDiscounts || {})[item.id] || 0;
        return -Math.max(0, assetBasePoints(char, d, item) - discount);
    }
    function servantCost(char, item, typeId) {
        const t = ((item && item.types) || []).find(x => x.id === typeId);
        if (!t) return (item && item.base) || 0;
        const clanId = ((data().clans || []).find(c => c.name === char.clan) || {}).id;
        const discount = clanId && t.discountClan === clanId ? 2 : 0;
        return Math.max(0, ((item && item.base) || 0) - discount);
    }
    function assetCostLabel(char, d, item, kind) {
        if (item && item.costModel === "variable") {
            const label = `variable ${item.min}-${item.max} XP`;
            return kind === "flaw" ? `+${label}` : label;
        }
        if (item && item.costModel === "servantTypes") {
            const clanId = ((d.clans || []).find(c => c.name === char.clan) || {}).id;
            const disc = (item.types || []).some(t => t.discountClan === clanId);
            return disc ? `${item.base - 2} XP (clan type)` : `${item.base} XP`;
        }
        if (kind === "flaw") {
            const grant = -flawCost(char, d, item);
            return grant ? `+${grant} XP` : "0 XP";
        }
        const cost = meritCost(char, d, item);
        return cost ? `${cost} XP` : "0 XP (free)";
    }

    // --- Asset-manager configs (listField, ownedField, sheet, cost) ---
    const listCfg = {
        merits: { listField: "merits", ownedField: "merits", title: "Merits", label: "Advantage", sheet: (c, d) => charSheet(c), titleFor: (n) => `${n} — Merits`, desc: (n) => `Gained ${n}.`, costFn: (c, m, d) => meritCost(c, d, m) },
        flaws: { listField: "flaws", ownedField: "flaws", title: "Flaws", label: "Disadvantage", sheet: (c, d) => charSheet(c), costFn: (c, f, d) => flawCost(c, d, f) },
        katas: { listField: "katas", ownedField: "katas", title: "Kata", label: "Kata", sheet: kataSheet, costFn: (c, k) => Math.max(0, Number(k && k.mastery) || 0) },
        kiho: { listField: "kiho", ownedField: "kiho", title: "Kiho", label: "Kiho", sheet: kihoSheet, costFn: (c, k) => kihoCost(c, k) },
        spells: { listField: "spells", ownedField: "spells", title: "Spells", label: "Spell", sheet: spellSheet, costFn: (c, s) => spellCost(s), addEntry: (idv, item) => ({ spell: item ? item.name : idv, element: item ? item.element : null, rank: item ? item.mastery : 1, id: idv }), entryKey: (x) => x.spell },
        namemagic: { listField: "nameMagic", ownedField: "nameMagic", title: "Name Magic", label: "Name Magic spell", sheet: nameMagicSheet, costFn: (c, s) => Math.max(1, Number(s && s.mastery) || 1) },
        sticks: { listField: "memorySticks", ownedField: "memorySticks", title: "Memory Sticks", label: "Memory Stick", sheet: stickSheet, costFn: (c, s) => 0 },
        skills: { listField: "skills", ownedField: "skills", title: "Skills", label: "Skill", sheet: skillsSheet, ownedIsMap: true },
    };

    // Effective School Rank for casting a given element (affinity +1, deficiency -1, min 1).
    function effectiveSchoolRankFor(char, d, element) {
        const schoolRank = CharacterStore.insightRank(store.insightOf(char));
        const m = affinityDeficiencyFor(char, d);
        let eff = schoolRank;
        if (m) {
            if (m.affinity === element) eff += 1;
            if (m.deficiency === element) eff = Math.max(1, eff - 1);
        }
        return eff;
    }

    // Spell slots per day: Ring per element, plus Void bonus slots usable in any element.
    function spellSlotsFor(char, d) {
        const rings = store.ringsOf(char);
        const slots = {
            air: rings.air || 0, earth: rings.earth || 0,
            fire: rings.fire || 0, water: rings.water || 0,
            void: rings.void || 0,
        };
        return slots;
    }

    // --- Advancement / Paths (Insight Rank promotion) ---

    // The current school rank of a character = Insight Rank.
    function schoolRankOf(char) {
        return CharacterStore.insightRank(store.insightOf(char));
    }

    // A path's rank: alternate paths replace the tech at its tech rank;
    // advanced schools are entered at a rank (techs[0].rank or the school rank).
    function pathRank(path) {
        if (!path) return 99;
        const t = (path.techs || [])[0];
        if (t && t.rank) return Number(t.rank);
        return 99;
    }

    // Alternate paths the character could take (same clan, not already taken,
    // rank matches current insight rank).
    function alternatePathsFor(char, d) {
        const clan = String(char.clanId || char.clan || "").toLowerCase();
        const rank = schoolRankOf(char);
        const taken = new Set(char.paths || []);
        return (d.schools || []).filter(s =>
            s.basic === false
            && (s.tags || []).includes("alternate")
            && (s.clanid === clan)
            && !taken.has(s.id)
            && pathRank(s) === rank
        );
    }

    // Advanced schools the character could enter (same clan, not already taken,
    // rank >= current insight rank).
    function advancedSchoolsFor(char, d) {
        const clan = String(char.clanId || char.clan || "").toLowerCase();
        const rank = schoolRankOf(char);
        const taken = new Set(char.paths || []);
        return (d.schools || []).filter(s =>
            s.basic === false
            && (s.tags || []).includes("advanced")
            && (s.clanid === clan)
            && !taken.has(s.id)
            && rank >= pathRank(s)
        );
    }

    // Render a compact paths summary for the sheet.
    function pathsSummary(char, d) {
        const taken = char.paths || [];
        if (!taken.length) return "";
        const lines = [];
        for (const pid of taken) {
            const p = (d.schools || []).find(x => x.id === pid);
            lines.push(p ? `${p.name} (${(p.tags||[]).includes("advanced") ? "Advanced" : "Path"})` : pid);
        }
        return lines.join("\n");
    }

    // Render a compact Affinity/Deficiency + spell-slot line for the sheet.
    function magicInfo(char, d) {
        const m = affinityDeficiencyFor(char, d);
        const slots = spellSlotsFor(char, d);
        const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
        const lines = [];
        if (m) lines.push(`**Affinity:** ${cap(m.affinity)} · **Deficiency:** ${cap(m.deficiency)}`);
        lines.push(`**Spell slots:** Air ${slots.air} · Earth ${slots.earth} · Fire ${slots.fire} · Water ${slots.water} · Void ${slots.void}`);
        return lines.join("\n");
    }

    // Whether a character is a Nezumi Shaman (uses Name Magic).
    function isNezumiShaman(char) {
        return /nezumi.*shaman/i.test(String(char.school || ""));
    }

    // Whether a character is a Nezumi Rememberer (uses Memory Sticks).
    function isNezumiRememberer(char) {
        return /nezumi.*rememberer/i.test(String(char.school || ""));
    }

    // Max active Memory Sticks a Rememberer can have = Name Ring + Rememberer School Rank.
    function stickMaxFor(char) {
        const name = ringValue(char, "void"); // Nezumi use Name in place of Void
        const schoolRank = CharacterStore.insightRank(store.insightOf(char));
        return name + schoolRank;
    }

    // Render a Rememberer's Memory Sticks.
    function stickSheet(char, d) {
        const owned = char.memorySticks || [];
        if (!owned.length) return `_(no Memory Sticks — you can have up to ${stickMaxFor(char)} active)_`;
        const lines = [];
        for (const sid of owned) {
            const s = (d.memorySticks || []).find(x => x.id === sid);
            const name = s ? s.name : l5r.humanizeId(sid);
            const mast = s ? s.mastery : "?";
            lines.push(`**${name}** (Mastery ${mast}, TN ${s ? s.tn : "?"})\n\u2003${s ? s.effect : ""}`);
        }
        return lines.join("\n");
    }

    // Max Name Magic spells a Nezumi Shaman can know = 4 x School Rank.
    function nameMagicMaxFor(char) {
        const schoolRank = CharacterStore.insightRank(store.insightOf(char));
        return 4 * schoolRank;
    }

    // Render a Nezumi Shaman's known Name Magic spells.
    function nameMagicSheet(char, d) {
        const owned = char.nameMagic || [];
        if (!owned.length) return `_(no Name Magic spells known — learn up to ${nameMagicMaxFor(char)} total)_`;
        const lines = [];
        for (const kid of owned) {
            const k = (d.nameMagic || []).find(x => x.id === kid);
            const name = k ? k.name : l5r.humanizeId(kid);
            const mast = k ? k.mastery : "?";
            lines.push(`**${name}** (Name ${mast})\n\u2003${k ? k.effect : ""}`);
        }
        return lines.join("\n");
    }

    // Render a character's skills with rank, emphasis, and mastery abilities.
    function skillsSheet(char, d) {
        const lines = [];
        const entries = Object.entries(char.skills || {})
            .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
        if (!entries.length) {
            lines.push("_(no skills)_");
        }
        for (const [sid, spec] of entries) {
            const def = (d.skills || []).find(x => x.id === sid);
            const name = def ? def.name : l5r.humanizeId(sid);
            const rank = (spec && spec.rank) || 0;
            const emph = spec && spec.emphasis;
            const trait = def ? ` (${def.trait})` : "";
            lines.push(`**${name}${emph ? ` (${emph})` : ""}** ${rank}${trait}`);
            const mast = masteryFor(def, rank);
            for (const [mr, mtxt] of mast)
                lines.push(`\u2003• Rank ${mr}: ${mtxt}`);
        }
        return lines.join("\n");
    }

    // Compute the mastery abilities a skill rank qualifies for (ranks 3/5/7/10).
    // Always returns every qualifying ability at or below the current rank, sorted ascending.
    function masteryFor(skill, rank) {
        const rNum = Number(rank) || 0;
        const m = (skill && skill.mastery) || {};
        const hits = [];
        let hasRank10 = false;
        for (const [r, text] of Object.entries(m)) {
            const rn = Number(r);
            if (!Number.isFinite(rn) || !text) continue;
            if (rn === 10) hasRank10 = true;
            if (rn <= rNum) hits.push([rn, text]);
        }
        // L5R 4e universal Rank 10 mastery ability.
        if (rNum >= 10 && !hasRank10) {
            hits.push([10, "A Free Raise on all rolls made using this Skill."]);
        }
        return hits.sort((a, b) => a[0] - b[0]);
    }

    // Build the sheet action rows. Discord allows at most 5 buttons per row,
    // so buttons are chunked into rows of 5.
    function rowAfterEdit(charId, char) {
        const buttons = [
            new ButtonBuilder().setCustomId(`${NS}:edit:${charId}`).setLabel("Edit").setStyle(ButtonStyle.Primary),
            new ButtonBuilder().setCustomId(`${NS}:editdetails:${charId}`).setLabel("Wounds & Money").setStyle(ButtonStyle.Secondary),
            new ButtonBuilder().setCustomId(`${NS}:skills:${charId}`).setLabel("Skills").setStyle(ButtonStyle.Secondary),
            new ButtonBuilder().setCustomId(`${NS}:assets:${charId}`).setLabel("Advantages/Disadvantages").setStyle(ButtonStyle.Secondary),
            new ButtonBuilder().setCustomId(`${NS}:katas:${charId}`).setLabel("Kata").setStyle(ButtonStyle.Secondary),
            new ButtonBuilder().setCustomId(`${NS}:kiho:${charId}`).setLabel("Kiho").setStyle(ButtonStyle.Secondary),
            new ButtonBuilder().setCustomId(`${NS}:spells:${charId}`).setLabel("Spells").setStyle(ButtonStyle.Secondary),
            ...(isNezumiShaman(char)
                ? [new ButtonBuilder().setCustomId(`${NS}:namemagic:${charId}`).setLabel("Name Magic").setStyle(ButtonStyle.Secondary)]
                : []),
            ...(isNezumiRememberer(char)
                ? [new ButtonBuilder().setCustomId(`${NS}:sticks:${charId}`).setLabel("Memory Sticks").setStyle(ButtonStyle.Secondary)]
                : []),
            new ButtonBuilder().setCustomId(`${NS}:promote:${charId}`).setLabel("Promote").setStyle(ButtonStyle.Secondary),
            new ButtonBuilder().setCustomId(`${NS}:xp:${charId}`).setLabel("Advance (XP)").setStyle(ButtonStyle.Success),
            new ButtonBuilder().setCustomId(`${NS}:delete:${charId}`).setLabel("Delete").setStyle(ButtonStyle.Danger),
            new ButtonBuilder().setCustomId(`${NS}:close`).setLabel("Cancel / Close").setStyle(ButtonStyle.Secondary),
        ];
        const rows = [];
        for (let i = 0; i < buttons.length; i += 5) {
            rows.push(new ActionRowBuilder().addComponents(buttons.slice(i, i + 5)));
        }
        return rows;
    }

    // Build the skill rank edit modal. Emphasis is bought separately (2 XP)
    // via the Skills view's **+ Emphasis** button, so it is not edited here.
    function skillEditModal(charId, sid, spec) {
        const modal = new ModalBuilder()
            .setCustomId(`${NS}:skills:editModal:${charId}:${sid}`)
            .setTitle("Edit Skill Rank");
        modal.addComponents(new ActionRowBuilder().addComponents(
            new TextInputBuilder()
                .setCustomId(`${NS}:skills:rank`).setLabel("Rank (0-10, 0 removes the skill)").setValue(String((spec && spec.rank) || 1))
                .setStyle(TextInputStyle.Short).setRequired(true)
        ));
        return modal;
    }

    // Build the emphasis modal for a chosen skill.
    function skillEmphasisModal(charId, sid, def, spec) {
        const modal = new ModalBuilder()
            .setCustomId(`${NS}:skills:emphModal:${charId}:${sid}`)
            .setTitle(`Buy Emphasis (${EMPHASIS_XP_COST} XP)`);
        modal.addComponents(new ActionRowBuilder().addComponents(
            new TextInputBuilder()
                .setCustomId(`${NS}:skills:emphasis`)
                .setLabel("Emphasis (e.g. Notice, Cipher, Tetsubo)")
                .setPlaceholder(def && def.emphases && def.emphases.length
                    ? `Choices: ${def.emphases.slice(0, 8).join(", ")}`
                    : "Type the emphasis name…")
                .setValue((spec && spec.emphasis) || "")
                .setStyle(TextInputStyle.Short)
                .setRequired(true)
        ));
        return modal;
    }

    function editModal(char) {
        const modal = new ModalBuilder()
            .setCustomId(`${NS}:edit:${char.id}`)
            .setTitle(`Edit ${char.name} — Stats`);
        const inputs = [
            { id: `${NS}:edit:attrs`, label: "Attributes (e.g. sta 4 wil 3 ref 2)", value: "", style: TextInputStyle.Paragraph },
            { id: `${NS}:edit:honor`, label: "Honor", value: String(char.honor ?? 0), style: TextInputStyle.Short },
            { id: `${NS}:edit:glory`, label: "Glory", value: String(char.glory ?? 0), style: TextInputStyle.Short },
            { id: `${NS}:edit:infamy`, label: "Infamy", value: String(char.infamy ?? 0), style: TextInputStyle.Short },
            { id: `${NS}:edit:taint`, label: "Taint", value: String(char.taint ?? 0), style: TextInputStyle.Short },
        ];
        for (const i of inputs) {
            modal.addComponents(new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId(i.id).setLabel(i.label).setValue(i.value)
                    .setStyle(i.style).setRequired(false)
            ));
        }
        return modal;
    }

    // Second edit modal: wounds and money.
    function editDetailsModal(char) {
        const m = char.money || {};
        const modal = new ModalBuilder()
            .setCustomId(`${NS}:editdetails:${char.id}`)
            .setTitle(`Edit ${char.name} — Wounds & Money`);
        const inputs = [
            { id: `${NS}:edit:wounds`, label: "Wounds", value: String(char.wounds ?? 0), style: TextInputStyle.Short },
            { id: `${NS}:edit:money`, label: "koku:bu:zeni:fu", value: `${m.koku ?? 0}:${m.bu ?? 0}:${m.zeni ?? 0}:${m.fu ?? 0}`, style: TextInputStyle.Short },
        ];
        for (const i of inputs) {
            modal.addComponents(new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId(i.id).setLabel(i.label).setValue(i.value)
                    .setStyle(i.style).setRequired(false)
            ));
        }
        return modal;
    }

    // Build the XP advancement modal.
    function xpModal(char) {
        const modal = new ModalBuilder()
            .setCustomId(`${NS}:xp:${char.id}`)
            .setTitle(`Advance ${char.name} (XP: ${store.xpOf(char)})`);
        const inputs = [
            { id: `${NS}:xp:trait`, label: "Trait (e.g. agility 3 or void 3)", value: "", style: TextInputStyle.Short },
            { id: `${NS}:xp:skill`, label: "Skill (skillname newrank, e.g. kenjutsu 2)", value: "", style: TextInputStyle.Short },
        ];
        for (const i of inputs) {
            modal.addComponents(new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId(i.id).setLabel(i.label).setValue(i.value)
                    .setStyle(i.style).setRequired(false)
            ));
        }
        return modal;
    }

    // XP modal during character creation (uses the pending state's 40 XP).
    function creationXpModal(st) {
        const modal = new ModalBuilder()
            .setCustomId(`${NS}:post:xp:submit`)
            .setTitle(`Spend XP for ${st.name || "new character"} (XP: 40)`);
        const inputs = [
            { id: `${NS}:xp:trait`, label: "Trait (e.g. agility 3 or void 3)", value: "", style: TextInputStyle.Short },
            { id: `${NS}:xp:skill`, label: "Skill (skillname newrank, e.g. kenjutsu 2)", value: "", style: TextInputStyle.Short },
        ];
        for (const i of inputs) {
            modal.addComponents(new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId(i.id).setLabel(i.label).setValue(i.value)
                    .setStyle(i.style).setRequired(false)
            ));
        }
        return modal;
    }

    // Parse the traits XP input (e.g. "agility 3, void 3").
    function xpParseTraits(raw) {
        const text = String(raw || "").trim().toLowerCase();
        const out = [];
        for (const part of text.split(/[,\n;]/)) {
            const m = part.match(/^\s*(\w+)\s+(\d+)\s*$/);
            if (!m) continue;
            const key = m[1];
            const alias = ATTR_ALIASES[key];
            if (!alias) continue;
            out.push({ attr: alias, rank: Number(m[2]) });
        }
        return out;
    }

    // Parse the skill XP input (e.g. "kenjutsu 2").
    function xpParseSkill(raw, data) {
        const text = String(raw || "").trim().toLowerCase();
        const m = text.match(/^(.+?)\s+(\d+)\s*$/);
        if (!m) return null;
        const skillToken = m[1].trim();
        const def = skillIdForToken(data, skillToken);
        if (!def) return { error: `Skill "${skillToken}" not found.` };
        return { skillId: def.id, rank: Number(m[2]) };
    }

function parseAttrs(raw) {
        const tokens = String(raw || "").trim().toLowerCase().split(/\s+/).filter(Boolean);
        const patch = {};
        let voidPatch;
        for (let i = 0; i < tokens.length; i++) {
            const key = tokens[i];
            const attr = ATTR_ALIASES[key];
            if (!attr) continue;
            const n = Number(tokens[i + 1]);
            if (!Number.isInteger(n) || n < 0 || n > 10)
                return { ok: false, error: `Value for ${key} must be an integer 0-10.` };
            if (attr === "void") voidPatch = n;
            else patch[attr] = n;
            i++;
        }
        return { ok: true, patch: Object.keys(patch).length ? patch : undefined, voidPatch };
    }

    const characterHelpTopic = `__Character Sheet__
Function: create and manage your L5R characters (clan, family, school, stats, skills, magic).
Form: \`${prefix}character\`

**Roster panel** (opens with \`${prefix}character\`):
\t• **New Character** — start the creation flow (see below).
\t• **Manage** — pick a character and open its sheet.
\t• **Set Active** — choose the default character used by \`${prefix}char:<Skill>\`.
\t• **Close** — dismiss the panel.
\t• **Cancel** — appears while a creation flow is in progress.

**Creation flow** (New Character):
\t1. **Name** modal — 1-32 characters, unique per player (max 10 characters).
\t2. **Clan** — pick from Great Clans, Minor Clans, Imperial & Ronin, Other.
\t3. **Heritage** — optional: **Roll Heritage** (one roll on the clan's Heritage table; result is posted and its effects — honor/glory/status/taint/money/skills/merits/flaws — apply to the saved character) or **Skip**.
\t4. **Family** — pick the clan's family (shows trait bonus; vassal families noted).
\t5. **School** — pick a basic school for the clan.
\t6. **Skills & spells** — one slot per school skill (pick from the list, **Custom…** to type any skill, or **Skip slot**) and per school spell; **Prev/Next** page through options; **Finish & Save** at any time.
\t7. **XP prompt** — spend your starting **40 XP** now (**Yes, spend XP** opens a modal for a trait like \`agility 3\` / \`void 3\` and a skill like \`kenjutsu 2\`) or **No, save**.
\t8. **Ready to save** — review and press **Save Character**. **Cancel** at any step aborts creation.

**Character sheet buttons** (Manage → pick a character):
\t• **Edit** — modal 1: attributes (\`sta 4 wil 3 ref 2 ...\`), honor, glory, infamy, taint; modal 2: wounds and money (\`koku:bu:zeni:fu\`).
\t• **Skills** — view every skill with rank, emphasis and mastery abilities; **+ Add Skill** (rank 1), **Edit Rank / Remove** (rank 0 removes it), and **+ Emphasis (2 XP)** — pick a skill then type the emphasis; costs a flat **2 XP** (L5R 4e).
\t• **Advantages/Disadvantages** — **+ Advantage**, **+ Disadvantage**, **Remove…**. Pickers show each option's XP cost after clan/school-type/heritage modifiers; taking an advantage spends it, taking a disadvantage grants its XP.
\t• **Kata** — **+ Add Kata** (eligible only: ring + school checked; costs XP = Mastery Level) and **Remove…**.
\t• **Kiho** — **+ Add Kiho** (Brotherhood monks use School Rank + Ring; others use Ring only; costs XP = Mastery × by school type) and **Remove…**.
\t• **Spells** — **+ Add Spell** (filtered by the school's element affinity/deficiency; costs XP = Mastery Level) and **Remove…**.
\t• **Name Magic** (Nezumi Shaman only) — learn/remove Name Magic spells (max 4 × School Rank; costs XP = Mastery).
\t• **Memory Sticks** (Nezumi Rememberer only) — add/remove active Memory Sticks (max = Name Ring + School Rank).
\t• **Promote** — at the current Insight Rank, choose an **alternate path** (replaces that rank's technique) or an **advanced school** to enter.
\t• **Advance (XP)** — modal to spend XP: a trait (\`agility 4\`) or void (\`void 3\`) and a skill (\`kenjutsu 2\`).
\t• **Delete** — asks to confirm, then removes the character.
\t• **Close** — dismiss the sheet.

**XP costs**: trait = 4 × new rank; void = 6 × new rank; skill = 1 × new rank; kata/kiho/spell = Mastery Level (kiho × school-type multiplier).
**Other commands**:
\t\`${prefix}xpgrant <Name> <Amount> [player|@user]\` — award XP to a character (owner, Server Admin, or boss; mention a user to register the character to them).\n\t\`${prefix}xpgrant allserver <Amount>\` — grant XP to every character owned by a member of this server (Server Administrator or boss only).
\t\`${prefix}char:<Name>:<Skill> {tags}\` — roll a skill (omit Name for your active character). See \`${prefix}help char\` for tags.
Notes: creation asks Name → Clan → Heritage → Family → School → skills/spells; Cancel at any step. All panels are ephemeral to you.`;

    robot.registerHelpTopic(/^(?:character|sheet|characters)$/i, characterHelpTopic);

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
                const activeId = store.getActive(userId);
                const embed = new EmbedBuilder()
                    .setColor(0x7a1f1f)
                    .setTitle(`${message.author.username}'s Characters (${chars.length}/${MAX_CHARACTERS_PER_USER})`);
                embed.setDescription(chars.length
                    ? chars.map(c => `**${c.id === activeId ? "★ " : ""}${c.name}** - ${c.clan || "?"} / ${c.family || "—"} / ${c.school || "—"}`).join("\n")
                    : "You have no characters yet.");

                const row = new ActionRowBuilder().addComponents(
                    new ButtonBuilder()
                        .setCustomId(`${NS}:new`)
                        .setLabel("New Character")
                        .setStyle(ButtonStyle.Primary),
                    new ButtonBuilder()
                        .setCustomId(`${NS}:manage`)
                        .setLabel("Manage")
                        .setStyle(ButtonStyle.Secondary)
                        .setDisabled(chars.length === 0),
                    new ButtonBuilder()
                        .setCustomId(`${NS}:active`)
                        .setLabel(chars.length ? "Set Active" : "Set Active")
                        .setStyle(ButtonStyle.Secondary)
                        .setDisabled(chars.length === 0),
                    new ButtonBuilder()
                        .setCustomId(`${NS}:close`)
                        .setLabel("Cancel / Close")
                        .setStyle(ButtonStyle.Secondary)
                );

                const sent = await message.reply({ embeds: [embed], components: [row], ephemeral: true });
                panelMessages.set(String(userId), { msg: sent, name: message.author.username });
                setScreen(userId, "roster");
            } catch (err) {
                console.error("Error in character command:", err);
                await message.reply("Something went wrong processing that character command.").catch(() => {});
            }
        }
    );

    robot.on("interactionCreate", async (interaction) => {
        if (!interaction.customId || !interaction.customId.startsWith(`${NS}:`)) return;

        const userId = String(interaction.user.id);
        const id = interaction.customId;

        try {
            if (interaction.isButton()) {
                if (id === `${NS}:new`) {
                    const d = data();
                    if (!d.ok) {
                        await interaction.deferUpdate();
                        await editPanel(interaction, userId, { content: dataNotice() });
                        return;
                    }
                    clearPending(userId);
                    pending.set(userId, { step: "name", page: 1 });
                    setScreen(userId, "name");
                    await interaction.showModal(nameModal());
                    return;
                }

                // Roll on the clan's Heritage table.
                if (id === `${NS}:heritage:roll` || id === `${NS}:heritage:skip`) {
                    await interaction.deferUpdate();
                    const st = getState(userId);
                    if (!st || st.step !== "heritage") {
                        editPanel(interaction, userId, { content: "No heritage selection is in progress." });
                        return;
                    }
                    const d = data();
                    if (!d.ok) {
                        clearPending(userId);
                        editPanel(interaction, userId, { content: dataNotice() });
                        return;
                    }
                    if (id === `${NS}:heritage:roll`) {
                        const roll = l5r.rollHeritage(d, st.clanId);
                        if (!roll.ok) {
                            editPanel(interaction, userId, { content: roll.error });
                            return;
                        }
                        st.heritage = roll;
                        const desc = (l5r.clanFor(d, st.clanId) || {}).description;
                        // Publicly print the heritage roll result to the channel.
                        try {
                            if (interaction.channel && interaction.channel.send) {
                                await interaction.channel.send(new EmbedBuilder()
                                    .setColor(0x7a1f1f)
                                    .setTitle(`${st.name} — ${st.clanName} Heritage (roll ${roll.init} / ${roll.result})`)
                                    .setDescription(`**${roll.subtable}**\n${roll.text}`));
                            }
                        } catch (err) {
                            console.error("Failed to post heritage roll to channel:", err);
                        }
                        editPanel(interaction, userId, {
                            embeds: [new EmbedBuilder()
                                .setColor(0x7a1f1f)
                                .setTitle(`${st.clanName} Heritage (roll ${roll.init}, ${roll.result})`)
                                .setDescription(`**${roll.subtable}**\n${roll.text}\n\n_${desc || ""}_`)] ,
                            components: [new ActionRowBuilder().addComponents(
                                new ButtonBuilder().setCustomId(`${NS}:heritage:keep`).setLabel("Continue").setStyle(ButtonStyle.Success),
                                cancelButton()
                            )],
                        });
                        return;
                    }
                    // Skip heritage.
                    continueAfterHeritage(interaction, userId, st, d);
                    return;
                }

                // Keep the heritage result and continue.
                if (id === `${NS}:heritage:keep`) {
                    await interaction.deferUpdate();
                    const st = getState(userId);
                    if (!st || st.step !== "heritage") {
                        editPanel(interaction, userId, { content: "No heritage selection is in progress." });
                        return;
                    }
                    const d = data();
                    if (!d.ok) {
                        clearPending(userId);
                        editPanel(interaction, userId, { content: dataNotice() });
                        return;
                    }
                    continueAfterHeritage(interaction, userId, st, d);
                    return;
                }

                // Choose which character is the user's active/default character.
                if (id === `${NS}:active`) {
                    await interaction.deferUpdate();
                    setScreen(userId, "active");
                    const chars = store.list(userId);
                    const activeId = store.getActive(userId);
                    if (chars.length === 0) {
                        await editPanel(interaction, userId, { content: "You have no characters to set as active yet." });
                        return;
                    }
                    const menu = new StringSelectMenuBuilder()
                        .setCustomId(`${NS}:active:pick`)
                        .setPlaceholder(activeId ? "Pick the active character…" : "Pick an active character…")
                        .addOptions(chars.map(c => ({
                            value: String(c.id),
                            label: c.id === activeId ? `★ ${c.name}` : c.name,
                            description: c.clan ? `${c.clan} / ${c.school || "—"}` : undefined,
                        })));
                    const row = new ActionRowBuilder().addComponents(menu);
                    await editPanel(interaction, userId, {
                        content: `Pick which character will be your **active** character. Roll it with \`${prefix}char:<Name>:<Skill>\`.`,
                        components: [row],
                    });
                    return;
                }

                // Manage: pick a character to view/edit/delete.
                if (id === `${NS}:manage`) {
                    await interaction.deferUpdate();
                    setScreen(userId, "manage");
                    const chars = store.list(userId);
                    if (chars.length === 0) {
                        editPanel(interaction, userId, { content: "You have no characters to manage yet." });
                        return;
                    }
                    const menu = new StringSelectMenuBuilder()
                        .setCustomId(`${NS}:manage:pick`)
                        .setPlaceholder("Pick a character…")
                        .addOptions(chars.map(c => ({
                            value: String(c.id),
                            label: c.name,
                            description: c.clan ? `${c.clan} / ${c.school || "—"}` : undefined,
                        })));
                    await editPanel(interaction, userId, {
                        content: "Pick a character to view its sheet, edit it, or delete it.",
                        components: [new ActionRowBuilder().addComponents(menu)],
                    });
                    return;
                }

                // Open the edit modal (must be the first reply).
                if (id.startsWith(`${NS}:edit:`)) {
                    const charId = charIdOf(id);
                    const r = resolveChar(userId, charId);
                    if (!r.ok) {
                        await interaction.reply({ content: r.reason, ephemeral: true });
                        return;
                    }
                    await interaction.showModal(editModal(r.character));
                    return;
                }

                // Open the wounds & money edit modal (must be the first reply).
                if (id.startsWith(`${NS}:editdetails:`)) {
                    const charId = charIdOf(id);
                    const r = resolveChar(userId, charId);
                    if (!r.ok) {
                        await interaction.reply({ content: r.reason, ephemeral: true });
                        return;
                    }
                    await interaction.showModal(editDetailsModal(r.character));
                    return;
                }

                // Open the XP advancement modal (must be the first reply).
                if (id.startsWith(`${NS}:xp:`)) {
                    const charId = charIdOf(id);
                    const r = resolveChar(userId, charId);
                    if (!r.ok) {
                        await interaction.reply({ content: r.reason, ephemeral: true });
                        return;
                    }
                    await interaction.showModal(xpModal(r.character));
                    return;
                }

                // Advancement: show available alternate paths and advanced schools.
                if (id.startsWith(`${NS}:promote:`)) {
                    await interaction.deferUpdate();
                    const charId = charIdOf(id);
                    const r = await resolveFor(interaction, userId, id);
                    if (!r) return;
                    const d = data();
                    const rank = schoolRankOf(r.character);
                    const alts = alternatePathsFor(r.character, d);
                    const advs = advancedSchoolsFor(r.character, d);
                    if (!alts.length && !advs.length) {
                        await editPanel(interaction, userId, { content: `No alternate paths or advanced schools are available for **${r.character.school || r.character.clan || "?"}** at Insight Rank ${rank}.` });
                        return;
                    }
                    const options = [
                        ...alts.map(p => ({ value: `alt:${p.id}`, label: `[Path] ${p.name} (R${pathRank(p)}) — ${p.techs[0] ? p.techs[0].name : ""}`.slice(0, 100) })),
                        ...advs.map(p => ({ value: `adv:${p.id}`, label: `[Advanced] ${p.name} — ${p.techs[0] ? p.techs[0].name : ""}`.slice(0, 100) })),
                    ].slice(0, 25);
                    const menu = new StringSelectMenuBuilder()
                        .setCustomId(`${NS}:promote:pick:${charId}`)
                        .setPlaceholder("Choose advancement…")
                        .addOptions(options);
                    await editPanel(interaction, userId, {
                        content: `**${r.character.name}** — Insight Rank ${rank}\nChoose an alternate path (replaces this rank's technique) or an advanced school to enter.`,
                        components: [new ActionRowBuilder().addComponents(menu)],
                    });
                    return;
                }

                // Manage a character's skills (view / add / edit rank / buy emphasis).
                if (/^ch:skills:[^:]+$/.test(id)) {
                    await interaction.deferUpdate();
                    const charId = charIdOf(id);
                    const r = await resolveFor(interaction, userId, id);
                    if (!r) return;
                    const d = data();
                    const c = r.character;
                    const owned = Object.keys(c.skills || {});
                    const row = new ActionRowBuilder().addComponents(
                        new ButtonBuilder().setCustomId(`${NS}:skills:add:${charId}`).setLabel("+ Add Skill").setStyle(ButtonStyle.Primary).setDisabled(owned.length >= 25),
                        new ButtonBuilder().setCustomId(`${NS}:skills:edit:${charId}`).setLabel("Edit Rank / Remove").setStyle(ButtonStyle.Secondary).setDisabled(owned.length === 0),
                        new ButtonBuilder().setCustomId(`${NS}:skills:emph:${charId}`).setLabel(`+ Emphasis (${EMPHASIS_XP_COST} XP)`).setStyle(ButtonStyle.Success).setDisabled(owned.length === 0),
                        new ButtonBuilder().setCustomId(`${NS}:close`).setLabel("Cancel / Close").setStyle(ButtonStyle.Secondary)
                    );
                    await editPanel(interaction, userId, {
                        embeds: [new EmbedBuilder()
                            .setColor(0x7a1f1f)
                            .setTitle(`${c.name} — Skills`)
                            .setDescription(`${skillsSheet(c, d)}\n\n_You have **${store.xpOf(c)} XP**. Buying an emphasis costs **${EMPHASIS_XP_COST} XP**._`)],
                        components: [row],
                    });
                    return;
                }

                // Pick an owned skill to buy an emphasis for.
                if (id.startsWith(`${NS}:skills:emph:`)) {
                    await interaction.deferUpdate();
                    const charId = charIdOf(id);
                    const r = await resolveFor(interaction, userId, id);
                    if (!r) return;
                    const d = data();
                    const owned = Object.entries(r.character.skills || {});
                    const menu = new StringSelectMenuBuilder()
                        .setCustomId(`${NS}:skills:pickEmph:${charId}`)
                        .setPlaceholder("Pick a skill to give an emphasis…")
                        .addOptions(owned.slice(0, 25).map(([sid, spec]) => {
                            const def = (d.skills || []).find(x => x.id === sid);
                            const name = def ? def.name : l5r.humanizeId(sid);
                            return { value: String(sid), label: `${name} ${spec.rank}${spec.emphasis ? ` (${spec.emphasis})` : ""}`.slice(0, 100) };
                        }));
                    await editPanel(interaction, userId, {
                        content: `**Buy Emphasis** — costs **${EMPHASIS_XP_COST} XP** (you have ${store.xpOf(r.character)} XP). Pick the skill to emphasize.`,
                        components: [new ActionRowBuilder().addComponents(menu)],
                    });
                    return;
                }

                // Pick a skill to add.
                if (id.startsWith(`${NS}:skills:add:`)) {
                    await interaction.deferUpdate();
                    const charId = charIdOf(id);
                    const r = await resolveFor(interaction, userId, id);
                    if (!r) return;
                    const d = data();
                    const owned = new Set(Object.keys(r.character.skills || {}));
                    const avail = (d.skills || []).filter(s => !owned.has(s.id)).slice(0, 25);
                    if (!avail.length) {
                        await editPanel(interaction, userId, { content: "No more skills available to add (all learned)." });
                        return;
                    }
                    const menu = new StringSelectMenuBuilder()
                        .setCustomId(`${NS}:skills:pickAdd:${charId}`)
                        .setPlaceholder("Pick a skill to add…")
                        .addOptions(avail.map(s => ({ value: String(s.id), label: `${s.name} (${s.type}, ${s.trait})`.slice(0, 100) })));
                    await editPanel(interaction, userId, { content: "**Add Skill** — pick one to add at Rank 1.", components: [new ActionRowBuilder().addComponents(menu)] });
                    return;
                }

                // Pick an owned skill to edit (rank / emphasis / remove).
                if (id.startsWith(`${NS}:skills:edit:`)) {
                    await interaction.deferUpdate();
                    const charId = charIdOf(id);
                    const r = await resolveFor(interaction, userId, id);
                    if (!r) return;
                    const d = data();
                    const owned = Object.entries(r.character.skills || {});
                    const menu = new StringSelectMenuBuilder()
                        .setCustomId(`${NS}:skills:pickEdit:${charId}`)
                        .setPlaceholder("Pick a skill to edit…")
                        .addOptions(owned.slice(0, 25).map(([sid, spec]) => {
                            const def = (d.skills || []).find(x => x.id === sid);
                            const name = def ? def.name : l5r.humanizeId(sid);
                            return { value: String(sid), label: `${name} ${spec.rank}${spec.emphasis ? ` (${spec.emphasis})` : ""}`.slice(0, 100) };
                        }));
                    await editPanel(interaction, userId, { content: "**Edit Skill** — pick one to change its rank/emphasis or remove it.", components: [new ActionRowBuilder().addComponents(menu)] });
                    return;
                }

                // Manage a character's kata (view / add / remove).
                if (/^ch:katas:[^:]+$/.test(id)) {
                    await interaction.deferUpdate();
                    const charId = charIdOf(id);
                    const r = await resolveFor(interaction, userId, id);
                    if (!r) return;
                    const d = data();
                    const c = r.character;
                    const row = new ActionRowBuilder().addComponents(
                        new ButtonBuilder().setCustomId(`${NS}:katas:add:${charId}`).setLabel("+ Add Kata").setStyle(ButtonStyle.Primary),
                        new ButtonBuilder().setCustomId(`${NS}:katas:remove:${charId}`).setLabel("Remove…").setStyle(ButtonStyle.Secondary).setDisabled((c.katas || []).length === 0),
                        new ButtonBuilder().setCustomId(`${NS}:close`).setLabel("Cancel / Close").setStyle(ButtonStyle.Secondary)
                    );
                    await editPanel(interaction, userId, {
                        embeds: [new EmbedBuilder()
                            .setColor(0x7a1f1f)
                            .setTitle(`${c.name} — Kata`)
                            .setDescription(kataSheet(c, d))],
                        components: [row],
                    });
                    return;
                }

                // Pick an eligible kata to add (costs XP = mastery level).
                if (id.startsWith(`${NS}:katas:add:`)) {
                    await interaction.deferUpdate();
                    const charId = charIdOf(id);
                    const r = await resolveFor(interaction, userId, id);
                    if (!r) return;
                    const d = data();
                    const owned = new Set(r.character.katas || []);
                    const eligible = (d.katas || [])
                        .filter(k => !owned.has(k.id))
                        .filter(k => kataEligible(r.character, k, d).ok)
                        .slice(0, 25);
                    if (!eligible.length) {
                        await editPanel(interaction, userId, { content: "No eligible kata to add (you may not meet the Ring/School requirements, or have learned them all)." });
                        return;
                    }
                    const menu = new StringSelectMenuBuilder()
                        .setCustomId(`${NS}:katas:pickAdd:${charId}`)
                        .setPlaceholder("Pick an eligible kata…")
                        .addOptions(eligible.map(k => ({ value: String(k.id), label: `${k.name} (${k.ring} ${k.mastery}, ${k.mastery} XP)`.slice(0, 100) })));
                    await editPanel(interaction, userId, { content: `**Add Kata** — costs XP equal to its Mastery Level (you have ${store.xpOf(r.character)} XP).`, components: [new ActionRowBuilder().addComponents(menu)] });
                    return;
                }

                // Pick an owned kata to remove.
                if (id.startsWith(`${NS}:katas:remove:`)) {
                    await interaction.deferUpdate();
                    const charId = charIdOf(id);
                    const r = await resolveFor(interaction, userId, id);
                    if (!r) return;
                    const d = data();
                    const menu = new StringSelectMenuBuilder()
                        .setCustomId(`${NS}:katas:pickRemove:${charId}`)
                        .setPlaceholder("Pick a kata to remove…")
                        .addOptions((r.character.katas || []).slice(0, 25).map(kid => {
                            const k = (d.katas || []).find(x => x.id === kid);
                            return { value: String(kid), label: k ? k.name : l5r.humanizeId(kid) };
                        }));
                    await editPanel(interaction, userId, { content: "**Remove Kata** — pick one to unlearn.", components: [new ActionRowBuilder().addComponents(menu)] });
                    return;
                }

                // Manage a character's kiho (view / add / remove).
                if (/^ch:kiho:[^:]+$/.test(id)) {
                    await interaction.deferUpdate();
                    const charId = charIdOf(id);
                    const r = await resolveFor(interaction, userId, id);
                    if (!r) return;
                    const d = data();
                    const c = r.character;
                    const row = new ActionRowBuilder().addComponents(
                        new ButtonBuilder().setCustomId(`${NS}:kiho:add:${charId}`).setLabel("+ Add Kiho").setStyle(ButtonStyle.Primary),
                        new ButtonBuilder().setCustomId(`${NS}:kiho:remove:${charId}`).setLabel("Remove…").setStyle(ButtonStyle.Secondary).setDisabled((c.kiho || []).length === 0),
                        new ButtonBuilder().setCustomId(`${NS}:close`).setLabel("Cancel / Close").setStyle(ButtonStyle.Secondary)
                    );
                    await editPanel(interaction, userId, {
                        embeds: [new EmbedBuilder()
                            .setColor(0x7a1f1f)
                            .setTitle(`${c.name} — Kiho`)
                            .setDescription(kihoSheet(c, d))],
                        components: [row],
                    });
                    return;
                }

                // Pick an eligible kiho to add.
                if (id.startsWith(`${NS}:kiho:add:`)) {
                    await interaction.deferUpdate();
                    const charId = charIdOf(id);
                    const r = await resolveFor(interaction, userId, id);
                    if (!r) return;
                    const d = data();
                    const owned = new Set(r.character.kiho || []);
                    const eligible = (d.kiho || [])
                        .filter(k => !owned.has(k.id))
                        .filter(k => kihoEligible(r.character, k, d).ok)
                        .slice(0, 25);
                    if (!eligible.length) {
                        await editPanel(interaction, userId, { content: "No eligible kiho to add (you may not meet the Ring/Mastery requirement, or have learned them all)." });
                        return;
                    }
                    const menu = new StringSelectMenuBuilder()
                        .setCustomId(`${NS}:kiho:pickAdd:${charId}`)
                        .setPlaceholder("Pick an eligible kiho…")
                        .addOptions(eligible.map(k => ({ value: String(k.id), label: `${k.name} (${k.ring} ${k.mastery}, ${kihoCost(r.character, k)} XP, ${k.type})`.slice(0, 100) })));
                    await editPanel(interaction, userId, { content: `**Add Kiho** — costs XP by Mastery and character type (you have ${store.xpOf(r.character)} XP).`, components: [new ActionRowBuilder().addComponents(menu)] });
                    return;
                }

                // Pick an owned kiho to remove.
                if (id.startsWith(`${NS}:kiho:remove:`)) {
                    await interaction.deferUpdate();
                    const charId = charIdOf(id);
                    const r = await resolveFor(interaction, userId, id);
                    if (!r) return;
                    const d = data();
                    const menu = new StringSelectMenuBuilder()
                        .setCustomId(`${NS}:kiho:pickRemove:${charId}`)
                        .setPlaceholder("Pick a kiho to remove…")
                        .addOptions((r.character.kiho || []).slice(0, 25).map(kid => {
                            const k = (d.kiho || []).find(x => x.id === kid);
                            return { value: String(kid), label: k ? k.name : l5r.humanizeId(kid) };
                        }));
                    await editPanel(interaction, userId, { content: "**Remove Kiho** — pick one to unlearn.", components: [new ActionRowBuilder().addComponents(menu)] });
                    return;
                }

                // Manage a character's spells (view / add / remove).
                if (/^ch:spells:[^:]+$/.test(id)) {
                    await interaction.deferUpdate();
                    const charId = charIdOf(id);
                    const r = await resolveFor(interaction, userId, id);
                    if (!r) return;
                    const d = data();
                    const c = r.character;
                    const row = new ActionRowBuilder().addComponents(
                        new ButtonBuilder().setCustomId(`${NS}:spells:add:${charId}`).setLabel("+ Add Spell").setStyle(ButtonStyle.Primary),
                        new ButtonBuilder().setCustomId(`${NS}:spells:remove:${charId}`).setLabel("Remove…").setStyle(ButtonStyle.Secondary).setDisabled((c.spells || []).length === 0),
                        new ButtonBuilder().setCustomId(`${NS}:close`).setLabel("Cancel / Close").setStyle(ButtonStyle.Secondary)
                    );
                    await editPanel(interaction, userId, {
                        embeds: [new EmbedBuilder()
                            .setColor(0x7a1f1f)
                            .setTitle(`${c.name} — Spells`)
                            .setDescription(spellSheet(c, d))],
                        components: [row],
                    });
                    return;
                }

                // Pick an eligible spell to add.
                if (id.startsWith(`${NS}:spells:add:`)) {
                    await interaction.deferUpdate();
                    const charId = charIdOf(id);
                    const r = await resolveFor(interaction, userId, id);
                    if (!r) return;
                    const d = data();
                    const owned = new Set((r.character.spells || []).map(s => s.spell));
                    const avail = spellsForSchool(r.character, d)
                        .filter(s => !owned.has(s.name))
                        .slice(0, 25);
                    if (!avail.length) {
                        await editPanel(interaction, userId, { content: "No spells available to add (you may have learned them all, or your school allows none here)." });
                        return;
                    }
                    const menu = new StringSelectMenuBuilder()
                        .setCustomId(`${NS}:spells:pickAdd:${charId}`)
                        .setPlaceholder("Pick a spell to add…")
                        .addOptions(avail.map(s => ({ value: String(s.id), label: `${s.name} (${s.element} ${s.mastery}, ${spellCost(s)} XP to memorize)`.slice(0, 100) })));
                    await editPanel(interaction, userId, { content: `**Add Spell** — shugenja memorize spells by spending XP = Mastery Level (you have ${store.xpOf(r.character)} XP).`, components: [new ActionRowBuilder().addComponents(menu)] });
                    return;
                }

                // Pick an owned spell to remove.
                if (id.startsWith(`${NS}:spells:remove:`)) {
                    await interaction.deferUpdate();
                    const charId = charIdOf(id);
                    const r = await resolveFor(interaction, userId, id);
                    if (!r) return;
                    const d = data();
                    const menu = new StringSelectMenuBuilder()
                        .setCustomId(`${NS}:spells:pickRemove:${charId}`)
                        .setPlaceholder("Pick a spell to remove…")
                        .addOptions((r.character.spells || []).slice(0, 25).map(s => ({ value: String(s.spell), label: String(s.spell).slice(0, 100) })));
                    await editPanel(interaction, userId, { content: "**Remove Spell** — pick one to unlearn.", components: [new ActionRowBuilder().addComponents(menu)] });
                    return;
                }

                // Manage a Nezumi Shaman's Name Magic spells (view / add / remove).
                if (/^ch:namemagic:[^:]+$/.test(id)) {
                    await interaction.deferUpdate();
                    const charId = charIdOf(id);
                    const r = await resolveFor(interaction, userId, id);
                    if (!r) return;
                    const d = data();
                    const c = r.character;
                    const max = nameMagicMaxFor(c);
                    const row = new ActionRowBuilder().addComponents(
                        new ButtonBuilder().setCustomId(`${NS}:namemagic:add:${charId}`).setLabel("+ Add Spell").setStyle(ButtonStyle.Primary).setDisabled((c.nameMagic || []).length >= max),
                        new ButtonBuilder().setCustomId(`${NS}:namemagic:remove:${charId}`).setLabel("Remove…").setStyle(ButtonStyle.Secondary).setDisabled((c.nameMagic || []).length === 0),
                        new ButtonBuilder().setCustomId(`${NS}:close`).setLabel("Cancel / Close").setStyle(ButtonStyle.Secondary)
                    );
                    await editPanel(interaction, userId, {
                        embeds: [new EmbedBuilder()
                            .setColor(0x7a1f1f)
                            .setTitle(`${c.name} — Name Magic (max ${max})`)
                            .setDescription(nameMagicSheet(c, d))],
                        components: [row],
                    });
                    return;
                }

                // Pick a Name Magic spell to add (costs XP = Mastery Level).
                if (id.startsWith(`${NS}:namemagic:add:`)) {
                    await interaction.deferUpdate();
                    const charId = charIdOf(id);
                    const r = await resolveFor(interaction, userId, id);
                    if (!r) return;
                    const d = data();
                    const max = nameMagicMaxFor(r.character);
                    const owned = new Set(r.character.nameMagic || []);
                    const avail = (d.nameMagic || [])
                        .filter(s => !owned.has(s.id))
                        .filter(s => (r.character.nameMagic || []).length < max)
                        .slice(0, 25);
                    if (!avail.length) {
                        await editPanel(interaction, userId, { content: "No Name Magic spells available to add (you may be at your max, or have learned them all)." });
                        return;
                    }
                    const menu = new StringSelectMenuBuilder()
                        .setCustomId(`${NS}:namemagic:pickAdd:${charId}`)
                        .setPlaceholder("Pick a Name Magic spell…")
                        .addOptions(avail.map(s => ({ value: String(s.id), label: `${s.name} (Name ${s.mastery}, ${s.mastery} XP)`.slice(0, 100) })));
                    await editPanel(interaction, userId, { content: `**Add Name Magic Spell** — costs XP = Mastery Level (you have ${store.xpOf(r.character)} XP; max ${max}).`, components: [new ActionRowBuilder().addComponents(menu)] });
                    return;
                }

                // Pick an owned Name Magic spell to remove.
                if (id.startsWith(`${NS}:namemagic:remove:`)) {
                    await interaction.deferUpdate();
                    const charId = charIdOf(id);
                    const r = await resolveFor(interaction, userId, id);
                    if (!r) return;
                    const d = data();
                    const menu = new StringSelectMenuBuilder()
                        .setCustomId(`${NS}:namemagic:pickRemove:${charId}`)
                        .setPlaceholder("Pick a Name Magic spell to remove…")
                        .addOptions((r.character.nameMagic || []).slice(0, 25).map(sid => {
                            const s = (d.nameMagic || []).find(x => x.id === sid);
                            return { value: String(sid), label: s ? s.name : l5r.humanizeId(sid) };
                        }));
                    await editPanel(interaction, userId, { content: "**Remove Name Magic Spell** — pick one to forget.", components: [new ActionRowBuilder().addComponents(menu)] });
                    return;
                }

                // Manage a Nezumi Rememberer's Memory Sticks (view / add / remove).
                if (/^ch:sticks:[^:]+$/.test(id)) {
                    await interaction.deferUpdate();
                    const charId = charIdOf(id);
                    const r = await resolveFor(interaction, userId, id);
                    if (!r) return;
                    const d = data();
                    const c = r.character;
                    const max = stickMaxFor(c);
                    const row = new ActionRowBuilder().addComponents(
                        new ButtonBuilder().setCustomId(`${NS}:sticks:add:${charId}`).setLabel("+ Add Stick").setStyle(ButtonStyle.Primary).setDisabled((c.memorySticks || []).length >= max),
                        new ButtonBuilder().setCustomId(`${NS}:sticks:remove:${charId}`).setLabel("Remove…").setStyle(ButtonStyle.Secondary).setDisabled((c.memorySticks || []).length === 0),
                        new ButtonBuilder().setCustomId(`${NS}:close`).setLabel("Cancel / Close").setStyle(ButtonStyle.Secondary)
                    );
                    await editPanel(interaction, userId, {
                        embeds: [new EmbedBuilder()
                            .setColor(0x7a1f1f)
                            .setTitle(`${c.name} — Memory Sticks (max ${max})`)
                            .setDescription(stickSheet(c, d))],
                        components: [row],
                    });
                    return;
                }

                // Pick a Memory Stick to add.
                if (id.startsWith(`${NS}:sticks:add:`)) {
                    await interaction.deferUpdate();
                    const charId = charIdOf(id);
                    const r = await resolveFor(interaction, userId, id);
                    if (!r) return;
                    const d = data();
                    const max = stickMaxFor(r.character);
                    const owned = new Set(r.character.memorySticks || []);
                    const avail = (d.memorySticks || [])
                        .filter(s => !owned.has(s.id))
                        .filter(s => (r.character.memorySticks || []).length < max)
                        .slice(0, 25);
                    if (!avail.length) {
                        await editPanel(interaction, userId, { content: "No Memory Sticks available to add (you may be at your max, or have them all)." });
                        return;
                    }
                    const menu = new StringSelectMenuBuilder()
                        .setCustomId(`${NS}:sticks:pickAdd:${charId}`)
                        .setPlaceholder("Pick a Memory Stick…")
                        .addOptions(avail.map(s => ({ value: String(s.id), label: `${s.name} (Mastery ${s.mastery}, TN ${s.tn})`.slice(0, 100) })));
                    await editPanel(interaction, userId, { content: `**Add Memory Stick** — a Rememberer may have up to ${max} active (Name Ring + School Rank).`, components: [new ActionRowBuilder().addComponents(menu)] });
                    return;
                }

                // Pick an owned Memory Stick to remove.
                if (id.startsWith(`${NS}:sticks:remove:`)) {
                    await interaction.deferUpdate();
                    const charId = charIdOf(id);
                    const r = await resolveFor(interaction, userId, id);
                    if (!r) return;
                    const d = data();
                    const menu = new StringSelectMenuBuilder()
                        .setCustomId(`${NS}:sticks:pickRemove:${charId}`)
                        .setPlaceholder("Pick a Memory Stick to remove…")
                        .addOptions((r.character.memorySticks || []).slice(0, 25).map(sid => {
                            const s = (d.memorySticks || []).find(x => x.id === sid);
                            return { value: String(sid), label: s ? s.name : l5r.humanizeId(sid) };
                        }));
                    await editPanel(interaction, userId, { content: "**Remove Memory Stick** — pick one to deactivate.", components: [new ActionRowBuilder().addComponents(menu)] });
                    return;
                }

                // Manage merits/flaws (advantages/disadvantages).
                if (/^ch:assets:[^:]+$/.test(id)) {
                    await interaction.deferUpdate();
                    const charId = charIdOf(id);
                    const r = await resolveFor(interaction, userId, id);
                    if (!r) return;
                    const c = r.character;
                    const d = data();
                    const meritName = (i2) => { const m = (d.merits || []).find(x => x.id === i2); return m ? `${m.name} (${assetCostLabel(c, d, m, "merit")})` : l5r.humanizeId(i2); };
                    const flawName = (i2) => { const m = (d.flaws || []).find(x => x.id === i2); return m ? `${m.name} (${assetCostLabel(c, d, m, "flaw")})` : l5r.humanizeId(i2); };
                    const lines = [];
                    lines.push(`**Merits (${(c.merits || []).length}):** ${(c.merits || []).length ? c.merits.map(meritName).join(", ") : "none"}`);
                    lines.push(`**Flaws (${(c.flaws || []).length}):** ${(c.flaws || []).length ? c.flaws.map(flawName).join(", ") : "none"}`);
                    const row = new ActionRowBuilder().addComponents(
                        new ButtonBuilder().setCustomId(`${NS}:assets:merits:${charId}`).setLabel("+ Advantage").setStyle(ButtonStyle.Primary),
                        new ButtonBuilder().setCustomId(`${NS}:assets:flaws:${charId}`).setLabel("+ Disadvantage").setStyle(ButtonStyle.Secondary),
                        new ButtonBuilder().setCustomId(`${NS}:assets:edit:${charId}`).setLabel("Remove…").setStyle(ButtonStyle.Danger),
                        new ButtonBuilder().setCustomId(`${NS}:close`).setLabel("Cancel / Close").setStyle(ButtonStyle.Secondary)
                    );
                    await editPanel(interaction, userId, { embeds: [charSheet(c)], content: `**Manage Advantages & Disadvantages**\n${lines.join("\n")}\n\n+ to add, Remove… to take one off.`, components: [row] });
                    return;
                }

                // Show merits picker to add (paginated).
                if (id.startsWith(`${NS}:assets:merits:`)) {
                    await interaction.deferUpdate();
                    const parts = id.split(":");
                    const cid = parts[3];
                    const page = Number(parts[4]) || 1;
                    const r = await resolveFor(interaction, userId, { charId: cid });
                    await renderAddMenu(
                        interaction,
                        r,
                        data(),
                        listCfg.merits,
                        `${NS}:assets:pickMerit:${cid}`,
                        "**Add Advantage** — pick one to add.",
                        (m) => `${m.name} (${m.type}) — ${assetCostLabel(r && r.character, data(), m, "merit")}`,
                        page,
                        `${NS}:assets:merits:${cid}`
                    );
                    return;
                }

                // Show flaws picker to add (paginated).
                if (id.startsWith(`${NS}:assets:flaws:`)) {
                    await interaction.deferUpdate();
                    const parts = id.split(":");
                    const cid = parts[3];
                    const page = Number(parts[4]) || 1;
                    const r = await resolveFor(interaction, userId, { charId: cid });
                    await renderAddMenu(
                        interaction,
                        r,
                        data(),
                        listCfg.flaws,
                        `${NS}:assets:pickFlaw:${cid}`,
                        "**Add Disadvantage** — pick one to add.",
                        (f) => `${f.name} (${f.type}) — ${assetCostLabel(r && r.character, data(), f, "flaw")}`,
                        page,
                        `${NS}:assets:flaws:${cid}`
                    );
                    return;
                }

                // Show current merits+flaws picker to remove.
                if (id.startsWith(`${NS}:assets:edit:`)) {
                    await interaction.deferUpdate();
                    const charId = id.split(":")[3];
                    const r = await resolveFor(interaction, userId, { charId });
                    if (!r) return;
                    const d = data();
                    const c = r.character;
                    const options = [];
                    (c.merits || []).forEach(mid => { const m = (d.merits || []).find(x => x.id === mid); options.push({ value: `m:${mid}`, label: `Remove Advantage: ${m ? m.name : mid}` }); });
                    (c.flaws || []).forEach(fid => { const f = (d.flaws || []).find(x => x.id === fid); options.push({ value: `f:${fid}`, label: `Remove Disadvantage: ${f ? f.name : fid}` }); });
                    if (!options.length) {
                        await editPanel(interaction, userId, { content: "This character has no merits or flaws to remove." });
                        return;
                    }
                    const menu = new StringSelectMenuBuilder()
                        .setCustomId(`${NS}:assets:remove:${charId}`)
                        .setPlaceholder("Pick one to remove…")
                        .addOptions(options.slice(0, 25));
                    await editPanel(interaction, userId, { content: "**Remove** — pick an advantage or disadvantage to take off the character.", components: [new ActionRowBuilder().addComponents(menu)] });
                    return;
                }

                // Request delete confirmation.
                if (id.startsWith(`${NS}:delete:`)) {
                    await interaction.deferUpdate();
                    const charId = charIdOf(id);
                    const r = await resolveFor(interaction, userId, id);
                    if (!r) return;
                    const row = new ActionRowBuilder().addComponents(
                        new ButtonBuilder().setCustomId(`${NS}:delconfirm:${charId}`).setLabel("Yes, delete").setStyle(ButtonStyle.Danger),
                        new ButtonBuilder().setCustomId(`${NS}:delcancel`).setLabel("Cancel").setStyle(ButtonStyle.Secondary)
                    );
                    await editPanel(interaction, userId, { content: `⚠️ Delete **${r.character.name}**? This cannot be undone.`, components: [row] });
                    return;
                }

                // Confirm and perform the deletion.
                if (id.startsWith(`${NS}:delconfirm:`)) {
                    await interaction.deferUpdate();
                    const charId = charIdOf(id);
                    const r = await resolveFor(interaction, userId, id);
                    if (!r) return;
                    const removed = store.remove(r.userId, charId);
                    const entry = panelMessages.get(String(userId));
                    const msg = entry && entry.msg;
                    if (msg) {
                        try { await msg.edit({ content: removed ? `🗑️ **${r.character.name}** deleted.` : "Could not delete that character." }); } catch {}
                        setTimeout(() => { try { msg.delete().catch(() => {}); } catch {} }, 2000);
                    }
                    return;
                }

                if (id === `${NS}:delcancel`) {
                    await interaction.deferUpdate();
                    // Return to the roster so the cancelled delete leaves the panel usable.
                    const chars = store.list(userId);
                    const activeId = store.getActive(userId);
                    const embed = new EmbedBuilder()
                        .setColor(0x7a1f1f)
                        .setTitle(`${panelOwnerName(userId)}'s Characters (${chars.length}/${MAX_CHARACTERS_PER_USER})`);
                    embed.setDescription(chars.length
                        ? chars.map(c => `**${c.id === activeId ? "★ " : ""}${c.name}** - ${c.clan || "?"} / ${c.family || "—"} / ${c.school || "—"}`).join("\n")
                        : "You have no characters yet.");
                    const row = new ActionRowBuilder().addComponents(
                        new ButtonBuilder().setCustomId(`${NS}:new`).setLabel("New Character").setStyle(ButtonStyle.Primary),
                        new ButtonBuilder().setCustomId(`${NS}:manage`).setLabel("Manage").setStyle(ButtonStyle.Secondary).setDisabled(chars.length === 0),
                        new ButtonBuilder().setCustomId(`${NS}:active`).setLabel("Set Active").setStyle(ButtonStyle.Secondary).setDisabled(chars.length === 0),
                        new ButtonBuilder().setCustomId(`${NS}:close`).setLabel("Cancel / Close").setStyle(ButtonStyle.Secondary)
                    );
                    await editPanel(interaction, userId, { embeds: [embed], components: [row] });
                    return;
                }

                // Dismiss the panel and cancel any pending creation state.
                if (id === `${NS}:close` || id === `${NS}:cancel`) {
                    clearPending(userId);
                    clearError(userId);
                    userScreens.delete(String(userId));
                    try { await interaction.deferUpdate(); } catch {}
                    try { await interaction.deleteReply(); } catch {}
                    return;
                }

                // Show error details/report modal so the user can describe an error and log which screen it occurred on.
                if (id === `${NS}:error:details`) {
                    const err = getError(userId);
                    const detectedScreen = (err && err.screen) || inferScreen(userId, interaction);
                    const modal = new ModalBuilder()
                        .setCustomId(`${NS}:error:report`)
                        .setTitle("Report Character Error");
                    modal.addComponents(new ActionRowBuilder().addComponents(
                        new TextInputBuilder()
                            .setCustomId(`${NS}:error:screen`)
                            .setLabel("Which screen did the error occur on?")
                            .setValue(String(detectedScreen || "unknown").slice(0, 50))
                            .setStyle(TextInputStyle.Short)
                            .setRequired(false)
                            .setMaxLength(50)
                    ));
                    modal.addComponents(new ActionRowBuilder().addComponents(
                        new TextInputBuilder()
                            .setCustomId(`${NS}:error:description`)
                            .setLabel("Describe the error (what happened?)")
                            .setPlaceholder("Describe what you clicked, selected, or expected to happen...")
                            .setStyle(TextInputStyle.Paragraph)
                            .setRequired(false)
                            .setMaxLength(1000)
                    ));
                    if (err && err.error) {
                        modal.addComponents(new ActionRowBuilder().addComponents(
                            new TextInputBuilder()
                                .setCustomId(`${NS}:error:recorded`)
                                .setLabel("Recorded error (auto-captured)")
                                .setValue(String(err.error).slice(0, 1000))
                                .setStyle(TextInputStyle.Paragraph)
                                .setRequired(false)
                                .setMaxLength(1000)
                        ));
                    }
                    await interaction.showModal(modal);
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

                // Player chose to spend XP during creation: open the XP modal.
                if (id === `${NS}:post:xp:yes`) {
                    const st = getState(userId);
                    if (!st || st.step !== "done") {
                        await interaction.reply({ content: "No post-creation flow is active.", ephemeral: true });
                        return;
                    }
                    await interaction.showModal(creationXpModal(st));
                    return;
                }

                // Player chose not to spend XP: go straight to the save screen.
                if (id === `${NS}:post:xp:no`) {
                    await interaction.deferUpdate();
                    const st = getState(userId);
                    if (!st || st.step !== "done") {
                        await editPanel(interaction, userId, { content: "No post-creation flow is active." });
                        return;
                    }
                    st.xpPrompted = true;
                    await renderSaveScreen(interaction, userId, st);
                    return;
                }

                await interaction.deferUpdate();

                const pageMatch = id.match(new RegExp(`^${NS}:create:page:(clan|family|school):(\\d+)$`));
                if (pageMatch) {
                    const st = getState(userId);
                    if (!st || (st.step !== "clan" && st.step !== "family" && st.step !== "school")) {
                        await editPanel(interaction, userId, {
                            content: "No matching selection is in progress for you.",
                        });
                        return;
                    }
                    const d = data();
                    if (!d.ok) {
                        clearPending(userId);
                        await editPanel(interaction, userId, { content: dataNotice() });
                        return;
                    }
                    st.page = Number(pageMatch[2]);
                    renderSelect(interaction, userId, st, d);
                    return;
                }

                // Post-creation pagination buttons.
                const postPageMatch = id.match(new RegExp(`^${NS}:post:page:(\\d+)$`));
                if (postPageMatch) {
                    const st = getState(userId);
                    if (!st || st.step !== "done") {
                        await editPanel(interaction, userId, { content: "No post-creation flow is active." });
                        return;
                    }
                    const d = data();
                    if (!d.ok) {
                        clearPending(userId);
                        await editPanel(interaction, userId, { content: dataNotice() });
                        return;
                    }
                    st.postPage = Number(postPageMatch[1]);
                    await renderPostCreation(interaction, userId, st, d);
                    return;
                }

                // Post-creation skip/save buttons.
                if (id === `${NS}:post:skip` || id === `${NS}:post:save`) {
                    const st = getState(userId);
                    if (!st || st.step !== "done") {
                        await editPanel(interaction, userId, { content: "No post-creation flow is active." });
                        return;
                    }
                    const d = data();
                    if (!d.ok) {
                        clearPending(userId);
                        await editPanel(interaction, userId, { content: dataNotice() });
                        return;
                    }
                    if (id === `${NS}:post:skip`) {
                        await advancePost(interaction, userId, st, d);
                    } else {
                        await persistCharacter(interaction, userId, st);
                    }
                    return;
                }

                await editPanel(interaction, userId, { content: "Unknown button." });
                return;
            }

            if (interaction.isStringSelectMenu()) {
                // Modal-open selects must respond with showModal() as the initial
                // response — they cannot be deferred first. Handle them here.
                // Variable-cost advantages/disadvantages open a cost modal — must
                // respond with showModal() before any defer.
                if (id.startsWith(`${NS}:assets:pickMerit:`) || id.startsWith(`${NS}:assets:pickFlaw:`)) {
                    const cid = id.split(":")[3];
                    try {
                        const r = await resolveFor(interaction, userId, { charId: cid });
                        if (!r) return;
                        const d = data();
                        const isMerit = id.startsWith(`${NS}:assets:pickMerit:`);
                        const item = ((isMerit ? d.merits : d.flaws) || []).find(x => x.id === (interaction.values && interaction.values[0]));
                        if (item && item.costModel === "variable") {
                            const modal = new ModalBuilder()
                                .setCustomId(`${NS}:assets:varCost:${cid}:${item.id}`)
                                .setTitle(`${item.name} — ${isMerit ? "Cost" : "XP granted"} (${item.min}-${item.max})`);
                            const input = new TextInputBuilder()
                                .setCustomId(`${NS}:assets:varCost:value`)
                                .setLabel(`Points (${item.min}-${item.max})`)
                                .setStyle(TextInputStyle.Short)
                                .setPlaceholder(String(item.min))
                                .setRequired(true);
                            modal.addComponents(new ActionRowBuilder().addComponents(input));
                            await interaction.showModal(modal);
                            return;
                        }
                        // Not variable: fall through to the deferred handler below.
                    } catch (err) {
                        console.error("assets pick error:", err);
                        await safeRespond(interaction, { content: "Something went wrong. Please try again." });
                        return;
                    }
                }

                if (id.startsWith(`${NS}:skills:pickEdit:`)) {
                    const charId = id.split(":")[3];
                    try {
                        const r = await resolveFor(interaction, userId, { charId });
                        if (!r) return;
                        const sid = interaction.values && interaction.values[0];
                        if (!sid) {
                            await safeRespond(interaction, { content: "No skill selected." });
                            return;
                        }
                        const spec = (r.character.skills || {})[sid] || { rank: 1, emphasis: null };
                        await interaction.showModal(skillEditModal(charId, sid, spec));
                    } catch (err) {
                        console.error("skills:pickEdit error:", err);
                        clearPending(userId);
                        await safeRespond(interaction, { content: "Something went wrong opening the skill editor. Please try again." });
                    }
                    return;
                }

                if (id.startsWith(`${NS}:skills:pickEmph:`)) {
                    const charId = id.split(":")[3];
                    try {
                        const r = await resolveFor(interaction, userId, { charId });
                        if (!r) return;
                        const sid = interaction.values && interaction.values[0];
                        if (!sid) {
                            await safeRespond(interaction, { content: "No skill selected." });
                            return;
                        }
                        const spec = (r.character.skills || {})[sid] || { rank: 1, emphasis: null };
                        const def = (data().skills || []).find(x => x.id === sid) || null;
                        await interaction.showModal(skillEmphasisModal(charId, sid, def, spec));
                    } catch (err) {
                        console.error("skills:pickEmph error:", err);
                        clearPending(userId);
                        await safeRespond(interaction, { content: "Something went wrong opening the emphasis editor. Please try again." });
                    }
                    return;
                }

                // Creation-flow and manage selects update the single in-progress message;
                // other selects keep their own ephemeral message.
                const isCreationSelect = id.startsWith(`${NS}:create:`) || id.startsWith(`${NS}:post:`) || id === `${NS}:manage:pick` || id === `${NS}:active:pick`;
                if (isCreationSelect) {
                    await interaction.deferUpdate();
                } else {
                    await interaction.deferReply({ ephemeral: true });
                }

                const st = getState(userId);
                const d = data();
                if (!d.ok) {
                    clearPending(userId);
                    await editPanel(interaction, userId, { content: dataNotice() });
                    return;
                }

                // Set the user's active/default character.
                if (id === `${NS}:active:pick`) {
                    const pickedId = interaction.values && interaction.values[0];
                    const ok = store.setActive(userId, pickedId);
                    if (!ok) {
                        await editPanel(interaction, userId, { content: "That character could not be set as active." });
                        return;
                    }
                    const char = store.get(userId, pickedId);
                    await editPanel(interaction, userId, { content: `★ **${char ? char.name : pickedId}** is now your active character.\nRoll it with \`${prefix}char:${char ? char.name : pickedId}:<Skill>\`.` });
                    return;
                }

                // Manage: show the selected character's sheet with Edit/Delete/Close.
                if (id === `${NS}:manage:pick`) {
                    const pickedId = interaction.values && interaction.values[0];
                    const r = resolveChar(userId, pickedId);
                    if (!r.ok) {
                        editPanel(interaction, userId, { content: r.reason });
                        return;
                    }
                    await editPanel(interaction, userId, { embeds: [charSheet(r.character)], components: rowAfterEdit(r.character.id, r.character) });
                    return;
                }

                // Apply a chosen advancement (alternate path or advanced school).
                if (id.startsWith(`${NS}:promote:pick:`)) {
                    const charId = id.split(":")[3];
                    const r = await resolveFor(interaction, userId, id);
                    if (!r) return;
                    const d = data();
                    const sel = interaction.values && interaction.values[0];
                    const [type, pid] = (sel || "").split(":");
                    const path = (d.schools || []).find(x => x.id === pid);
                    if (!path) {
                        await editPanel(interaction, userId, { content: "Path not found." });
                        return;
                    }
                    const paths = (r.character.paths || []).slice();
                    if (!paths.includes(pid)) paths.push(pid);
                    try {
                        const updated = store.update(r.userId, charId, { paths });
                        // Apply the path's techniques (replace/append school techs at that rank).
                        const techs = updated.techs || [];
                        const tRank = pathRank(path);
                        const remaining = techs.filter(t => Number(t.rank) !== tRank);
                        for (const t of (path.techs || [])) remaining.push(t);
                        const updated2 = store.update(r.userId, charId, { techs: remaining });
                        await editPanel(interaction, userId, {
                            embeds: [charSheet(updated2)],
                            components: rowAfterEdit(charId, updated2),
                            content: `✅ Took **${type === "adv" ? "Advanced School" : "Alternate Path"}: ${path.name}**.`,
                        });
                    } catch (err) {
                        await editPanel(interaction, userId, { content: `❌ ${(err && err.message) || err}` });
                    }
                    return;
                }

                // Add a chosen advantage.
                if (id.startsWith(`${NS}:skills:pickAdd:`)) {
                    const cid = id.split(":")[3];
                    await applyAddItem(interaction, userId, (await resolveFor(interaction, userId, { charId: cid })), cid, data(), listCfg.skills);
                    return;
                }

                if (id.startsWith(`${NS}:katas:pickAdd:`)) {
                    const cid = id.split(":")[3];
                    await applyAddItem(interaction, userId, (await resolveFor(interaction, userId, { charId: cid })), cid, data(), listCfg.katas);
                    return;
                }

                if (id.startsWith(`${NS}:katas:pickRemove:`)) {
                    const cid = id.split(":")[3];
                    await applyRemoveItem(interaction, userId, (await resolveFor(interaction, userId, { charId: cid })), cid, data(), listCfg.katas);
                    return;
                }

                if (id.startsWith(`${NS}:kiho:pickAdd:`)) {
                    const cid = id.split(":")[3];
                    await applyAddItem(interaction, userId, (await resolveFor(interaction, userId, { charId: cid })), cid, data(), listCfg.kiho);
                    return;
                }

                if (id.startsWith(`${NS}:kiho:pickRemove:`)) {
                    const cid = id.split(":")[3];
                    await applyRemoveItem(interaction, userId, (await resolveFor(interaction, userId, { charId: cid })), cid, data(), listCfg.kiho);
                    return;
                }

                if (id.startsWith(`${NS}:spells:pickAdd:`)) {
                    const cid = id.split(":")[3];
                    await applyAddItem(interaction, userId, (await resolveFor(interaction, userId, { charId: cid })), cid, data(), listCfg.spells);
                    return;
                }

                if (id.startsWith(`${NS}:spells:pickRemove:`)) {
                    const cid = id.split(":")[3];
                    await applyRemoveItem(interaction, userId, (await resolveFor(interaction, userId, { charId: cid })), cid, data(), listCfg.spells);
                    return;
                }

                if (id.startsWith(`${NS}:namemagic:pickAdd:`)) {
                    const cid = id.split(":")[3];
                    await applyAddItem(interaction, userId, (await resolveFor(interaction, userId, { charId: cid })), cid, data(), listCfg.namemagic);
                    return;
                }

                if (id.startsWith(`${NS}:namemagic:pickRemove:`)) {
                    const cid = id.split(":")[3];
                    await applyRemoveItem(interaction, userId, (await resolveFor(interaction, userId, { charId: cid })), cid, data(), listCfg.namemagic);
                    return;
                }

                if (id.startsWith(`${NS}:sticks:pickAdd:`)) {
                    const cid = id.split(":")[3];
                    await applyAddItem(interaction, userId, (await resolveFor(interaction, userId, { charId: cid })), cid, data(), listCfg.sticks);
                    return;
                }

                if (id.startsWith(`${NS}:sticks:pickRemove:`)) {
                    const cid = id.split(":")[3];
                    await applyRemoveItem(interaction, userId, (await resolveFor(interaction, userId, { charId: cid })), cid, data(), listCfg.sticks);
                    return;
                }

                // Normal (fixed-cost) advantage/disadvantage picks; servant
                // shows its type menu. Variable items were handled pre-defer.
                if (id.startsWith(`${NS}:assets:pickMerit:`) || id.startsWith(`${NS}:assets:pickFlaw:`)) {
                    const cid = id.split(":")[3];
                    const r = await resolveFor(interaction, userId, { charId: cid });
                    if (!r) return;
                    const d = data();
                    const isMerit = id.startsWith(`${NS}:assets:pickMerit:`);
                    const item = ((isMerit ? d.merits : d.flaws) || []).find(x => x.id === (interaction.values && interaction.values[0]));
                    if (isMerit && item && item.costModel === "servantTypes") {
                        const menu = new StringSelectMenuBuilder()
                            .setCustomId(`${NS}:assets:servantType:${cid}`)
                            .setPlaceholder("Pick a servant type…")
                            .addOptions((item.types || []).map(t => {
                                const cost = servantCost(r.character, item, t.id);
                                return { value: t.id, label: `${t.name} — ${cost} XP`.slice(0, 100), description: `${t.ability}${cost < item.base ? " (clan discount)" : ""}`.slice(0, 100) };
                            }));
                        await editPanel(interaction, userId, { content: `**${item.name}** — pick a servant type.`, components: [new ActionRowBuilder().addComponents(menu)] });
                        return;
                    }
                    await applyAddItem(interaction, userId, r, cid, d, isMerit ? listCfg.merits : listCfg.flaws);
                    return;
                }

                // Servant type chosen: charge base minus clan discount.
                if (id.startsWith(`${NS}:assets:servantType:`)) {
                    const cid = id.split(":")[3];
                    const r = await resolveFor(interaction, userId, { charId: cid });
                    if (!r) return;
                    const d = data();
                    const item = (d.merits || []).find(x => x.id === "servant");
                    const typeId = interaction.values && interaction.values[0];
                    const cost = servantCost(r.character, item, typeId);
                    await applyAddItem(interaction, userId, r, cid, d, listCfg.merits, cost, "servant");
                    return;
                }

                // Remove a chosen advantage/disadvantage.
                if (id.startsWith(`${NS}:assets:remove:`)) {
                    const charId = id.split(":")[3];
                    const r = await resolveFor(interaction, userId, { charId });
                    if (!r) return;
                    const sel = interaction.values && interaction.values[0];
                    const type = sel.charAt(0);
                    const aid = sel.slice(2);
                    const patch = {};
                    if (type === "m") patch.merits = (r.character.merits || []).filter(x => x !== aid);
                    else patch.flaws = (r.character.flaws || []).filter(x => x !== aid);
                    try {
                        const updated = store.update(r.userId, charId, patch);
                        await editPanel(interaction, userId, { embeds: [charSheet(updated)], components: rowAfterEdit(charId, updated) });
                    } catch (err) {
                        await editPanel(interaction, userId, { content: `❌ ${(err && err.message) || err}` });
                    }
                    return;
                }

                // Post-creation: picking a skill/spell candidate for the current slot.
                if (st && st.step === "done" && id === `${NS}:post:pick`) {
                    const slot = (st.queue || [])[st.queueIndex || 0];
                    if (!slot) {
                        editPanel(interaction, userId, { content: "No pending post-creation slot." });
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
                    await renderPostCreation(interaction, userId, st, d);
                    return;
                }

                if (!st || (st.step !== "clan" && st.step !== "family" && st.step !== "school")) {
                    await editPanel(interaction, userId, {
                        content: "No character creation is in progress.\nPress **New Character** on `~character` to start.",
                    });
                    return;
                }

                const value = interaction.values && interaction.values[0];

                if (id.startsWith(`${NS}:create:clan`)) {
                    const clan = d.clans.find(c => c.id === value);
                    if (!clan) {
                        clearPending(userId);
                        await editPanel(interaction, userId, { content: "That clan is no longer in the data. Creation cancelled." });
                        return;
                    }
                    st.clanId = clan.id;
                    st.clanName = clan.name;
                    st.page = 1;

                    // Ask whether to roll on the clan's Heritage table.
                    const heritageTable = l5r.heritageTableForClan(d, clan.id);
                    if (heritageTable) {
                        st.step = "heritage";
                        setScreen(userId, "heritage");
                        const row = new ActionRowBuilder().addComponents(
                            new ButtonBuilder().setCustomId(`${NS}:heritage:roll`).setLabel("Roll Heritage").setStyle(ButtonStyle.Primary),
                            new ButtonBuilder().setCustomId(`${NS}:heritage:skip`).setLabel("Skip").setStyle(ButtonStyle.Secondary),
                            cancelButton()
                        );
                        await editPanel(interaction, userId, {
                            content: `**${clan.name}** selected.\nDo you want to roll on the **${clan.name} Heritage Table**? It can shape your character's past (a single roll, before spending XP).`,
                            components: [row],
                        });
                        return;
                    }

                    if (l5r.familiesForClan(d, clan.id).length === 0) {
                        st.familyId = null;
                        st.familyName = null;
                        st.step = "school";
                    } else {
                        st.step = "family";
                    }

                    if (st.step === "school" && l5r.basicSchoolsForClan(d, clan.id).length === 0) {
                        clearPending(userId);
                        await editPanel(interaction, userId, {
                            content: `The **${clan.name}** clan has no basic schools in the data yet.\nStart over: \`~character\` → **New Character** → pick another clan.`,
                        });
                        return;
                    }
                    renderSelect(interaction, userId, st, d);
                    return;
                }

                if (id === `${NS}:create:family`) {
                    const fam = l5r.familiesForClan(d, st.clanId).find(f => f.id === value);
                    if (!fam) {
                        clearPending(userId);
                        await editPanel(interaction, userId, { content: "That family is no longer in the data. Creation cancelled." });
                        return;
                    }
                    st.familyId = fam.id;
                    st.familyName = fam.name;
                    st.step = "school";
                    st.page = 1;
                    if (l5r.basicSchoolsForClan(d, st.clanId).length === 0) {
                        clearPending(userId);
                        await editPanel(interaction, userId, {
                            content: `No basic schools are listed for the **${st.clanName}** clan.\nStart over: \`~character\` → **New Character** → pick another clan.`,
                        });
                        return;
                    }
                    renderSelect(interaction, userId, st, d);
                    return;
                }

                const TRAIT_TO_ATTRIBUTE = {
                    "stamina": "stamina",
                    "willpower": "willpower",
                    "reflexes": "reflexes",
                    "awareness": "awareness",
                    "strength": "strength",
                    "perception": "perception",
                    "agility": "agility",
                    "intelligence": "intelligence",
                };

                if (id === `${NS}:create:school`) {
                    setScreen(userId, "school");
                    const sch = l5r.basicSchoolsForClan(d, st.clanId).find(s => s.id === value);
                    if (!sch) {
                        clearPending(userId);
                        await editPanel(interaction, userId, { content: "That school is no longer in the data. Creation cancelled." });
                        return;
                    }
                    st.schoolId = sch.id;
                    st.schoolName = sch.name;
                    // Apply school trait bonus: +1 to the associated attribute
                    const traitKey = sch.trait ? String(sch.trait).toLowerCase() : "";
                    if (traitKey && TRAIT_TO_ATTRIBUTE[traitKey]) {
                        const attrKey = TRAIT_TO_ATTRIBUTE[traitKey];
                        // Initialize attribute if not set, then add bonus
                        if (st.attributes === undefined) st.attributes = {};
                        st.attributes[attrKey] = (st.attributes[attrKey] || STARTING_ATTRIBUTE) + 1;
                        if (st.attributes[attrKey] > MAX_ATTRIBUTE) st.attributes[attrKey] = MAX_ATTRIBUTE;
                    }
                    // startPostCreationUI owns the single reply for this interaction.
                    try {
                        await startPostCreationUI(interaction, userId, st);
                    } catch (err) {
                        trackError(userId, err, "school selection → post-creation", "school");
                        clearPending(userId);
                        await editPanel(interaction, userId, { content: `❌ Error advancing past school selection: ${err.message}` });
                    }
                    return;
                }
            }

            if (interaction.isModalSubmit()) {
                // Variable-cost advantage/disadvantage: charge/grant the entered XP.
                if (id.startsWith(`${NS}:assets:varCost:`)) {
                    await interaction.deferUpdate();
                    const parts = id.split(":");
                    const cid = parts[3];
                    const itemId = parts[4];
                    const r = await resolveFor(interaction, userId, { charId: cid });
                    if (!r) return;
                    const d = data();
                    const item = (d.merits || []).find(x => x.id === itemId) || (d.flaws || []).find(x => x.id === itemId);
                    if (!item) { await editPanel(interaction, userId, { content: "Unknown advantage/disadvantage." }); return; }
                    const rawVal = Number(String(interaction.fields.getTextInputValue(`${NS}:assets:varCost:value`) || "").trim());
                    if (!Number.isInteger(rawVal) || rawVal < item.min || rawVal > item.max) {
                        await editPanel(interaction, userId, { content: `Cost must be a whole number from ${item.min} to ${item.max}.` });
                        return;
                    }
                    const cfg = (d.merits || []).some(x => x.id === itemId) ? listCfg.merits : listCfg.flaws;
                    const cost = cfg === listCfg.flaws ? -rawVal : rawVal;
                    await applyAddItem(interaction, userId, r, cid, d, cfg, cost, itemId);
                    return;
                }

                // Free-text custom skill submitted from a post-creation skill slot.
                if (id === `${NS}:post:custom:skill`) {
                    await interaction.deferUpdate();
                    const st = getState(userId);
                    if (!st || st.step !== "done") {
                        editPanel(interaction, userId, { content: "No post-creation flow is active." });
                        return;
                    }
                    const d = data();
                    if (!d.ok) {
                        clearPending(userId);
                        editPanel(interaction, userId, { content: dataNotice() });
                        return;
                    }
                    const slot = (st.queue || [])[st.queueIndex || 0];
                    if (!slot || slot.kind !== "skill") {
                        editPanel(interaction, userId, { content: "This slot is no longer a skill slot. Skipping it." });
                        await advancePost(interaction, userId, st, d);
                        return;
                    }
                    const rawName = interaction.fields.getTextInputValue(`${NS}:post:custom:name`).trim();
                    if (!rawName) {
                        editPanel(interaction, userId, { content: "You must enter a skill name. Try again." });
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
                            editPanel(interaction, userId, {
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

                    await advancePost(interaction, userId, st, d);
                    return;
                }

                // XP spend during creation: apply to pending state, then save.
                if (id === `${NS}:post:xp:submit`) {
                    await interaction.deferUpdate();
                    const st = getState(userId);
                    if (!st || st.step !== "done") {
                        editPanel(interaction, userId, { content: "No post-creation flow is active." });
                        return;
                    }
                    const d = data();
                    if (!d.ok) {
                        clearPending(userId);
                        editPanel(interaction, userId, { content: dataNotice() });
                        return;
                    }
                    const f = interaction.fields;
                    const results = [];
                    st.attributes = st.attributes || {};
                    st.skills = st.skills || {};
                    st.xp = (st.xp != null ? st.xp : 40);
                    let xpBefore = st.xp;

                    // Spend XP on traits/void.
                    for (const t of xpParseTraits(f.getTextInputValue(`${NS}:xp:trait`))) {
                        const cost = t.attr === "void"
                            ? CharacterStore.voidCost(st.void != null ? st.void : 2, t.rank)
                            : CharacterStore.traitCost(st.attributes[t.attr] != null ? st.attributes[t.attr] : 2, t.rank);
                        if (cost <= 0) { results.push(`❌ ${t.attr} already at ${t.rank}`); continue; }
                        if (cost > st.xp) { results.push(`❌ ${t.attr} → ${t.rank}: needs ${cost} XP, have ${st.xp}`); continue; }
                        if (t.attr === "void") st.void = t.rank;
                        else st.attributes[t.attr] = t.rank;
                        st.xp -= cost;
                        results.push(`▲ ${t.attr} → ${t.rank}`);
                    }

                    // Spend XP on a skill.
                    const sk = xpParseSkill(f.getTextInputValue(`${NS}:xp:skill`), d);
                    if (sk && sk.error) results.push(`❌ ${sk.error}`);
                    else if (sk) {
                        const base = st.skills[sk.skillId] || { rank: 0 };
                        const cost = CharacterStore.skillCost(base.rank || 0, sk.rank);
                        if (cost > st.xp) results.push(`❌ ${sk.skillId}: needs ${cost} XP, have ${st.xp}`);
                        else {
                            st.skills[sk.skillId] = { rank: sk.rank, emphasis: null };
                            st.xp -= cost;
                            const def = (d.skills || []).find(x => x.id === sk.skillId);
                            results.push(`▲ ${def ? def.name : sk.skillId} → ${sk.rank}`);
                        }
                    }

                    const spent = xpBefore - st.xp;
                    const lines = results.length ? results.join("\n") : "_(nothing changed — leave a field empty to skip it)_";
                    st.xpSpendResult = `**XP spent: ${spent}**\n${lines}`;
                    st.xpPrompted = true;
                    await renderSaveScreen(interaction, userId, st);
                    return;
                }

                // XP advancement modal submit: spend XP on traits/skills (edits the panel).
                if (id.startsWith(`${NS}:xp:`)) {
                    await interaction.deferUpdate();
                    const charId = charIdOf(id);
                    const r = await resolveFor(interaction, userId, id);
                    if (!r) return;
                    const d = data();
                    const f = interaction.fields;
                    const results = [];
                    let updated = r.character;
                    const xpBefore = store.xpOf(updated);

                    // Spend XP on traits/void first.
                    const traitRequests = xpParseTraits(f.getTextInputValue(`${NS}:xp:trait`));
                    for (const t of traitRequests) {
                        try {
                            updated = store.spendXpTrait(r.userId, charId, t.attr, t.rank);
                            results.push(`▲ ${t.attr} → ${t.rank}`);
                        } catch (err) {
                            results.push(`❌ ${t.attr} → ${t.rank}: ${(err && err.message) || err}`);
                        }
                    }

                    // Spend XP on a skill.
                    const sk = xpParseSkill(f.getTextInputValue(`${NS}:xp:skill`), d);
                    if (sk && sk.error) results.push(`❌ ${sk.error}`);
                    else if (sk) {
                        try {
                            updated = store.spendXpSkill(r.userId, charId, sk.skillId, sk.rank);
                            const def = (d.skills || []).find(x => x.id === sk.skillId);
                            results.push(`▲ ${def ? def.name : sk.skillId} → ${sk.rank}`);
                        } catch (err) {
                            results.push(`❌ ${sk.skillId}: ${(err && err.message) || err}`);
                        }
                    }

                    const xpNow = store.xpOf(updated);
                    const spent = xpBefore - xpNow;
                    const lines = results.length ? results.join("\n") : "_(nothing changed — leave a field empty to skip it)_";
                    await editPanel(interaction, userId, {
                        embeds: [charSheet(updated)],
                        components: rowAfterEdit(charId, updated),
                        content: spent > 0
                            ? `✅ Spent **${spent} XP**.\n${lines}`
                            : `No XP spent.\n${lines}`,
                    });
                    return;
                }

                // Edit modal submit: apply attribute/stat edits (charging XP for increases), then offer Wounds & Money button.
                if (id.startsWith(`${NS}:edit:`)) {
                    await interaction.deferUpdate();
                    const charId = charIdOf(id);
                    const r = await resolveFor(interaction, userId, id);
                    if (!r) return;
                    const f = interaction.fields;
                    const attrRes = parseAttrs(f.getTextInputValue(`${NS}:edit:attrs`));
                    if (!attrRes.ok) {
                        await safeRespond(interaction, { content: `❌ ${attrRes.error}`, ephemeral: true });
                        return;
                    }

                    const curAttrs = r.character.attributes || {};
                    const curVoid = Number(r.character.void) || 0;
                    const curXp = store.xpOf(r.character);
                    const traitSpends = [];
                    const lowerAttrs = {};
                    let lowerVoid;
                    let totalCost = 0;

                    for (const [k, newRank] of Object.entries(attrRes.patch || {})) {
                        const curRank = Number(curAttrs[k]) || 0;
                        if (newRank > curRank) {
                            totalCost += CharacterStore.traitCost(curRank, newRank);
                            traitSpends.push({ attr: k, rank: newRank });
                        } else {
                            lowerAttrs[k] = newRank;
                        }
                    }
                    if (attrRes.voidPatch !== undefined) {
                        if (attrRes.voidPatch > curVoid) {
                            totalCost += CharacterStore.voidCost(curVoid, attrRes.voidPatch);
                            traitSpends.push({ attr: "void", rank: attrRes.voidPatch });
                        } else {
                            lowerVoid = attrRes.voidPatch;
                        }
                    }
                    if (totalCost > curXp) {
                        await safeRespond(interaction, {
                            content: `❌ Not enough XP for those attribute increases (needs **${totalCost} XP**, you have **${curXp} XP**).`,
                            ephemeral: true,
                        });
                        return;
                    }

                    const honor = Number(f.getTextInputValue(`${NS}:edit:honor`));
                    const glory = Number(f.getTextInputValue(`${NS}:edit:glory`));
                    const infamy = Number(f.getTextInputValue(`${NS}:edit:infamy`));
                    const taint = Number(f.getTextInputValue(`${NS}:edit:taint`));
                    const patch = {};
                    if (Object.keys(lowerAttrs).length) patch.attributes = lowerAttrs;
                    if (lowerVoid !== undefined) patch.void = lowerVoid;
                    if (Number.isFinite(honor) && honor >= 0) patch.honor = honor;
                    if (Number.isFinite(glory) && glory >= 0) patch.glory = glory;
                    if (Number.isFinite(infamy) && infamy >= 0) patch.infamy = infamy;
                    if (Number.isInteger(taint) && taint >= 0) patch.taint = taint;

                    let updated = r.character;
                    try {
                        for (const s of traitSpends) {
                            updated = store.spendXpTrait(r.userId, charId, s.attr, s.rank);
                        }
                        if (Object.keys(patch).length) {
                            updated = store.update(r.userId, charId, patch);
                        }
                    } catch (err) {
                        await safeRespond(interaction, { content: `❌ ${(err && err.message) || err}`, ephemeral: true });
                        return;
                    }
                    const spent = curXp - store.xpOf(updated);
                    const xpNote = spent > 0 ? ` (−${spent} XP; ${store.xpOf(updated)} XP left)` : "";
                    // Discord does not allow opening a second modal directly from a modal submit,
                    // so show the updated sheet where the Wounds & Money button is available.
                    await editPanel(interaction, userId, {
                        embeds: [charSheet(updated)],
                        components: rowAfterEdit(charId, updated),
                        content: `✅ **${updated.name}** stats updated${xpNote}. Click **Wounds & Money** to edit wounds or koku/bu/zeni.`,
                    });
                    return;
                }

                // Wounds/money modal submit: apply wounds and money.
                if (id.startsWith(`${NS}:editdetails:`)) {
                    await interaction.deferUpdate();
                    const charId = charIdOf(id);
                    const r = await resolveFor(interaction, userId, id);
                    if (!r) return;
                    const f = interaction.fields;
                    const wounds = Number(f.getTextInputValue(`${NS}:edit:wounds`));
                    const money = String(f.getTextInputValue(`${NS}:edit:money`) || "").trim().split(":").map(Number);
                    const patch = {};
                    if (Number.isInteger(wounds) && wounds >= 0) patch.wounds = wounds;
                    if (money.length && Number.isInteger(money[0])) patch.money = { koku: money[0] || 0, bu: money[1] || 0, zeni: money[2] || 0, fu: money[3] || 0 };

                    let updated;
                    try {
                        updated = store.update(r.userId, charId, patch);
                    } catch (err) {
                        editPanel(interaction, userId, { content: `❌ ${(err && err.message) || err}` });
                        return;
                    }
                    await editPanel(interaction, userId, {
                        embeds: [charSheet(updated)],
                        components: rowAfterEdit(charId, updated),
                        content: `✅ **${updated.name}** updated.`,
                    });
                    return;
                }

                // Emphasis modal submit: buy the emphasis for EMPHASIS_XP_COST XP.
                if (id.startsWith(`${NS}:skills:emphModal:`)) {
                    const deferred = await safeDefer(interaction, { ephemeral: true });
                    if (!deferred) {
                        await safeRespond(interaction, { content: "Failed to acknowledge interaction. Please try again." });
                        return;
                    }
                    const parts = id.split(":");
                    const charId = parts[3];
                    const sid = parts[4];
                    const r = await resolveFor(interaction, userId, { charId });
                    if (!r) return;
                    const text = interaction.fields.getTextInputValue(`${NS}:skills:emphasis`).trim();
                    try {
                        const updated = store.spendXpEmphasis(r.userId, charId, sid, text);
                        await interaction.editReply({
                            embeds: [charSheet(updated)],
                            components: rowAfterEdit(charId, updated),
                            content: `✅ **${l5r.humanizeId(sid)}** now has the **${text}** emphasis (−${EMPHASIS_XP_COST} XP; ${store.xpOf(updated)} XP left).`,
                        });
                    } catch (err) {
                        console.error("skills:emphModal error:", err);
                        try { await interaction.editReply({ content: `❌ ${(err && err.message) || err}` }); } catch {}
                    }
                    return;
                }

                // Skill edit modal submit: raise rank (consuming XP), lower rank, or remove (rank 0).
                if (id.startsWith(`${NS}:skills:editModal:`)) {
                    const deferred = await safeDefer(interaction, { ephemeral: true });
                    if (!deferred) {
                        await safeRespond(interaction, { content: "Failed to acknowledge interaction. Please try again." });
                        return;
                    }
                    const parts = id.split(":");
                    const charId = parts[3];
                    const sid = parts[4];
                    if (!charId || !sid) {
                        await interaction.editReply({ content: "Invalid modal ID format." });
                        return;
                    }
                    try {
                        const r = await resolveFor(interaction, userId, { charId });
                        if (!r) return;
                        const f = interaction.fields;
                        const rankInput = f.getTextInputValue(`${NS}:skills:rank`);
                        const rank = Number(rankInput);
                        if (!Number.isInteger(rank) || rank < 0 || rank > 10) {
                            await interaction.editReply({ content: "Rank must be an integer 0-10 (0 removes the skill)." });
                            return;
                        }
                        const skills = { ...(r.character.skills || {}) };
                        const curRank = Number((skills[sid] && skills[sid].rank) || 0);
                        let updated;
                        let msg;
                        if (rank > curRank) {
                            const xpBefore = store.xpOf(r.character);
                            updated = store.spendXpSkill(r.userId, charId, sid, rank);
                            const spent = xpBefore - store.xpOf(updated);
                            msg = `✅ **${l5r.humanizeId(sid)}** raised to rank **${rank}** (−${spent} XP; ${store.xpOf(updated)} XP left).`;
                        } else {
                            if (rank <= 0) delete skills[sid];
                            else skills[sid] = { rank, emphasis: (skills[sid] && skills[sid].emphasis) || null };
                            updated = store.update(r.userId, charId, { skills });
                            msg = rank <= 0
                                ? `✅ **${l5r.humanizeId(sid)}** removed.`
                                : `✅ **${l5r.humanizeId(sid)}** set to rank **${rank}**.`;
                        }
                        await interaction.editReply({
                            embeds: [charSheet(updated)],
                            components: rowAfterEdit(charId, updated),
                            content: msg,
                        });
                    } catch (err) {
                        console.error("skills:editModal error:", err);
                        try { await interaction.editReply({ content: `❌ ${(err && err.message) || err}` }); } catch {}
                    }
                    return;
                }

                // Error report modal submission: user describes what happened.
                if (id === `${NS}:error:report`) {
                    await interaction.deferReply({ ephemeral: true });
                    const err = getError(userId);
                    const description = interaction.fields.getTextInputValue(`${NS}:error:description`).trim();
                    const screen = interaction.fields.getTextInputValue(`${NS}:error:screen`).trim() || (err && err.screen) || getScreen(userId) || "unknown";
                    let recordedError = "";
                    try {
                        recordedError = interaction.fields.getTextInputValue(`${NS}:error:recorded`).trim();
                    } catch {}
                    const report = {
                        userId,
                        username: (interaction.user && interaction.user.username) || undefined,
                        screen,
                        error: (err && err.error) || recordedError || "No tracked error",
                        context: err ? err.context : "User-initiated report",
                        description,
                        time: Date.now(),
                        timestamp: new Date().toISOString(),
                        stack: err && err.stack ? err.stack : undefined,
                    };
                    console.error("[CHARACTER ERROR REPORT]", JSON.stringify(report, null, 2));
                    appendErrorLog("report", report);
                    clearError(userId);
                    const descNote = description ? `\n**Your description:** ${description.slice(0, 500)}` : "";
                    await interaction.editReply({
                        content: `✅ Error report logged for screen **${screen}**. Thank you for helping improve the bot!${descNote}`,
                    });
                    return;
                }

                if (id !== `${NS}:create:name`) return;

                // Acknowledge the modal without spawning a message; the creation flow
                // edits a single message from here on.
                await interaction.deferUpdate();
                const st = getState(userId);
                if (!st || st.step !== "name") {

                    editPanel(interaction, userId, {
                        content: "No character creation is in progress.\nPress **New Character** on `~character` to start.",
                    });
                    return;
                }

                const chk = checkName(userId, interaction.fields.getTextInputValue(`${NS}:name`));
                if (!chk.ok) {
                    clearPending(userId);
                    editPanel(interaction, userId, {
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
                    editPanel(interaction, userId, { content: dataNotice() });
                    return;
                }
                if (d.clans.length === 0) {
                    clearPending(userId);
                    editPanel(interaction, userId, { content: "No clans in the L5R data. Creation cancelled." });
                    return;
                }
                try {
                    renderSelect(interaction, userId, st, d);
                } catch (e) {
                    console.error("renderSelect threw:", e.stack || e.message);
                    throw e;
                }
                return;
            }

            // Post-creation (`post:pick`, `post:skip`, `post:save`, `post:page:<n>`)
            // is handled by the button + string-select handlers above.

        } catch (err) {
            const screen = inferScreen(userId, interaction);
            trackError(userId, err, `interaction:${id}`, screen, interaction);
            clearPending(userId);
            if (interaction.deferred && !interaction.replied && panelMessages.has(userId)) {
                await editPanel(interaction, userId, {
                    content: "Something went wrong handling that action. Click **⚠️ Error Details** to describe what happened, or **Close** to start over.",
                });
            } else {
                await safeRespond(interaction, {
                    content: `⚠️ Something went wrong on screen **${screen}**: ${err && err.message ? err.message : err}\nClick **⚠️ Error Details** to describe the error, or try again.`,
                    ephemeral: true,
                });
            }
        }
    });
};
