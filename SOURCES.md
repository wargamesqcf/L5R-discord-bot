# Sources

Reference log of external sources consulted when designing and verifying the L5R currency system and `discord.js` integration.

## 1. Rokugan Currency Conversions (Koku, Bu / Ichibukin, Zeni, Fu)

- **Question:** What are the exact conversion rates between Koku, Ichibukin (Bu), Zeni, and Fu in *Legend of the Five Rings*, and what is their relative hierarchy?
- **Conclusion:**
  - `1 Koku` (gold) = `5 Bu` (silver, also called *Ichibukin*) = `50 Zeni` (copper) = `500 Fu` (local iron coin)
  - `1 Bu` = `10 Zeni` = `100 Fu`
  - `1 Zeni` = `10 Fu`
  - All user-facing displays refer to Ichibukin as **Bu**, while accepting `ichibukin` as an input alias.
- **Supporting URLs:**
  - https://l5r.fandom.com/wiki/Koku
  - https://l5r.fandom.com/wiki/Ichibukin
  - https://l5r.fandom.com/wiki/Zeni
  - https://l5r.fandom.com/wiki/Fu

## 2. `discord.js` v14 Components, Modals, and Embeds

- **Question:** Does `discord.js` `14.11.0` support interactive buttons, string select menus, and message-triggered modal submissions with in-place `.update()`?
- **Conclusion:** Yes. Verified both in the installed `discord.js` (`14.11.0`) type definitions (`node_modules/discord.js/typings/index.d.ts`) and release notes that `EmbedBuilder`, `ActionRowBuilder`, `ButtonBuilder`, `StringSelectMenuBuilder`, `ModalBuilder`, `TextInputBuilder`, and `ModalSubmitInteraction#isFromMessage()` / `update()` are natively supported.
- **Supporting URLs:**
  - https://github.com/discordjs/discord.js/releases
