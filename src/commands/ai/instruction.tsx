import { defineCommand } from "~/Commands";
import { db } from "~/db";
import { registerChatInputCommand } from "~/SlashCommands";
import { PaginatorCv2 } from "~/util/PaginatorCv2";
import { resolveUserId } from "~/util/resolvers";
import { toCodeblock } from "~/util/text";
import { CommandStringOption } from "~components";

const MAX_LENGTH = 512;
const PAGE_MAX_LENGTH = 3800;

export async function getUserInstruction(userId: string) {
    return (
        await db
            .selectFrom("instructions")
            .select("instruction")
            .where("userId", "=", userId)
            .executeTakeFirst()
    )?.instruction ?? "";
}

registerChatInputCommand({
    name: "instruction",
    description: "Custom AI instructions. Run without arguments to delete an instruction.",
    options: <>
        <CommandStringOption name="instruction" description="The custom instruction" maxLength={MAX_LENGTH} />
    </>
}, {
    async handle(interaction) {
        const instruction = interaction.data.options.getString("instruction")?.trim();

        if (!instruction) {
            const { numDeletedRows } = await db
                .deleteFrom("instructions")
                .where("userId", "=", interaction.user.id)
                .executeTakeFirst();
            const didDelete = numDeletedRows > 0;
            if (didDelete) {
                return interaction.reply("Instruction removed.");
            } else {
                return interaction.reply("No instruction to remove.");
            }
        } else {
            await db
                .insertInto("instructions")
                .values({
                    userId: interaction.user.id,
                    instruction: instruction,
                })
                .onConflict((oc) =>
                    oc.column("userId").doUpdateSet({ instruction: instruction }),
                )
                .execute();

            return interaction.reply("Added instruction.");
        }
    },
});

defineCommand({
    name: "instructions",
    aliases: ["instrs"],
    description: "List users' custom AI instructions",
    usage: "[user]",
    async execute({ msg, reply }, user) {
        if (user) {
            const userId = resolveUserId(user);
            if (!userId) return reply("Unknown user.");

            const instruction = await getUserInstruction(userId);
            if (!instruction) return reply(`<@${userId}> has no custom instructions set!`);

            return reply(`Instruction of <@${userId}>:\n${toCodeblock(instruction)}`);
        }

        const instructions = await db
            .selectFrom("instructions")
            .selectAll()
            .execute();

        if (!instructions.length) return reply("No instructions set.");

        const pages = [""];
        instructions.forEach(({ userId, instruction }, i) => {
            const entry = `${i + 1}. <@${userId}>\n${toCodeblock(instruction)}\n`;
            if (pages.at(-1)!.length + entry.length > PAGE_MAX_LENGTH) pages.push("");
            pages[pages.length - 1] += entry;
        });

        const paginator = new PaginatorCv2("User Instructions", pages, 1, ([page]) => page);

        await paginator.create(msg);
    },
});
