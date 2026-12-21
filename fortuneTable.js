const {
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    StringSelectMenuBuilder,
} = require("discord.js");
const FortuneAndWinds = require("./fortuneandwinds");
const { formatCurrency } = require("./currency");
const { stripMarkdown } = require("./characterStore");

const SIDE_BET_INFO = {
    win: {
        key: "win",
        name: "Side Bet: Win (Daikoku's Belly)",
        shortName: "Win (2→3)",
        oddsText: "Bet 2 to win 3",
    },
    lose: {
        key: "lose",
        name: "Side Bet: Lose (Daikoku's Belly)",
        shortName: "Lose (3→2)",
        oddsText: "Bet 3 to win 2",
    },
    threeRolls: {
        key: "threeRolls",
        name: "Side Bet: 3 Rolls (Lady Sun's Tea)",
        shortName: "3 Rolls (1→1)",
        oddsText: "Bet 1 to win 1",
    },
    fewer: {
        key: "fewer",
        name: "Side Bet: Fewer (Hungry Moon)",
        shortName: "Fewer (1→1 Bar F&W)",
        oddsText: "Bet 1 to win 1 (Bar Fortunes&Winds)",
    },
};

function padCell(text, width)
{
    const str = String(text);
    if (str.length >= width)
    {
        return str.slice(0, width);
    }
    return str + " ".repeat(width - str.length);
}

function centerText(text, width)
{
    const str = String(text);
    if (str.length >= width)
    {
        return str.slice(0, width);
    }
    const left = Math.floor((width - str.length) / 2);
    const right = width - str.length - left;
    return " ".repeat(left) + str + " ".repeat(right);
}

function truncateField(text, max = 1020)
{
    if (text.length <= max)
    {
        return text;
    }
    return `${text.slice(0, max - 16)}\n*(truncated...)*`;
}

class FortuneAndWindsTable
{
    /**
     * @param {string} channelId
     * @param {import('./characterStore').CharacterStore} store
     */
    constructor(channelId, store)
    {
        this.channelId = channelId;
        this.store = store;
        this.shooter = null; // { id, name }
        this.players = new Map(); // userId -> { id, name }
        this.phase = "betting"; // "betting" | "rolling" | "resolved"
        this.game = new FortuneAndWinds();
        this.bets = this.createEmptyBets();
        this.lastSettlement = null;
        this.message = null;
    }

    createEmptyBets()
    {
        return {
            standard: new Map(),
            win: new Map(),
            lose: new Map(),
            threeRolls: new Map(),
            fewer: new Map(),
        };
    }

    /**
     * Plain-object snapshot of the turn state needed to resume after a
     * restart (shooter, phase, seated players, pending wagers). Game dice /
     * last settlement are intentionally not persisted: a turn mid-roll is
     * simply restarted at the betting phase after pending bets are refunded
     * by the loader (see commands/fortuneAndWinds.js `resumeTables`).
     */
    toSnapshot()
    {
        const toObj = (m) => Object.fromEntries([...m.entries()].map(([k, v]) => [k, { ...v }]));
        const bets = {};
        for (const zone of ["standard", "win", "lose", "threeRolls", "fewer"])
            bets[zone] = toObj(this.bets[zone]);
        return {
            channelId: String(this.channelId),
            shooter: this.shooter ? { ...this.shooter } : null,
            players: [...this.players.entries()].map(([id, p]) => ({ id, name: p.name })),
            phase: this.phase,
            bets,
        };
    }

    /**
     * Restore a table snapshot produced by `toSnapshot()`.
     * @param {object} snap
     * @returns {FortuneAndWindsTable}
     */
    static fromSnapshot(channelId, store, snap)
    {
        const table = new FortuneAndWindsTable(channelId, store);
        if (!snap || typeof snap !== "object") return table;
        if (snap.shooter && snap.shooter.id)
            table.shooter = { id: String(snap.shooter.id), name: stripMarkdown(String(snap.shooter.name || snap.shooter.id)) || String(snap.shooter.id) };
        for (const p of Array.isArray(snap.players) ? snap.players : [])
            if (p && p.id) table.players.set(String(p.id), { id: String(p.id), name: stripMarkdown(String(p.name || p.id)) || String(p.id) });
        const phase = snap.phase;
        // A turn caught mid-roll is not resumable without the dice state, so
        // it restarts at betting. Pending wagers are refunded by the caller.
        table.phase = phase === "rolling" ? "betting" : (phase === "resolved" ? "resolved" : "betting");
        for (const zone of ["standard", "win", "lose", "threeRolls", "fewer"])
        {
            const entries = (snap.bets && snap.bets[zone]) || {};
            for (const [uid, bet] of Object.entries(entries))
            {
                if (!bet || typeof bet !== "object") continue;
                const copy = { ...bet, userId: String(bet.userId || uid) };
                table.bets[zone].set(copy.userId, copy);
            }
        }
        return table;
    }

    /** Refund every pending bet and clear the boards (restart recovery). */
    refundAllPendingBetsUnsafely()
    {
        let total = 0;
        for (const bet of this.bets.standard.values())
        {
            const amt = (Number(bet.amountFu) || 0) + (Number(bet.lordMoonFu) || 0);
            if (amt > 0)
            {
                this.store.creditPurseFu(bet.userId, amt);
                total += amt;
            }
        }
        for (const zone of ["win", "lose", "threeRolls", "fewer"])
        {
            for (const bet of this.bets[zone].values())
            {
                const amt = Number(bet.amountFu) || 0;
                if (amt > 0)
                {
                    this.store.creditPurseFu(bet.userId, amt);
                    total += amt;
                }
            }
        }
        this.bets = this.createEmptyBets();
        return total;
    }

    joinSeat(userId, name)
    {
        name = stripMarkdown(name) || String(userId);
        this.players.set(userId, { id: userId, name });
        if (!this.shooter)
        {
            this.shooter = { id: userId, name };
        }
    }

    getZoneTotal(zone)
    {
        let sum = 0;
        for (const bet of this.bets[zone].values())
        {
            sum += bet.amountFu;
        }
        return sum;
    }

    getLordMoonTotal()
    {
        let sum = 0;
        for (const bet of this.bets.standard.values())
        {
            sum += bet.lordMoonFu;
        }
        return sum;
    }

    hasAnyPendingBets()
    {
        return (
            this.bets.standard.size > 0 ||
            this.bets.win.size > 0 ||
            this.bets.lose.size > 0 ||
            this.bets.threeRolls.size > 0 ||
            this.bets.fewer.size > 0
        );
    }

    placeStandardBet(userId, name, amountFu)
    {
        name = stripMarkdown(name) || String(userId);
        if (this.phase !== "betting")
        {
            return { ok: false, error: "Bets can only be placed before the shooter's first roll." };
        }
        if (!Number.isSafeInteger(amountFu) || amountFu <= 0)
        {
            return { ok: false, error: "Bet amount must be greater than 0 Fu." };
        }

        this.joinSeat(userId, name);

        const existing = this.bets.standard.get(userId);
        const oldTotal = existing ? existing.amountFu + existing.lordMoonFu : 0;
        const newTotal = amountFu * 2;

        // Check affordability BEFORE refunding the old bet, so a failed
        // re-stake can never leave the refunded amount in the purse (free
        // money if the balance changed in between).
        const purse = this.store.purseOf(userId);
        if (!purse)
        {
            return { ok: false, error: "You need a character with money to bet. Create one and select it as active first." };
        }
        const balance = purse.fu;
        const available = balance + oldTotal;
        if (available < newTotal)
        {
            return {
                ok: false,
                error: `Insufficient funds. Standard Bet requires ${formatCurrency(amountFu)} + ${formatCurrency(amountFu)} for Lord Moon (${formatCurrency(newTotal)} total). Your purse has ${formatCurrency(balance)}.`,
            };
        }

        if (oldTotal > 0)
        {
            this.store.creditPurseFu(userId, oldTotal);
        }
        const deduct = this.store.deductPurseFu(userId, newTotal);
        if (!deduct.ok)
        {
            // Should not happen after the check above, but keep the old bet
            // intact if it ever does.
            if (oldTotal > 0) this.store.deductPurseFu(userId, oldTotal);
            return { ok: false, error: deduct.error || "Insufficient funds." };
        }

        this.bets.standard.set(userId, {
            userId,
            name,
            amountFu,
            lordMoonFu: amountFu,
        });

        return { ok: true, amountFu, totalStakedFu: newTotal };
    }

    placeSideBet(zone, userId, name, amountFu)
    {
        name = stripMarkdown(name) || String(userId);
        if (!SIDE_BET_INFO[zone])
        {
            return { ok: false, error: "Unknown side bet zone." };
        }
        if (this.phase !== "betting")
        {
            return { ok: false, error: "Side bets can only be placed before the shooter starts their turn." };
        }
        if (!Number.isSafeInteger(amountFu) || amountFu <= 0)
        {
            return { ok: false, error: "Bet amount must be greater than 0 Fu." };
        }

        this.players.set(userId, { id: userId, name });

        if (this.shooter && this.shooter.id === userId)
        {
            return { ok: false, error: "The shooter throwing the dice may not make side bets." };
        }

        if (zone === "win" && amountFu % 2 !== 0)
        {
            return {
                ok: false,
                error: "Side Bet: Win pays 2 to win 3, so the wager in Fu must be divisible by 2 (for example `1 koku`, `1 bu`, `1 zeni`, or `2 fu`).",
            };
        }

        if (zone === "lose" && amountFu % 3 !== 0)
        {
            return {
                ok: false,
                error: "Side Bet: Lose pays 3 to win 2, so the wager in Fu must be divisible by 3 (for example `3 koku`, `3 bu`, `3 zeni`, or `3 fu`).",
            };
        }

        const betMap = this.bets[zone];
        const existing = betMap.get(userId);
        const oldAmount = existing ? existing.amountFu : 0;

        // Check affordability before refunding the old bet (see placeStandardBet).
        const purse = this.store.purseOf(userId);
        if (!purse)
        {
            return { ok: false, error: "You need a character with money to bet. Create one and select it as active first." };
        }
        const balance = purse.fu;
        const available = balance + oldAmount;
        if (available < amountFu)
        {
            return {
                ok: false,
                error: `Insufficient funds for ${SIDE_BET_INFO[zone].name}. You tried to bet ${formatCurrency(amountFu)}, but your purse has ${formatCurrency(balance)}.`,
            };
        }

        if (oldAmount > 0)
        {
            this.store.creditPurseFu(userId, oldAmount);
        }

        const deduct = this.store.deductPurseFu(userId, amountFu);
        if (!deduct.ok)
        {
            if (oldAmount > 0) this.store.deductPurseFu(userId, oldAmount);
            return { ok: false, error: deduct.error || "Insufficient funds." };
        }

        betMap.set(userId, { userId, name, amountFu });
        return { ok: true, zone, amountFu };
    }

    clearPlayerBets(userId, name)
    {
        if (this.phase !== "betting")
        {
            return { ok: false, error: "You can only clear bets before the turn begins." };
        }

        let refunded = 0;
        const std = this.bets.standard.get(userId);
        if (std)
        {
            const total = std.amountFu + std.lordMoonFu;
            this.store.creditPurseFu(userId, total);
            refunded += total;
            this.bets.standard.delete(userId);
        }

        for (const zone of ["win", "lose", "threeRolls", "fewer"])
        {
            const sb = this.bets[zone].get(userId);
            if (sb)
            {
                this.store.creditPurseFu(userId, sb.amountFu);
                refunded += sb.amountFu;
                this.bets[zone].delete(userId);
            }
        }

        if (refunded === 0)
        {
            return { ok: false, error: "You have no pending bets on the board." };
        }

        return { ok: true, refundedFu: refunded };
    }

    refundAllPendingBets()
    {
        // Only refund while a betting phase is live; restart recovery uses the
        // unsafely variant, which refunds regardless of phase.
        if (this.phase !== "betting")
        {
            return 0;
        }
        return this.refundAllPendingBetsUnsafely();
    }

    rollDice(userId, name)
    {
        if (!this.shooter)
        {
            return { ok: false, error: "No shooter holds the dice yet. Place a Standard Bet or take the dice first." };
        }
        if (this.shooter.id !== userId)
        {
            return { ok: false, error: `Only the current shooter (**${this.shooter.name}**) can roll the dice.` };
        }
        if (this.phase === "resolved")
        {
            return { ok: false, error: "This turn is already finished. Start a new turn or pass the dice." };
        }

        if (this.phase === "betting")
        {
            if (!this.bets.standard.has(userId))
            {
                return { ok: false, error: "The shooter must place a **Standard Bet** (+ equal Bet for Lord Moon) before rolling." };
            }
            this.phase = "rolling";
        }

        this.shooter.name = stripMarkdown(name) || this.shooter.name;
        this.game.roll();

        if (this.game.finished)
        {
            this.lastSettlement = this.settleTurn();
            this.phase = "resolved";
        }

        return { ok: true, finished: this.game.finished, settlement: this.lastSettlement };
    }

    keepDice(userId, diceNames)
    {
        if (!this.shooter || this.shooter.id !== userId)
        {
            return { ok: false, error: "Only the current shooter can set aside dice." };
        }
        if (this.phase !== "rolling" || this.game.rollsMade === 0 || this.game.finished)
        {
            return { ok: false, error: "You can only set aside white dice after Roll 1 or Roll 2." };
        }

        const beforeKept = this.game.getKeptCount();
        const result = this.game.keep(diceNames);
        const afterKept = this.game.getKeptCount();

        if (result.rejected && result.rejected.length > 0 && afterKept === beforeKept)
        {
            return {
                ok: false,
                error: `Could not set aside: ${result.rejected.join(", ")}. You may keep up to 3 white dice (the black Moon die must always be rolled).`,
            };
        }

        return { ok: true, ...result };
    }

    settleTurn()
    {
        const rollsMade = this.game.rollsMade;
        const shooterWon = this.game.outcome === "win";
        const isMoon = this.game.outcome === "moon";
        const isFirstRoll = rollsMade === 1;
        const handName = this.game.lastResult ? this.game.lastResult.name : "Nothing";
        const basePayout = this.game.lastResult ? (this.game.lastResult.payout || 0) : 0;

        let bankerCollectedFu = 0;
        let bankerPaidFu = 0;
        const entries = [];

        // 1. Standard Bets + Bet for Lord Moon
        for (const bet of this.bets.standard.values())
        {
            if (shooterWon)
            {
                const multiplier = isFirstRoll ? basePayout * 2 : basePayout;
                const profitFu = bet.amountFu * multiplier;
                const totalReturnFu = bet.amountFu + bet.lordMoonFu + profitFu;
                this.store.creditPurseFu(bet.userId, totalReturnFu);
                bankerPaidFu += profitFu;
                entries.push({
                    userId: bet.userId,
                    name: bet.name,
                    betType: "Standard Bet",
                    stakedFu: bet.amountFu + bet.lordMoonFu,
                    netFu: profitFu,
                    status: isFirstRoll
                        ? `WON ${formatCurrency(profitFu)} (2x First Roll!) + kept Lord Moon`
                        : `WON ${formatCurrency(profitFu)} + kept Lord Moon`,
                });
            }
            else if (isMoon)
            {
                const lostFu = bet.amountFu + bet.lordMoonFu;
                bankerCollectedFu += lostFu;
                entries.push({
                    userId: bet.userId,
                    name: bet.name,
                    betType: "Standard Bet",
                    stakedFu: lostFu,
                    netFu: -lostFu,
                    status: `LOST ${formatCurrency(lostFu)} (Standard + Lord Moon)`,
                });
            }
            else
            {
                this.store.creditPurseFu(bet.userId, bet.lordMoonFu);
                bankerCollectedFu += bet.amountFu;
                entries.push({
                    userId: bet.userId,
                    name: bet.name,
                    betType: "Standard Bet",
                    stakedFu: bet.amountFu + bet.lordMoonFu,
                    netFu: -bet.amountFu,
                    status: `LOST ${formatCurrency(bet.amountFu)}, kept ${formatCurrency(bet.lordMoonFu)} Lord Moon`,
                });
            }
        }

        // 2. Side Bet: Win (2 to win 3)
        for (const bet of this.bets.win.values())
        {
            if (shooterWon)
            {
                const profitFu = (bet.amountFu * 3) / 2;
                this.store.creditPurseFu(bet.userId, bet.amountFu + profitFu);
                bankerPaidFu += profitFu;
                entries.push({
                    userId: bet.userId,
                    name: bet.name,
                    betType: "Side Bet: Win",
                    stakedFu: bet.amountFu,
                    netFu: profitFu,
                    status: `WON ${formatCurrency(profitFu)}`,
                });
            }
            else
            {
                bankerCollectedFu += bet.amountFu;
                entries.push({
                    userId: bet.userId,
                    name: bet.name,
                    betType: "Side Bet: Win",
                    stakedFu: bet.amountFu,
                    netFu: -bet.amountFu,
                    status: `LOST ${formatCurrency(bet.amountFu)}`,
                });
            }
        }

        // 3. Side Bet: Lose (3 to win 2)
        for (const bet of this.bets.lose.values())
        {
            if (!shooterWon)
            {
                const profitFu = (bet.amountFu * 2) / 3;
                this.store.creditPurseFu(bet.userId, bet.amountFu + profitFu);
                bankerPaidFu += profitFu;
                entries.push({
                    userId: bet.userId,
                    name: bet.name,
                    betType: "Side Bet: Lose",
                    stakedFu: bet.amountFu,
                    netFu: profitFu,
                    status: `WON ${formatCurrency(profitFu)}`,
                });
            }
            else
            {
                bankerCollectedFu += bet.amountFu;
                entries.push({
                    userId: bet.userId,
                    name: bet.name,
                    betType: "Side Bet: Lose",
                    stakedFu: bet.amountFu,
                    netFu: -bet.amountFu,
                    status: `LOST ${formatCurrency(bet.amountFu)}`,
                });
            }
        }

        // 4. Side Bet: 3 Rolls (1 to win 1)
        for (const bet of this.bets.threeRolls.values())
        {
            if (rollsMade === 3)
            {
                const profitFu = bet.amountFu;
                this.store.creditPurseFu(bet.userId, bet.amountFu + profitFu);
                bankerPaidFu += profitFu;
                entries.push({
                    userId: bet.userId,
                    name: bet.name,
                    betType: "Side Bet: 3 Rolls",
                    stakedFu: bet.amountFu,
                    netFu: profitFu,
                    status: `WON ${formatCurrency(profitFu)}`,
                });
            }
            else
            {
                bankerCollectedFu += bet.amountFu;
                entries.push({
                    userId: bet.userId,
                    name: bet.name,
                    betType: "Side Bet: 3 Rolls",
                    stakedFu: bet.amountFu,
                    netFu: -bet.amountFu,
                    status: `LOST ${formatCurrency(bet.amountFu)}`,
                });
            }
        }

        // 5. Side Bet: Fewer (1 to win 1 Bar Fortunes&Winds)
        for (const bet of this.bets.fewer.values())
        {
            if (rollsMade < 3 && handName === "Fortunes and Winds")
            {
                this.store.creditPurseFu(bet.userId, bet.amountFu);
                entries.push({
                    userId: bet.userId,
                    name: bet.name,
                    betType: "Side Bet: Fewer",
                    stakedFu: bet.amountFu,
                    netFu: 0,
                    status: "PUSH (Bar Fortunes & Winds — stake returned)",
                });
            }
            else if (rollsMade < 3)
            {
                const profitFu = bet.amountFu;
                this.store.creditPurseFu(bet.userId, bet.amountFu + profitFu);
                bankerPaidFu += profitFu;
                entries.push({
                    userId: bet.userId,
                    name: bet.name,
                    betType: "Side Bet: Fewer",
                    stakedFu: bet.amountFu,
                    netFu: profitFu,
                    status: `WON ${formatCurrency(profitFu)}`,
                });
            }
            else
            {
                bankerCollectedFu += bet.amountFu;
                entries.push({
                    userId: bet.userId,
                    name: bet.name,
                    betType: "Side Bet: Fewer",
                    stakedFu: bet.amountFu,
                    netFu: -bet.amountFu,
                    status: `LOST ${formatCurrency(bet.amountFu)}`,
                });
            }
        }

        this.store.recordBankerSettlement(bankerCollectedFu, bankerPaidFu);

        let outcomeLabel;
        if (shooterWon)
        {
            const multText = isFirstRoll ? `${basePayout * 2}:1 (First-Roll Double!)` : `${basePayout}:1`;
            outcomeLabel = `**${handName}** (${multText}) on Roll ${rollsMade}`;
        }
        else if (isMoon)
        {
            outcomeLabel = `**Lord Moon** appeared on Roll ${rollsMade} — instant loss!`;
        }
        else
        {
            outcomeLabel = `**No Scoring Hand** after 3 rolls — Standard Bets lost, Lord Moon bets kept.`;
        }

        return {
            outcomeLabel,
            handName,
            rollsMade,
            firstRollBonus: shooterWon && isFirstRoll,
            shooterWon,
            mustPass: !shooterWon,
            entries,
            bankerCollectedFu,
            bankerPaidFu,
        };
    }

    startNewTurn(userId)
    {
        if (this.phase !== "resolved")
        {
            return { ok: false, error: "Finish the current turn before starting a new one." };
        }
        if (!this.lastSettlement || !this.lastSettlement.shooterWon)
        {
            return { ok: false, error: "The shooter lost and must pass the dice to another player." };
        }
        if (!this.shooter || this.shooter.id !== userId)
        {
            return { ok: false, error: `Only the winning shooter (**${this.shooter ? this.shooter.name : ""}**) can continue shooting or pass the dice.` };
        }

        this.game = new FortuneAndWinds();
        this.bets = this.createEmptyBets();
        this.lastSettlement = null;
        this.phase = "betting";
        return { ok: true };
    }

    findNextPlayer(afterUserId)
    {
        const list = Array.from(this.players.values());
        if (list.length <= 1)
        {
            return null;
        }
        const idx = list.findIndex((p) => p.id === afterUserId);
        if (idx === -1)
        {
            return list[0];
        }
        return list[(idx + 1) % list.length];
    }

    passDice(actorId, targetUser = null)
    {
        if (this.phase === "rolling")
        {
            return { ok: false, error: "Cannot pass the dice mid-turn while rolls remain." };
        }
        if (this.shooter && this.shooter.id !== actorId)
        {
            return { ok: false, error: `Only the current shooter (**${this.shooter.name}**) can pass the dice.` };
        }

        if (this.phase === "betting")
        {
            this.refundAllPendingBets();
        }

        if (targetUser)
        {
            this.joinSeat(targetUser.id, targetUser.name);
            this.shooter = { id: targetUser.id, name: targetUser.name };
        }
        else
        {
            const next = this.shooter ? this.findNextPlayer(this.shooter.id) : null;
            this.shooter = next ? { id: next.id, name: next.name } : null;
        }

        this.game = new FortuneAndWinds();
        this.bets = this.createEmptyBets();
        this.lastSettlement = null;
        this.phase = "betting";
        return { ok: true, newShooter: this.shooter };
    }

    takeDice(userId, name)
    {
        if (this.phase === "rolling")
        {
            return { ok: false, error: "Cannot take the dice mid-turn." };
        }
        if (this.phase === "resolved" && this.lastSettlement && !this.lastSettlement.shooterWon && this.players.size > 1 && this.shooter && this.shooter.id === userId)
        {
            return { ok: false, error: "You lost your turn and must pass the dice to another player at the table." };
        }
        if (this.phase === "resolved" && this.lastSettlement && this.lastSettlement.shooterWon && this.shooter && this.shooter.id !== userId)
        {
            return { ok: false, error: `**${this.shooter.name}** won and may continue shooting unless they pass the dice.` };
        }

        if (this.phase === "betting")
        {
            this.refundAllPendingBets();
        }

        this.players.set(userId, { id: userId, name });
        this.shooter = { id: userId, name };
        this.game = new FortuneAndWinds();
        this.bets = this.createEmptyBets();
        this.lastSettlement = null;
        this.phase = "betting";
        return { ok: true, newShooter: this.shooter };
    }

    renderDiceSection()
    {
        const dice = this.game.getDiceSummary();
        if (this.game.rollsMade === 0)
        {
            return [
                "⬜ **Earth Die**: `土 Earth (3)` · `北 North (2)` · `米 Rice (1)`",
                "⬜ **Water Die**: `水 Water (3)` · `東 East (2)` · `魚 Fish (1)`",
                "⬜ **Fire Die**: `火 Fire (3)` · `西 West (2)` · `木 Tree (1)`",
                "⬜ **Air Die**: `風 Air (3)` · `南 South (2)` · `鳥 Bird (1)`",
                "⬛ **Moon Die**: `空 Void (2)` · `運 Fortunes (2)` · `陽 Sun (1)` · `月 Moon (1)` *(Always rolled)*",
            ].join("\n");
        }

        return dice
            .map((d) =>
            {
                const square = d.color === "black" ? "⬛" : "⬜";
                const status = !d.rerollable
                    ? "`MUST ROLL`"
                    : (d.keeping ? "`KEPT`" : "`ROLL`");
                return `${square} **${d.name.padEnd(5, " ")}**: 【 ${d.kanji} **${d.face}** 】 ${status}`;
            })
            .join("\n");
    }

    renderBoardDiagram()
    {
        const c1 = 17;
        const c2 = 15;
        const c3 = 20;

        const winTotal = formatCurrency(this.getZoneTotal("win"), { compact: true });
        const stdTotal = formatCurrency(this.getZoneTotal("standard"), { compact: true });
        const threeTotal = formatCurrency(this.getZoneTotal("threeRolls"), { compact: true });
        const loseTotal = formatCurrency(this.getZoneTotal("lose"), { compact: true });
        const moonTotal = formatCurrency(this.getLordMoonTotal(), { compact: true });
        const fewerTotal = formatCurrency(this.getZoneTotal("fewer"), { compact: true });

        const topBorder = `+${"-".repeat(c1)}+${"-".repeat(c2)}+${"-".repeat(c3)}+`;
        const totalWidth = c1 + c2 + c3 + 2;

        return [
            "```text",
            ` ${centerText("BANKER SITS HERE", totalWidth)} `,
            topBorder,
            `|${padCell(" Side Bet: Win", c1)}|${padCell(" Standard Bet", c2)}|${padCell(" Side Bet: 3 Rolls", c3)}|`,
            `|${padCell(" Bet 2 to win 3", c1)}|${padCell("", c2)}|${padCell(" Bet 1 to win 1", c3)}|`,
            `|${padCell(` Pot: ${winTotal}`, c1)}|${padCell(` Pot: ${stdTotal}`, c2)}|${padCell(` Pot: ${threeTotal}`, c3)}|`,
            topBorder,
            `|${padCell(" Side Bet: Lose", c1)}|${padCell(" Bet for", c2)}|${padCell(" Side Bet: Fewer", c3)}|`,
            `|${padCell(" Bet 3 to win 2", c1)}|${padCell(" Lord Moon", c2)}|${padCell(" Bet 1 to win 1", c3)}|`,
            `|${padCell(` Pot: ${loseTotal}`, c1)}|${padCell(` Pot: ${moonTotal}`, c2)}|${padCell(" Bar Fortunes&Winds", c3)}|`,
            `|${padCell("", c1)}|${padCell("", c2)}|${padCell(` Pot: ${fewerTotal}`, c3)}|`,
            topBorder,
            ` ${centerText("PLAYER SITS HERE", totalWidth)} `,
            "```",
        ].join("\n");
    }

    renderActiveBetsSummary()
    {
        const lines = [];
        for (const bet of this.bets.standard.values())
        {
            const purse = this.store.purseOf(bet.userId);
            const balText = purse ? formatCurrency(purse.fu) : "—";
            lines.push(`• **${bet.name}**: Standard ${formatCurrency(bet.amountFu)} + Lord Moon ${formatCurrency(bet.lordMoonFu)} *(Purse: ${balText})*`);
        }

        for (const zone of ["win", "lose", "threeRolls", "fewer"])
        {
            const info = SIDE_BET_INFO[zone];
            for (const bet of this.bets[zone].values())
            {
                const purse = this.store.purseOf(bet.userId);
                const balText = purse ? formatCurrency(purse.fu) : "—";
                lines.push(`• **${bet.name}**: ${info.shortName} — ${formatCurrency(bet.amountFu)} *(Purse: ${balText})*`);
            }
        }

        if (lines.length === 0)
        {
            return "*No bets placed on the board yet.*";
        }
        return lines.join("\n");
    }

    renderEmbed()
    {
        const shooterLabel = this.shooter ? `**${this.shooter.name}**` : "*Unclaimed (place a Standard Bet or Take Dice)*";
        let phaseText = "Betting Open (Place Standard & Side Bets)";
        let color = 0xc99a2e;

        if (this.phase === "rolling")
        {
            phaseText = `Rolling (Roll ${this.game.rollsMade}/3 — ${this.game.getRemainingThrows()} left)`;
            color = 0x2e86c1;
        }
        else if (this.phase === "resolved" && this.lastSettlement)
        {
            phaseText = this.lastSettlement.shooterWon ? "Turn Won — Ready for Next Turn" : "Turn Lost — Dice Must Pass";
            color = this.lastSettlement.shooterWon ? 0x27ae60 : 0xc0392b;
        }

        const embed = new EmbedBuilder()
            .setTitle("Fortunes and Winds: Dicing in Rokugan")
            .setColor(color)
            .setDescription(`**Shooter:** ${shooterLabel}\n**Phase:** ${phaseText}`)
            .addFields(
                { name: "Dice on the Table", value: truncateField(this.renderDiceSection()) },
                { name: "Playing Board", value: truncateField(this.renderBoardDiagram()) },
                { name: "Active Wagers & Purses", value: truncateField(this.renderActiveBetsSummary()) }
            );

        if (this.phase === "resolved" && this.lastSettlement)
        {
            const settlementLines = [this.lastSettlement.outcomeLabel];
            for (const entry of this.lastSettlement.entries)
            {
                const purse = this.store.purseOf(entry.userId);
                const balText = purse ? formatCurrency(purse.fu) : "—";
                settlementLines.push(`• **${entry.name}** (${entry.betType}): ${entry.status} *(Purse: ${balText})*`);
            }
            const bankerStats = this.store.getBankerStats();
            settlementLines.push(`• **Banker Net (House Total):** ${formatCurrency(bankerStats.netFu, { showSign: true })}`);
            embed.addFields({ name: "Turn Settlement", value: truncateField(settlementLines.join("\n")) });
        }

        embed.setFooter({ text: "1 Koku = 5 Bu = 50 Zeni = 500 Fu • Use buttons below or ~fw commands" });
        return embed;
    }

    renderComponents()
    {
        const rows = [];

        if (this.phase === "betting")
        {
            rows.push(
                new ActionRowBuilder().addComponents(
                    new ButtonBuilder()
                        .setCustomId("fw:bet:standard")
                        .setLabel("Standard Bet (+Moon)")
                        .setStyle(ButtonStyle.Primary),
                    new ButtonBuilder()
                        .setCustomId("fw:bet:win")
                        .setLabel("Side: Win (2→3)")
                        .setStyle(ButtonStyle.Secondary),
                    new ButtonBuilder()
                        .setCustomId("fw:bet:lose")
                        .setLabel("Side: Lose (3→2)")
                        .setStyle(ButtonStyle.Secondary),
                    new ButtonBuilder()
                        .setCustomId("fw:bet:threeRolls")
                        .setLabel("Side: 3 Rolls (1→1)")
                        .setStyle(ButtonStyle.Secondary),
                    new ButtonBuilder()
                        .setCustomId("fw:bet:fewer")
                        .setLabel("Side: Fewer (1→1)")
                        .setStyle(ButtonStyle.Secondary)
                )
            );

            rows.push(
                new ActionRowBuilder().addComponents(
                    new ButtonBuilder()
                        .setCustomId("fw:roll")
                        .setLabel("Roll Dice!")
                        .setStyle(ButtonStyle.Success)
                        .setDisabled(!this.shooter || !this.bets.standard.has(this.shooter.id)),
                    new ButtonBuilder()
                        .setCustomId("fw:clear")
                        .setLabel("Clear My Bets")
                        .setStyle(ButtonStyle.Secondary)
                        .setDisabled(!this.hasAnyPendingBets()),
                    new ButtonBuilder()
                        .setCustomId("fw:pass")
                        .setLabel("Pass Dice")
                        .setStyle(ButtonStyle.Secondary)
                        .setDisabled(!this.shooter),
                    new ButtonBuilder()
                        .setCustomId("fw:rules")
                        .setLabel("Rules & Hands")
                        .setStyle(ButtonStyle.Secondary),
                    new ButtonBuilder()
                        .setCustomId("fw:close")
                        .setLabel("Close Table")
                        .setStyle(ButtonStyle.Danger)
                )
            );
        }
        else if (this.phase === "rolling")
        {
            const dice = this.game.getDiceSummary();
            const keptCount = this.game.getKeptCount();
            const unkeptWhite = dice.filter((d) => d.rerollable && !d.keeping);
            const slotsLeft = FortuneAndWinds.MAX_KEPT_WHITE_DICE - keptCount;

            if (unkeptWhite.length > 0 && slotsLeft > 0)
            {
                const select = new StringSelectMenuBuilder()
                    .setCustomId("fw:keep")
                    .setPlaceholder(`Set aside white dice (${keptCount}/3 kept — optional)`)
                    .setMinValues(1)
                    .setMaxValues(Math.min(slotsLeft, unkeptWhite.length))
                    .addOptions(
                        unkeptWhite.map((d) => ({
                            label: `${d.name} Die: ${d.kanji} ${d.face}`,
                            description: `Lock ${d.face} for remaining rolls this turn`,
                            value: d.key,
                        }))
                    );
                rows.push(new ActionRowBuilder().addComponents(select));
            }

            rows.push(
                new ActionRowBuilder().addComponents(
                    new ButtonBuilder()
                        .setCustomId("fw:roll")
                        .setLabel(`Roll Remaining Dice (${this.game.getRemainingThrows()} left)`)
                        .setStyle(ButtonStyle.Success),
                    new ButtonBuilder()
                        .setCustomId("fw:rules")
                        .setLabel("Rules & Hands")
                        .setStyle(ButtonStyle.Secondary)
                )
            );
        }
        else if (this.phase === "resolved")
        {
            const row = new ActionRowBuilder();
            if (this.lastSettlement && this.lastSettlement.shooterWon)
            {
                row.addComponents(
                    new ButtonBuilder()
                        .setCustomId("fw:next")
                        .setLabel("Continue Shooting (New Turn)")
                        .setStyle(ButtonStyle.Success),
                    new ButtonBuilder()
                        .setCustomId("fw:pass")
                        .setLabel("Pass Dice")
                        .setStyle(ButtonStyle.Primary)
                );
            }
            else
            {
                row.addComponents(
                    new ButtonBuilder()
                        .setCustomId("fw:take")
                        .setLabel("Take Dice (Next Shooter)")
                        .setStyle(ButtonStyle.Primary)
                );
            }

            row.addComponents(
                new ButtonBuilder()
                    .setCustomId("fw:purses")
                    .setLabel("Purse Leaderboard")
                    .setStyle(ButtonStyle.Secondary),
                new ButtonBuilder()
                    .setCustomId("fw:rules")
                    .setLabel("Rules & Hands")
                    .setStyle(ButtonStyle.Secondary),
                new ButtonBuilder()
                    .setCustomId("fw:close")
                    .setLabel("Close Table")
                    .setStyle(ButtonStyle.Danger)
            );

            rows.push(row);
        }

        return rows;
    }

    renderPayload()
    {
        return {
            embeds: [this.renderEmbed()],
            components: this.renderComponents(),
        };
    }
}

module.exports = {
    FortuneAndWindsTable,
    SIDE_BET_INFO,
};
