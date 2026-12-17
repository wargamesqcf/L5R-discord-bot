module.exports = (robot) => {
	const prefix = robot.config.prefix;

	let guideTopic = `__Mechanic Manual__
Function: gives helpful information about various L5R Mechanics.
Form: \`${prefix}guide\` or \`${prefix}guide {query}\`
	\`{query}\` *optional* the name of a mechanic you are having trouble remembering
Notes: will display a list of available queries if none is specified.`;

let battleTopic = `__Mechanic Manual__
Function: gives helpful information about various L5R Mechanics.
Form: \`${prefix}battle\` or \`${prefix}battle {query}\`
	\`{query}\` *optional* the name of a mechanic you are having trouble remembering
Notes: will display a list of available queries if none is specified.`;


	robot.registerHelpTopic( /^(?:guide|g)$/i, guideTopic );
	robot.registerCommand( /g(?:uide)?\s*(.*)?/i, `\`${prefix}guide {query}\`: __Mechanics Manual__ a helpful guide to various L5R Mechanics.`, ( message, test ) => {
		let query = ( test[1] || "" ).trim().toLowerCase();
		let found = query && robot.guideMap.has( query );

		if ( found ) {
			message.channel.send( `**${query}**\n${robot.guideMap.get( query )}` );
		} else {
			message.author.send(`**__List of available guides__**\n${ Array.from( robot.guideMap.keys() ).filter( k => k ).sort().join(', ') }`);
		}
	});



	robot.registerHelpTopic( /^(?:battle|b)$/i, battleTopic );
	robot.registerCommand( /b(?:attle)?\s*(.*)?/i, `\`${prefix}battle {query}\`: __Mechanics Manual__ a helpful guide to various L5R battles.`, ( message, test ) => {
		let query = ( test[1] || "" ).trim().toLowerCase();
		let found = query && robot.battleMap.has( query );

		if ( found ) {
			message.channel.send( `**${query}**\n${robot.battleMap.get( query )}` );
		} else {
			message.author.send(`**__List of available battles__**\n\t${ Array.from( robot.battleMap.keys() ).sort().join('\n\t') }`);
		}
	});




}