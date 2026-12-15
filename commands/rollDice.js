const { CharacterStore } = require("../characterStore");
const l5r = require("../characterData");
const { resolveCharRoll } = require("../charRoll");

let _sharedStore = null;
function sharedStore() {
    if (!_sharedStore) _sharedStore = new CharacterStore();
    return _sharedStore;
}

module.exports = (robot) =>
{
	const prefix = robot.config.prefix;
	let DicePool = robot.utils.DicePool;
	const roll = robot.utils.roll;

	// Shared roll execution: applies the Rule of 10 and rolls the pool.
	function executePool(currPool, wordy = true)
	{
	  //Rule of 10
		while ( currPool.rolledDice > 10 )
		{
			if ( currPool.rolledDice >= 10 && currPool.keptDice >= 10 )
			{
				currPool.bonus += ( currPool.rolledDice + currPool.keptDice - 20 ) * 2
				currPool.rolledDice = 10;
				currPool.keptDice = 10;
			}
			else if ( currPool.rolledDice == 11 && currPool.keptDice < 10 )
			{
				currPool.rolledDice = 10;
			}
			else if ( currPool.keptDice < 10 )
			{
				currPool.rolledDice -= 2;
				currPool.keptDice += 1;
			}
		}

	 //cull extra kept dice
		if( currPool.keptDice > currPool.rolledDice)
		{
			if ( currPool.rolledDice == 10 )
			{
				currPool.bonus += ( currPool.keptDice - 10) * 2;
				currPool.keptDice = 10;
			}
			else
			{	currPool.keptDice = currPool.rolledDice;	}
		}

	  //Roll the dice
		for (let r = 0; r < currPool.rolledDice; r++)
			{	currPool.pool.push( roll( currPool.explodeOn, currPool.emphasis ) );	}

		currPool.keepHigh ? currPool.pool.sort( function ( a, b ) { return b-a } ) : currPool.pool.sort( function ( a, b ) { return a-b } );

		for ( let k = 0; k < currPool.keptDice; k++ )
			{	currPool.kept += currPool.pool[k];	}

		return currPool.printPool( wordy );
	}

	robot.registerCommand( /char\s*:\s*([^:]*)(?:\s*:\s*([^\s].*))?$/i, async (message, syll) =>
	{
		const charName = (syll[1] || "").trim();
		let skillToken = (syll[2] || "").trim();
		// Parse optional trailing tags (e.g. "kenjutsu tn15", "agility raise2", "etiquette +2")
		// A tag must start at the beginning of the token or after whitespace.
		let customTn, customRaises, customBonus = 0, customExplode, customEmphasis = false, keepHigh = true;
		const tagPattern = /(^|\s)(tn|target|raise|emphasis|mastery|unskilled|keeplow|[+-]\d+)(\s*)(\d*)/gi;
		const tokens = Array.from((skillToken || "").matchAll(tagPattern));
		for (const t of tokens) {
			const tag = t[2].toLowerCase();
			const num = t[4] ? Number(t[4]) : (t[2].match(/^[+-]?\d+$/) ? Number(t[2]) : null);
			if (tag === "tn" || tag === "target") customTn = num;
			else if (tag === "raise") customRaises = num;
			else if (tag === "emphasis") customEmphasis = true;
			else if (tag === "mastery") customExplode = 9;
			else if (tag === "unskilled") customExplode = 11;
			else if (tag === "keeplow") keepHigh = false;
			else if (tag[0] === "+") customBonus += (num || 0);
			else if (tag[0] === "-") customBonus += (Number(tag) || 0);
		}
		// Strip parsed tags from the skill token so the skill name is clean.
		skillToken = (skillToken || "").replace(tagPattern, "").trim();
		const d = l5r.loadL5RData();
		if (!d.ok) {
			await message.reply("L5R data is not loaded. Ask an admin to run the data export.");
			return;
		}

		// If no character name was given, fall back to the user's active character.
		let resolvedName = charName;
		if (!resolvedName) {
			const active = sharedStore().activeCharacter(message.author.id);
			if (!active) {
				await message.reply("❌ No active character set. Provide a name (e.g. `" + prefix + "char:Ronin:Kenjutsu`) or set one in `" + prefix + "character`.");
				return;
			}
			resolvedName = active.name;
		}

		const res = resolveCharRoll(sharedStore(), d, message.author.id, resolvedName, skillToken, customTn);
		if (!res.ok) {
			await message.reply(`❌ ${res.error}`);
			return;
		}

		const currPool = new DicePool( res.pool, res.kept );
		currPool.explodeOn = customExplode || res.explodeOn;
		currPool.emphasis = customEmphasis || res.emphasis;
		currPool.keepHigh = keepHigh;
		currPool.TN = res.tn;
		currPool.raises = (customRaises != null ? customRaises : res.raises);
		currPool.bonus += customBonus || 0;
		currPool.owner = `${message.author.username} (${res.character.name})`;

		const out = executePool( currPool, true );
		await message.channel.send(`${out}\n_${res.note}_`);
	});

	// Award XP. Forms:
	//   ~xpgrant <Name> <Amount> [player|@user]   - one character (owner only / boss / admin)
	//   ~xpgrant allserver <Amount>               - every character owned by a member of this server
	//                                                          (server admins only, or boss)
	robot.registerCommand( /xpgrant\s+([^\s]+)\s+(\d+)(?:\s+(.+))?/i, async (message, syll) =>
	{
		// Admin role (server Administrator permission) or boss.
		const boss = robot.config ? robot.config.boss : undefined;
		const bosses = boss == null ? [] : (Array.isArray(boss) ? boss : [boss]);
		const isBoss = bosses.some(b => String(b).trim() === message.author.id);

		// Resolve the author's permissions in this server. message.member is
		// normally populated; fall back to a member fetch if it isn't (e.g. a
		// message event without the member cached).
		let member = message.member;
		if (!member && message.guild && typeof message.guild.members?.fetch === "function") {
			try { member = await message.guild.members.fetch(message.author.id); } catch { /* ignore */ }
		}
		const isAdmin = !!(member && member.permissions && member.permissions.has("Administrator"));
		if (!isBoss && !isAdmin) {
			await message.reply("Only an admin (Server Administrator permission) or boss can award XP.");
			return;
		}

		const target = (syll[1] || "").trim();
		const amount = Number(syll[2]);
		const recipient = (syll[3] || "").trim();
		const store = sharedStore();

		// ---- allserver: grant to every character owned by a member of this server ----
		if (target.toLowerCase() === "allserver") {
			if (!message.guild) {
				await message.reply("`allserver` can only be used inside a Discord server.");
				return;
			}
			if (!Number.isFinite(amount) || amount <= 0) {
				await message.reply("Amount must be a positive number. Use `" + prefix + "xpgrant allserver <Amount>`.");
				return;
			}
			const all = store.allCharacters();
			// Determine which owners are members of this server. The members cache
			// can be incomplete without the GuildMembers intent, so fetch any owner
			// we don't already have cached.
			const members = message.guild.members.cache;
			const granted = [];
			const skipped = [];
			for (const { userId, character } of all) {
				let isMember = members.has(userId);
				if (!isMember && typeof message.guild.members?.fetch === "function") {
					try {
						const m = await message.guild.members.fetch(userId);
						isMember = !!m;
					} catch { isMember = false; }
				}
				if (!isMember) { skipped.push(character.name); continue; }
				try {
					const updated = store.earnXp(userId, character.id, amount);
					granted.push(`${updated.name} (${store.xpOf(updated)} XP)`);
				} catch (err) {
					skipped.push(`${character.name}: ${(err && err.message) || err}`);
				}
			}
			if (!granted.length) {
				await message.reply(`No characters registered to members of this server were found. (${all.length} total character${all.length === 1 ? "" : "s"} in the store.)`);
				return;
			}
			const list = granted.slice(0, 40).join(", ") + (granted.length > 40 ? `, …and ${granted.length - 40} more` : "");
			await message.reply(`✅ Granted **${amount} XP** to **${granted.length}** character${granted.length === 1 ? "" : "s"} on this server:\n${list}`);
			return;
		}

		// ---- single character grant ----
		const char = store.find(message.author.id, target);
		if (!char) {
			await message.reply(`❌ No character named "${target}".`);
			return;
		}
		// Determine the recipient of the XP / character registration.
		let targetUserId = char.userId; // default: the character's owner
		let targetLabel = `the owner (${message.author.username})`;
		if (recipient && recipient.toLowerCase() !== "player") {
			// A Discord server user was specified: register the character to them.
			const mention = recipient.match(/^<@!?(\d+)>$/);
			const id = mention ? mention[1] : recipient.replace(/^@/, "");
			const recipientMember = id ? message.guild && message.guild.members.cache.get(id) : null;
			targetUserId = id || char.userId;
			targetLabel = recipientMember ? `@${recipientMember.user.username}` : `user ${id}`;
			// Re-parent the character to the new owner so they can manage it.
			try {
				store.update(char.userId, char.id, { userId: targetUserId });
			} catch (e) { /* field may not be patchable; handled below */ }
		}
		try {
			const updated = store.earnXp(targetUserId, char.id, amount);
			await message.reply(`✅ Granted **${amount} XP** to **${updated.name}** (now ${store.xpOf(updated)} XP) for ${targetLabel}.`);
		} catch (err) {
			await message.reply(`❌ ${(err && err.message) || err}`);
		}
	});

	robot.registerHelpLine( `\`${prefix}xpgrant <Name> <Amount> [player|@user]\`: __Award XP__ - grant experience to one character (owner, Server Admin, or boss). Omit recipient or use \`player\` for the owner; mention a user to register the character to them.\n\t\`${prefix}xpgrant allserver <Amount>\`: __Award XP (Server)__ - grants \`<Amount>\` XP to EVERY character owned by a member of the server this is run in (open to anyone with the Discord **Administrator** permission, or the bot boss). Must be run in a server, not a DM. See \`${prefix}help xpgrant\`.`);

	robot.registerHelpLine( `\`${prefix}char:<Name>:<Skill>\`: __Character Roll__ - roll a skill for a saved character (e.g. \`${prefix}char:Ronin:Kenjutsu\`). Use an attribute for an unskilled roll. If <Name> is omitted, your active character is used. Add tags like \`tn15\`, \`raise1\`, \`+2\`, \`-1\`, \`emphasis\`, \`keeplow\`, \`mastery\`, \`unskilled\` (e.g. \`char:Ronin:Kenjutsu tn15 raise1 emphasis\`).`);

	robot.registerHelpLine( `\`${prefix}#k#\`: __Roll Dice__ - Will roll a pool of dice and keep a portion of them [# = 0-99]. see \`${prefix}help roll\` for more.`);
	robot.registerCommand( /([0-9]{1,2})k([0-9]{1,2})(\.|!)?(.*)?/i, ( message, syll ) =>
	{																		  //Syll = [#]k[#][.!*][...words...]

		//setup
		var currPool = new DicePool( Number.parseInt( syll[1] ), Number.parseInt( syll[2] ) );

		if ( syll[3] === '!' )			{	currPool.emphasis = true;	}
		else if ( syll[3] === '.' )		{	currPool.explodeOn = 11;	}

		currPool.owner = message.author;
		let wordy = true;

		//read and interpret each token
		const tagPattern = /([A-Z\+_-]+)([0-9]{0,2})/ig;
		let tokens = Array.from( ( syll[4] || "" ).matchAll( tagPattern ) );
		
		//-syll[4].trim().split(/\s+/g); //
		tokens.forEach( token =>
		{
			switch ( token[1].toLowerCase() )
			{
				/*/case 'ns':
				case 'no_save':
					saveRoll = false;
					break;
				//case 'tr':
				case 'test_roll':
					isTestRoll = true;
					break;*/
				//case 'em':
				case 'emphasis':
					currPool.emphasis = true;
					break;
				case 'keeplow':
					currPool.keepHigh = false;
					break
				//case 'ma':
				case 'mastery':
					currPool.explodeOn = currPool.explodeOn === 11 ? 11 : 9;
					break;
				//case 'ns':
				case 'no_show':
					wordy = false;
					break;
				//case 'un':
				case 'unskilled':
					currPool.explodeOn = currPool.explodeOn === 9 ? 9 : 11;
					break;
				case '+':
					currPool.bonus += Number.parseInt( token[2] );
					break;
				case '-':
					currPool.bonus -= Number.parseInt( token[2] );
					break;
				case 'tn':
					currPool.TN = Number.parseInt( token[2] );
					break;
				case 'raise':
					currPool.raises = Number.parseInt( token[2] );
					break;
			}
		});
				// Execute the roll (applies the Rule of 10, rolls, and prints).
		message.channel.send( executePool( currPool, wordy ) );


	  //Save Roll
		/*if ( saveRoll )
		{
			//-client.rollMap.set( message.channel.id, currPool ); //is there any reason to save this?
			client.rollMap.set( message.author.id, currPool );
		}

		if ( isTestRoll )
		{
			testRoll = currPool;
			testRoll.owner = 'Test';
			msg = `Sure thing, Boss!\n${msg}\nThis is now the Versus Test Roll`;
		}*/
	});

	const rollHelpTopic = `__Roll the Dice__
Function: Rolls a pool of dice. Obeys the rule of 10.
Form: \`${prefix}xKy{!|.} {Extra Tags}\`
\t\`x\` a number from 0 to 99, how many dice are rolled.
\t\`y\` a number from 0 to 99, how many dice are kept.
\t\`!\` *optional*; adding this causes natural 1's to be rerolled once.
\t\`.\` *optional*; adding this prevents dice from exploding.
Extra Tags:
\t\`-#\` subtract # from the roll's result.
\t\`+#\` add # to the roll's result.
\t\`emphasis\` causes natural 1's to be rerolled once.
\t\`mastery\` makes dice explode on 9s.
\t\`raise#\` calls # raises on the roll, increasing the TN.
\t\`unskilled\` prevents dice from exploding.`;

//\t\`no_show\` only display the final result of the roll.
//\t\`tn#\` sets the Target Number for the roll.

	const charRollHelpTopic = `__Character Rolls__
Function: Roll a skill (or attribute for an unskilled roll) for a saved character. Obeys the Rule of 10.
Form: \`${prefix}char:<Name>:<Skill> {tags}\`
\t\`<Name>\` the character's name. Omit it to use your active character (set one with \`${prefix}character\` → **Set Active**).
\t\`<Skill>\` a skill name (e.g. \`Kenjutsu\`) or an attribute (\`agility\`, \`awareness\`, \`sta\`...) for an unskilled roll.
\tSkill roll: pool = Skill Rank + Trait, keep = Trait. Unskilled: keeps floor(Trait/2), never explodes.
Extra Tags:
\t\`tn#\` sets the Target Number (\`target#\` also works).
\t\`raise#\` calls # raises (+5 TN each).
\t\`+#\` adds # to the roll; \`-#\` subtracts #.
\t\`emphasis\` rerolls natural 1s once (same as \`~#k#!\`).
\t\`mastery\` makes dice explode on 9s.
\t\`unskilled\` forces an unskilled (non-exploding) roll.
\t\`keeplow\` keeps the lowest dice instead of the highest.
Examples: \`${prefix}char:Kenjutsu\` (active character), \`${prefix}char:Ronin:Kenjutsu tn15 raise1\`, \`${prefix}char:Etiquette emphasis\`.
See also: \`${prefix}help roll\` for the generic dice pool syntax, \`${prefix}help character\` for character management.`;

	const xpgrantHelpTopic = `__Award XP (xpgrant)__
Function: award experience points to characters.
Form 1 — one character: \`${prefix}xpgrant <Name> <Amount> [player|@user]\`
\t\`<Name>\` the character's name.
\t\`<Amount>\` number of XP to add.
\t\`[player]\` (or omitted): award the character's owner.
\t\`[@user]\` mention a Discord user to register the character to them and award it.
\tWho: the character's owner, a server member with the **Administrator** permission, or the bot boss.
\tExample: \`${prefix}xpgrant Joto 5\`, \`${prefix}xpgrant Joto 5 @Player\`.
Form 2 — whole server: \`${prefix}xpgrant allserver <Amount>\`
\tAdds \`<Amount>\` XP to **every character whose owner is a member of the Discord server** the command is run in. Characters owned by people outside the server (or non-members) get nothing.
\tWho: anyone with the Discord **Administrator** permission in this server, or the bot boss (no boss-only lock).
\tMust be used inside a server — it is refused in DMs.
\tExample: \`${prefix}xpgrant allserver 5\` gives every PC on the server 5 XP and reports each character's new total.
Notes: \`<Amount>\` must be a positive integer. The bot reports how many characters were granted XP and lists their names/totals.`;

	robot.registerHelpTopic( /^(?:roll|dice|pool)$/i, rollHelpTopic );
	robot.registerHelpTopic( /^(?:char|character.?roll|charroll)$/i, charRollHelpTopic );
	robot.registerHelpTopic( /^(?:xpgrant|xp|awardxp|award.?xp|allserver)$/i, xpgrantHelpTopic );
};
