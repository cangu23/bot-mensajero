import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { extractStreamTargets } from "./gremioSync.js";
import { Monitor } from "./monitor.js";
import { notifyLive } from "./notifications.js";
import { adapters } from "./platforms/index.js";
import { Store } from "./store.js";
import type { Streamer } from "./types.js";

function withTempDb(fn: (dbPath: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "mensajero-test-"));
  const dbPath = join(dir, "store.db");
  return Promise.resolve(fn(dbPath)).finally(() => {
    rmSync(dir, { recursive: true, force: true });
  });
}

function makeStreamer(overrides: Partial<Streamer> = {}): Streamer {
  return {
    id: "twitch:j2moonvr",
    platform: "twitch",
    channel: "j2moonvr",
    displayName: "J2Moon",
    discordUserId: null,
    mentionRoleId: null,
    liveRoleId: null,
    offlineRoleId: null,
    notifyChannelId: null,
    color: 0x8a2be2,
    message: null,
    enabled: true,
    ...overrides,
  };
}

test("migra automáticamente SQLite antiguo (sin guild_id en PK) preservando datos", async () => {
  await withTempDb((dbPath) => {
    const legacy = new Database(dbPath);
    legacy.exec(`
      CREATE TABLE guilds (
        guild_id TEXT PRIMARY KEY,
        notify_channel_id TEXT,
        live_role_id TEXT,
        offline_role_id TEXT
      );
      CREATE TABLE streamers (
        id TEXT PRIMARY KEY,
        guild_id TEXT NOT NULL,
        platform TEXT NOT NULL,
        channel TEXT NOT NULL,
        display_name TEXT NOT NULL,
        discord_user_id TEXT,
        mention_role_id TEXT,
        live_role_id TEXT,
        offline_role_id TEXT,
        notify_channel_id TEXT,
        color INTEGER,
        message TEXT,
        enabled INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE states (
        streamer_id TEXT PRIMARY KEY,
        is_live INTEGER NOT NULL DEFAULT 0,
        consecutive_offline INTEGER NOT NULL DEFAULT 0,
        notify_message_id TEXT,
        notify_channel_id TEXT,
        title TEXT,
        started_at TEXT,
        last_video_id TEXT,
        last_checked_video_id TEXT,
        active_history_id TEXT,
        peak_viewers INTEGER NOT NULL DEFAULT 0
      );
      INSERT INTO guilds (guild_id, notify_channel_id) VALUES ('g-legacy', 'ch-legacy');
      INSERT INTO streamers (id, guild_id, platform, channel, display_name, notify_channel_id, enabled)
        VALUES ('twitch:j2moonvr', 'g-legacy', 'twitch', 'j2moonvr', 'J2Moon', 'ch-1', 1);
      INSERT INTO states (streamer_id, is_live, title, peak_viewers)
        VALUES ('twitch:j2moonvr', 1, 'Stream viejo', 12);
    `);
    legacy.close();

    const store = new Store(dbPath);
    try {
      const migrated = store.getStreamer("g-legacy", "twitch:j2moonvr");
      assert.equal(migrated?.displayName, "J2Moon");
      assert.equal(migrated?.notifyChannelId, "ch-1");
      const state = store.getState("g-legacy", "twitch:j2moonvr");
      assert.equal(state.isLive, true);
      assert.equal(state.title, "Stream viejo");
      assert.equal(state.peakViewers, 12);
    } finally {
      store.close();
    }
  });
});

test("aislamiento multi-servidor en Store (streamers, updateStreamer y states)", async () => {
  await withTempDb((dbPath) => {
    const store = new Store(dbPath);
    try {
      store.addStreamer("guild-1", makeStreamer({ notifyChannelId: "ch-g1", displayName: "J2Moon G1" }));
      store.addStreamer("guild-2", makeStreamer({ notifyChannelId: "ch-g2", displayName: "J2Moon G2" }));

      const g1Before = store.getStreamer("guild-1", "twitch:j2moonvr");
      const g2Before = store.getStreamer("guild-2", "twitch:j2moonvr");
      assert.equal(g1Before?.notifyChannelId, "ch-g1");
      assert.equal(g2Before?.notifyChannelId, "ch-g2");

      g1Before!.displayName = "J2Moon Editado";
      store.updateStreamer("guild-1", g1Before!);
      assert.equal(store.getStreamer("guild-1", "twitch:j2moonvr")?.displayName, "J2Moon Editado");
      assert.equal(store.getStreamer("guild-2", "twitch:j2moonvr")?.displayName, "J2Moon G2");

      const st1 = store.getState("guild-1", "twitch:j2moonvr");
      st1.isLive = true;
      st1.title = "En G1";
      store.setState("guild-1", "twitch:j2moonvr", st1);

      assert.equal(store.getState("guild-1", "twitch:j2moonvr").isLive, true);
      assert.equal(store.getState("guild-2", "twitch:j2moonvr").isLive, false);
    } finally {
      store.close();
    }
  });
});

test("extractStreamTargets extrae Twitch, Kick y themeColor de J2Moon", () => {
  const targets = extractStreamTargets({
    id: "cmsyqwrr0000edfl92oy468rs",
    displayName: "J2Moon",
    twitchUrl: "https://www.twitch.tv/j2moonvr",
    kickUrl: "https://kick.com/j2moonvr",
    youtubeUrl: null,
    themeColor: "#8a2be2",
    isApproved: true,
  });

  assert.equal(targets.length, 2);
  assert.deepEqual(targets[0], {
    platform: "twitch",
    channel: "j2moonvr",
    displayName: "J2Moon",
    color: 0x8a2be2,
  });
  assert.deepEqual(targets[1], {
    platform: "kick",
    channel: "j2moonvr",
    displayName: "J2Moon",
    color: 0x8a2be2,
  });
});

test("Monitor no marca en vivo si falla notifyLive y usa canal de respaldo cuando existe", async () => {
  await withTempDb(async (dbPath) => {
    const store = new Store(dbPath);
    const originalCheck = adapters.twitch.check;
    adapters.twitch.check = async () => ({
      snapshot: {
        ok: true,
        isLive: true,
        title: "VRChat con el Gremio",
        category: "VRChat",
        viewers: 15,
        url: "https://www.twitch.tv/j2moonvr",
        startedAt: new Date().toISOString(),
      },
    });

    try {
      const sentMessages: Array<{ channelId: string; content?: string }> = [];
      const makeGuild = (id: string, validChannelId: string | null) => ({
        id,
        roles: { cache: new Map(), fetch: async () => null },
        members: { cache: new Map(), fetch: async () => null },
        channels: {
          fetch: async (channelId: string) => {
            if (!validChannelId || channelId !== validChannelId) return null;
            return {
              id: channelId,
              isTextBased: () => true,
              send: async (payload: { content?: string }) => {
                sentMessages.push({ channelId, content: payload.content });
                return { id: `msg-${sentMessages.length}` };
              },
            };
          },
        },
      });

      // Caso 1: sin canal global ni canal de respaldo -> NO marca isLive
      store.addStreamer("guild-empty", makeStreamer());
      const clientEmpty = {
        guilds: {
          cache: new Map([["guild-empty", makeGuild("guild-empty", null)]]),
          fetch: async () => makeGuild("guild-empty", null),
        },
      };
      const monitorEmpty = new Monitor(clientEmpty as never, store);
      const resEmpty = await monitorEmpty.pollOnce();
      assert.equal(resEmpty.skipped, 1);
      assert.equal(store.getState("guild-empty", "twitch:j2moonvr").isLive, false);
      assert.equal(sentMessages.length, 0);

      // Caso 2: otro streamer sí tiene notifyChannelId -> notifyLive usa ese canal como respaldo y Monitor marca live
      store.addStreamer(
        "guild-fb",
        makeStreamer({ id: "twitch:gurenvt_", channel: "gurenvt_", displayName: "Guren", notifyChannelId: "ch-fallback", enabled: false }),
      );
      store.addStreamer("guild-fb", makeStreamer({ notifyChannelId: null, enabled: true }));
      const guildFb = makeGuild("guild-fb", "ch-fallback");
      const cfgFb = store.getGuild("guild-fb");
      const direct = await notifyLive(guildFb as never, cfgFb, makeStreamer({ notifyChannelId: null }), {
        ok: true,
        isLive: true,
        title: "Test directo",
        url: "https://www.twitch.tv/j2moonvr",
      });
      assert.equal(direct?.channelId, "ch-fallback");

      const clientFb = {
        guilds: {
          cache: new Map([["guild-fb", guildFb]]),
          fetch: async () => guildFb,
        },
      };
      const monitorFb = new Monitor(clientFb as never, store);
      const resFb = await monitorFb.pollOnce();
      assert.equal(resFb.live, 1);
      assert.equal(store.getState("guild-fb", "twitch:j2moonvr").isLive, true);
      assert.equal(store.getState("guild-fb", "twitch:j2moonvr").notifyChannelId, "ch-fallback");
    } finally {
      adapters.twitch.check = originalCheck;
      store.close();
    }
  });
});
