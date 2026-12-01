require("dotenv").config();

const { Client, GatewayIntentBits, EmbedBuilder, REST, Routes } = require("discord.js");
const token = process.env.BOT_TOKEN;
const client = new Client({ intents: [GatewayIntentBits.Guilds] });
const axios = require("axios");
const fs = require("fs");
const http = require("http");

// The bot's application (client) ID. For Discord apps this is the same as the bot user ID.
const CLIENT_ID = "1505413151900827648";

// Runs the on-demand check once the bot is ready. Set inside the ready handler;
// null until then, so /check replies that the bot is still starting up.
let runCheck = null;

// Sends the newest post from each channel on demand. Same pattern as runCheck.
let runLatest = null;

// Register the /check and /latest slash commands for the YouTube server
// (guild commands show up instantly). Registration happens once at startup,
// independent of the login.
(async () => {
    try {
        const guildId = process.env.SERVER_ID;
        if (!guildId) {
            console.error("SERVER_ID is missing. Cannot register the slash commands.");
            return;
        }
        const rest = new REST({ version: "10" }).setToken(token);
        await rest.put(
            Routes.applicationGuildCommands(CLIENT_ID, guildId),
            { body: [
                { name: "check", description: "Check all monitored YouTube channels for new Community posts now" },
                { name: "latest", description: "Send the newest Community post from each monitored channel to #youtube-post now" }
            ] }
        );
        console.info("Registered the /check and /latest commands.");
    } catch (error) {
        console.error("Could not register the slash commands:", error.message);
    }
})();

client.on("interactionCreate", async (interaction) => {
    if (!interaction.isChatInputCommand()) return;
    if (interaction.commandName !== "check" && interaction.commandName !== "latest") return;

    await interaction.deferReply();

    if (interaction.commandName === "check") {
        if (typeof runCheck !== "function") {
            await interaction.editReply("The bot is still starting up or isn't set up yet. Try again in a moment.");
            return;
        }
        try {
            const result = await runCheck();
            const lines = [`Checked ${result.checked} channel(s).`];
            if (result.newPosts > 0) {
                lines.push(`${result.newPosts} new post(s) posted to #youtube-post.`);
            } else {
                lines.push("No new posts.");
            }
            if (result.failed.length > 0) {
                lines.push(`Couldn't check: ${result.failed.join(", ")} (API error — likely out of credits).`);
            }
            await interaction.editReply(lines.join("\n"));
        } catch (error) {
            console.error("Error running /check:", error);
            await interaction.editReply("Something went wrong running the check. Try again in a moment.");
        }
        return;
    }

    // /latest
    if (typeof runLatest !== "function") {
        await interaction.editReply("The bot is still starting up or isn't set up yet. Try again in a moment.");
        return;
    }
    try {
        const result = await runLatest();
        const lines = [`Sent the newest post from ${result.sent} of ${result.checked} channel(s) to #youtube-post.`];
        if (result.failed.length > 0) {
            lines.push(`Couldn't fetch: ${result.failed.join(", ")} (API error — likely out of credits).`);
        }
        await interaction.editReply(lines.join("\n"));
    } catch (error) {
        console.error("Error running /latest:", error);
        await interaction.editReply("Something went wrong sending the latest posts. Try again in a moment.");
    }
});

const PORT = process.env.PORT || 10000;
http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("YouTube Community Bot is running!\n");
}).listen(PORT, "0.0.0.0", () => {
    console.info(`Health server listening on port ${PORT}`);
});

client.once("ready", () => {
    console.info(`Ready! Logged in as ${client.user.tag} (${client.user.id})`);

    const guild = client.guilds.cache.get(process.env.SERVER_ID);

    if (!guild) {
        console.error("Discord server not found. Check SERVER_ID and bot access to the server.");
        return;
    }

    const channel = guild.channels.cache.get(process.env.CHANNEL_ID);
    if (!channel) {
        console.error("Discord channel not found. Check CHANNEL_ID and bot access to the channel.");
        return;
    }

    const apiKey = process.env.YT_API_KEY;
    const apiUrl = "https://api.scrapecreators.com/v1/youtube/channel/community-posts";

    if (!apiKey) {
        console.error("YT_API_KEY is missing. Add your YouTube community-posts API key to Render Environment Variables.");
        return;
    }

    // Use YT_CHANNEL_IDS for multiple channels. The existing YT_CHANNEL_ID is kept as a fallback.
    const channelIds = (process.env.YT_CHANNEL_IDS || process.env.YT_CHANNEL_ID || "")
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean);

    if (channelIds.length === 0) {
        console.error("No YouTube channel IDs configured. Add YT_CHANNEL_IDS to Render Environment Variables.");
        return;
    }

    const channelNames = (process.env.YT_CHANNEL_NAMES || "")
        .split(",")
        .map((name) => name.trim());

    console.info(`Monitoring ${channelIds.length} YouTube channel(s): auto-check every 30 minutes, plus /check and /latest on demand.`);

    // Optional one-time startup test. Set TEST_MODE=true in Render to send a test message.
    // Turn it back off after the test so restarts do not create repeated test messages.
    if (process.env.TEST_MODE === "true") {
        const testEmbed = new EmbedBuilder()
            .setTitle("YouTube Community Bot — Test")
            .setDescription("✅ Test successful! The bot can send YouTube Community notifications to this Discord channel.")
            .addFields({ name: "Status", value: "Monitoring is active." });
        channel.send({ embeds: [testEmbed] })
            .then(() => console.info("Test notification sent successfully."))
            .catch((error) => console.error("Could not send test notification:", error));
    }

    // Automatic checks every 30 minutes: when a channel posts something new, it is
    // sent to #youtube-post by itself (1 credit per channel per check — 4 credits
    // every 30 minutes, about 192 a day). /check and /latest still work on demand.
    // No startup check here: on a fresh deploy the first automatic check seeds the
    // baseline without sending old posts, so only genuinely new posts get sent after that.
    setInterval(callAllChannels, 1800000);
    runCheck = callAllChannels;
    runLatest = latestAllChannels;

    async function callAllChannels() {
        let totalNew = 0;
        const failed = [];
        for (const [index, channelId] of channelIds.entries()) {
            const channelName = channelNames[index] || `YouTube Channel ${index + 1}`;
            const count = await callAPI(channelId, channelName);
            if (count === null) {
                failed.push(channelName);
            } else {
                totalNew += count;
            }
        }
        return { checked: channelIds.length, newPosts: totalNew, failed };
    }

    // Fetches a channel's community posts. Returns the normalized list,
    // an empty list when the API returns nothing usable, or null on error.
    async function fetchPosts(channelId, channelName) {
        try {
            console.info(`[${channelName}] Checking for Community posts...`);
            const response = await axios.get(apiUrl, {
                headers: { "x-api-key": apiKey },
                params: { channelId }
            });

            const payload = response.data?.data || response.data;
            const communityPosts = payload?.items || payload?.posts || payload?.communityPosts || [];

            if (!Array.isArray(communityPosts) || communityPosts.length === 0) {
                return [];
            }

            return communityPosts
                .map((item) => item?.post || item)
                .filter((post) => post && post.id);
        } catch (error) {
            const status = error.response?.status;
            const apiMessage = error.response?.data;
            console.error(`[${channelName}] YouTube API request failed:`, status || error.message);
            if (apiMessage) {
                console.error("API response:", JSON.stringify(apiMessage));
            }
            return null;
        }
    }

    // /latest: sends the newest post from each channel to Discord right now,
    // even if it was already seen. Updates the saved baseline so /check won't re-send it.
    async function latestAllChannels() {
        let totalSent = 0;
        const failed = [];
        for (const [index, channelId] of channelIds.entries()) {
            const channelName = channelNames[index] || `YouTube Channel ${index + 1}`;
            const normalizedPosts = await fetchPosts(channelId, channelName);
            if (normalizedPosts === null) {
                failed.push(channelName);
                continue;
            }
            if (normalizedPosts.length === 0) {
                console.info(`[${channelName}] No community posts were returned.`);
                continue;
            }
            const latest = normalizedPosts[0];
            postContent([latest], latest.id, channelName, channelId);
            totalSent += 1;
        }
        return { checked: channelIds.length, sent: totalSent, failed };
    }

    async function callAPI(channelId, channelName) {
        try {
            const normalizedPosts = await fetchPosts(channelId, channelName);
            if (normalizedPosts === null) return null;
            if (normalizedPosts.length === 0) {
                console.info(`[${channelName}] No community posts were returned.`);
                return 0;
            }

            const newPostID = normalizedPosts[0].id;
            const lastPostIDs = readLastPostIDs();
            const lastPostID = lastPostIDs[channelId];

            console.info(`[${channelName}] Previous post: ${lastPostID || "none"}`);
            console.info(`[${channelName}] Latest post: ${newPostID}`);

            if (lastPostID === newPostID) {
                console.info(`[${channelName}] No new posts.`);
                return 0;
            }

            if (!lastPostID) {
                console.info(`[${channelName}] First run. Saving the latest post without sending old posts.`);
                lastPostIDs[channelId] = newPostID;
                writeLastPostIDs(lastPostIDs);
                return 0;
            }

            const previousIndex = normalizedPosts.findIndex((post) => post.id === lastPostID);

            if (previousIndex === -1) {
                console.info(`[${channelName}] Previous post was not found. Sending the latest post only.`);
                postContent([normalizedPosts[0]], newPostID, channelName, channelId);
                return 1;
            }

            const newPosts = normalizedPosts.slice(0, previousIndex);
            postContent(newPosts, newPostID, channelName, channelId);
            return newPosts.length;
        } catch (error) {
            const status = error.response?.status;
            const apiMessage = error.response?.data;
            console.error(`[${channelName}] YouTube API request failed:`, status || error.message);
            if (apiMessage) {
                console.error("API response:", JSON.stringify(apiMessage));
            }
            return null;
        }
    }

    function postContent(newPosts, newPostID, channelName, channelId) {
        newPosts.forEach((post) => {
            const postText = post.content || post.text || post.contentText?.[0]?.text || "New YouTube Community post";
            const postLink = post.url || `https://www.youtube.com/post/${post.id}`;
            const images = post.images || post.imageUrls || [];
            const imageURL = Array.isArray(images) ? images[0] : null;

            if (imageURL) {
                const imgEmbed = new EmbedBuilder()
                    .setTitle(`New YT Image — ${channelName}`)
                    .setDescription(`**Description:** ${postText}\n**Post Link:** ${postLink}`)
                    .setImage(imageURL);
                channel.send({ embeds: [imgEmbed] }).catch(console.error);
                return;
            }

            if (post.poll) {
                const choices = post.poll.choices || post.poll.options || [];
                const choiceArray = choices
                    .map((choice) => typeof choice === "string" ? choice : choice.text || choice.title || "")
                    .filter(Boolean)
                    .join("\n");
                const totalVotes = post.poll.totalVotes ?? post.poll.voteCount ?? "Unknown";
                const pollEmbed = new EmbedBuilder()
                    .setTitle(`New YT Poll — ${channelName}`)
                    .setDescription(`**Poll Title:** ${postText}\n**Choices:**\n${choiceArray || "(choices unavailable)"}\n**Total Votes:** ${totalVotes}\n**Poll Link:** ${postLink}`);
                channel.send({ embeds: [pollEmbed] }).catch(console.error);
                return;
            }

            const textEmbed = new EmbedBuilder()
                .setTitle(`New YT Post — ${channelName}`)
                .setDescription(`**Post Text:** ${postText}\n**Post Link:** ${postLink}`);
            channel.send({ embeds: [textEmbed] }).catch(console.error);
        });

        const lastPostIDs = readLastPostIDs();
        lastPostIDs[channelId] = newPostID;
        writeLastPostIDs(lastPostIDs);
    }

    function readLastPostIDs() {
        try {
            if (!fs.existsSync("./lastPostIDs.json")) {
                return {};
            }
            return JSON.parse(fs.readFileSync("./lastPostIDs.json", "utf8"));
        } catch (error) {
            console.error("Could not read lastPostIDs.json:", error);
            return {};
        }
    }

    function writeLastPostIDs(lastPostIDs) {
        fs.writeFile("./lastPostIDs.json", JSON.stringify(lastPostIDs, null, 2), (err) => {
            if (err) console.error("Could not save lastPostIDs.json:", err);
        });
    }
});

client.login(token).catch((error) => {
    console.error("Discord login failed:", error.message);
});
