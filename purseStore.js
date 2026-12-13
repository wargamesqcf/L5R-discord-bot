const fs = require("node:fs");
const path = require("node:path");

const DEFAULT_STARTING_BALANCE_FU = 5000; // 10 Koku = 50 Bu = 500 Zeni = 5000 Fu

class PurseStore
{
    /**
     * @param {string} [filePath]
     * @param {number} [defaultStartingFu]
     */
    constructor(filePath = path.join(__dirname, "data", "purses.json"), defaultStartingFu = DEFAULT_STARTING_BALANCE_FU)
    {
        this.filePath = filePath;
        this.defaultStartingFu = defaultStartingFu;
        this.data = {
            users: {},
            banker: {
                netFu: 0,
                collectedFu: 0,
                paidFu: 0,
            },
        };
        this.load();
    }

    load()
    {
        try
        {
            if (fs.existsSync(this.filePath))
            {
                const raw = fs.readFileSync(this.filePath, "utf8");
                const parsed = JSON.parse(raw);
                if (parsed && typeof parsed === "object")
                {
                    this.data.users = parsed.users && typeof parsed.users === "object" ? parsed.users : {};
                    this.data.banker = parsed.banker && typeof parsed.banker === "object"
                        ? {
                            netFu: Number(parsed.banker.netFu) || 0,
                            collectedFu: Number(parsed.banker.collectedFu) || 0,
                            paidFu: Number(parsed.banker.paidFu) || 0,
                        }
                        : { netFu: 0, collectedFu: 0, paidFu: 0 };
                }
            }
        }
        catch (err)
        {
            console.error(`Failed to load purses from ${this.filePath}:`, err);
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

    ensureUser(userId, displayName)
    {
        if (!this.data.users[userId])
        {
            this.data.users[userId] = {
                name: displayName || userId,
                balanceFu: this.defaultStartingFu,
                wageredFu: 0,
                wonFu: 0,
            };
            this.save();
        }
        else if (displayName && this.data.users[userId].name !== displayName)
        {
            this.data.users[userId].name = displayName;
        }
        return this.data.users[userId];
    }

    getUser(userId, displayName)
    {
        return { ...this.ensureUser(userId, displayName) };
    }

    getBalance(userId, displayName)
    {
        return this.ensureUser(userId, displayName).balanceFu;
    }

    setBalance(userId, displayName, balanceFu)
    {
        const user = this.ensureUser(userId, displayName);
        user.balanceFu = Math.max(0, Math.trunc(balanceFu));
        this.save();
        return user.balanceFu;
    }

    adjustBalance(userId, displayName, deltaFu)
    {
        const user = this.ensureUser(userId, displayName);
        user.balanceFu = Math.max(0, Math.trunc(user.balanceFu + deltaFu));
        this.save();
        return user.balanceFu;
    }

    deductBet(userId, displayName, amountFu)
    {
        const user = this.ensureUser(userId, displayName);
        if (amountFu <= 0 || user.balanceFu < amountFu)
        {
            return false;
        }
        user.balanceFu -= amountFu;
        user.wageredFu += amountFu;
        this.save();
        return true;
    }

    refundBet(userId, displayName, amountFu)
    {
        const user = this.ensureUser(userId, displayName);
        user.balanceFu += amountFu;
        user.wageredFu = Math.max(0, user.wageredFu - amountFu);
        this.save();
        return user.balanceFu;
    }

    creditPayout(userId, displayName, totalReturnFu, profitFu)
    {
        const user = this.ensureUser(userId, displayName);
        user.balanceFu += totalReturnFu;
        if (profitFu > 0)
        {
            user.wonFu += profitFu;
        }
        this.save();
        return user.balanceFu;
    }

    recordBankerSettlement(collectedFromPlayersFu, paidToPlayersFu)
    {
        this.data.banker.collectedFu += collectedFromPlayersFu;
        this.data.banker.paidFu += paidToPlayersFu;
        this.data.banker.netFu += collectedFromPlayersFu - paidToPlayersFu;
        this.save();
    }

    getBankerStats()
    {
        return { ...this.data.banker };
    }

    getLeaderboard(limit = 10)
    {
        return Object.entries(this.data.users)
            .map(([id, record]) => ({ id, ...record }))
            .sort((a, b) => b.balanceFu - a.balanceFu)
            .slice(0, limit);
    }
}

module.exports = {
    PurseStore,
    DEFAULT_STARTING_BALANCE_FU,
};
