require('dotenv').config(); // <--- MOHIM

const {
    Client,
    GatewayIntentBits,
    ChannelType,
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    REST,
    Routes,
    SlashCommandBuilder,
    PermissionFlagsBits,
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle,
    MessageFlags,
    StringSelectMenuBuilder,
    StringSelectMenuOptionBuilder,
    Events
} = require('discord.js');
const sqlite3 = require('sqlite3').verbose();

// ============ CONFIG ============
const TOKEN = process.env.TOKEN;
const CLIENT_ID = process.env.CLIENT_ID;
const OWNER_ID = process.env.OWNER_ID;

if (!TOKEN) {
    console.error('❌ ERROR: TOKEN is missing in .env file!');
    process.exit(1);
}

// ============ ANTI-CRASH ============
process.on('unhandledRejection', (err) => {
    console.error('[Anti-Crash] Unhandled Rejection:', err?.message || err);
});
process.on('uncaughtException', (err) => {
    console.error('[Anti-Crash] Uncaught Exception:', err?.message || err);
});

// ============ DATABASE ============
const db = new sqlite3.Database('./apostado_database.sqlite', (err) => {
    if (err) {
        console.error('DB error:', err.message);
        process.exit(1);
    }
    console.log('SQLite connected.');
    initDatabase();
});

function initDatabase() {
    db.run(`CREATE TABLE IF NOT EXISTS settings (
        guild_id TEXT PRIMARY KEY,
        staff_role_id TEXT,
        match_category_id TEXT,
        logs_channel_id TEXT,
        results_channel_id TEXT,
        ping_role_id TEXT,
        currency TEXT DEFAULT 'MAD',
        maintenance_mode INTEGER DEFAULT 0
    )`, () => {
        const cols = ['staff_role_id', 'match_category_id', 'logs_channel_id', 'results_channel_id', 'ping_role_id', 'currency', 'maintenance_mode'];
        cols.forEach(c => db.run(`ALTER TABLE settings ADD COLUMN ${c}`, () => {}));
    });

    db.run(`CREATE TABLE IF NOT EXISTS user_stats (
        user_id TEXT PRIMARY KEY,
        wins INTEGER DEFAULT 0,
        losses INTEGER DEFAULT 0,
        wagered REAL DEFAULT 0,
        won REAL DEFAULT 0
    )`, () => {
        const cols = ['wins INTEGER DEFAULT 0', 'losses INTEGER DEFAULT 0', 'wagered REAL DEFAULT 0', 'won REAL DEFAULT 0'];
        cols.forEach(c => db.run(`ALTER TABLE user_stats ADD COLUMN ${c}`, () => {}));
    });

    db.run(`CREATE TABLE IF NOT EXISTS bet_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        guild_id TEXT,
        winner_id TEXT,
        loser_id TEXT,
        match_title TEXT,
        stake REAL,
        timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);

    db.run(`CREATE TABLE IF NOT EXISTS match_counters (
        guild_id TEXT PRIMARY KEY,
        last_num INTEGER DEFAULT 0
    )`);
}

// ============ CLIENT ============
const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.GuildVoiceStates
    ]
});

// ============ STATE ============
const confirmations = new Map();          // channelId -> match confirmation
const cancelVotes = new Map();            // channelId -> Set(userId)
const privateMatchPasswords = new Map();  // messageId -> password
const staffCooldowns = new Map();         // userId -> timestamp
const matchVotes = new Map();             // channelId -> vote state
const activePlayers = new Set();          // userId in an active queue/match
const matchVoiceChannels = new Map();     // textChannelId -> voiceChannelId
const queueVoiceChannels = new Map();     // queueMessageId -> voiceChannelId
let matchCounter = 0;

// ============ SLASH COMMAND ============
const commands = [
    new SlashCommandBuilder()
        .setName('create-bet')
        .setDescription('Create an apostado bet queue (public or private)')
        .addStringOption(o => o.setName('title').setDescription('Match / bet title').setRequired(true))
        .addStringOption(o => o.setName('price').setDescription('Stake amount').setRequired(true))
        .addStringOption(o => o.setName('mode').setDescription('Format').setRequired(true)
            .addChoices(
                { name: '1v1', value: '1v1' },
                { name: '2v2', value: '2v2' },
                { name: '3v3', value: '3v3' },
                { name: '4v4', value: '4v4' }
            ))
        .addStringOption(o => o.setName('rules').setDescription('Rules / Gelo').setRequired(true)
            .addChoices(
                { name: 'Gelo Normal', value: 'Gelo Normal' },
                { name: 'Gelo Infinito', value: 'Gelo Infinito' },
                { name: 'Full UMP & XM8', value: 'Full UMP & XM8' }
            ))
        .addStringOption(o => o.setName('type').setDescription('Visibility').setRequired(true)
            .addChoices(
                { name: 'Public', value: 'pub' },
                { name: 'Private (password)', value: 'prv' }
            ))
].map(c => c.toJSON());

const rest = new REST({ version: '10' }).setToken(TOKEN);

// ============ HELPERS ============
const getSettings = (guildId) => new Promise(resolve => {
    db.get(`SELECT * FROM settings WHERE guild_id = ?`, [guildId], (err, row) => {
        resolve(row || {
            staff_role_id: null, match_category_id: null,
            logs_channel_id: null, results_channel_id: null,
            ping_role_id: null, currency: 'MAD', maintenance_mode: 0
        });
    });
});

// Generates sequential voice channel names: 🔊 apostado-0001, 🔊 apostado-0002, ...
const getNextApostadoName = (guildId, prefix = '🔊 apostado') => new Promise((resolve) => {
    db.get(`SELECT last_num FROM match_counters WHERE guild_id = ?`, [guildId], (err, row) => {
        const current = row?.last_num || matchCounter || 0;
        const next = current + 1;
        matchCounter = next;
        const padded = String(next).padStart(4, '0');

        db.run(`INSERT INTO match_counters (guild_id, last_num) VALUES (?, ?)
                ON CONFLICT(guild_id) DO UPDATE SET last_num = ?`, [guildId, next, next], () => {
            resolve(`${prefix}-${padded}`);
        });
    });
});

// Logs channel: records EVERY bot action
const sendLog = async (guild, title, description, color = 0x3498DB, imageUrl = null) => {
    if (!guild) return;
    const s = await getSettings(guild.id);
    if (!s.logs_channel_id) return;
    const ch = guild.channels.cache.get(s.logs_channel_id) || await guild.channels.fetch(s.logs_channel_id).catch(() => null);
    if (!ch) return;
    const emb = new EmbedBuilder()
        .setTitle(`📋 ${title}`)
        .setDescription(description)
        .setColor(color)
        .setTimestamp();
    if (imageUrl) emb.setImage(imageUrl);
    try { await ch.send({ embeds: [emb] }); } catch {}
};

// Results channel: dedicated ONLY to match winners/losers
const sendResult = async (guild, { matchName, winners, losers, stake, currency, proofBy, imageUrl = null }) => {
    if (!guild) return;
    const s = await getSettings(guild.id);
    if (!s.results_channel_id) return;
    const ch = guild.channels.cache.get(s.results_channel_id) || await guild.channels.fetch(s.results_channel_id).catch(() => null);
    if (!ch) return;

    const emb = new EmbedBuilder()
        .setTitle(`🏆 Match Result — ${matchName}`)
        .addFields(
            { name: '🥇 Winners', value: winners.length ? winners.join('\n') : 'N/A', inline: true },
            { name: '❌ Losers', value: losers.length ? losers.join('\n') : 'N/A', inline: true },
            { name: '💰 Stake', value: `${stake} ${currency || s.currency || 'MAD'}`, inline: true }
        )
        .setColor(0xF1C40F)
        .setTimestamp();

    if (proofBy) emb.setFooter({ text: `Verified by ${proofBy}` });
    if (imageUrl) emb.setImage(imageUrl);

    try { await ch.send({ embeds: [emb] }); } catch {}
};

const releaseMatchPlayers = (team1, team2) => {
    [...team1, ...team2].forEach(m => {
        const id = m.match(/<@!?(\d+)>/)?.[1];
        if (id) activePlayers.delete(id);
    });
};

// Deletes both text & voice channels created for the match
const deleteMatchChannels = async (guild, textChannelId, reason = 'Match ended/canceled') => {
    if (!guild) return;

    const tc = guild.channels.cache.get(textChannelId) || await guild.channels.fetch(textChannelId).catch(() => null);
    const tcName = tc?.name || textChannelId;
    const codeMatch = tc?.name?.match(/bet-(\d+)/i);
    const matchCode = codeMatch ? codeMatch[1] : null;
    const deletedNames = [];

    const vcId = matchVoiceChannels.get(textChannelId);
    if (vcId) {
        matchVoiceChannels.delete(textChannelId);
        const vc = guild.channels.cache.get(vcId) || await guild.channels.fetch(vcId).catch(() => null);
        if (vc) {
            deletedNames.push(vc.name);
            await vc.delete().catch(() => {});
        }
    }

    if (matchCode) {
        const extraChs = guild.channels.cache.filter(c =>
            c.id !== textChannelId &&
            (c.name === `bet-${matchCode}` || c.name.endsWith(`bet-${matchCode}`))
        );
        for (const [, ch] of extraChs) {
            deletedNames.push(ch.name);
            await ch.delete().catch(() => {});
        }
    }

    if (tc) {
        deletedNames.push(`#${tc.name}`);
        await tc.delete().catch(() => {});
    }

    if (deletedNames.length > 0) {
        sendLog(
            guild,
            '🗑️ Match Channels Deleted',
            `**Reason:** ${reason}\n**Deleted:** ${deletedNames.map(n => `\`${n}\``).join(', ')}`,
            0x95A5A6
        );
    } else {
        sendLog(
            guild,
            '🗑️ Match Cleanup',
            `**Reason:** ${reason}\n**Target:** \`${tcName}\``,
            0x95A5A6
        );
    }
};

// Cleans up orphan/abandoned apostado-XXXX voice channels & empty bet-XXXX text channels
async function cleanupOrphanChannels(guild) {
    if (!guild) return 0;
    let deletedCount = 0;
    const activeVcIds = new Set([...matchVoiceChannels.values(), ...queueVoiceChannels.values()]);

    for (const [, ch] of guild.channels.cache) {
        if (ch.type === ChannelType.GuildVoice && ch.name.includes('apostado-') && ch.members.size === 0 && !activeVcIds.has(ch.id)) {
            await ch.delete().catch(() => {});
            deletedCount++;
        }
        if (ch.type === ChannelType.GuildText && /^bet-\d+$/.test(ch.name) && !confirmations.has(ch.id) && !matchVotes.has(ch.id)) {
            await ch.delete().catch(() => {});
            deletedCount++;
        }
    }
    return deletedCount;
}

const movePlayersToVoiceChannel = async (guild, playerMentions, voiceChannel) => {
    if (!guild || !voiceChannel) return;
    for (const mention of playerMentions) {
        const userId = mention.match(/<@!?(\d+)>/)?.[1];
        if (!userId) continue;
        try {
            const member = await guild.members.fetch(userId).catch(() => null);
            if (member && member.voice && member.voice.channelId) {
                await member.voice.setChannel(voiceChannel.id).catch(() => {});
            }
        } catch {}
    }
};

async function createLobbyVoiceForQueue(guild, settings, creatorUserId, creatorMention) {
    const voiceName = await getNextApostadoName(guild.id, '🔊 apostado');
    const overwrites = [
        { id: guild.id, deny: [PermissionFlagsBits.Connect] },
        { id: creatorUserId, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect, PermissionFlagsBits.Speak] }
    ];
    if (settings.staff_role_id) {
        overwrites.push({
            id: settings.staff_role_id,
            allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect, PermissionFlagsBits.Speak, PermissionFlagsBits.MoveMembers]
        });
    }

    const vc = await guild.channels.create({
        name: voiceName,
        type: ChannelType.GuildVoice,
        parent: settings.match_category_id || null,
        permissionOverwrites: overwrites
    });

    await movePlayersToVoiceChannel(guild, [creatorMention], vc);
    return vc;
}

// ============ READY ============
client.once(Events.ClientReady, async (c) => {
    console.log(`Bot online as ${c.user.tag}`);
    console.log(`Serving ${c.guilds.cache.size} guild(s).`);
    try {
        await rest.put(Routes.applicationCommands(CLIENT_ID), { body: commands });
        console.log('Slash commands registered.');
    } catch (e) {
        console.error('Failed to register commands:', e);
    }

    // Cleanup leftover orphan channels from before restart
    for (const [, guild] of c.guilds.cache) {
        const cleaned = await cleanupOrphanChannels(guild);
        if (cleaned > 0) {
            console.log(`Cleaned ${cleaned} orphan channel(s) in ${guild.name}`);
            sendLog(guild, '🧹 Startup Cleanup', `Deleted **${cleaned}** leftover orphan channel(s) after bot restart.`, 0x95A5A6);
        }
    }
});

// Auto-delete empty queue voice channels when the last player disconnects
client.on(Events.VoiceStateUpdate, async (oldState, newState) => {
    const leftChannel = oldState.channel;
    if (!leftChannel || !oldState.guild) return;
    if (oldState.channelId === newState.channelId) return;

    const isQueueVc = [...queueVoiceChannels.values()].includes(leftChannel.id);
    if (isQueueVc && leftChannel.members.size === 0) {
        const entry = [...queueVoiceChannels.entries()].find(([, vcId]) => vcId === leftChannel.id);
        if (entry) queueVoiceChannels.delete(entry[0]);
        const name = leftChannel.name;
        await leftChannel.delete().catch(() => {});
        sendLog(oldState.guild, '🗑️ Empty Voice Lobby Deleted', `**Channel:** \`${name}\` deleted because everyone disconnected.`, 0x95A5A6);
    }
});

// ============ MESSAGE COMMANDS ============
client.on(Events.MessageCreate, async message => {
    if (message.author.bot || !message.guild) return;

    const args = message.content.trim().split(/ +/);
    const cmd = args[0].toLowerCase();
    const guildId = message.guild.id;
    const isAdmin = message.member.permissions.has(PermissionFlagsBits.Administrator);
    const isOwner = message.author.id === OWNER_ID;

    // -------- !cmd --------
    if (cmd === '!cmd') {
        const s = await getSettings(guildId);
        const isStaff = s.staff_role_id && message.member.roles.cache.has(s.staff_role_id);

        const help = new EmbedBuilder()
            .setTitle('📖 Apostado Bot — Commands')
            .setDescription('Complete guide to running bet queues and managing matches.')
            .setColor(0x2B2D31)
            .setThumbnail(client.user.displayAvatarURL())
            .setTimestamp()
            .setFooter({ text: `Requested by ${message.author.username}`, iconURL: message.author.displayAvatarURL() });

        help.addFields({
            name: '👥 Public',
            value:
                '• `/create-bet` — open a bet queue + voice `apostado-0001` (auto-joins Team 1)\n' +
                '• `!stats [@User]` — wins, losses, wagered, won\n' +
                '• `!history [@User]` — last 5 bets\n' +
                '• `!leaderboard` — top 10 players\n' +
                '• `!cancel` — vote to cancel the current match (2 votes needed)\n' +
                '• `!bal [@User]` — show net profit'
        });

        if (isAdmin || isStaff || isOwner) {
            help.addFields({
                name: '🛡️ Staff & Protection',
                value:
                    '• `!finish @Winner` — (with screenshot) declare winner, update stats, post results, delete channels\n' +
                    '• `!forcecancel` — instantly cancel and delete match text & voice channels\n' +
                    '• `!unlock @User` / `!unlockall` — free stuck player(s) from active queue lock\n' +
                    '• `!cleanup` — delete any orphan/empty `apostado-XXXX` or `bet-XXXX` channels'
            });
        }

        if (isOwner) {
            help.addFields({
                name: '👑 Owner',
                value:
                    '• `!settings` — view config\n' +
                    '• `!maintenance` — toggle maintenance mode\n' +
                    '• `!setstaffrole @Role` / `!unstaffrole`\n' +
                    '• `!setmatchcategory <ID>`\n' +
                    '• `!setlogs <ChannelID>` / `!removelogs`\n' +
                    '• `!setresults <ChannelID>` / `!removeresults`\n' +
                    '• `!setpingrole @Role` / `!removepingrole`\n' +
                    '• `!setcurrency <code>` — default MAD\n' +
                    '• `!addwins @User <n>` / `!addlose` / `!removewins` / `!removelose`\n' +
                    '• `!resetcounter` — reset `apostado-0001` counter to 0\n' +
                    '• `!resetall` — wipe all stats & history'
            });
        }

        return message.reply({ embeds: [help] });
    }

    // -------- !unlock / !unlockall --------
    if (cmd === '!unlock' || cmd === '!unlockall') {
        const s = await getSettings(guildId);
        const isStaff = s.staff_role_id && message.member.roles.cache.has(s.staff_role_id);
        if (!isAdmin && !isStaff && !isOwner) return message.reply('❌ Staff only.');

        if (cmd === '!unlockall') {
            const count = activePlayers.size;
            activePlayers.clear();
            sendLog(message.guild, '🔓 All Players Unlocked', `Cleared **${count}** active player lock(s) by <@${message.author.id}>.`, 0x2ECC71);
            return message.reply(`✅ Unlocked **${count}** player(s). Everyone can create/join bets now.`);
        }

        const target = message.mentions.users.first();
        if (!target) return message.reply('❌ Use: `!unlock @User`');
        activePlayers.delete(target.id);
        sendLog(message.guild, '🔓 Player Unlocked', `**Player:** <@${target.id}>\n**By:** <@${message.author.id}>`, 0x2ECC71);
        return message.reply(`✅ <@${target.id}> has been unlocked from active queue state.`);
    }

    // -------- !cleanup --------
    if (cmd === '!cleanup') {
        const s = await getSettings(guildId);
        const isStaff = s.staff_role_id && message.member.roles.cache.has(s.staff_role_id);
        if (!isAdmin && !isStaff && !isOwner) return message.reply('❌ Staff only.');

        const deleted = await cleanupOrphanChannels(message.guild);
        sendLog(message.guild, '🧹 Manual Cleanup Executed', `Deleted **${deleted}** orphan channel(s) by <@${message.author.id}>.`, 0x95A5A6);
        return message.reply(`🧹 Cleaned up **${deleted}** orphan channel(s).`);
    }

    // -------- !resetcounter --------
    if (cmd === '!resetcounter') {
        if (!isOwner) return message.reply('❌ Owner only.');
        matchCounter = 0;
        db.run(`INSERT INTO match_counters (guild_id, last_num) VALUES (?, 0)
                ON CONFLICT(guild_id) DO UPDATE SET last_num = 0`, [guildId]);
        sendLog(message.guild, '🔢 Voice Counter Reset', `Voice channel counter reset to \`0000\` by <@${message.author.id}>.`, 0x3498DB);
        return message.reply('✅ Counter reset! Next voice channel will be `🔊 apostado-0001`.');
    }

    // -------- !cancel --------
    if (cmd === '!cancel') {
        const channelId = message.channel.id;
        const userId = message.author.id;

        if (!cancelVotes.has(channelId)) cancelVotes.set(channelId, new Set());
        const votes = cancelVotes.get(channelId);

        if (votes.has(userId)) {
            return message.reply({ content: '❌ You already voted to cancel this match!', flags: [MessageFlags.Ephemeral] });
        }
        votes.add(userId);

        const REQUIRED = 2;
        sendLog(message.guild, '🗳️ Match Cancel Vote', `**Channel:** #${message.channel.name}\n**Voter:** <@${userId}> (${votes.size}/${REQUIRED})`, 0xE67E22);

        if (votes.size >= REQUIRED) {
            const conf = confirmations.get(channelId);
            if (conf) {
                if (conf.timeoutId) clearTimeout(conf.timeoutId);
                releaseMatchPlayers(conf.team1, conf.team2);
            }

            await message.channel.send('⚠️ **Match canceled by player votes! Deleting channels in 3 seconds...**');
            sendLog(message.guild, '⚠️ Match Canceled by Votes', `**Channel:** #${message.channel.name}\n**Voters:** ${[...votes].map(id => `<@${id}>`).join(', ')}`, 0xFF0000);

            cancelVotes.delete(channelId);
            confirmations.delete(channelId);
            const guildRef = message.guild;
            setTimeout(() => deleteMatchChannels(guildRef, channelId, 'Canceled by player votes (!cancel)'), 3000);
        } else {
            await message.reply(`🗳️ **Cancel vote registered (${votes.size}/${REQUIRED})**. Another player must also type \`!cancel\`.`);
        }
        return;
    }

    // -------- !leaderboard --------
    if (cmd === '!leaderboard') {
        db.all(`SELECT * FROM user_stats ORDER BY wins DESC, losses ASC LIMIT 10`, [], (err, rows) => {
            if (err || !rows || !rows.length) return message.reply('❌ No player stats yet. Play some bets first!');

            let desc = '🏆 **Top 10 Players:**\n\n';
            rows.forEach((row, i) => {
                const medal = ['🥇', '🥈', '🥉'][i] || '🔹';
                const total = row.wins + row.losses;
                const wr = total > 0 ? ((row.wins / total) * 100).toFixed(1) : '0.0';
                desc += `${medal} **#${i + 1}** | <@${row.user_id}>\n`;
                desc += `└ 🏆 \`${row.wins}\` | ❌ \`${row.losses}\` | 📈 \`${wr}%\` | 💰 wagered \`${(row.wagered || 0).toFixed(2)}\` | won \`${(row.won || 0).toFixed(2)}\`\n\n`;
            });

            const emb = new EmbedBuilder()
                .setTitle('📊 Apostado Leaderboard')
                .setDescription(desc)
                .setColor(0xF1C40F)
                .setTimestamp()
                .setFooter({ text: `Requested by ${message.author.username}`, iconURL: message.author.displayAvatarURL() });

            message.reply({ embeds: [emb] });
        });
        return;
    }

    // -------- !stats / !bal --------
    if (cmd === '!stats' || cmd === '!bal') {
        const target = message.mentions.users.first() || message.author;
        db.get(`SELECT * FROM user_stats WHERE user_id = ?`, [target.id], (err, row) => {
            const wins = row?.wins || 0;
            const losses = row?.losses || 0;
            const wagered = row?.wagered || 0;
            const won = row?.won || 0;
            const total = wins + losses;
            const wr = total > 0 ? ((wins / total) * 100).toFixed(1) : '0.0';
            const net = (won - wagered).toFixed(2);

            const emb = new EmbedBuilder()
                .setTitle(`${cmd === '!bal' ? '💰 Balance' : '📊 Stats'} — ${target.username}`)
                .setThumbnail(target.displayAvatarURL())
                .addFields(
                    { name: '🏆 Wins', value: `${wins}`, inline: true },
                    { name: '❌ Losses', value: `${losses}`, inline: true },
                    { name: '📈 Win Rate', value: `${wr}%`, inline: true },
                    { name: '💵 Wagered', value: `${wagered.toFixed(2)}`, inline: true },
                    { name: '🏦 Won', value: `${won.toFixed(2)}`, inline: true },
                    { name: '📊 Net', value: `${net}`, inline: true }
                )
                .setColor(0x00AE86)
                .setTimestamp();

            message.reply({ embeds: [emb] });
        });
        return;
    }

    // -------- !history --------
    if (cmd === '!history') {
        const target = message.mentions.users.first() || message.author;
        db.all(`SELECT * FROM bet_history WHERE guild_id = ? AND (winner_id = ? OR loser_id = ?) ORDER BY id DESC LIMIT 5`,
            [guildId, target.id, target.id], (err, rows) => {
                if (err || !rows || !rows.length) return message.reply(`❌ No bet history for **${target.username}**.`);

                let desc = `Recent bets for <@${target.id}>:\n\n`;
                rows.forEach((row, i) => {
                    const win = row.winner_id === target.id;
                    desc += `**#${i + 1}** | ${win ? '🏆 WIN' : '❌ LOSS'} | **${row.match_title}** | stake \`${(row.stake || 0).toFixed(2)}\`\n`;
                });

                const emb = new EmbedBuilder()
                    .setTitle(`📜 History — ${target.username}`)
                    .setDescription(desc)
                    .setColor(0x3498DB)
                    .setTimestamp();

                message.reply({ embeds: [emb] });
            });
        return;
    }

    // -------- !settings --------
    if (cmd === '!settings') {
        if (!isAdmin && !isOwner) return message.reply('❌ No permission.');
        const s = await getSettings(guildId);
        const emb = new EmbedBuilder()
            .setTitle('⚙️ Apostado Bot Config')
            .addFields(
                { name: '🛡️ Staff Role', value: s.staff_role_id ? `<@&${s.staff_role_id}>` : 'Not set ❌' },
                { name: '📁 Match Category', value: s.match_category_id ? `\`${s.match_category_id}\`` : 'Not set ❌' },
                { name: '📋 Logs Channel', value: s.logs_channel_id ? `<#${s.logs_channel_id}>` : 'Not set ❌' },
                { name: '🏆 Results Channel', value: s.results_channel_id ? `<#${s.results_channel_id}>` : 'Not set ❌' },
                { name: '🔔 Ping Role', value: s.ping_role_id ? `<@&${s.ping_role_id}>` : 'Not set ❌' },
                { name: '💵 Currency', value: s.currency || 'MAD' },
                { name: '🛠️ Maintenance', value: s.maintenance_mode === 1 ? 'Enabled ⚠️' : 'Disabled ✅' }
            )
            .setColor(0x3498DB)
            .setTimestamp();
        return message.reply({ embeds: [emb] });
    }

    // -------- !maintenance --------
    if (cmd === '!maintenance') {
        if (!isOwner) return message.reply('❌ Owner only.');
        const s = await getSettings(guildId);
        const next = s.maintenance_mode === 1 ? 0 : 1;
        db.run(`INSERT INTO settings (guild_id, maintenance_mode) VALUES (?, ?)
                ON CONFLICT(guild_id) DO UPDATE SET maintenance_mode = ?`, [guildId, next, next]);
        sendLog(message.guild, '🛠️ Maintenance Mode Changed', `**Status:** ${next === 1 ? 'Enabled' : 'Disabled'}\n**By:** <@${message.author.id}>`, 0xE67E22);
        return message.reply(`🛠️ Maintenance mode: **${next === 1 ? 'Enabled ⚠️' : 'Disabled ✅'}**`);
    }

    // -------- !addwins / !addlose / !removewins / !removelose --------
    if (['!addwins', '!addlose', '!removewins', '!removelose'].includes(cmd)) {
        if (!isOwner) return message.reply('❌ Owner only.');
        const target = message.mentions.users.first();
        const amount = parseInt(args[2]);
        if (!target || isNaN(amount) || amount < 0) {
            return message.reply(`❌ Use: \`${cmd} @User <amount>\``);
        }
        const col = (cmd === '!addwins' || cmd === '!removewins') ? 'wins' : 'losses';
        const add = (cmd === '!addwins' || cmd === '!addlose');

        db.get(`SELECT ${col} FROM user_stats WHERE user_id = ?`, [target.id], (err, row) => {
            const current = row ? row[col] : 0;
            const next = add ? current + amount : Math.max(0, current - amount);
            db.run(`INSERT INTO user_stats (user_id, ${col}) VALUES (?, ?)
                    ON CONFLICT(user_id) DO UPDATE SET ${col} = ?`, [target.id, next, next], (err2) => {
                if (err2) return message.reply('❌ DB error.');
                sendLog(message.guild, '📊 Manual Stats Edit', `**Command:** \`${cmd}\`\n**Player:** <@${target.id}>\n**New ${col}:** ${next}\n**By:** <@${message.author.id}>`, 0x9B59B6);
                return message.reply(`✅ <@${target.id}> → **${col}**: ${next}`);
            });
        });
        return;
    }

    // -------- !resetall --------
    if (cmd === '!resetall') {
        if (!isOwner) return message.reply('❌ Owner only.');
        db.run(`DELETE FROM user_stats`, () => {
            db.run(`DELETE FROM bet_history`, () => {
                sendLog(message.guild, '🔄 Database Wiped', `All user stats and bet history were reset by <@${message.author.id}>.`, 0xFF0000);
                message.reply('🔄 All stats & bet history wiped.');
            });
        });
        return;
    }

    // -------- !forcecancel --------
    if (cmd === '!forcecancel') {
        const s = await getSettings(guildId);
        const isStaff = s.staff_role_id && message.member.roles.cache.has(s.staff_role_id);
        if (!isAdmin && !isStaff && !isOwner) return message.reply('❌ Staff only.');

        const channelId = message.channel.id;
        const conf = confirmations.get(channelId);
        if (conf) {
            if (conf.timeoutId) clearTimeout(conf.timeoutId);
            releaseMatchPlayers(conf.team1, conf.team2);
        }

        await message.reply('⚠️ **Force canceled. Deleting channels in 3 seconds...**');
        sendLog(message.guild, '⚠️ Match Force Canceled', `**Channel:** #${message.channel.name}\n**By:** <@${message.author.id}>`, 0xFF0000);

        confirmations.delete(channelId);
        cancelVotes.delete(channelId);
        const guildRef = message.guild;
        setTimeout(() => deleteMatchChannels(guildRef, channelId, `Force canceled by ${message.author.tag}`), 3000);
        return;
    }

    // -------- !finish --------
    if (cmd === '!finish') {
        const s = await getSettings(guildId);
        const isStaff = s.staff_role_id && message.member.roles.cache.has(s.staff_role_id);
        if (!isAdmin && !isStaff && !isOwner) return message.reply('❌ Staff only.');

        const winner = message.mentions.users.first();
        if (!winner) return message.reply('❌ Use: `!finish @Winner` with a screenshot.');

        const winnerId = winner.id;
        const attachment = message.attachments.first();
        const imgUrl = attachment ? attachment.url : null;

        let loserId = null;
        for (const user of message.mentions.users.values()) {
            if (user.id !== winnerId) { loserId = user.id; break; }
        }

        const channelId = message.channel.id;
        const conf = confirmations.get(channelId);
        const stake = conf ? parseFloat(conf.stake) || 0 : 0;

        if (conf) {
            if (conf.timeoutId) clearTimeout(conf.timeoutId);
            releaseMatchPlayers(conf.team1, conf.team2);
        }

        db.run(`INSERT INTO user_stats (user_id, wins) VALUES (?, 1)
                ON CONFLICT(user_id) DO UPDATE SET wins = wins + 1,
                wagered = COALESCE(wagered,0) + ?, won = COALESCE(won,0) + ?`,
            [winnerId, stake, stake * 2]);

        if (loserId) {
            db.run(`INSERT INTO user_stats (user_id, losses) VALUES (?, 1)
                    ON CONFLICT(user_id) DO UPDATE SET losses = losses + 1,
                    wagered = COALESCE(wagered,0) + ?`, [loserId, stake]);
        }

        db.run(`INSERT INTO bet_history (guild_id, winner_id, loser_id, match_title, stake) VALUES (?, ?, ?, ?, ?)`,
            [guildId, winnerId, loserId || 'Unknown', message.channel.name, stake]);

        await message.reply(`🏆 **Congratulations <@${winnerId}>!** Stats & history updated. Deleting channels in 5s.`);
        sendLog(message.guild, '🏆 Bet Finished (!finish)',
            `**Channel:** #${message.channel.name}\n**Winner:** <@${winnerId}>\n${loserId ? `**Loser:** <@${loserId}>\n` : ''}**Stake:** ${stake} ${s.currency || 'MAD'}\n**Staff:** <@${message.author.id}>`,
            0x00FF00, imgUrl);

        await sendResult(message.guild, {
            matchName: message.channel.name,
            winners: [`<@${winnerId}>`],
            losers: loserId ? [`<@${loserId}>`] : [],
            stake,
            currency: s.currency || 'MAD',
            proofBy: message.author.username,
            imageUrl: imgUrl
        });

        confirmations.delete(channelId);
        cancelVotes.delete(channelId);
        const guildRef = message.guild;
        setTimeout(() => deleteMatchChannels(guildRef, channelId, `Finished by ${message.author.tag}`), 5000);
        return;
    }

    // -------- !set* commands --------
    if (cmd.startsWith('!set') || ['!unstaffrole', '!removelogs', '!removeresults', '!removepingrole'].includes(cmd)) {
        if (!isOwner) return message.reply('❌ Owner only.');

        if (cmd === '!setstaffrole') {
            const role = message.mentions.roles.first();
            if (!role) return message.reply('❌ Mention a role: `!setstaffrole @Staff`');
            db.run(`INSERT INTO settings (guild_id, staff_role_id) VALUES (?, ?)
                    ON CONFLICT(guild_id) DO UPDATE SET staff_role_id = ?`, [guildId, role.id, role.id]);
            sendLog(message.guild, '⚙️ Config Updated', `**Staff Role:** <@&${role.id}> by <@${message.author.id}>`, 0x3498DB);
            return message.reply(`✅ Staff role: **${role.name}**`);
        }
        if (cmd === '!unstaffrole') {
            db.run(`UPDATE settings SET staff_role_id = NULL WHERE guild_id = ?`, [guildId]);
            sendLog(message.guild, '⚙️ Config Updated', `**Staff Role:** Removed by <@${message.author.id}>`, 0x3498DB);
            return message.reply('❌ Staff role removed.');
        }
        if (cmd === '!setmatchcategory') {
            const id = args[1];
            if (!id) return message.reply('❌ Provide a category ID.');
            db.run(`INSERT INTO settings (guild_id, match_category_id) VALUES (?, ?)
                    ON CONFLICT(guild_id) DO UPDATE SET match_category_id = ?`, [guildId, id, id]);
            sendLog(message.guild, '⚙️ Config Updated', `**Match Category:** \`${id}\` by <@${message.author.id}>`, 0x3498DB);
            return message.reply(`✅ Match category: \`${id}\``);
        }
        if (cmd === '!setlogs') {
            const id = args[1];
            if (!id) return message.reply('❌ Provide a channel ID.');
            db.run(`INSERT INTO settings (guild_id, logs_channel_id) VALUES (?, ?)
                    ON CONFLICT(guild_id) DO UPDATE SET logs_channel_id = ?`, [guildId, id, id]);
            await message.reply(`✅ Logs channel: <#${id}>`);
            sendLog(message.guild, '⚙️ Logs Channel Set', `Logs enabled here by <@${message.author.id}>.`, 0x2ECC71);
            return;
        }
        if (cmd === '!removelogs') {
            sendLog(message.guild, '⚙️ Config Updated', `**Logs Channel:** Disabled by <@${message.author.id}>`, 0xE74C3C);
            db.run(`UPDATE settings SET logs_channel_id = NULL WHERE guild_id = ?`, [guildId]);
            return message.reply('❌ Logs channel removed.');
        }
        if (cmd === '!setresults') {
            const id = args[1];
            if (!id) return message.reply('❌ Provide a channel ID.');
            db.run(`INSERT INTO settings (guild_id, results_channel_id) VALUES (?, ?)
                    ON CONFLICT(guild_id) DO UPDATE SET results_channel_id = ?`, [guildId, id, id]);
            sendLog(message.guild, '⚙️ Config Updated', `**Results Channel:** <#${id}> by <@${message.author.id}>`, 0x3498DB);
            return message.reply(`✅ Results channel: <#${id}>`);
        }
        if (cmd === '!removeresults') {
            db.run(`UPDATE settings SET results_channel_id = NULL WHERE guild_id = ?`, [guildId]);
            sendLog(message.guild, '⚙️ Config Updated', `**Results Channel:** Removed by <@${message.author.id}>`, 0x3498DB);
            return message.reply('❌ Results channel removed.');
        }
        if (cmd === '!setpingrole') {
            const role = message.mentions.roles.first();
            if (!role) return message.reply('❌ Mention a role: `!setpingrole @Apostado`');
            db.run(`INSERT INTO settings (guild_id, ping_role_id) VALUES (?, ?)
                    ON CONFLICT(guild_id) DO UPDATE SET ping_role_id = ?`, [guildId, role.id, role.id]);
            sendLog(message.guild, '⚙️ Config Updated', `**Ping Role:** <@&${role.id}> by <@${message.author.id}>`, 0x3498DB);
            return message.reply(`✅ Ping role: **${role.name}**`);
        }
        if (cmd === '!removepingrole') {
            db.run(`UPDATE settings SET ping_role_id = NULL WHERE guild_id = ?`, [guildId]);
            sendLog(message.guild, '⚙️ Config Updated', `**Ping Role:** Removed by <@${message.author.id}>`, 0x3498DB);
            return message.reply('❌ Ping role removed.');
        }
        if (cmd === '!setcurrency') {
            const c = args[1]?.toUpperCase();
            if (!c) return message.reply('❌ Use: `!setcurrency MAD`');
            db.run(`INSERT INTO settings (guild_id, currency) VALUES (?, ?)
                    ON CONFLICT(guild_id) DO UPDATE SET currency = ?`, [guildId, c, c]);
            sendLog(message.guild, '⚙️ Config Updated', `**Currency:** \`${c}\` by <@${message.author.id}>`, 0x3498DB);
            return message.reply(`✅ Currency: **${c}**`);
        }
    }
});

// ============ INTERACTIONS ============
client.on(Events.InteractionCreate, async interaction => {

    // ---------- slash: create-bet ----------
    if (interaction.isChatInputCommand() && interaction.commandName === 'create-bet') {
        const guildId = interaction.guild.id;
        const userId = interaction.user.id;

        if (activePlayers.has(userId)) {
            return interaction.reply({ content: '❌ You are already in an active bet queue! (Ask staff for `!unlock` if stuck)', flags: [MessageFlags.Ephemeral] });
        }

        const s = await getSettings(guildId);
        if (s.maintenance_mode === 1) {
            return interaction.reply({ content: '⚠️ **Bot is under maintenance. Queue creation disabled.**', flags: [MessageFlags.Ephemeral] });
        }

        const title = interaction.options.getString('title');
        const price = interaction.options.getString('price');
        const mode = interaction.options.getString('mode');
        const rules = interaction.options.getString('rules');
        const type = interaction.options.getString('type');

        if (isNaN(parseFloat(price)) || parseFloat(price) <= 0) {
            return interaction.reply({ content: '❌ Please enter a valid positive number for `price`.', flags: [MessageFlags.Ephemeral] });
        }

        let cap = 1;
        if (mode === '2v2') cap = 2;
        if (mode === '3v3') cap = 3;
        if (mode === '4v4') cap = 4;
        const maxPlayers = cap * 2;

        if (type === 'prv') {
            const modal = new ModalBuilder()
                .setCustomId(`password_modal_${encodeURIComponent(title)}_${encodeURIComponent(price)}_${mode}_${encodeURIComponent(rules)}_${maxPlayers}`)
                .setTitle('🔒 Private Match Password');
            const pwd = new TextInputBuilder()
                .setCustomId('match_password')
                .setLabel('Password')
                .setStyle(TextInputStyle.Short)
                .setRequired(true);
            modal.addComponents(new ActionRowBuilder().addComponents(pwd));
            return interaction.showModal(modal);
        }

        const pingMention = s.ping_role_id ? `<@&${s.ping_role_id}>` : '';
        const creator = `<@${userId}>`;

        const embed = new EmbedBuilder()
            .setTitle(`${title} — ${mode} [Public] | ${price} ${s.currency || 'MAD'}`)
            .setDescription(`**Rules:** ${rules}\n\n**Team 1:**\n${creator}\n\n**Team 2:**\n* Empty`)
            .setColor(0x00AE86)
            .setFooter({ text: `Max: ${maxPlayers} | Mode: ${mode} | Type: Public | Stake: ${price}` });

        const row = new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`join_team1_${maxPlayers}_${price}`).setLabel('Join Team 1').setStyle(ButtonStyle.Danger),
            new ButtonBuilder().setCustomId(`join_team2_${maxPlayers}_${price}`).setLabel('Join Team 2').setStyle(ButtonStyle.Success),
            new ButtonBuilder().setCustomId('leave_fila').setLabel('Leave').setStyle(ButtonStyle.Secondary),
            new ButtonBuilder().setCustomId('cancel_game_queue').setLabel('Cancel Game').setStyle(ButtonStyle.Danger)
        );

        const reply = await interaction.reply({
            content: pingMention ? `🔔 New bet queue! ${pingMention}` : undefined,
            embeds: [embed], components: [row], fetchReply: true
        });

        activePlayers.add(userId);

        let vcName = 'None';
        try {
            const vc = await createLobbyVoiceForQueue(interaction.guild, s, userId, creator);
            queueVoiceChannels.set(reply.id, vc.id);
            vcName = vc.name;
        } catch (e) { console.error('Error creating queue voice:', e); }

        sendLog(
            interaction.guild,
            '🆕 Bet Queue Created (Public)',
            `**Creator:** <@${userId}>\n**Title:** ${title}\n**Mode:** ${mode} | **Rules:** ${rules}\n**Stake:** ${price} ${s.currency || 'MAD'}\n**Voice Channel:** \`${vcName}\``,
            0x00AE86
        );

        setTimeout(async () => {
            try {
                const msg = await interaction.channel.messages.fetch(reply.id).catch(() => null);
                if (msg && msg.embeds[0]?.description.includes('Team 2:\n* Empty')) {
                    const qVcId = queueVoiceChannels.get(reply.id);
                    if (qVcId) {
                        queueVoiceChannels.delete(reply.id);
                        const qVc = interaction.guild.channels.cache.get(qVcId);
                        if (qVc) await qVc.delete().catch(() => {});
                    }
                    activePlayers.delete(userId);
                    await msg.delete();
                    sendLog(interaction.guild, '⌛ Queue Expired', `Public bet **${title}** by <@${userId}> expired after 2h.`, 0x95A5A6);
                }
            } catch {}
        }, 2 * 60 * 60 * 1000);
    }

    // ---------- modal: create private ----------
    if (interaction.isModalSubmit() && interaction.customId.startsWith('password_modal_')) {
        const parts = interaction.customId.replace('password_modal_', '').split('_');
        const title = decodeURIComponent(parts[0]);
        const price = decodeURIComponent(parts[1]);
        const mode = parts[2];
        const rules = decodeURIComponent(parts[3]);
        const maxPlayers = parseInt(parts[4]);
        const password = interaction.fields.getTextInputValue('match_password');
        const guildId = interaction.guild.id;
        const s = await getSettings(guildId);

        const pingMention = s.ping_role_id ? `<@&${s.ping_role_id}>` : '';
        const creator = `<@${interaction.user.id}>`;

        const embed = new EmbedBuilder()
            .setTitle(`${title} — ${mode} [Private 🔒] | ${price} ${s.currency || 'MAD'}`)
            .setDescription(`**Rules:** ${rules}\n\n**Team 1:**\n${creator}\n\n**Team 2:**\n* Empty`)
            .setColor(0xE67E22)
            .setFooter({ text: `Max: ${maxPlayers} | Mode: ${mode} | Type: Private | Stake: ${price}` });

        const row = new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`join_team1_${maxPlayers}_${price}`).setLabel('Join Team 1').setStyle(ButtonStyle.Danger),
            new ButtonBuilder().setCustomId(`join_team2_${maxPlayers}_${price}`).setLabel('Join Team 2').setStyle(ButtonStyle.Success),
            new ButtonBuilder().setCustomId('leave_fila').setLabel('Leave').setStyle(ButtonStyle.Secondary),
            new ButtonBuilder().setCustomId('cancel_game_queue').setLabel('Cancel Game').setStyle(ButtonStyle.Danger)
        );

        const reply = await interaction.reply({
            content: pingMention ? `🔔 New private bet queue! ${pingMention}` : undefined,
            embeds: [embed], components: [row], fetchReply: true
        });

        privateMatchPasswords.set(reply.id, password);
        activePlayers.add(interaction.user.id);

        let vcName = 'None';
        try {
            const vc = await createLobbyVoiceForQueue(interaction.guild, s, interaction.user.id, creator);
            queueVoiceChannels.set(reply.id, vc.id);
            vcName = vc.name;
        } catch (e) { console.error('Error creating private queue voice:', e); }

        sendLog(
            interaction.guild,
            '🔒 Bet Queue Created (Private)',
            `**Creator:** <@${interaction.user.id}>\n**Title:** ${title}\n**Mode:** ${mode} | **Rules:** ${rules}\n**Stake:** ${price} ${s.currency || 'MAD'}\n**Password:** ||${password}||\n**Voice Channel:** \`${vcName}\``,
            0xE67E22
        );

        setTimeout(async () => {
            try {
                const msg = await interaction.channel.messages.fetch(reply.id).catch(() => null);
                if (msg && msg.embeds[0]?.description.includes('Team 2:\n* Empty')) {
                    const qVcId = queueVoiceChannels.get(reply.id);
                    if (qVcId) {
                        queueVoiceChannels.delete(reply.id);
                        const qVc = interaction.guild.channels.cache.get(qVcId);
                        if (qVc) await qVc.delete().catch(() => {});
                    }
                    activePlayers.delete(interaction.user.id);
                    await msg.delete();
                    privateMatchPasswords.delete(reply.id);
                    sendLog(interaction.guild, '⌛ Private Queue Expired', `Private bet **${title}** by <@${interaction.user.id}> expired after 2h.`, 0x95A5A6);
                }
            } catch {}
        }, 2 * 60 * 60 * 1000);
    }

    // ---------- modal: submit private password ----------
    if (interaction.isModalSubmit() && interaction.customId.startsWith('submit_prv_pass_')) {
        const parts = interaction.customId.split('_');
        const targetTeam = parts[3];
        const maxPlayers = parseInt(parts[4]);
        const price = parts[5];
        const messageId = parts[6];

        const entered = interaction.fields.getTextInputValue('user_entered_password');
        const actual = privateMatchPasswords.get(messageId);

        if (entered !== actual) {
            sendLog(interaction.guild, '🚫 Failed Private Password', `**User:** <@${interaction.user.id}>\n**Queue ID:** \`${messageId}\``, 0xE74C3C);
            return interaction.reply({ content: '❌ Incorrect password!', flags: [MessageFlags.Ephemeral] });
        }
        await processJoinTeam(interaction, targetTeam, maxPlayers, messageId, price);
    }

    // ---------- select menu: vote winner ----------
    if (interaction.isStringSelectMenu() && interaction.customId.startsWith('vote_select_')) {
        const channelId = interaction.channelId;
        const data = matchVotes.get(channelId);
        if (!data) return interaction.reply({ content: '❌ Vote session inactive.', flags: [MessageFlags.Ephemeral] });

        const userId = interaction.user.id;
        const mention = `<@${userId}>`;
        const isT1 = data.team1List.includes(mention);
        const isT2 = data.team2List.includes(mention);
        if (!isT1 && !isT2) return interaction.reply({ content: '❌ Only players can vote.', flags: [MessageFlags.Ephemeral] });
        if (data.votedUsers.has(userId)) return interaction.reply({ content: '❌ You already voted.', flags: [MessageFlags.Ephemeral] });

        const sel = interaction.values[0];
        if (isT1) data.team1Vote = sel;
        else data.team2Vote = sel;
        data.votedUsers.add(userId);

        sendLog(
            interaction.guild,
            '🗳️ Match Result Vote Cast',
            `**Channel:** #${interaction.channel.name}\n**Voter:** <@${userId}> (${isT1 ? 'Team 1' : 'Team 2'})\n**Choice:** ${sel === 'team1_win' ? 'Team 1 Wins' : 'Team 2 Wins'}`,
            0x3498DB
        );

        await interaction.reply({ content: '✅ Vote recorded.', flags: [MessageFlags.Ephemeral] });

        if (data.team1Vote && data.team2Vote) {
            if (data.team1Vote === data.team2Vote) {
                const winTeam = data.team1Vote === 'team1_win' ? 'Team 1' : 'Team 2';
                const winners = data.team1Vote === 'team1_win' ? data.team1List : data.team2List;
                const losers = data.team1Vote === 'team1_win' ? data.team2List : data.team1List;
                const s = await getSettings(interaction.guild.id);

                releaseMatchPlayers(data.team1List, data.team2List);

                const emb = new EmbedBuilder()
                    .setTitle('🎉 Match Result Confirmed')
                    .setDescription(`Both teams agreed!\nWinner: **${winTeam}**\n\n**Winners:**\n${winners.join('\n')}\n\n*Deleting channels in 5s...*`)
                    .setColor(0x00FF00).setTimestamp();

                await interaction.channel.send({ embeds: [emb] });

                winners.forEach(m => {
                    const id = m.match(/<@!?(\d+)>/)?.[1];
                    if (id) db.run(`INSERT INTO user_stats (user_id, wins) VALUES (?, 1)
                        ON CONFLICT(user_id) DO UPDATE SET wins = wins + 1`, [id]);
                });
                losers.forEach(m => {
                    const id = m.match(/<@!?(\d+)>/)?.[1];
                    if (id) db.run(`INSERT INTO user_stats (user_id, losses) VALUES (?, 1)
                        ON CONFLICT(user_id) DO UPDATE SET losses = losses + 1`, [id]);
                });

                sendLog(
                    interaction.guild,
                    '🏆 Bet Finished (Players Vote)',
                    `**Channel:** #${interaction.channel.name}\n**Winners:** ${winners.join(', ')}\n**Losers:** ${losers.join(', ')}\n**Stake:** ${data.stake || 0} ${s.currency || 'MAD'}`,
                    0x2ECC71
                );

                await sendResult(interaction.guild, {
                    matchName: interaction.channel.name,
                    winners,
                    losers,
                    stake: data.stake || 0,
                    currency: s.currency || 'MAD',
                    proofBy: 'Players Vote'
                });

                matchVotes.delete(channelId);
                const guildRef = interaction.guild;
                setTimeout(() => deleteMatchChannels(guildRef, channelId, 'Match finished by player votes'), 5000);
            } else {
                sendLog(
                    interaction.guild,
                    '⚠️ Match Vote Conflict',
                    `**Channel:** #${interaction.channel.name}\nTeam 1 and Team 2 voted for different winners. Voting reset.`,
                    0xE67E22
                );
                const emb = new EmbedBuilder()
                    .setTitle('⚠️ Vote Conflict')
                    .setDescription('Team 1 and Team 2 picked different winners. Sort it out or request staff.')
                    .setColor(0xE67E22);
                await interaction.channel.send({ embeds: [emb] });
                data.votedUsers.clear();
                data.team1Vote = null;
                data.team2Vote = null;
            }
        }
    }

    // ---------- buttons ----------
    if (interaction.isButton()) {
        const cid = interaction.customId;
        const msgId = interaction.message.id;

        if (cid.startsWith('join_team1_') || cid.startsWith('join_team2_')) {
            const team = cid.startsWith('join_team1_') ? 'team1' : 'team2';
            const parts = cid.split('_');
            const maxPlayers = parseInt(parts[2]);
            const price = parts[3];

            if (privateMatchPasswords.has(msgId)) {
                const modal = new ModalBuilder()
                    .setCustomId(`submit_prv_pass_${team}_${maxPlayers}_${price}_${msgId}`)
                    .setTitle('🔒 Private Match Password');
                const inp = new TextInputBuilder()
                    .setCustomId('user_entered_password')
                    .setLabel('Password')
                    .setStyle(TextInputStyle.Short)
                    .setRequired(true);
                modal.addComponents(new ActionRowBuilder().addComponents(inp));
                return interaction.showModal(modal);
            }
            return processJoinTeam(interaction, team, maxPlayers, msgId, price);
        }

        if (cid === 'leave_fila') return handleLeaveQueue(interaction);
        if (cid === 'cancel_game_queue') return handleCancelQueue(interaction);

        if (cid.startsWith('confirm_match_')) return handleMatchConfirmation(interaction, 'confirm');
        if (cid.startsWith('cancel_conf_match_')) return handleMatchConfirmation(interaction, 'cancel');
        if (cid.startsWith('request_staff_')) return handleMatchConfirmation(interaction, 'staff');

        if (cid.startsWith('channel_request_staff_')) {
            const userId = interaction.user.id;
            const now = Date.now();
            const cd = 30 * 1000;
            if (staffCooldowns.has(userId) && now < staffCooldowns.get(userId) + cd) {
                const left = ((staffCooldowns.get(userId) + cd - now) / 1000).toFixed(1);
                return interaction.reply({ content: `⏳ Wait ${left}s.`, flags: [MessageFlags.Ephemeral] });
            }
            staffCooldowns.set(userId, now);
            const s = await getSettings(interaction.guild.id);
            const ping = s.staff_role_id ? `<@&${s.staff_role_id}>` : '@Staff';
            await interaction.channel.send(`🚨 **STAFF REQUESTED!** ${ping} by <@${userId}>`);
            sendLog(interaction.guild, '🚨 Staff Requested', `**Channel:** #${interaction.channel.name}\n**By:** <@${userId}>`, 0xE74C3C);
            return interaction.reply({ content: '✅ Staff notified.', flags: [MessageFlags.Ephemeral] });
        }

        if (cid === 'add_room_info') {
            const userId = interaction.user.id;
            const embed = interaction.message.embeds[0];
            const footer = embed?.footer?.text || '';
            const ownerMatch = footer.match(/Owner:\s*(\d+)/);
            const ownerId = ownerMatch ? ownerMatch[1] : null;
            if (ownerId && ownerId !== userId) {
                return interaction.reply({ content: '❌ Only the match owner can add room info.', flags: [MessageFlags.Ephemeral] });
            }
            const modal = new ModalBuilder().setCustomId('room_info_modal').setTitle('📋 Room Info');
            const nameIn = new TextInputBuilder().setCustomId('room_name_input').setLabel('Room Name / ID').setStyle(TextInputStyle.Short).setRequired(true);
            const passIn = new TextInputBuilder().setCustomId('room_pass_input').setLabel('Room Password').setStyle(TextInputStyle.Short).setRequired(false);
            modal.addComponents(
                new ActionRowBuilder().addComponents(nameIn),
                new ActionRowBuilder().addComponents(passIn)
            );
            return interaction.showModal(modal);
        }
    }

    // ---------- room info modal ----------
    if (interaction.isModalSubmit() && interaction.customId === 'room_info_modal') {
        const roomName = interaction.fields.getTextInputValue('room_name_input');
        const roomPass = interaction.fields.getTextInputValue('room_pass_input') || 'None';
        const embed = interaction.message.embeds[0];
        if (!embed) return interaction.reply({ content: '❌ Embed error.', flags: [MessageFlags.Ephemeral] });
        const updated = EmbedBuilder.from(embed).addFields(
            { name: '📋 Room Name / ID', value: `\`${roomName}\``, inline: true },
            { name: '🔑 Room Password', value: `\`${roomPass}\``, inline: true }
        );
        await interaction.message.edit({ embeds: [updated] });
        sendLog(
            interaction.guild,
            '📋 Room Info Added',
            `**Channel:** #${interaction.channel.name}\n**By:** <@${interaction.user.id}>\n**Room ID:** \`${roomName}\` | **Pass:** \`${roomPass}\``,
            0x3498DB
        );
        return interaction.reply({ content: '✅ Room info added.', flags: [MessageFlags.Ephemeral] });
    }
});

// ============ TEAM JOIN ============
async function processJoinTeam(interaction, targetTeam, maxPlayers, messageId, price) {
    let message = interaction.message;
    if (!message && interaction.channel) {
        message = await interaction.channel.messages.fetch(messageId).catch(() => null);
    }
    if (!message) return;

    const userId = interaction.user.id;
    const mention = `<@${userId}>`;

    if (activePlayers.has(userId)) {
        const payload = { content: '❌ You are already in another active queue.', flags: [MessageFlags.Ephemeral] };
        if (interaction.replied || interaction.deferred) return interaction.followUp(payload);
        return interaction.reply(payload);
    }

    const embed = message.embeds[0];
    if (!embed) return;
    const desc = embed.description;

    const t1m = desc.match(/\*\*Team 1:\*\*\n([\s\S]*?)\n\n\*\*Team 2:\*\*/);
    const t2m = desc.match(/\*\*Team 2:\*\*\n([\s\S]*)/);

    let team1 = t1m ? t1m[1].split('\n').filter(l => l.trim() && l.trim() !== '* Empty') : [];
    let team2 = t2m ? t2m[1].split('\n').filter(l => l.trim() && l.trim() !== '* Empty') : [];

    if (team1.includes(mention) || team2.includes(mention)) {
        const payload = { content: '❌ You already joined this queue.', flags: [MessageFlags.Ephemeral] };
        if (interaction.replied || interaction.deferred) return interaction.followUp(payload);
        return interaction.reply(payload);
    }

    const cap = maxPlayers / 2;
    if (targetTeam === 'team1') {
        if (team1.length >= cap) {
            const payload = { content: '❌ Team 1 is full.', flags: [MessageFlags.Ephemeral] };
            if (interaction.replied || interaction.deferred) return interaction.followUp(payload);
            return interaction.reply(payload);
        }
        team1.push(mention);
    } else {
        if (team2.length >= cap) {
            const payload = { content: '❌ Team 2 is full.', flags: [MessageFlags.Ephemeral] };
            if (interaction.replied || interaction.deferred) return interaction.followUp(payload);
            return interaction.reply(payload);
        }
        team2.push(mention);
    }

    activePlayers.add(userId);

    const qVcId = queueVoiceChannels.get(message.id);
    if (qVcId) {
        const qVc = interaction.guild.channels.cache.get(qVcId) || await interaction.guild.channels.fetch(qVcId).catch(() => null);
        if (qVc) {
            await qVc.permissionOverwrites.edit(userId, {
                ViewChannel: true,
                Connect: true,
                Speak: true
            }).catch(() => {});
            await movePlayersToVoiceChannel(interaction.guild, [mention], qVc);
        }
    }

    sendLog(
        interaction.guild,
        '➕ Player Joined Queue',
        `**Player:** <@${userId}>\n**Team:** ${targetTeam === 'team1' ? 'Team 1' : 'Team 2'}\n**Queue:** ${embed.title}`,
        0x2ECC71
    );

    const t1c = team1.length ? team1.join('\n') : '* Empty';
    const t2c = team2.length ? team2.join('\n') : '* Empty';

    const newDesc = desc
        .replace(/\*\*Team 1:\*\*\n[\s\S]*?\n\n\*\*Team 2:\*\*/, `**Team 1:**\n${t1c}\n\n**Team 2:**`)
        .replace(/\*\*Team 2:\*\*\n[\s\S]*/, `**Team 2:**\n${t2c}`);

    const updated = EmbedBuilder.from(embed).setDescription(newDesc);
    const full = team1.length === cap && team2.length === cap;
    if (full) updated.addFields({ name: '🔒 Status', value: 'Match is full.' });

    let row;
    if (full) {
        row = new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId('t1_full').setLabel('Team 1 Full 🔒').setStyle(ButtonStyle.Secondary).setDisabled(true),
            new ButtonBuilder().setCustomId('t2_full').setLabel('Team 2 Full 🔒').setStyle(ButtonStyle.Secondary).setDisabled(true),
            new ButtonBuilder().setCustomId('leave_fila').setLabel('Leave').setStyle(ButtonStyle.Secondary).setDisabled(true),
            new ButtonBuilder().setCustomId('cancel_game_queue').setLabel('Cancel Game').setStyle(ButtonStyle.Danger).setDisabled(true)
        );
    } else {
        row = new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`join_team1_${maxPlayers}_${price}`).setLabel('Join Team 1').setStyle(ButtonStyle.Danger),
            new ButtonBuilder().setCustomId(`join_team2_${maxPlayers}_${price}`).setLabel('Join Team 2').setStyle(ButtonStyle.Success),
            new ButtonBuilder().setCustomId('leave_fila').setLabel('Leave').setStyle(ButtonStyle.Secondary),
            new ButtonBuilder().setCustomId('cancel_game_queue').setLabel('Cancel Game').setStyle(ButtonStyle.Danger)
        );
    }

    await message.edit({ embeds: [updated], components: [row] });

    if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({ content: `✅ Joined **${targetTeam === 'team1' ? 'Team 1' : 'Team 2'}**.`, flags: [MessageFlags.Ephemeral] });
    }

    if (full) {
        await createMatchChannelAndTriggerConfirmation(message, team1, team2, price, embed);
    }
}

// ============ LEAVE / CANCEL QUEUE ============
async function handleLeaveQueue(interaction) {
    const message = interaction.message;
    const embed = message.embeds[0];
    if (!embed) return;

    const mention = `<@${interaction.user.id}>`;
    const desc = embed.description;
    const t1m = desc.match(/\*\*Team 1:\*\*\n([\s\S]*?)\n\n\*\*Team 2:\*\*/);
    const t2m = desc.match(/\*\*Team 2:\*\*\n([\s\S]*)/);

    let team1 = t1m ? t1m[1].split('\n').filter(l => l.trim() && l.trim() !== '* Empty') : [];
    let team2 = t2m ? t2m[1].split('\n').filter(l => l.trim() && l.trim() !== '* Empty') : [];

    if (!team1.includes(mention) && !team2.includes(mention)) {
        return interaction.reply({ content: '❌ You are not in this queue.', flags: [MessageFlags.Ephemeral] });
    }

    team1 = team1.filter(m => m !== mention);
    team2 = team2.filter(m => m !== mention);
    activePlayers.delete(interaction.user.id);

    sendLog(
        interaction.guild,
        '➖ Player Left Queue',
        `**Player:** <@${interaction.user.id}>\n**Queue:** ${embed.title}`,
        0xE67E22
    );

    const qVcId = queueVoiceChannels.get(message.id);
    if (qVcId) {
        const qVc = interaction.guild.channels.cache.get(qVcId) || await interaction.guild.channels.fetch(qVcId).catch(() => null);
        if (qVc) {
            await qVc.permissionOverwrites.delete(interaction.user.id).catch(() => {});
            if (team1.length === 0 && team2.length === 0) {
                queueVoiceChannels.delete(message.id);
                privateMatchPasswords.delete(message.id);
                const vcName = qVc.name;
                await qVc.delete().catch(() => {});
                await message.delete().catch(() => {});
                sendLog(interaction.guild, '🗑️ Empty Queue Deleted', `Queue **${embed.title}** and voice \`${vcName}\` deleted (0 players left).`, 0x95A5A6);
                return interaction.reply({ content: '🗑️ Left and deleted empty queue & voice channel.', flags: [MessageFlags.Ephemeral] });
            }
        }
    }

    const t1c = team1.length ? team1.join('\n') : '* Empty';
    const t2c = team2.length ? team2.join('\n') : '* Empty';

    const newDesc = desc
        .replace(/\*\*Team 1:\*\*\n[\s\S]*?\n\n\*\*Team 2:\*\*/, `**Team 1:**\n${t1c}\n\n**Team 2:**`)
        .replace(/\*\*Team 2:\*\*\n[\s\S]*/, `**Team 2:**\n${t2c}`);

    const updated = EmbedBuilder.from(embed).setDescription(newDesc);
    await message.edit({ embeds: [updated] });
    return interaction.reply({ content: '✅ Left the queue.', flags: [MessageFlags.Ephemeral] });
}

async function handleCancelQueue(interaction) {
    try {
        const embed = interaction.message.embeds[0];
        const title = embed?.title || 'Unknown Queue';
        if (embed?.description) {
            const t1m = embed.description.match(/\*\*Team 1:\*\*\n([\s\S]*?)\n\n\*\*Team 2:\*\*/);
            const t2m = embed.description.match(/\*\*Team 2:\*\*\n([\s\S]*)/);
            const team1 = t1m ? t1m[1].split('\n').filter(l => l.trim() && l.trim() !== '* Empty') : [];
            const team2 = t2m ? t2m[1].split('\n').filter(l => l.trim() && l.trim() !== '* Empty') : [];
            releaseMatchPlayers(team1, team2);
        }

        let deletedVcName = null;
        const qVcId = queueVoiceChannels.get(interaction.message.id);
        if (qVcId) {
            queueVoiceChannels.delete(interaction.message.id);
            const qVc = interaction.guild.channels.cache.get(qVcId) || await interaction.guild.channels.fetch(qVcId).catch(() => null);
            if (qVc) {
                deletedVcName = qVc.name;
                await qVc.delete().catch(() => {});
            }
        }
        await interaction.message.delete().catch(() => {});
        privateMatchPasswords.delete(interaction.message.id);

        sendLog(
            interaction.guild,
            '🗑️ Queue Canceled',
            `**Queue:** ${title}\n**Canceled By:** <@${interaction.user.id}>${deletedVcName ? `\n**Deleted Voice:** \`${deletedVcName}\`` : ''}`,
            0xE74C3C
        );

        return interaction.reply({ content: '🗑️ Queue canceled and voice channel deleted.', flags: [MessageFlags.Ephemeral] });
    } catch (e) { console.error(e); }
}

// ============ CREATE MATCH CHANNEL + VOICE MOVE ============
async function createMatchChannelAndTriggerConfirmation(message, team1, team2, price, embed) {
    const guild = message.guild;
    const s = await getSettings(guild.id);
    const categoryId = s.match_category_id;
    const code = Math.floor(Math.random() * 9000 + 1000);
    const channelName = `bet-${code}`;

    try {
        const overwrites = [{ id: guild.id, deny: [PermissionFlagsBits.ViewChannel] }];
        const voiceOverwrites = [{
            id: guild.id,
            deny: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect]
        }];

        const all = [...team1, ...team2];
        all.forEach(m => {
            const id = m.replace(/<@!?(\d+)>/, '$1');
            overwrites.push({
                id,
                allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory]
            });
            voiceOverwrites.push({
                id,
                allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect, PermissionFlagsBits.Speak]
            });
            activePlayers.add(id);
        });

        if (s.staff_role_id) {
            overwrites.push({
                id: s.staff_role_id,
                allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory]
            });
            voiceOverwrites.push({
                id: s.staff_role_id,
                allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect, PermissionFlagsBits.Speak, PermissionFlagsBits.MuteMembers]
            });
        }

        const ch = await guild.channels.create({
            name: channelName,
            type: ChannelType.GuildText,
            parent: categoryId || null,
            permissionOverwrites: overwrites
        });

        let vc;
        const existingVcId = queueVoiceChannels.get(message.id);
        if (existingVcId) {
            vc = guild.channels.cache.get(existingVcId) || await guild.channels.fetch(existingVcId).catch(() => null);
            queueVoiceChannels.delete(message.id);
        }

        if (vc) {
            // Keep its apostado-000X name and update permissions for both teams
            await vc.permissionOverwrites.set(voiceOverwrites).catch(() => {});
        } else {
            const voiceName = await getNextApostadoName(guild.id, '🔊 apostado');
            vc = await guild.channels.create({
                name: voiceName,
                type: ChannelType.GuildVoice,
                parent: categoryId || null,
                permissionOverwrites: voiceOverwrites
            });
        }

        matchVoiceChannels.set(ch.id, vc.id);
        await movePlayersToVoiceChannel(guild, all, vc);

        sendLog(
            guild,
            '🎮 Match Created (Queue Full)',
            `**Text Channel:** <#${ch.id}> (\`#${channelName}\`)\n**Voice Channel:** \`${vc.name}\`\n**Team 1:** ${team1.join(', ')}\n**Team 2:** ${team2.join(', ')}\n**Stake:** ${price} ${s.currency || 'MAD'}`,
            0x3498DB
        );

        const total = all.length;
        const confEmbed = new EmbedBuilder()
            .setTitle('🎮 Match Confirmation Required')
            .setDescription(
                `Click **Confirm Match** within **5 minutes** to lock in.\n🔊 **Voice Channel:** <#${vc.id}>\n\n` +
                `**Team 1:**\n${team1.join('\n')}\n\n**Team 2:**\n${team2.join('\n')}\n\n` +
                `✅ **Confirmed (0/${total})**\n❌ **Cancel Votes (0/2)**\n\n` +
                `**Stake:** ${price} ${s.currency || 'MAD'}`
            )
            .setColor(0xF1C40F).setTimestamp();

        const row = new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`confirm_match_${ch.id}`).setLabel('Confirm Match').setStyle(ButtonStyle.Success),
            new ButtonBuilder().setCustomId(`cancel_conf_match_${ch.id}`).setLabel('Cancel Match').setStyle(ButtonStyle.Danger),
            new ButtonBuilder().setCustomId(`request_staff_${ch.id}`).setLabel('Request Staff').setStyle(ButtonStyle.Secondary)
        );

        let ping = `${team1.join(' ')} ${team2.join(' ')}`;
        if (s.staff_role_id) ping += ` <@&${s.staff_role_id}>`;

        const sent = await ch.send({ content: ping, embeds: [confEmbed], components: [row] });

        // Auto-timeout if players fail to confirm within 5 minutes
        const timeoutId = setTimeout(async () => {
            if (!confirmations.has(ch.id)) return;
            confirmations.delete(ch.id);
            releaseMatchPlayers(team1, team2);
            await ch.send('⏰ **Confirmation timed out (5m)! Canceling match and deleting channels...**').catch(() => {});
            sendLog(guild, '⏰ Match Confirmation Timed Out', `**Channel:** #${channelName} auto-canceled after 5 minutes without full confirmation.`, 0xE67E22);
            setTimeout(() => deleteMatchChannels(guild, ch.id, 'Confirmation timed out (5m)'), 3000);
        }, 5 * 60 * 1000);

        confirmations.set(ch.id, {
            team1, team2,
            confirmed: new Set(),
            cancelled: new Set(),
            totalPlayers: total,
            messageId: sent.id,
            staffRoleId: s.staff_role_id,
            stake: price,
            voiceChannelId: vc.id,
            timeoutId
        });

        privateMatchPasswords.delete(message.id);
    } catch (e) { console.error('Error creating match channel:', e); }
}

// ============ MATCH CONFIRMATION ============
async function handleMatchConfirmation(interaction, action) {
    const channelId = interaction.channel.id;
    const conf = confirmations.get(channelId);
    const userId = interaction.user.id;
    const mention = `<@${userId}>`;

    if (!conf) return interaction.reply({ content: '❌ Confirmation is completed or inactive.', flags: [MessageFlags.Ephemeral] });

    const all = [...conf.team1, ...conf.team2];
    const isPlayer = all.includes(mention);
    if (!isPlayer && action !== 'staff') {
        return interaction.reply({ content: '❌ Only players assigned to this match can confirm.', flags: [MessageFlags.Ephemeral] });
    }

    if (action === 'confirm') {
        if (conf.confirmed.has(userId)) return interaction.reply({ content: '❌ Already confirmed.', flags: [MessageFlags.Ephemeral] });
        conf.confirmed.add(userId);
        sendLog(
            interaction.guild,
            '✅ Player Confirmed Match',
            `**Channel:** #${interaction.channel.name}\n**Player:** <@${userId}> (${conf.confirmed.size}/${conf.totalPlayers})`,
            0x2ECC71
        );
    } else if (action === 'cancel') {
        if (conf.cancelled.has(userId)) return interaction.reply({ content: '❌ Already voted cancel.', flags: [MessageFlags.Ephemeral] });
        conf.cancelled.add(userId);
        sendLog(
            interaction.guild,
            '🗳️ Match Cancel Vote (Button)',
            `**Channel:** #${interaction.channel.name}\n**Player:** <@${userId}> (${conf.cancelled.size}/2)`,
            0xE67E22
        );
        if (conf.cancelled.size >= 2) {
            if (conf.timeoutId) clearTimeout(conf.timeoutId);
            releaseMatchPlayers(conf.team1, conf.team2);
            confirmations.delete(channelId);
            await interaction.channel.send('⚠️ **Match canceled by votes! Deleting channels in 3s...**');
            sendLog(interaction.guild, '⚠️ Match Canceled (Confirmation Phase)', `**Channel:** #${interaction.channel.name} canceled by 2 player votes.`, 0xFF0000);
            const guildRef = interaction.guild;
            setTimeout(() => deleteMatchChannels(guildRef, channelId, 'Canceled during confirmation phase'), 3000);
            return;
        }
    } else if (action === 'staff') {
        const now = Date.now();
        const cd = 30 * 1000;
        if (staffCooldowns.has(userId) && now < staffCooldowns.get(userId) + cd) {
            const left = ((staffCooldowns.get(userId) + cd - now) / 1000).toFixed(1);
            return interaction.reply({ content: `⏳ Wait ${left}s.`, flags: [MessageFlags.Ephemeral] });
        }
        staffCooldowns.set(userId, now);
        const s = await getSettings(interaction.guild.id);
        const ping = s.staff_role_id ? `<@&${s.staff_role_id}>` : '@Staff';
        await interaction.channel.send(`🚨 **STAFF REQUESTED!** ${ping} by <@${userId}>`);
        sendLog(interaction.guild, '🚨 Staff Requested', `**Channel:** #${interaction.channel.name}\n**By:** <@${userId}>`, 0xE74C3C);
        return interaction.reply({ content: '✅ Staff notified.', flags: [MessageFlags.Ephemeral] });
    }

    if (conf.confirmed.size === conf.totalPlayers) {
        if (conf.timeoutId) clearTimeout(conf.timeoutId);
        confirmations.delete(channelId);

        if (conf.voiceChannelId) {
            const vc = interaction.guild.channels.cache.get(conf.voiceChannelId);
            if (vc) await movePlayersToVoiceChannel(interaction.guild, all, vc);
        }

        sendLog(
            interaction.guild,
            '🔥 Match Started (LIVE)',
            `**Channel:** #${interaction.channel.name}\n**Team 1:** ${conf.team1.join(', ')}\n**Team 2:** ${conf.team2.join(', ')}\n**Stake:** ${conf.stake}`,
            0x2ECC71
        );

        const ready = new EmbedBuilder()
            .setTitle('🎮 Match Fully Confirmed — LIVE')
            .setDescription(
                `**Team 1:**\n${conf.team1.join('\n')}\n\n**Team 2:**\n${conf.team2.join('\n')}\n\n` +
                `📌 *Match started!*`
            )
            .setColor(0x00FF00)
            .setFooter({ text: `Owner: ${conf.team1[0].replace(/<@!?(\d+)>/, '$1')}` })
            .setTimestamp();

        const liveRow = new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`channel_request_staff_${channelId}`).setLabel('Request Staff').setStyle(ButtonStyle.Secondary),
            new ButtonBuilder().setCustomId('add_room_info').setLabel('Add Room Info').setStyle(ButtonStyle.Success).setEmoji('📋')
        );

        await interaction.message.edit({ content: '🎉 **All confirmed. Match is live.**', embeds: [ready], components: [liveRow] });
        await interaction.reply({ content: '✅ Confirmation registered.', flags: [MessageFlags.Ephemeral] });

        setTimeout(async () => {
            const voteEmbed = new EmbedBuilder()
                .setTitle('🗳️ Match Result Voting')
                .setDescription('Each team selects the **Winner Team**. Both must agree.')
                .setColor(0x3498DB);

            const menu = new StringSelectMenuBuilder()
                .setCustomId(`vote_select_${channelId}`)
                .setPlaceholder('Choose Winner Team...')
                .addOptions(
                    new StringSelectMenuOptionBuilder().setLabel('Team 1 Wins').setValue('team1_win').setEmoji('🏆'),
                    new StringSelectMenuOptionBuilder().setLabel('Team 2 Wins').setValue('team2_win').setEmoji('🏆')
                );

            const row = new ActionRowBuilder().addComponents(menu);
            matchVotes.set(channelId, {
                team1Vote: null, team2Vote: null,
                votedUsers: new Set(),
                totalPlayers: all.length,
                team1List: conf.team1,
                team2List: conf.team2,
                stake: parseFloat(conf.stake) || 0
            });
            await interaction.channel.send({ embeds: [voteEmbed], components: [row] });
        }, 3 * 60 * 1000);
    } else {
        const confEmbed = new EmbedBuilder()
            .setTitle('🎮 Match Confirmation Required')
            .setDescription(
                `**Team 1:**\n${conf.team1.join('\n')}\n\n**Team 2:**\n${conf.team2.join('\n')}\n\n` +
                `✅ **Confirmed (${conf.confirmed.size}/${conf.totalPlayers})**\n` +
                `❌ **Cancel Votes (${conf.cancelled.size}/2)**`
            )
            .setColor(0xF1C40F).setTimestamp();

        await interaction.message.edit({ embeds: [confEmbed] });
        await interaction.reply({ content: '✅ Confirmation registered.', flags: [MessageFlags.Ephemeral] });
    }
}

// ============ LOGIN ============
client.login(TOKEN);