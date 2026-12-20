const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// ---- Harness: exercise the error-reporting flow that feeds the Discord UI
// error button (ch:error:details -> ch:error:report -> data/characterErrors.log) ----

const ERROR_KIND_SELF = "error";   // self-reported / auto-captured by trackError()
const ERROR_KIND_USER = "report";  // user-reported / user clicked Error Details button

function makeErrLogDir() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dicebot-err-"));
    return { dir, log: path.join(dir, "characterErrors.log") };
}

// Simulate appendErrorLog from commands/character.js (same logic, isolated for testing).
function appendErrorLog(logPath, kind, entry) {
    if (kind !== ERROR_KIND_SELF && kind !== ERROR_KIND_USER)
        throw new Error(`appendErrorLog: invalid kind "${kind}"`);
    const line = JSON.stringify({ kind, ...entry }) + "\n";
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.appendFileSync(logPath, line, "utf8");
    return line;
}

function readLogLines(logPath) {
    if (!fs.existsSync(logPath)) return [];
    return fs.readFileSync(logPath, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l));
}

test("self-reported errors are kind 'error' and user reports are kind 'report'", () => {
    const { dir, log } = makeErrLogDir();
    try {
        // Self-reported (auto-captured by trackError)
        appendErrorLog(log, ERROR_KIND_SELF, {
            userId: "u1", error: "boom", context: "editPanel", screen: "clan",
            stack: "Error: boom\n    at x", time: Date.now(), timestamp: new Date().toISOString(),
        });
        // User-reported (via Discord UI error-details button)
        appendErrorLog(log, ERROR_KIND_USER, {
            userId: "u1", screen: "clan", error: "user-described issue",
            description: "I clicked Keep on the earth die and it crashed.",
            context: "renderPostCreation", time: Date.now(), timestamp: new Date().toISOString(),
        });

        const lines = readLogLines(log);
        assert.equal(lines.length, 2);
        assert.equal(lines[0].kind, ERROR_KIND_SELF);
        assert.equal(lines[0].context, "editPanel");
        assert.equal(lines[1].kind, ERROR_KIND_USER);
        assert.equal(lines[1].description, "I clicked Keep on the earth die and it crashed.");
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("appendErrorLog rejects invalid kinds", () => {
    const { dir, log } = makeErrLogDir();
    try {
        assert.throws(() => appendErrorLog(log, "bogus", {}), /invalid kind/);
        assert.throws(() => appendErrorLog(log, undefined, {}), /invalid kind/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
