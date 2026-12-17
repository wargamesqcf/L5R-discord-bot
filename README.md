# Panku
 The mad dragon is a small fork of onnotangu https://github.com/Saelvarath/Arenjii/tree/Onnotangu
 
 
A Discord bot for rolling (and keeping )dice, L5R 4e style. 

## Want to add the mad dragon to your Channel?

Onnotangu is still in development; there are still plenty of potential features to add, UX to improve, optimization work, testing to do and there are certainly bugs hiding that need to be squashed.
If that doesn't put you off, then by all means click [here](https://discord.com/api/oauth2/authorize?client_id=1067907068369063977&permissions=8&scope=bot) for the Discord invite.

## How can I help?

If you are a developer feel free to download the project and tinker, or contact me with questions/suggestions. Panku is written in Javascript.

If you are not a developer, I could always use people dedicated and/or crazy enough to make some of the weirdest rolls possible and try to break the bot, point out where I've gotten the rules wrong and give feedback and suggestions about every aspect of it.



## How to use Panku
Once you have access to a working instance of the bot, you can interact with it using commands prefixed with a character set (default: `~`).

### Basic Commands
Use the `help` command to see all available commands and their descriptions. You can also get detailed information on specific commands by appending them to the `help` command.

### Available Commands:
- **roll**: `__Roll the Dice__` - Rolls a pool of dice. Obeys the rule of 10.
- **character**: `__Character Sheet__` - Create and manage your L5R characters (clan, family, school, stats, skills, magic).
- **char**: `__Character Rolls__` - Roll a skill (or attribute for an unskilled roll) for a saved character. Obeys the Rule of 10.
- **xpgrant**: `__Award XP (xpgrant)__` - Award experience points to characters.
- **fw**: `__Fortunes and Winds__` - Play the Rokugani dice game Fortunes and Winds with live board, Kanji dice, side bets, and currency tracking.
- **purse**: `__Rokugan Purse__` - Track and manage your Koku, Bu, Zeni, and Fu for Fortunes and Winds.
- **guide**: `__Mechanic Manual__` - Gives helpful information about various L5R Mechanics.
- **battle**: `__Mechanic Manual__` - Gives helpful information about various L5R battles.
- **Opportunity**: `__Heroic Opportunities__` - Generates a random Heroic Opportunity for use in Mass Battle.
- **help**: `__Instruction Manual__` - Displays information about Pan Ku's various blessings.

### Examples:
- `~help` — Show all available commands.
- `~help roll` — Show detailed info on how to roll dice.
- `~help character` — Show how to create and manage characters.
- `~help fw` — Show how to play Fortunes and Winds.

__*__ You will have to make your own config.json file if you want to run your own version of the bot. See below.

## Config.json
create a file named 'config.json' in the project folder and paste the code below into it:
>{  
>	"token": "__Your Discord Bot Token Here__",  
>	"prefix": "~" 
>}  

