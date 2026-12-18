import { randomInt } from "node:crypto";
import type { Channel } from "@zorma/channel-sdk";
import type { Sql } from "./db.ts";

export type User = { id: string; displayName: string; email: string | null; role: "admin" | "user"; defaultAgentId: string | null };

export async function findUserByChannel(sql: Sql, channel: Channel, externalId: string): Promise<User | undefined> {
  const [user] = await sql<User[]>`
    select u.id, u.display_name, u.email, u.role, u.default_agent_id
    from channel_identities ci join users u on u.id = ci.user_id
    where ci.channel = ${channel} and ci.external_id = ${externalId}`;
  return user;
}

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // ohne 0/O/1/I

export async function createLinkCode(sql: Sql, userId: string, ttlMinutes = 7 * 24 * 60): Promise<{ code: string; expiresAt: Date }> {
  const code = Array.from({ length: 8 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join("");
  const expiresAt = new Date(Date.now() + ttlMinutes * 60_000);
  await sql`delete from link_codes where expires_at < now()`;
  await sql`insert into link_codes (code, user_id, expires_at) values (${code}, ${userId}, ${expiresAt})`;
  return { code, expiresAt };
}

/** Löst einen Einmal-Code ein und verknüpft das Plattform-Konto mit dem AgentHelper-Nutzer. */
export async function redeemLinkCode(
  sql: Sql,
  args: { code: string; channel: Channel; externalId: string; displayName?: string },
): Promise<User | undefined> {
  return sql.begin(async (tx) => {
    const [row] = await tx<{ userId: string }[]>`
      delete from link_codes where code = ${args.code.trim().toUpperCase()} and expires_at > now() returning user_id`;
    if (!row) return undefined;
    const [before] = await tx<{ userId: string }[]>`
      select user_id from channel_identities where channel = ${args.channel} and external_id = ${args.externalId} for update`;
    const fresh = before?.userId !== row.userId;
    await tx`
      insert into channel_identities (channel, external_id, user_id, display_name)
      values (${args.channel}, ${args.externalId}, ${row.userId}, ${args.displayName ?? null})
      on conflict (channel, external_id) do update set user_id = excluded.user_id, display_name = excluded.display_name,
        linked_at = case when channel_identities.user_id = excluded.user_id then channel_identities.linked_at else now() end`;
    if (fresh) {
      // Neues Kanal-Konto bei einer Person, die schon andere hat: Die bestehenden Chats bekommen einen Hinweis (Worker,
      // processIdentityLinkEvents). Wer einen fremden Code einlöst, fällt so der betroffenen Person auf.
      const [other] = await tx`
        select 1 from channel_identities where user_id = ${row.userId} and not (channel = ${args.channel} and external_id = ${args.externalId}) limit 1`;
      if (other) {
        await tx`
          insert into identity_link_events (user_id, channel, external_id, display_name)
          values (${row.userId}, ${args.channel}, ${args.externalId}, ${args.displayName ?? null})`;
      }
    }
    const [user] = await tx<User[]>`select id, display_name, email, role, default_agent_id from users where id = ${row.userId}`;
    return user;
  }) as Promise<User | undefined>;
}
