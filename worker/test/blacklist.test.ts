/** The guild blacklist (spec 5.13): /bl blacklist, the pinned list, the pack, forget-me. */
import { beforeEach, describe, expect, it } from "vitest";
import { onDispatch, type ChatDeps } from "../src/chat";
import { decodePack } from "../src/codec";
import { nameFromPost } from "../src/blacklist";
import { promptLimiter } from "../src/ratelimit";
import { DiscordRest } from "../src/rest";
import type { Env } from "../src/env";
import { TestD1 } from "./helpers/d1";
import { call, command, GUILD_A, ids, makeEnv, setupOptions } from "./helpers/env";
import { FakeDiscord } from "./helpers/fakes";

const ANN = "700000000000000101";
const BOB = "700000000000000102";
const OFFICER = "700000000000000103";
const LIST_CH = "300000000000000077";

let discord: FakeDiscord;
let db: TestD1;
let env: Env;

const bl = (user: string, action: string, name?: string, reason?: string, roles: string[] = []) => ({
  ...command(GUILD_A, "blacklist", [
    { name: "action", type: 3, value: action },
    ...(name !== undefined ? [{ name: "name", type: 3, value: name }] : []),
    ...(reason !== undefined ? [{ name: "reason", type: 3, value: reason }] : []),
  ], "0"),
  member: { user: { id: user }, permissions: "0", roles },
});
const said = () => discord.followups().at(-1) ?? "";
const names = () => (db.sqlite.prepare("SELECT name FROM blacklist ORDER BY name_key").all() as { name: string }[]).map((r) => r.name);
const latestPack = () => {
  const texts = discord.calls
    .filter((c) => c.path.startsWith(`/channels/${ids.line}/messages`) && String(c.body?.content ?? "").includes("Bounty Pack"))
    .map((c) => String(c.body!.content));
  const r = decodePack((texts.at(-1)!.match(/BL1-P-[0-9A-Z-]+/g) ?? []).join("\n"));
  if (!r.ok) throw new Error(r.message);
  return r.fields;
};
const listPosts = () => discord.calls.filter((c) => c.path.startsWith(`/channels/${LIST_CH}/messages`) && c.method !== "PUT");

beforeEach(async () => {
  discord = new FakeDiscord().install();
  db = TestD1.migrated();
  env = await makeEnv(db.asD1());
  await call(env, command(GUILD_A, "setup", setupOptions()));
  discord.calls = [];
});

describe("/bl blacklist", () => {
  it("anyone adds several names at once; they go in the pack (schema 5), names only", async () => {
    await call(env, bl(ANN, "add", "Ninja Looter,  zoë scamwell ; Ninja looter", "took the chest"));
    expect(said()).toContain("Added to the guild blacklist: **Ninja Looter**, **zoë scamwell**");
    expect(names()).toEqual(["Ninja Looter", "zoë scamwell"]);
    const pack = latestPack();
    expect(pack.schema).toBe(5);
    expect(pack.blacklist).toEqual([{ name: "Ninja Looter" }, { name: "zoë scamwell" }]);
    expect(JSON.stringify(pack)).not.toContain("chest"); // reasons stay on Discord
    expect(said()).toContain("blacklist_channel"); // nudge: no channel set yet
  });

  it("skips what isn't a name, and names already on it", async () => {
    await call(env, bl(ANN, "add", "Ninja Looter"));
    await call(env, bl(BOB, "add", "NINJA LOOTER, l0l, Ann Lee"));
    expect(said()).toContain("**Ann Lee**");
    expect(said()).toContain("Already on it: NINJA LOOTER");
    expect(said()).toContain("Not names, skipped: `l0l`");
    expect(names()).toEqual(["Ann Lee", "Ninja Looter"]);
  });

  it("removing: whoever added it, an officer or an admin; nobody else", async () => {
    await call(env, bl(ANN, "add", "Ninja Looter, Ann Lee"));
    await call(env, bl(BOB, "remove", "Ninja Looter"));
    expect(said()).toContain("Only whoever added them");
    expect(names()).toHaveLength(2);
    await call(env, bl(ANN, "remove", "ninja looter"));
    expect(said()).toContain("Off the guild blacklist: **Ninja Looter**");
    await call(env, bl(OFFICER, "remove", "Ann Lee, Nobody Here", undefined, [ids.role]));
    expect(said()).toContain("Off the guild blacklist: **Ann Lee**");
    expect(said()).toContain("Not on it: Nobody Here");
    expect(names()).toEqual([]);
    expect(latestPack().schema).toBe(1); // an empty list leaves the pack as before
  });

  it("list shows names and reasons", async () => {
    await call(env, bl(ANN, "add", "Ninja Looter", "took the *chest*"));
    await call(env, bl(BOB, "list"));
    expect(said()).toContain("Guild blacklist** · 1 name");
    expect(said()).toContain("**Ninja Looter**: took the \\*chest\\*");
  });

  it("keeps one pinned list in blacklist_channel, edited on each change", async () => {
    await call(env, { ...command(GUILD_A, "config", [{ name: "blacklist_channel", type: 7, value: LIST_CH }]) });
    expect(said()).toContain(`kept pinned in <#${LIST_CH}>`);
    const first = listPosts();
    expect(first.map((c) => c.method)).toEqual(["POST"]);
    expect(String(first[0]!.body!.content)).toContain("nobody on it");
    discord.calls = [];
    await call(env, bl(ANN, "add", "Ninja Looter", "ninja"));
    const edits = listPosts();
    expect(edits.map((c) => c.method)).toEqual(["PATCH"]);
    expect(String(edits[0]!.body!.content)).toContain("**Ninja Looter**: ninja");
  });

  it("/bl forget-me forgets who added a name, not the name", async () => {
    await call(env, bl(ANN, "add", "Ninja Looter"));
    await call(env, { ...command(GUILD_A, "forget-me", [{ name: "confirm", type: 5, value: "true" }], "0"), member: { user: { id: ANN }, permissions: "0", roles: [] } });
    expect(db.sqlite.prepare("SELECT name, added_by FROM blacklist").all()).toEqual([{ name: "Ninja Looter", added_by: null }]);
  });
});

describe("watching the blacklist channel", () => {
  let seq = 0;
  const deps = (): ChatDeps => ({ env, rest: new DiscordRest("t"), now: () => 1795200000, later: () => undefined });
  const post = async (content: string, channel = LIST_CH, author = ANN) => {
    const id = `6000000000000001${String(++seq).padStart(2, "0")}`;
    discord.contents.set(id, content);
    await onDispatch(deps(), "MESSAGE_CREATE", { id, channel_id: channel, guild_id: GUILD_A, content, attachments: [], author: { id: author } });
    return id;
  };
  const prompts = () => discord.calls.filter((c) => c.method === "POST" && c.path === `/channels/${LIST_CH}/messages` && c.body?.components);
  const click = (customId: string, promptId: string, user = BOB) =>
    call(env, {
      type: 3, id: "1", token: "tok", guild_id: GUILD_A, channel_id: LIST_CH, application_id: "400000000000000000",
      member: { user: { id: user }, permissions: "0", roles: [] }, message: { id: promptId, channel_id: LIST_CH },
      data: { custom_id: customId, component_type: 2 },
    });

  beforeEach(async () => {
    promptLimiter.clear();
    db.sqlite.prepare("UPDATE tenants SET config_json = json_set(config_json, '$.blacklist_channel', ?)").run(LIST_CH);
  });

  it("reads a name at the start of a post, and the rest as the reason", () => {
    expect(nameFromPost("Dano Fury. Needs on all BoE's \"for the drip\"")).toEqual({ name: "Dano Fury", reason: "Needs on all BoE's \"for the drip\"" });
    expect(nameFromPost("Adrian Sandoval - Priest: extremely weird")).toEqual({ name: "Adrian Sandoval", reason: "Priest: extremely weird" });
    expect(nameFromPost("Ry Do  instantly started complaining about gear")?.name).toBe("Ry Do");
    expect(nameFromPost("Mairon Abhorred")).toEqual({ name: "Mairon Abhorred", reason: "" });
    for (const banter of ["Epic 😂😂", "Guild name checks out", "I thought this was the list", "Run.. run as fast as you can", "beefheart mcmissle and ocean mon", "Lol", "<@123> look"]) {
      expect(nameFromPost(banter), banter).toBeNull();
    }
  });

  it("a post starting with a name gets an Add / Not a name prompt; banter, other channels and names already on it get none", async () => {
    const id = await post("Dano Fury. Needs on all BoE's");
    const sent = prompts();
    expect(sent).toHaveLength(1);
    expect(String(sent[0]!.body!.content)).toBe("⛔ Add **Dano Fury** to the guild blacklist?");
    expect(JSON.stringify(sent[0]!.body!.components)).toContain(`blk:add:${id}`);
    expect((sent[0]!.body!.message_reference as { message_id: string }).message_id).toBe(id);
    await post("Epic 😂😂");
    await post("Dano Fury again", ids.line);
    db.sqlite.prepare("INSERT INTO blacklist (tenant_id, name, name_key) VALUES (?, 'Mairon Abhorred', 'mairon abhorred')").run(GUILD_A);
    await post("Mairon Abhorred");
    expect(prompts()).toHaveLength(1);
    expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM blacklist").get()).toEqual({ n: 1 }); // nothing added without a click
  });

  it("Add puts the name on with the post's text as the reason, and says who added it", async () => {
    const id = await post("Dano Fury. Needs on all BoE's");
    discord.calls = [];
    await click(`blk:add:${id}`, "900000000000000001");
    expect(db.sqlite.prepare("SELECT name, reason, added_by FROM blacklist").all()).toEqual([{ name: "Dano Fury", reason: "Needs on all BoE's", added_by: BOB }]);
    expect(said()).toContain(`**Dano Fury** is on the guild blacklist (added by <@${BOB}>)`);
    expect(latestPack().blacklist).toEqual([{ name: "Dano Fury" }]);
    await click(`blk:add:${id}`, "900000000000000001");
    expect(said()).toContain("was already on the guild blacklist");
  });

  it("Not a name deletes the prompt and adds nothing", async () => {
    const id = await post("Good Luck everyone");
    discord.calls = [];
    await click(`blk:no:${id}`, "900000000000000002");
    expect(discord.calls.some((c) => c.method === "DELETE" && c.path === `/channels/${LIST_CH}/messages/900000000000000002`)).toBe(true);
    expect(names()).toEqual([]);
  });
});
