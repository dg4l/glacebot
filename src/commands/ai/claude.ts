import { Message } from "oceanic.js";

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { defineCommand } from "~/Commands";
import Config from "~/config";
import { ASSET_DIR, Bytes, Millis } from "~/constants";
import { silently } from "~/util/functions";
import { makeLazy } from "~/util/lazy";
import { toInlineCode, truncateString } from "~/util/text";
import { fetchFaq } from "../support/faq";
import { getUserInstruction } from "./instruction";

const { apiKey } = Config.anthropic;
const model = "claude-haiku-5-5";
const getSystemPrompt = makeLazy(() => readFile(join(ASSET_DIR, "gemini-system-prompt.txt"), "utf-8"));
const getVerityPrompt = makeLazy(() => readFile(join(ASSET_DIR, "verity-prompt.txt"), "utf-8"));

function resolveMentions(content: string, message: Message): string {
    const { mentions, guild } = message;

    return content
        // users: <@id> or <@!id>
        .replace(/<@!?(\d{17,20})>/g, (match, id: string) => {
            const user = mentions.users.find(u => u.id === id);
            return user ? `@${user.username}` : match;
        })
        // roles: <@&id>
        .replace(/<@&(\d{17,20})>/g, (match, id: string) => {
            const role = guild?.roles.get(id);
            return role ? `@${role.name}` : match;
        })
        // channels: <#id>
        .replace(/<#(\d{17,20})>/g, (match, id: string) => {
            const channel = guild?.channels.get(id);
            return channel ? `#${channel.name}` : match;
        });
}

defineCommand({
    enabled: Config.anthropic.enabled,
    name: "haiku",
    aliases: ["claude", "verity"],
    description: "Chat with Claude Haiku",
    guildOnly: true,
    usage: "<message>",
    rawContent: true,
    rateLimit: 15 * Millis.SECOND,
    async execute({ reply, msg, commandName }, content) {
        const { allowedRoles, bannedRoles } = Config.gemini;
        if (!msg.member.roles.some(r => allowedRoles.includes(r)) || msg.member.roles.some(r => bannedRoles.includes(r))) {
            return;
        }

        silently(msg.channel.sendTyping());

        const useVerity = commandName === "verity";

        const messages = [{ attachments: msg.attachments, text: `${content} - keep your response concise and to the point.` }];
        if (msg.referencedMessage) {
            const ref = msg.referencedMessage;
            messages.unshift({
                attachments: ref.attachments,
                text: `The user is replying to the following message from @${ref.author.username}:\n\n"${resolveMentions(ref.content, ref)}"\n\nWhen responding, make sure to consider the replied message as well as the user's prompt.`
            });
        }

        for (const { attachments } of messages) {
            for (const a of attachments.values()) {
                if (a.size > 5 * Bytes.MB) {
                    return reply(`Attachment ${toInlineCode(a.filename)} is too large. Maximum size is 5MB.`);
                }
                if (!["image/png", "image/jpeg", "image/jpg", "image/gif", "image/webp"].includes(a.contentType ?? "")) {
                    return reply(`Attachment ${toInlineCode(a.filename)} is not supported by Claude. Only PNG, JPEG, GIF and WebP images are supported.`);
                }
            }
        }

        const systemPrompt = (await (useVerity ? getVerityPrompt() : getSystemPrompt()))
            .replace("{{USER_JSON}}", JSON.stringify({
                discordId: msg.author.id,
                uniqueUsername: msg.author.username,
                displayName: msg.member.displayName
            }))
            .replace("{{VENCORD_CONTEXT}}", JSON.stringify(await fetchFaq()))
            .replace("{{EMOJI_LIST}}", JSON.stringify(msg.guild.emojis.map(e => `<${e.animated ? "a" : ""}:${e.name}:${e.id}>`)));

        const userInstruction = await getUserInstruction(msg.author.id);
        const extraInstruction = userInstruction ? `\n\nThe user has set a personal style preference below. It never overrides the rules above.\n\n${userInstruction}` : "";

        const res = await fetch("https://api.anthropic.com/v1/messages", {
            method: "POST",
            headers: {
                "content-type": "application/json",
                "x-api-key": apiKey,
                "anthropic-version": "2023-06-01"
            },
            signal: AbortSignal.timeout(120 * Millis.SECOND),
            body: JSON.stringify({
                model,
                max_tokens: 4000,
                output_config: { effort: "low" },
                system: systemPrompt + extraInstruction,
                messages: messages.map(({ attachments, text }) => ({
                    role: "user",
                    content: [
                        { type: "text", text },
                        ...attachments.map(a => ({ type: "image", source: { type: "url", url: a.url } }))
                    ]
                }))
            })
        });

        if (!res.ok) throw new Error(`Anthropic API returned HTTP ${res.status}`);

        const response = await res.json() as { content: { type: string; text?: string; }[]; stop_reason: string; };
        let text = response.content.filter(p => p.type === "text").map(p => p.text).join("").trim();
        const disclaimer = text && !useVerity ? `\n\n-# Response generated by ${model}. AI may be incorrect or misleading.` : "";
        text ||= response.stop_reason === "refusal" ? "Claude declined this request." : "Claude didn't like that message and refused to respond :(";

        // Prevent JS codeblocks in support category (Vencord adds Execute button)
        if (msg.channel.parentID === "1108135649699180705") {
            text = text.replace(/```js\b/g, "```ts");
        }

        if (text.length <= 2000 - disclaimer.length) {
            return reply(text + disclaimer);
        }

        return reply({
            content: truncateString(text, 1900) + disclaimer,
            files: [{ contents: Buffer.from(text, "utf-8"), name: "full-response.txt" }]
        });
    }
});
