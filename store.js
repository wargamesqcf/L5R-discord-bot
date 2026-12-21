// The one and only CharacterStore instance used by every command module.
//
// Previously each command file created its own store; each kept a private
// in-memory mirror of data/characters.json and rewrote the whole file on
// every save, so concurrent play silently lost characters (audit finding #1).
// Requiring this module guarantees all commands share one instance. Tests
// that need an isolated store may still construct CharacterStore directly, or
// pass one in via `robot.store` (command modules prefer robot.store when set).

const { CharacterStore } = require("./characterStore");

module.exports = new CharacterStore();