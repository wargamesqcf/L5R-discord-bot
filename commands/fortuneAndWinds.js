const {
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle,
    ActionRowBuilder,
} = require("discord.js");
const { parseCurrency, formatCurrency, FU_PER_KOKU, FU_PER_BU, FU_PER_ZENI } = require("../currency");
const { CharacterStore, DEFAULT_STARTING_BALANCE_FU } = require("../characterStore");
const { FortuneAndWindsTable, SIDE_BET_INFO } = require("../fortuneTable");
const { loadL5RData } = require("../characterData");

const RULES_TEXT = [
    "**Fortunes and Winds — Rules & Payouts**",
    "**Standard Bet (+ Bet for Lord Moon):** Lay down a bet and an equal amount *for Lord Moon*. Win on **Roll 1** pays **double** the listed hand odds; Roll 2–3 pays normal odds. Missing after 3 rolls loses your Standard Bet (you keep your Lord Moon bet). Rolling **Moon** (`月`) loses **both** bets immediately.",
    "",
    "**Winning Combinations:**",
    "• **Fortunes and Winds** (`北 North` `東 East` `西 West` `南 South` `運 Fortunes`) — **4 to 1**",
    "• **The Lady's Breath** (`北 North` `東 East` `西 West` `南 South` `陽 Sun`) — **4 to 1**",
    "• **Empty Winds** (`北 North` `東 East` `西 West` `南 South` `空 Void`) — **2 to 1**",
    "• **Shinsei's Blessing** (`土 Earth` `水 Water` `火 Fire` `風 Air` `空 Void`) — **2 to 1**",
    "• **The Lady's Tears** (`土 Earth` `水 Water` `火 Fire` `風 Air` `陽 Sun`) — **2 to 1**",
    "• **Seven Thunders** (`土 Earth` `水 Water` `火 Fire` `風 Air` `運 Fortunes`) — **1 to 1**",
    "",
    "**Side Bets (non-shooters only, no Lord Moon bet required):**",
    "• **Daikoku's Belly — Win:** Bet **2 to win 3** that the shooter wins.",
    "• **Daikoku's Belly — Lose:** Bet **3 to win 2** that the shooter loses.",
    "• **Lady Sun's Tea — 3 Rolls:** Bet **1 to win 1** that the shooter makes all 3 rolls.",
    "• **Hungry Moon — Fewer:** Bet **1 to win 1** that the shooter makes 1–2 rolls *(Push if Fortunes and Winds appears on Roll 1 or 2)*.",
    "",
    "**Rokugan Currency:** `1 Koku` = `5 Bu` = `50 Zeni` = `500 Fu` (`1 Bu` = `10 Zeni` = `100 Fu`, `1 Zeni` = `10 Fu`).",
].join("\n");

const SIDE_ZONE_ALIASES = {
    win: "win",
    w: "win",
    bellywin: "win",
    lose: "lose",
    loss: "lose",
    l: "lose",
    bellylose: "lose",
    "3rolls": "threeRolls",
    "3": "threeRolls",
    threerolls: "threeRolls",
    tea: "threeRolls",
    rolls: "threeRolls",
    fewer: "fewer",
    less: "fewer",
    hungry: "fewer",
    moon: "fewer",
};

function getDisplayName(user, member)
{
    if (member && member.displayName)
    {
        return member.displayName;
    }
    return user.globalName || user.username;
}

module.exports = (robot) =>
{
    const prefix = robot.config.prefix;
    const store = new CharacterStore();
    const tables = new Map(); // channelId -> FortuneAndWindsTable

    // --- Starting purse = starting money (outfit) of their school -------------
    // When a wallet is first created (~purse / ~fw), seed it with the starting
    // money of the user's character's school (active character first, otherwise
    // their first character). Falls back to DEFAULT_STARTING_BALANCE_FU when the
    // user has no character, or the school has no outfit money data.
    let cachedL5R = null;
    function l5rData()
    {
        if (!cachedL5R || !cachedL5R.ok) cachedL5R = loadL5RData();
        return cachedL5R;
    }

    store.walletStartingFu = (userId) =>
    {
        const chars = store.list(userId);
        if (!chars.length) return null;
        const ch = store.activeCharacter(userId) || chars[0];
        if (!ch) return null;

        const school = (l5rData().schools || []).find(s =>
            (ch.schoolId && s.id === ch.schoolId) || (ch.school && s.name === ch.school));
        const outfit = (school && school.outfit) || null;
        if (!outfit) return null;

        const fu = (Number(outfit.koku) || 0) * FU_PER_KOKU
                 + (Number(outfit.bu) || 0) * FU_PER_BU
                 + (Number(outfit.zeni) || 0) * FU_PER_ZENI;
        return fu > 0 ? fu : null;
    };

    robot.utils.fortuneAndWinds = {
        store,
        tables,
    };

    // Whether the message author may change another player's purse or mint
    // currency: server Administrators or configured bosses (config.boss).
    async function canManagePurse(message)
    {
        const boss = robot.config ? robot.config.boss : undefined;
        const bosses = boss == null ? [] : (Array.isArray(boss) ? boss : [boss]);
        if (bosses.some((b) => String(b).trim() === message.author.id)) return true;
        let member = message.member;
        if (!member && message.guild && typeof message.guild.members?.fetch === "function")
        {
            try { member = await message.guild.members.fetch(message.author.id); } catch { /* ignore */ }
        }
        return !!(member && member.permissions && member.permissions.has("Administrator"));
    }

    function getOrCreateTable(channelId)
    {
        let table = tables.get(channelId);
        if (!table)
        {
            table = new FortuneAndWindsTable(channelId, store);
            tables.set(channelId, table);
        }
        return table;
    }

    
    // Persist the table's turn state whenever it may have changed. Called
    // after every successful bet/roll/pass so pending wagers survive a restart.
    function persistTable(table)
    {
        try
        {
            if (!table) return;
            if (table.phase === "resolved" || !table.hasAnyPendingBets())
            {
                // Nothing to recover: a resolved turn or empty board needs no
                // snapshot; drop any stale one.
                store.removeTable(table.channelId);
            }
            else
            {
                store.saveTable(table.channelId, table.toSnapshot());
            }
        }
        catch (err)
        {
            console.error("Failed to persist F&W table:", err && err.stack ? err.stack : err);
        }
    }

    // Restore any tables that were active when the bot stopped. Any turn that
    // was interrupted mid-roll cannot be resumed without its dice state, so
    // its pending bets are refunded and the table restarts at betting.
    function resumeTables()
    {
        let restored = 0;
        for (const { channelId, snapshot } of store.listTables())
        {
            try
            {
                const table = FortuneAndWindsTable.fromSnapshot(channelId, store, snapshot);
                if (snapshot.phase === "rolling")
                {
                    const refunded = table.refundAllPendingBetsUnsafely();
                    table.phase = "betting";
                    if (refunded > 0)
                        console.log(`F&W: interrupted turn in channel ${channelId} refunded ${refunded} Fu.`);
                }
                tables.set(channelId, table);
                restored += 1;
                persistTable(table);
            }
            catch (err)
            {
                console.error(`Failed to restore F&W table ${channelId}:`, err && err.stack ? err.stack : err);
            }
        }
        if (restored > 0) console.log(`F&W: restored ${restored} table(s).`);
    }

    resumeTables();

    // On graceful shutdown refund any pending bets and clear snapshots so no
    // Fu is ever left dangling across a restart. If the process is killed
    // instead, `resumeTables()` handles the leftovers on the next boot.
    let shuttingDown = false;
    function refundAllOnShutdown()
    {
        if (shuttingDown) return;
        shuttingDown = true;
        for (const [channelId, table] of tables.entries())
        {
            try
            {
                const refunded = table.refundAllPendingBets();
                if (refunded > 0)
                    console.log(`F&W: shutdown refunded ${refunded} Fu in channel ${channelId}.`);
                store.removeTable(channelId);
            }
            catch (err)
            {
                console.error("F&W shutdown refund failed:", err && err.stack ? err.stack : err);
            }
        }
    }
    process.once("SIGINT", () => { refundAllOnShutdown(); process.exit(0); });
    process.once("SIGTERM", () => { refundAllOnShutdown(); process.exit(0); });

    async function sendOrUpdateTable(channel, table)
    {
        persistTable(table);
        const payload = table.renderPayload();
        if (table.message)
        {
            try
            {
                await table.message.edit(payload);
                return table.message;
            }
            catch (_err)
            {
                // The original panel is gone (deleted/channel changed).
                // Delete/ignore it and paste a fresh one.
                table.message = null;
            }
        }
        const sent = await channel.send(payload);
        table.message = sent;
        persistTable(table);
        return sent;
    }

    function buildBetModal(zoneKey, title, label, placeholder)
    {
        const modal = new ModalBuilder()
            .setCustomId(`fw:modal:${zoneKey}`)
            .setTitle(title);

        const input = new TextInputBuilder()
            .setCustomId("amount")
            .setLabel(label)
            .setPlaceholder(placeholder)
            .setStyle(TextInputStyle.Short)
            .setRequired(true)
            .setMaxLength(40);

        modal.addComponents(new ActionRowBuilder().addComponents(input));
        return modal;
    }

    // Help topics
    const fwHelpTopic = `__Fortunes and Winds__
Function: Play the Rokugani dice game Fortunes and Winds with live board, Kanji dice, side bets, and currency tracking.
Form: \`${prefix}fw\` or \`${prefix}fw {subcommand}\`
Commands:
• \`${prefix}fw\` / \`${prefix}fw board\` — open/show the table
• \`${prefix}fw bet <amount>\` — Standard Bet (+ equal Bet for Lord Moon)
• \`${prefix}fw side <win|lose|3rolls|fewer> <amount>\` — place a side bet (non-shooters)
• \`${prefix}fw roll\`, \`${prefix}fw keep <dice...>\`, \`${prefix}fw next\`, \`${prefix}fw pass [@player]\`, \`${prefix}fw take\`, \`${prefix}fw clear\`, \`${prefix}fw rules\`, \`${prefix}fw end\`, \`${prefix}fw help\`
• \`${prefix}purse\` (show, set <amount>, add <amount>, pay @user <amount>, reset, leaderboard)
• \`${prefix}help fw\` and \`${prefix}help purse\``;

    const purseHelpTopic = `__Rokugan Purse__
Function: Track and manage your Koku, Bu, Zeni, and Fu for Fortunes and Winds.
Conversion: 1 Koku = 5 Bu = 50 Zeni = 500 Fu (1 Bu = 10 Zeni = 100 Fu, 1 Zeni = 10 Fu).
Form: \`${prefix}purse\` or \`${prefix}purse {subcommand}\`
Subcommands:
\t\`${prefix}purse\` - Check your current balance and stats
\t\`${prefix}purse set {amount}\` - Set your purse (e.g. \`${prefix}purse set 10 koku\`)
\t\`${prefix}purse add {amount}\` - Add coins to your purse
\t\`${prefix}purse pay @user {amount}\` - Pay another player
\t\`${prefix}purse reset\` - Reset your purse to the default 10 Koku
\t\`${prefix}purse leaderboard\` - View top purses and Banker house net`;

    robot.registerHelpTopic(/^(?:fw|fortune(?:sandwinds)?)$/i, fwHelpTopic);
    robot.registerHelpTopic(/^(?:purse|wallet|money)$/i, purseHelpTopic);

    robot.registerCommand(
        /(?:fw|fortuneandwinds|fortunesandwinds)(?:\s+([\s\S]*))?$/i,
        `\`${prefix}fw\`: __Fortunes and Winds__ - Play Fortunes and Winds with dice, board, and money tracking. See \`${prefix}help fw\`.`,
        async (message, match) =>
        {
            try
            {
                const rawArgs = (match[1] || "").trim();
                const tokens = rawArgs ? rawArgs.split(/\s+/) : [];
                const sub = (tokens[0] || "board").toLowerCase();
                const displayName = getDisplayName(message.author, message.member);

                if (sub === "help" || sub === "?")
                {
                    await message.reply(fwHelpTopic);
                    return;
                }

                if (sub === "rules" || sub === "hands")
                {
                    await message.reply(RULES_TEXT);
                    return;
                }

                if (sub === "end" || sub === "close")
                {
                    const table = tables.get(message.channel.id);
                    if (!table)
                    {
                        await message.reply("There is no active Fortunes and Winds table in this channel.");
                        return;
                    }
                    if (table.phase === "rolling")
                    {
                        await message.reply("Finish the current turn before closing the table.");
                        return;
                    }
                    const refunded = table.refundAllPendingBets();
                    tables.delete(message.channel.id);
                    store.removeTable(message.channel.id);
                    const note = refunded > 0 ? ` Refunded ${formatCurrency(refunded)} in pending bets.` : "";
                    await message.channel.send(`Fortunes and Winds table closed.${note}`);
                    return;
                }

                const table = getOrCreateTable(message.channel.id);

                if (sub === "board" || sub === "start" || sub === "open" || sub === "table")
                {
                    table.joinSeat(message.author.id, displayName);
                    const sent = await message.channel.send(table.renderPayload());
                    table.message = sent;
                    return;
                }

                if (sub === "bet" || sub === "std" || sub === "standard")
                {
                    const amtStr = tokens.slice(1).join(" ");
                    const parsed = parseCurrency(amtStr);
                    if (!parsed.ok)
                    {
                        await message.reply(parsed.error);
                        return;
                    }
                    const res = table.placeStandardBet(message.author.id, displayName, parsed.fu);
                    if (!res.ok)
                    {
                        await message.reply(res.error);
                        return;
                    }
                    await sendOrUpdateTable(message.channel, table);
                    return;
                }

                if (sub === "side" || sub === "sidebet")
                {
                    const zoneAlias = (tokens[1] || "").toLowerCase();
                    const zone = SIDE_ZONE_ALIASES[zoneAlias];
                    if (!zone)
                    {
                        await message.reply(`Specify a side bet zone: \`win\`, \`lose\`, \`3rolls\`, or \`fewer\` (e.g. \`${prefix}fw side win 2 bu\`).`);
                        return;
                    }
                    const amtStr = tokens.slice(2).join(" ");
                    const parsed = parseCurrency(amtStr);
                    if (!parsed.ok)
                    {
                        await message.reply(parsed.error);
                        return;
                    }
                    const res = table.placeSideBet(zone, message.author.id, displayName, parsed.fu);
                    if (!res.ok)
                    {
                        await message.reply(res.error);
                        return;
                    }
                    await sendOrUpdateTable(message.channel, table);
                    return;
                }

                if (sub === "clear" || sub === "cancel")
                {
                    const res = table.clearPlayerBets(message.author.id, displayName);
                    if (!res.ok)
                    {
                        await message.reply(res.error);
                        return;
                    }
                    await sendOrUpdateTable(message.channel, table);
                    return;
                }

                if (sub === "roll" || sub === "r")
                {
                    const res = table.rollDice(message.author.id, displayName);
                    if (!res.ok)
                    {
                        await message.reply(res.error);
                        return;
                    }
                    await sendOrUpdateTable(message.channel, table);
                    return;
                }

                if (sub === "keep" || sub === "k")
                {
                    const diceNames = tokens.slice(1);
                    if (diceNames.length === 0)
                    {
                        await message.reply(`Specify which white dice to keep, e.g. \`${prefix}fw keep earth water\`.`);
                        return;
                    }
                    const res = table.keepDice(message.author.id, diceNames);
                    if (!res.ok)
                    {
                        await message.reply(res.error);
                        return;
                    }
                    await sendOrUpdateTable(message.channel, table);
                    return;
                }

                if (sub === "next" || sub === "new")
                {
                    const res = table.startNewTurn(message.author.id);
                    if (!res.ok)
                    {
                        await message.reply(res.error);
                        return;
                    }
                    await sendOrUpdateTable(message.channel, table);
                    return;
                }

                if (sub === "pass")
                {
                    const mentioned = message.mentions.users.first();
                    let targetUser = null;
                    if (mentioned)
                    {
                        const mentionedMember = message.guild ? message.guild.members.cache.get(mentioned.id) : null;
                        targetUser = { id: mentioned.id, name: getDisplayName(mentioned, mentionedMember) };
                    }
                    const res = table.passDice(message.author.id, targetUser);
                    if (!res.ok)
                    {
                        await message.reply(res.error);
                        return;
                    }
                    await sendOrUpdateTable(message.channel, table);
                    return;
                }

                if (sub === "take" || sub === "shoot" || sub === "join")
                {
                    const res = table.takeDice(message.author.id, displayName);
                    if (!res.ok)
                    {
                        await message.reply(res.error);
                        return;
                    }
                    await sendOrUpdateTable(message.channel, table);
                    return;
                }

                await message.reply(`Unknown subcommand \`${sub}\`. Use \`${prefix}help fw\` or \`${prefix}fw\` to open the board.`);
            }
            catch (err)
            {
                console.error("Error in fw command:", err);
                await message.reply("Something went wrong processing that Fortunes and Winds command.").catch(() => {});
            }
        }
    );

    robot.registerCommand(
        /(?:purse|wallet|money)(?:\s+([\s\S]*))?$/i,
        `\`${prefix}purse\`: __Rokugan Purse__ - Check or manage your Koku, Bu, Zeni, and Fu. See \`${prefix}help purse\`.`,
        async (message, match) =>
        {
            try
            {
                const rawArgs = (match[1] || "").trim();
                const tokens = rawArgs ? rawArgs.split(/\s+/) : [];
                const sub = (tokens[0] || "show").toLowerCase();
                const displayName = getDisplayName(message.author, message.member);

                if (sub === "help" || sub === "?")
                {
                    await message.reply(purseHelpTopic);
                    return;
                }

                if (sub === "show" || sub === "bal" || sub === "balance")
                {
                    const user = store.getUser(message.author.id, displayName);
                    await message.reply(
                        `**${user.name}'s Purse:** ${formatCurrency(user.balanceFu)} (${user.balanceFu} Fu)\n` +
                        `Total Wagered: ${formatCurrency(user.wageredFu)} | Total Profit Won: ${formatCurrency(user.wonFu)}`
                    );
                    return;
                }

                if (sub === "set")
                {
                    if (!(await canManagePurse(message)))
                    {
                        await message.reply("Only an admin (Server Administrator permission) or boss can set a purse.");
                        return;
                    }
                    const parsed = parseCurrency(tokens.slice(1).join(" "));
                    if (!parsed.ok)
                    {
                        await message.reply(parsed.error);
                        return;
                    }
                    const newBal = store.setBalance(message.author.id, displayName, parsed.fu);
                    await message.reply(`Set **${displayName}'s** purse to **${formatCurrency(newBal)}**.`);
                    return;
                }

                if (sub === "add" || sub === "give")
                {
                    if (!(await canManagePurse(message)))
                    {
                        await message.reply("Only an admin (Server Administrator permission) or boss can add coins to a purse.");
                        return;
                    }
                    const parsed = parseCurrency(tokens.slice(1).join(" "));
                    if (!parsed.ok || parsed.fu <= 0)
                    {
                        await message.reply(parsed.ok ? "Amount must be greater than 0." : parsed.error);
                        return;
                    }
                    const newBal = store.adjustBalance(message.author.id, displayName, parsed.fu);
                    await message.reply(`Added ${formatCurrency(parsed.fu)} to **${displayName}'s** purse. New balance: **${formatCurrency(newBal)}**.`);
                    return;
                }

                if (sub === "reset")
                {
                    if (!(await canManagePurse(message)))
                    {
                        await message.reply("Only an admin (Server Administrator permission) or boss can reset a purse.");
                        return;
                    }
                    const newBal = store.setBalance(message.author.id, displayName, DEFAULT_STARTING_BALANCE_FU);
                    await message.reply(`Reset **${displayName}'s** purse to **${formatCurrency(newBal)}**.`);
                    return;
                }

                if (sub === "pay" || sub === "send")
                {
                    const recipient = message.mentions.users.first();
                    if (!recipient || recipient.id === message.author.id)
                    {
                        await message.reply(`Mention another player to pay, e.g. \`${prefix}purse pay @player 2 bu\`.`);
                        return;
                    }
                    const amountText = tokens.slice(1).filter((t) => !t.startsWith("<@")).join(" ");
                    const parsed = parseCurrency(amountText);
                    if (!parsed.ok || parsed.fu <= 0)
                    {
                        await message.reply(parsed.ok ? "Amount must be greater than 0." : parsed.error);
                        return;
                    }
                    if (!store.deductBet(message.author.id, displayName, parsed.fu))
                    {
                        const bal = store.getBalance(message.author.id, displayName);
                        await message.reply(`Insufficient funds. Your purse has ${formatCurrency(bal)}.`);
                        return;
                    }
                    const recipientMember = message.guild ? message.guild.members.cache.get(recipient.id) : null;
                    const recipientName = getDisplayName(recipient, recipientMember);
                    const recBal = store.adjustBalance(recipient.id, recipientName, parsed.fu);
                    const senderBal = store.getBalance(message.author.id, displayName);
                    await message.reply(
                        `**${displayName}** paid **${formatCurrency(parsed.fu)}** to **${recipientName}**.\n` +
                        `${displayName}: ${formatCurrency(senderBal)} | ${recipientName}: ${formatCurrency(recBal)}`
                    );
                    return;
                }

                if (sub === "leaderboard" || sub === "lb" || sub === "top")
                {
                    const top = store.getLeaderboard(10);
                    const banker = store.getBankerStats();
                    const lines = top.length > 0
                        ? top.map((u, idx) => `${idx + 1}. **${u.name}** — ${formatCurrency(u.balanceFu)}`)
                        : ["*No players recorded yet.*"];
                    lines.push(`\n**Banker Net (House):** ${formatCurrency(banker.netFu, { showSign: true })}`);
                    await message.channel.send(`**Rokugan Purse Leaderboard**\n${lines.join("\n")}`);
                    return;
                }

                await message.reply(`Unknown purse subcommand \`${sub}\`. See \`${prefix}help purse\`.`);
            }
            catch (err)
            {
                console.error("Error in purse command:", err);
                await message.reply("Something went wrong processing that purse command.").catch(() => {});
            }
        }
    );

    // Handle interactive Buttons, Select Menus, and Modals
    robot.on("interactionCreate", async (interaction) =>
    {
        try
        {
            if (!interaction.customId || !interaction.customId.startsWith("fw:"))
            {
                return;
            }

            const channelId = interaction.channelId;
            const displayName = getDisplayName(interaction.user, interaction.member);

            if (interaction.isButton())
            {
                if (interaction.customId === "fw:rules")
                {
                    await interaction.reply({ content: RULES_TEXT, ephemeral: true });
                    return;
                }

                if (interaction.customId === "fw:purses")
                {
                    const top = store.getLeaderboard(10);
                    const banker = store.getBankerStats();
                    const lines = top.length > 0
                        ? top.map((u, idx) => `${idx + 1}. **${u.name}** — ${formatCurrency(u.balanceFu)}`)
                        : ["*No players recorded yet.*"];
                    lines.push(`\n**Banker Net (House):** ${formatCurrency(banker.netFu, { showSign: true })}`);
                    await interaction.reply({ content: `**Rokugan Purses**\n${lines.join("\n")}`, ephemeral: true });
                    return;
                }

                const table = tables.get(channelId);
                if (!table)
                {
                    await interaction.reply({
                        content: `No active Fortunes and Winds table in this channel. Start one with \`${prefix}fw\`.`,
                        ephemeral: true,
                    });
                    return;
                }

                table.message = interaction.message;

                if (interaction.customId === "fw:bet:standard")
                {
                    if (table.phase !== "betting")
                    {
                        await interaction.reply({ content: "Bets can only be placed before the shooter rolls.", ephemeral: true });
                        return;
                    }
                    const bal = formatCurrency(store.getBalance(interaction.user.id, displayName));
                    const modal = buildBetModal(
                        "standard",
                        "Standard Bet (+ Lord Moon)",
                        `Amount (also puts equal bet for Lord Moon)`,
                        `Purse: ${bal} — e.g. 1 koku, 3 bu, 5 zeni`
                    );
                    await interaction.showModal(modal);
                    return;
                }

                if (interaction.customId.startsWith("fw:bet:"))
                {
                    const zone = interaction.customId.slice("fw:bet:".length);
                    const info = SIDE_BET_INFO[zone];
                    if (!info)
                    {
                        return;
                    }
                    if (table.phase !== "betting")
                    {
                        await interaction.reply({ content: "Side bets can only be placed before the shooter rolls.", ephemeral: true });
                        return;
                    }
                    if (table.shooter && table.shooter.id === interaction.user.id)
                    {
                        await interaction.reply({ content: "The shooter throwing the dice may not make side bets.", ephemeral: true });
                        return;
                    }
                    const bal = formatCurrency(store.getBalance(interaction.user.id, displayName));
                    const modal = buildBetModal(
                        zone,
                        info.name,
                        "Bet amount (e.g. 1 koku, 3 bu, 5 zeni)",
                        `${info.oddsText} | Purse: ${bal}`
                    );
                    await interaction.showModal(modal);
                    return;
                }

                if (interaction.customId === "fw:roll")
                {
                    const res = table.rollDice(interaction.user.id, displayName);
                    if (!res.ok)
                    {
                        await interaction.reply({ content: res.error, ephemeral: true });
                        return;
                    }
                    persistTable(table);
                    await interaction.update(table.renderPayload());
                    return;
                }

                if (interaction.customId === "fw:clear")
                {
                    const res = table.clearPlayerBets(interaction.user.id, displayName);
                    if (!res.ok)
                    {
                        await interaction.reply({ content: res.error, ephemeral: true });
                        return;
                    }
                    persistTable(table);
                    await interaction.update(table.renderPayload());
                    return;
                }

                if (interaction.customId === "fw:pass")
                {
                    const res = table.passDice(interaction.user.id, null);
                    if (!res.ok)
                    {
                        await interaction.reply({ content: res.error, ephemeral: true });
                        return;
                    }
                    persistTable(table);
                    await interaction.update(table.renderPayload());
                    return;
                }

                if (interaction.customId === "fw:next")
                {
                    const res = table.startNewTurn(interaction.user.id);
                    if (!res.ok)
                    {
                        await interaction.reply({ content: res.error, ephemeral: true });
                        return;
                    }
                    persistTable(table);
                    await interaction.update(table.renderPayload());
                    return;
                }

                if (interaction.customId === "fw:take")
                {
                    const res = table.takeDice(interaction.user.id, displayName);
                    if (!res.ok)
                    {
                        await interaction.reply({ content: res.error, ephemeral: true });
                        return;
                    }
                    persistTable(table);
                    await interaction.update(table.renderPayload());
                    return;
                }

                if (interaction.customId === "fw:close")
                {
                    if (table.phase === "rolling")
                    {
                        await interaction.reply({ content: "Finish the current turn before closing the table.", ephemeral: true });
                        return;
                    }
                    const refunded = table.refundAllPendingBets();
                    tables.delete(channelId);
                    store.removeTable(channelId);
                    const note = refunded > 0 ? ` Refunded ${formatCurrency(refunded)} in pending bets.` : "";
                    await interaction.update({
                        content: `Fortunes and Winds table closed by **${displayName}**.${note}`,
                        embeds: [],
                        components: [],
                    });
                    return;
                }
            }

            if (interaction.isStringSelectMenu() && interaction.customId === "fw:keep")
            {
                const table = tables.get(channelId);
                if (!table)
                {
                    await interaction.reply({ content: "No active table found.", ephemeral: true });
                    return;
                }
                table.message = interaction.message;
                const res = table.keepDice(interaction.user.id, interaction.values);
                if (!res.ok)
                {
                    await interaction.reply({ content: res.error, ephemeral: true });
                    return;
                }
                persistTable(table);
                await interaction.update(table.renderPayload());
                return;
            }

            if (interaction.isModalSubmit() && interaction.customId.startsWith("fw:modal:"))
            {
                const zone = interaction.customId.slice("fw:modal:".length);
                const table = tables.get(channelId);
                if (!table)
                {
                    await interaction.reply({ content: "This Fortunes and Winds table is no longer active.", ephemeral: true });
                    return;
                }

                const rawAmount = interaction.fields.getTextInputValue("amount");
                const parsed = parseCurrency(rawAmount);
                if (!parsed.ok)
                {
                    await interaction.reply({ content: parsed.error, ephemeral: true });
                    return;
                }

                const res = zone === "standard"
                    ? table.placeStandardBet(interaction.user.id, displayName, parsed.fu)
                    : table.placeSideBet(zone, interaction.user.id, displayName, parsed.fu);

                if (!res.ok)
                {
                    await interaction.reply({ content: res.error, ephemeral: true });
                    return;
                }

                if (interaction.isFromMessage())
                {
                    persistTable(table);
                    await interaction.update(table.renderPayload());
                }
                else
                {
                    await sendOrUpdateTable(interaction.channel, table);
                    await interaction.reply({ content: "Bet placed on the board.", ephemeral: true });
                }
            }
        }
        catch (err)
        {
            console.error("Error handling Fortunes and Winds interaction:", err);
            if (!interaction.replied && !interaction.deferred)
            {
                await interaction.reply({ content: "An error occurred handling that action.", ephemeral: true }).catch(() => {});
            }
        }
    });
};
