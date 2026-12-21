const { Client, Events, GatewayIntentBits, Partials } = require('discord.js');

let dateOfLastMessage;

const fs = require( 'fs' );
const path = require( 'path' );

let config;
try
{
	config = require( './config.json' );
}
catch (err)
{
	console.error( 'Could not load config.json - create it in the project folder with your bot token and prefix:' );
	console.error( '  { "token": "YOUR_DISCORD_BOT_TOKEN", "prefix": "~" }' );
	process.exit( 1 );
}
if ( !config || !config.token || !config.prefix )
{
	console.error( 'config.json must define both "token" and "prefix".' );
	process.exit( 1 );
}

// Last-resort safety net: log unhandled promise rejections instead of letting
// Node's default policy crash the whole bot (audit finding #3).
process.on( 'unhandledRejection', ( reason ) =>
{
	console.error( 'Unhandled promise rejection:', reason );
} );

const Robot = require( './robot' );

// Initialize Bot
const robot = new Robot();

const client = new Client({ 
	intents: [
		GatewayIntentBits.Guilds,
		GatewayIntentBits.GuildMessages,
		GatewayIntentBits.MessageContent,
		GatewayIntentBits.DirectMessages,
	],
	partials: [
		Partials.Channel,
	]
});

robot.client = client;

client.once ( Events.ClientReady, c => { 

	/*fs.appendFile( 'logFile.txt', `\n\n----------Booted up ${dateOfLastMessage.toUTCString()}----------` , function (err) {
		if ( err !== null )
		{
			console.log(`File Error -> ${err}`);
			throw err;
		}
	});*/

	console.log( `${c.user.tag} is ready!\nBot prefix = [ ${config.prefix} ]` ); 
});

client.on( Events.MessageCreate, message =>
{
	dateOfLastMessage = new Date();
	robot.processRequest( message );	
});

client.on( Events.InteractionCreate, interaction =>
{
	robot.emit( 'interactionCreate', interaction );
});

client.login( config.token );

robot.load( path.resolve( __dirname, "commands" ) );
robot.load( path.resolve( __dirname, "guides" ) );
