const FU_PER_ZENI = 10;
const FU_PER_BU = 100; // 10 Zeni = 1 Bu (Ichibukin)
const FU_PER_KOKU = 500; // 5 Bu = 50 Zeni = 1 Koku

const UNIT_VALUES = {
    koku: FU_PER_KOKU,
    k: FU_PER_KOKU,
    bu: FU_PER_BU,
    b: FU_PER_BU,
    ichibukin: FU_PER_BU,
    zeni: FU_PER_ZENI,
    z: FU_PER_ZENI,
    fu: 1,
    f: 1,
};

/**
 * Parse an L5R currency expression into integer Fu.
 * Accepts expressions like "1 koku", "2 koku 3 bu", "1k 2b 5z", "3 ichibukin", "50 fu".
 * @param {string} raw
 * @returns {{ ok: true, fu: number } | { ok: false, error: string }}
 */
function parseCurrency(raw)
{
    if (typeof raw !== "string")
    {
        return { ok: false, error: "Please provide a currency amount (for example `1 koku`, `3 bu`, `5 zeni`, or `20 fu`)." };
    }

    const cleaned = raw.trim().toLowerCase().replace(/,/g, "");
    if (!cleaned)
    {
        return { ok: false, error: "Please provide a currency amount (for example `1 koku`, `3 bu`, `5 zeni`, or `20 fu`)." };
    }

    if (cleaned.includes("-"))
    {
        return { ok: false, error: "Currency amounts cannot be negative." };
    }

    const tokenRegex = /(\d+)\s*(koku|ichibukin|zeni|bu|fu|k|b|z|f)\b/g;
    let totalFu = 0;
    let matchedText = "";
    let match;

    while ((match = tokenRegex.exec(cleaned)) !== null)
    {
        const qty = Number.parseInt(match[1], 10);
        const unit = match[2];
        const multiplier = UNIT_VALUES[unit];
        if (!Number.isSafeInteger(qty) || !multiplier)
        {
            return { ok: false, error: `Unrecognized currency token "${match[0]}".` };
        }
        totalFu += qty * multiplier;
        matchedText += match[0];
    }

    const leftover = cleaned.replace(tokenRegex, "").replace(/\b(and|\+)\b/g, "").trim();
    if (!matchedText || leftover.length > 0)
    {
        return {
            ok: false,
            error: `Could not parse "${raw.trim()}". Include units: \`koku\`, \`bu\`, \`zeni\`, or \`fu\` (e.g. \`1 koku\`, \`2 bu 5 zeni\`, \`3b\`).`,
        };
    }

    if (!Number.isSafeInteger(totalFu) || totalFu < 0)
    {
        return { ok: false, error: "Amount is out of valid range." };
    }

    return { ok: true, fu: totalFu };
}

/**
 * Break an integer Fu amount into Koku, Bu, Zeni, and Fu.
 * @param {number} totalFu
 */
function breakdown(totalFu)
{
    const rounded = Math.trunc(Number(totalFu) || 0);
    const sign = rounded < 0 ? -1 : 1;
    let remaining = Math.abs(rounded);

    const koku = Math.floor(remaining / FU_PER_KOKU);
    remaining %= FU_PER_KOKU;

    const bu = Math.floor(remaining / FU_PER_BU);
    remaining %= FU_PER_BU;

    const zeni = Math.floor(remaining / FU_PER_ZENI);
    const fu = remaining % FU_PER_ZENI;

    return { sign, koku, bu, zeni, fu, totalFu: rounded };
}

/**
 * Format an integer Fu value into Koku / Bu / Zeni / Fu (using "Bu" for Ichibukin).
 * @param {number} totalFu
 * @param {{ compact?: boolean, showSign?: boolean }} [options]
 */
function formatCurrency(totalFu, options = {})
{
    const { compact = false, showSign = false } = options;
    const partsData = breakdown(totalFu);

    if (partsData.totalFu === 0)
    {
        return compact ? "0f" : "0 Fu";
    }

    const parts = [];
    if (partsData.koku > 0) parts.push(compact ? `${partsData.koku}k` : `${partsData.koku} Koku`);
    if (partsData.bu > 0) parts.push(compact ? `${partsData.bu}b` : `${partsData.bu} Bu`);
    if (partsData.zeni > 0) parts.push(compact ? `${partsData.zeni}z` : `${partsData.zeni} Zeni`);
    if (partsData.fu > 0) parts.push(compact ? `${partsData.fu}f` : `${partsData.fu} Fu`);

    const prefix = partsData.sign < 0 ? "-" : (showSign ? "+" : "");
    return `${prefix}${parts.join(" ")}`;
}

module.exports = {
    FU_PER_ZENI,
    FU_PER_BU,
    FU_PER_KOKU,
    parseCurrency,
    breakdown,
    formatCurrency,
};
