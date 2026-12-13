const FACE_INFO = {
    Earth: { kanji: "土", label: "Earth", die: "Earth", color: "white" },
    North: { kanji: "北", label: "North", die: "Earth", color: "white" },
    Rice: { kanji: "米", label: "Rice", die: "Earth", color: "white" },

    Water: { kanji: "水", label: "Water", die: "Water", color: "white" },
    East: { kanji: "東", label: "East", die: "Water", color: "white" },
    Fish: { kanji: "魚", label: "Fish", die: "Water", color: "white" },

    Fire: { kanji: "火", label: "Fire", die: "Fire", color: "white" },
    West: { kanji: "西", label: "West", die: "Fire", color: "white" },
    Tree: { kanji: "木", label: "Tree", die: "Fire", color: "white" },

    Air: { kanji: "風", label: "Air", die: "Air", color: "white" },
    South: { kanji: "南", label: "South", die: "Air", color: "white" },
    Bird: { kanji: "鳥", label: "Bird", die: "Air", color: "white" },

    Void: { kanji: "空", label: "Void", die: "Moon", color: "black" },
    Fortunes: { kanji: "運", label: "Fortunes", die: "Moon", color: "black" },
    Sun: { kanji: "陽", label: "Sun", die: "Moon", color: "black" },
    Moon: { kanji: "月", label: "Moon", die: "Moon", color: "black" },
};

class FortuneAndWindsDie
{
    constructor(name, faces, rerollable = true, color = "white")
    {
        this.name = name;
        this.faces = faces;
        this.rerollable = rerollable;
        this.color = color;
        this.keeping = false;
        this.face = null;
    }

    roll()
    {
        const faceIndex = Math.floor(Math.random() * this.faces.length);
        this.face = this.faces[faceIndex];
        return this.face;
    }

    keep()
    {
        if (!this.rerollable)
        {
            return false;
        }
        this.keeping = true;
        return true;
    }

    isKept()
    {
        return this.keeping;
    }

    toString()
    {
        return this.face;
    }
}

class FortuneAndWinds
{
    static winningHands = {
        "North East West South Fortunes": { name: "Fortunes and Winds", payout: 4 },
        "North East West South Fortune": { name: "Fortunes and Winds", payout: 4 },
        "North East West South Sun": { name: "The Lady's Breath", payout: 4 },
        "North East West South Void": { name: "Empty Winds", payout: 2 },
        "Earth Water Fire Air Void": { name: "Shinsei's Blessing", payout: 2 },
        "Earth Water Fire Air Sun": { name: "The Lady's Tears", payout: 2 },
        "Earth Water Fire Air Fortunes": { name: "Seven Thunders", payout: 1 },
        "Earth Water Fire Air Fortune": { name: "Seven Thunders", payout: 1 },
    };

    static handOrder = ["earth", "water", "fire", "air", "void"];
    static FACE_INFO = FACE_INFO;
    static MAX_KEPT_WHITE_DICE = 3;
    static MAX_THROWS = 3;

    constructor()
    {
        this.throws = 0;
        this.rollsMade = 0;
        this.finished = false;
        this.outcome = null; // "win" | "moon" | "miss" | null
        this.lastResult = { name: "Nothing", payout: 0, value: 0 };
        this.buildDice();
        this.faces = {};
    }

    buildDice()
    {
        this.dice = {
            earth: new FortuneAndWindsDie("Earth", ["Earth", "Earth", "Earth", "North", "North", "Rice"], true, "white"),
            water: new FortuneAndWindsDie("Water", ["Water", "Water", "Water", "East", "East", "Fish"], true, "white"),
            fire: new FortuneAndWindsDie("Fire", ["Fire", "Fire", "Fire", "West", "West", "Tree"], true, "white"),
            air: new FortuneAndWindsDie("Air", ["Air", "Air", "Air", "South", "South", "Bird"], true, "white"),
            void: new FortuneAndWindsDie("Moon", ["Void", "Void", "Fortunes", "Fortunes", "Sun", "Moon"], false, "black"),
        };
    }

    static checkHand(handAsString)
    {
        if (FortuneAndWinds.winningHands[handAsString])
        {
            return FortuneAndWinds.winningHands[handAsString];
        }
        return { name: "Nothing", payout: 0, value: 0 };
    }

    roll()
    {
        if (this.finished || this.rollsMade >= FortuneAndWinds.MAX_THROWS)
        {
            return this.faces;
        }

        this.faces = {};
        for (const key of FortuneAndWinds.handOrder)
        {
            const die = this.dice[key];
            if (!die.isKept())
            {
                die.roll();
            }
            this.faces[die.name] = die.face;
        }

        this.rollsMade += 1;
        this.throws = this.rollsMade;

        if (this.dice.void.face === "Moon")
        {
            this.finished = true;
            this.outcome = "moon";
            this.lastResult = { name: "Lord Moon", payout: 0, value: 0 };
            this.throws = FortuneAndWinds.MAX_THROWS;
            return this.faces;
        }

        const result = FortuneAndWinds.checkHand(this.getHand());
        this.lastResult = result;
        if (result.payout > 0)
        {
            this.finished = true;
            this.outcome = "win";
            this.throws = FortuneAndWinds.MAX_THROWS;
            return this.faces;
        }

        if (this.rollsMade >= FortuneAndWinds.MAX_THROWS)
        {
            this.finished = true;
            this.outcome = "miss";
        }

        return this.faces;
    }

    getKeptCount()
    {
        let count = 0;
        for (const key of FortuneAndWinds.handOrder)
        {
            if (this.dice[key].isKept())
            {
                count += 1;
            }
        }
        return count;
    }

    keep(diceNames)
    {
        if (this.rollsMade === 0 || this.finished)
        {
            return { keep: [], roll: [], error: "You can only set dice aside between rolls during an active turn." };
        }

        const list = Array.isArray(diceNames) ? diceNames : [diceNames];
        let keptCount = this.getKeptCount();
        const rejected = [];

        for (const rawName of list)
        {
            const key = String(rawName || "").trim().toLowerCase();
            const die = this.dice[key];
            if (!die)
            {
                rejected.push(rawName);
                continue;
            }
            if (!die.rerollable)
            {
                rejected.push(die.name);
                continue;
            }
            if (die.isKept())
            {
                continue;
            }
            if (keptCount >= FortuneAndWinds.MAX_KEPT_WHITE_DICE)
            {
                rejected.push(die.name);
                continue;
            }
            if (die.keep())
            {
                keptCount += 1;
            }
        }

        const dice = { keep: [], roll: [], rejected };
        for (const key of FortuneAndWinds.handOrder)
        {
            const die = this.dice[key];
            if (die.keeping)
            {
                dice.keep.push(die.name);
            }
            else
            {
                dice.roll.push(die.name);
            }
        }
        return dice;
    }

    getHand()
    {
        const hand = [];
        for (const key of FortuneAndWinds.handOrder)
        {
            hand.push(this.dice[key].face);
        }
        return hand.join(" ");
    }

    getDiceSummary()
    {
        return FortuneAndWinds.handOrder.map((key) =>
        {
            const die = this.dice[key];
            const info = die.face ? FACE_INFO[die.face] : null;
            return {
                key,
                name: die.name,
                color: die.color,
                rerollable: die.rerollable,
                keeping: die.keeping,
                face: die.face,
                kanji: info ? info.kanji : null,
            };
        });
    }

    getRemainingThrows()
    {
        return this.finished ? 0 : Math.max(0, FortuneAndWinds.MAX_THROWS - this.rollsMade);
    }
}

module.exports = FortuneAndWinds;
