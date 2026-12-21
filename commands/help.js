module.exports = (robot) => 
{
	const prefix = robot.config.prefix;

	const helpHelptopic = `__Instruction Manual__
Function: displays information about Pan Ku\'s various blessings.
Form: \`${prefix}help\` or \`${prefix}help {cmd}\`
\t\`{cmd}\` *optional* the name of another valid prayer to Pan Ku.
Notes: Will list available blessings along with a brief summary if an individual prayer is not specified`

	robot.registerHelpTopic( /^(?:help|h)$/i, helpHelptopic );

	// Split text into chunks of at most 2000 chars (Discord's message limit),
	// preferring newline boundaries so help lines don't break mid-sentence.
	function chunkText( text, limit = 2000 )
	{
		if ( text.length <= limit )
		{	return [ text ];	}

		const chunks = [];
		let rest = text;
		while ( rest.length > limit )
		{
			let cut = rest.lastIndexOf( "\n", limit );
			if ( cut <= 0 )
			{	cut = limit;	}
			chunks.push( rest.slice( 0, cut ) );
			rest = rest.slice( cut );
		}
		if ( rest.length )
		{	chunks.push( rest );	}
		return chunks;
	}

	// Try to DM the user; if DMs are closed, fall back to the channel.
	async function sendHelpText( message, text )
	{
		const chunks = chunkText( text );

		try
		{
			for ( const chunk of chunks )
			{
				await message.author.send( chunk );
			}
		}
		catch ( err )
		{
			let headerSent = false;
			for ( const chunk of chunks )
			{
				try
				{
					if ( !headerSent )
					{
						// Send the notice as its own message so it can't push a
						// chunk over Discord's 2000 character limit.
						await message.channel.send( `${message.author.username} (couldn't DM you — here is your help)` );
						headerSent = true;
					}
					await message.channel.send( chunk );
				}
				catch ( err2 )
				{
					console.error( "Failed to send help:", ( err2 && err2.message ) || err2 );
				}
			}
		}
	}

	robot.registerCommand(/h(?:elp)?\s*([a-z]*)?/i, `\`${prefix}help {prayer}\`: __Manual__ - displays detailed information about other prayers.`, (message, test) =>
	{
		if ( test[1] )
		{
			const topic = String( test[1] || "" ).trim().toLowerCase();
			let found;

			// Exact whole-word match first: wrap each topic regex so it must match
			// the entire topic name (e.g. "char" must not match the "h" in "help").
			for ( const entry of robot.helpTopic.entries() )
			{
				const src = entry[0].source.replace( /^\^/, "" ).replace( /\$$/, "" );
				if ( new RegExp( `^(?:${src})$`, "i" ).test( topic ) )
				{
					found = entry[0];
					break;
				}
			}
			// Fall back to a loose substring match (unchanged legacy behaviour).
			if ( !found )
			{
				for ( const entry of robot.helpTopic.entries() )
				{
					if ( entry[0].test( topic ) )
					{
						found = entry[0];
						break;
					}
				}
			}
			
			if ( !message.channel.isDMBased() )
			{	message.channel.send(`**${message.author.username} has consulted the mad dragon and they have ${ !found ? "not " : "" }responded**`);	}

			if ( found )
			{	
				sendHelpText( message, robot.helpTopic.get( found ) );
			}
			else
			{
				sendHelpText( message, `No prayer named \`${test[1]}\` was found. Try \`${prefix}help\` for the full list of prayers, or \`${prefix}help roll\` for the dice manual.`);
			}
		}
		else
		{
			if ( !message.channel.isDMBased() )
			{
				message.channel.send(`**${message.author.username} has gazed into the vast cosmos**`);
			}

			sendHelpText( message, `I am Pan Ku, the Mad Dragon. My whims shall determine your fate!
All prayers are case insensitive so yell if you wish. Speak slowly though, add spaces between tags so I can understand you.
Curly braces \`{}\` denote optional features explained in the help text for the individual prayer.
For more detail on individual prayers use \`${prefix}help {prayer}\`. Example: \`${prefix}help roll\` or \`${prefix}help character\`.

__Available Prayers__
${ Array.from( robot.helpLine ).sort().join('\n\t') }

__Detailed Help Topics__ (use \`${prefix}help {topic}\`)
\`roll\`, \`character\`, \`char\`, \`xpgrant\`, \`fw\`, \`purse\`, \`guide\`, \`battle\`, \`Opportunity\`, \`help\``);
		}
	});
}