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
		// Parse optional trailing tags (e.g. "kenjutsu tn15", "agility raise2")
		let customTn, customRaises, customBonus = 0, customExplode, keepHigh = true;
		const tagPattern = /\b(tn|target|raise|emphasis|mastery|unskilled|keeplow|\+\d+|\-\d+)\s*(\d*)/gi;
		const tokens = Array.from((skillToken || "").matchAll(tagPattern));
		for (const t of tokens) {
			const tag = t[1].toLowerCase();
			const num = t[2] ? Number(t[2]) : null;
			if (tag === "tn" || tag === "target") customTn = num;
			else if (tag === "raise") customRaises = num;
			else if (tag === "mastery") customExplode = 9;
			else if (tag === "unskilled") customExplode = 11;
			else if (tag === "keeplow") keepHigh = false;
			else if (tag[0] === "+") customBonus += (num || 0);
			else if (tag[0] === "-") customBonus -= (num || 0);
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
		currPool.emphasis = res.emphasis;
		currPool.keepHigh = keepHigh;
		currPool.TN = res.tn;
		currPool.raises = (customRaises != null ? customRaises : res.raises);
		currPool.bonus += customBonus || 0;
		currPool.owner = `${message.author.username} (${res.character.name})`;

		const out = executePool( currPool, true );
		await message.channel.send(`${out}\n_${res.note}_`);
	});

	robot.registerCommand( /xpgrant\s+([^\s]+)\s+(\d+)(?:\s+(.+))?/i, async (message, syll) =>
	{
		// Admin role or boss only.
		const boss = robot.config ? robot.config.boss : undefined;
		const bosses = boss == null ? [] : (Array.isArray(boss) ? boss : [boss]);
		const isAdmin = !!(message.member && message.member.permissions && message.member.permissions.has("Administrator"));
		if (!bosses.some(b => String(b).trim() === message.author.id) && !isAdmin) {
			await message.reply("Only an admin or boss can award XP.");
			return;
		}
		const charName = (syll[1] || "").trim();
		const amount = Number(syll[2]);
		const recipient = (syll[3] || "").trim();
		const store = sharedStore();
		const char = store.find(message.author.id, charName);
		if (!char) {
			await message.reply(`❌ No character named "${charName}".`);
			return;
		}
		// Determine the recipient of the XP / character registration.
		let targetUserId = char.userId; // default: the character's owner
		let targetLabel = `the owner (${message.author.username})`;
		if (recipient && recipient.toLowerCase() !== "player") {
			// A Discord server user was specified: register the character to them.
			const mention = recipient.match(/^<@!?(\d+)>$/);
			const id = mention ? mention[1] : recipient.replace(/^@/, "");
			const member = id ? message.guild && message.guild.members.cache.get(id) : null;
			targetUserId = id || char.userId;
			targetLabel = member ? `@${member.user.username}` : `user ${id}`;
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

	robot.registerHelpLine( `\`${prefix}xpgrant <Name> <Amount> [player|@user]\`: __Award XP__ - grant experience to a character (admin/boss only). Omit recipient or use \`player\` for the owner; mention a user to register the character to them.`);

	robot.registerHelpLine( `\`${prefix}char:<Name>:<Skill>\`: __Character Roll__ - roll a skill for a saved character (e.g. \`${prefix}char:Ronin:Kenjutsu\`). Use an attribute for an unskilled roll. If <Name> is omitted, your active character is used. Add tags like \`tn15\`, \`raise1\`, \`+2\`, \`-1\`, \`keeplow\`, \`mastery\`, \`unskilled\` (e.g. \`char:Ronin:Kenjutsu tn15 raise1\`).`);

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

	robot.registerHelpTopic( /roll/i, rollHelpTopic );
};
