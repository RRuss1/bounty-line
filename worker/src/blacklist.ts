/**
 * The guild blacklist (spec 5.13): same-faction players guildies are warned about in game when
 * one invites them, joins their group, or is under their mouse. Names travel in the Bounty Pack
 * (schema 5); reasons stay on Discord. Anyone adds; whoever added a name, an officer or an admin
 * removes it. With blacklist_channel set, one pinned post there lists everything.
 */
import type { Env } from "./env";
import { log } from "./log";
import { refreshPack } from "./pack";
import type { DiscordRest } from "./rest";
import { audit, patchConfig, type Tenant } from "./tenants";
import { checkName, normalName } from "./wanted";
import { escapeMd } from "./wow";

/** Most names one command takes. */
export const MAX_NAMES = 25;
export const MAX_REASON = 100;

interface Row {
  id: number;
  name: string;
  name_key: string;
  reason: string | null;
  added_by: string | null;
}

export interface Actor {
  id: string;
  roles: string[];
  isAdmin: boolean;
}

/** "Bob Smith, Ann Lee" -> each name, tidied; and the ones that aren't names. */
function splitNames(raw: string): { good: string[]; bad: string[] } {
  const good: string[] = [];
  const bad: string[] = [];
  for (const part of raw.split(/[,;\n]/)) {
    if (!part.trim()) continue;
    const name = checkName(part);
    if (name) {
      if (!good.some((g) => normalName(g) === normalName(name))) good.push(name);
    } else bad.push(part.trim());
  }
  return { good, bad };
}

export async function blacklistNames(env: Env, tenantId: string): Promise<string[]> {
  const { results } = await env.DB.prepare("SELECT name FROM blacklist WHERE tenant_id = ?1 ORDER BY name_key").bind(tenantId).all<{ name: string }>();
  return results.map((r) => r.name);
}

/**
 * Puts names on the list (one entry per name; names already on it are left alone), then
 * refreshes the pack and the pinned list. Returns which were added and which were already on it.
 */
export async function addToBlacklist(
  env: Env,
  rest: DiscordRest,
  tenant: Tenant,
  names: string[],
  rawReason: string,
  userId: string,
  now: number,
): Promise<{ added: string[]; already: string[]; pinned: "ok" | "unset" | "failed" | null }> {
  const reason = [...rawReason.trim()].slice(0, MAX_REASON).join("") || null;
  const added: string[] = [];
  const already: string[] = [];
  for (const name of names) {
    const r = await env.DB.prepare(
      `INSERT INTO blacklist (tenant_id, name, name_key, reason, added_by, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
       ON CONFLICT(tenant_id, name_key) DO NOTHING`,
    )
      .bind(tenant.id, name, normalName(name), reason, userId, now)
      .run();
    ((r.meta?.changes ?? 0) > 0 ? added : already).push(name);
  }
  let pinned: "ok" | "unset" | "failed" | null = null;
  if (added.length) {
    await audit(env.DB, tenant.id, userId, "blacklist.add", { names: added, reason }, now);
    await refreshPack(env, rest, tenant, now);
    pinned = await refreshBlacklistPost(env, rest, tenant);
  }
  return { added, already, pinned };
}

// ---------------------------------------------------------------- watching the blacklist channel

/** A post starting with two capitalized words: "Dano Fury. Needs on all BoE's" -> the name, and the rest as a reason. */
const LEAD = /^\s*(\p{Lu}[\p{L}'-]+) +(\p{Lu}[\p{L}'-]+)(?=$|[\s.,:;!?()\u2013\u2014-])/u;

export function nameFromPost(text: string): { name: string; reason: string } | null {
  const m = LEAD.exec(text);
  if (!m) return null;
  const name = checkName(`${m[1]} ${m[2]}`);
  if (!name) return null;
  const reason = text.slice(m[0].length).replace(/^[\s.,:;!?()\u2013\u2014-]+/u, "").trim();
  return { name, reason: [...reason].slice(0, MAX_REASON).join("") };
}

export const PROMPT_ADD = "blk:add";
export const PROMPT_NO = "blk:no";

/**
 * A new post in the blacklist channel that starts with a name (spec 5.13): reply asking whether
 * to add it, with Add / Not a name buttons. Names already on the list get no prompt.
 */
export async function promptFromPost(env: Env, rest: DiscordRest, tenant: Tenant, channelId: string, messageId: string, text: string): Promise<boolean> {
  const found = nameFromPost(text);
  if (!found) return false;
  const on = await env.DB.prepare("SELECT 1 FROM blacklist WHERE tenant_id = ?1 AND name_key = ?2").bind(tenant.id, normalName(found.name)).first();
  if (on) return false;
  await rest.sendPrompt(channelId, `⛔ Add **${escapeMd(found.name)}** to the guild blacklist?`, [
    {
      type: 1,
      components: [
        { type: 2, style: 4, label: "Add", custom_id: `${PROMPT_ADD}:${messageId}` },
        { type: 2, style: 2, label: "Not a name", custom_id: `${PROMPT_NO}:${messageId}` },
      ],
    },
  ], messageId);
  return true;
}

/**
 * A click on the prompt. Add: the name and reason are read again from the post it answers (so
 * the button carries only that post's id). Not a name: the prompt is deleted. Anyone may click.
 */
export async function answerPrompt(
  env: Env,
  rest: DiscordRest,
  tenant: Tenant,
  action: "add" | "no",
  channelId: string,
  promptId: string,
  postId: string,
  userId: string,
  now: number,
): Promise<{ content: string } | { deleted: true } | { ephemeral: string }> {
  if (action === "no") {
    await rest.deleteMessage(channelId, promptId).catch(() => undefined);
    return { deleted: true };
  }
  const post = await rest.getMessage(channelId, postId).catch(() => null);
  const found = post ? nameFromPost(post.content ?? "") : null;
  if (!found) return { ephemeral: "That post is gone or no longer starts with a name. Add it with `/bl blacklist action: add`." };
  const { added } = await addToBlacklist(env, rest, tenant, [found.name], found.reason, userId, now);
  return {
    content: added.length
      ? `⛔ **${escapeMd(found.name)}** is on the guild blacklist (added by <@${userId}>). Guildies with Bounty Line are warned when grouped with them.`
      : `⛔ **${escapeMd(found.name)}** was already on the guild blacklist.`,
  };
}

/** /bl blacklist action: add | remove | list. Returns the reply (seen only by the one who ran it). */
export async function blacklistCommand(
  env: Env,
  rest: DiscordRest,
  tenant: Tenant,
  action: string,
  rawNames: string,
  rawReason: string,
  user: Actor,
  now: number,
): Promise<string> {
  if (action === "list") return listText(await rows(env, tenant.id));
  const { good, bad } = splitNames(rawNames);
  if (!good.length) return "❌ Type one or more full names as the game shows them, separated by commas: `Bob Smith, Ann Lee`.";
  if (good.length > MAX_NAMES) return `❌ At most ${MAX_NAMES} names at a time.`;
  const lines: string[] = [];
  let changed = 0;
  if (action === "add") {
    const { added, already, pinned } = await addToBlacklist(env, rest, tenant, good, rawReason, user.id, now);
    if (added.length) {
      lines.push(`⛔ Added to the guild blacklist: ${added.map((n) => `**${escapeMd(n)}**`).join(", ")}. Guildies with Bounty Line are warned when grouped with them.`);
    }
    if (already.length) lines.push(`Already on it: ${already.map(escapeMd).join(", ")}.`);
    if (pinned === "unset") lines.push("_An admin can keep the list pinned in a channel with `/bl config blacklist_channel:`._");
    if (added.length) lines.push("In game it arrives with the next Bounty Pack (`/bl import`, guild sync or the relay).");
  } else if (action === "remove") {
    const officer = user.isAdmin || (!!tenant.officer_role_id && user.roles.includes(tenant.officer_role_id));
    const removed: string[] = [];
    const notOn: string[] = [];
    const notYours: string[] = [];
    for (const name of good) {
      const row = await env.DB.prepare("SELECT id, name, added_by FROM blacklist WHERE tenant_id = ?1 AND name_key = ?2")
        .bind(tenant.id, normalName(name))
        .first<{ id: number; name: string; added_by: string | null }>();
      if (!row) notOn.push(name);
      else if (!officer && row.added_by !== user.id) notYours.push(row.name);
      else {
        await env.DB.prepare("DELETE FROM blacklist WHERE id = ?1 AND tenant_id = ?2").bind(row.id, tenant.id).run();
        removed.push(row.name);
      }
    }
    changed = removed.length;
    if (removed.length) {
      await audit(env.DB, tenant.id, user.id, "blacklist.remove", { names: removed }, now);
      lines.push(`✅ Off the guild blacklist: ${removed.map((n) => `**${escapeMd(n)}**`).join(", ")}.`);
    }
    if (notOn.length) lines.push(`Not on it: ${notOn.map(escapeMd).join(", ")}.`);
    if (notYours.length) lines.push(`❌ Only whoever added them, an officer or an admin can take off: ${notYours.map(escapeMd).join(", ")}.`);
  } else {
    return "❌ Pick an action: add, remove or list.";
  }
  if (bad.length) lines.push(`❌ Not names, skipped: ${bad.map((b) => `\`${b.replace(/`/g, "").slice(0, 40)}\``).join(", ")}.`);
  if (changed) {
    await refreshPack(env, rest, tenant, now);
    await refreshBlacklistPost(env, rest, tenant);
    lines.push("In game it arrives with the next Bounty Pack (`/bl import`, guild sync or the relay).");
  }
  return lines.join("\n");
}

async function rows(env: Env, tenantId: string): Promise<Row[]> {
  const { results } = await env.DB.prepare("SELECT id, name, name_key, reason, added_by FROM blacklist WHERE tenant_id = ?1 ORDER BY name_key")
    .bind(tenantId)
    .all<Row>();
  return results;
}

/** The list as one message (Discord's 2,000-character limit: the rest is counted, not shown). */
function listText(list: Row[], limit = 1900): string {
  if (!list.length) return "⛔ **Guild blacklist**: nobody on it.";
  const head = `⛔ **Guild blacklist** · ${list.length} ${list.length === 1 ? "name" : "names"}. Guildies with Bounty Line are warned in game when grouped with them.`;
  const lines = [head];
  let size = head.length;
  for (let i = 0; i < list.length; i++) {
    const r = list[i]!;
    const line = `• **${escapeMd(r.name)}**${r.reason ? `: ${escapeMd(r.reason)}` : ""}`;
    if (size + line.length + 40 > limit) {
      lines.push(`…and ${list.length - i} more.`);
      break;
    }
    lines.push(line);
    size += line.length + 1;
  }
  return lines.join("\n");
}

/**
 * Posts or edits the pinned list in blacklist_channel. Never throws: a failed post must not fail
 * the command. Returns "unset" when no channel is set.
 */
export async function refreshBlacklistPost(env: Env, rest: DiscordRest, tenant: Tenant): Promise<"ok" | "unset" | "failed"> {
  const channel = tenant.config.blacklist_channel;
  if (!channel) return "unset";
  try {
    const text = listText(await rows(env, tenant.id));
    const id = tenant.config.blacklist_message_id;
    if (id) {
      try {
        await rest.editMessage(channel, id, text);
        return "ok";
      } catch {
        // deleted, or the channel changed: post a new one
      }
    }
    const sent = await rest.sendMessage(channel, text);
    await rest.pinMessage(channel, sent.id).catch(() => undefined);
    await patchConfig(env.DB, tenant.id, { blacklist_message_id: sent.id });
    tenant.config.blacklist_message_id = sent.id;
    return "ok";
  } catch (e) {
    log(env, "warn", "blacklist.post_failed", { tenant_id: tenant.id, error: String(e) });
    return "failed";
  }
}
