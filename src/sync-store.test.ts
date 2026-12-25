import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { extractStreamTargets, syncCreatorsFromGremio } from "./gremioSync.js";
import { Monitor } from "./monitor.js";
import { clearMissingChannelAlerts, notifyLive } from "./notifications.js";
import { adapters } from "./platforms/index.js";
import { clearTwitchCachesForTest, getTwitchAvatar, prefetchTwitchUsers } from "./platforms/twitch.js";
import { env } from "./env.js";
import { Store } from "./store.js";
import type { Streamer } from "./types.js";
import { startWebServer, stopWebServer } from "./web/server.js";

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
    discordId: null,
    profileUrl: null,
    avatarUrl: null,
  });
  assert.deepEqual(targets[1], {
    platform: "kick",
    channel: "j2moonvr",
    displayName: "J2Moon",
    color: 0x8a2be2,
    discordId: null,
    profileUrl: null,
    avatarUrl: null,
  });

  const ytTargets = extractStreamTargets({
    id: "v-guren",
    displayName: "Guren_VT",
    youtubeUrl: "https://www.youtube.com/@Guren_ryū",
    avatarUrl: "https://res.cloudinary.com/demo/guren.webp",
  });
  assert.equal(ytTargets.length, 1);
  assert.equal(ytTargets[0]?.channel, "@Guren_ryū");
  assert.equal(ytTargets[0]?.avatarUrl, "https://res.cloudinary.com/demo/guren.webp");
});

test("Store preserva gremioProfileUrl, managedByGremio, avatarUrl y roleMap en exportJson/importJson", async () => {
  await withTempDb((dbPath) => {
    const store = new Store(dbPath);
    try {
      const cfg = store.getGuild("g-1");
      cfg.roleMap = { VTUBER: "r-vt", STELLAR: "r-st" };
      store.addStreamer(
        "g-1",
        makeStreamer({
          gremioProfileUrl: "https://www.gremioestelar.com/streamer/u-j2",
          managedByGremio: true,
          avatarUrl: "https://res.cloudinary.com/demo/j2.webp",
        }),
      );
      assert.equal(store.findStreamerAvatar("twitch", "J2MoonVR"), "https://res.cloudinary.com/demo/j2.webp");
      const exported = store.exportJson();

      const store2 = new Store(dbPath.replace("store.db", "store2.db"));
      try {
        assert.equal(store2.importJson(exported), true);
        assert.deepEqual(store2.getGuild("g-1").roleMap, { VTUBER: "r-vt", STELLAR: "r-st" });
        const s = store2.getStreamer("g-1", "twitch:j2moonvr");
        assert.equal(s?.gremioProfileUrl, "https://www.gremioestelar.com/streamer/u-j2");
        assert.equal(s?.managedByGremio, true);
        assert.equal(s?.avatarUrl, "https://res.cloudinary.com/demo/j2.webp");
        assert.equal(store2.findStreamerAvatar("twitch", "j2moonvr"), "https://res.cloudinary.com/demo/j2.webp");
      } finally {
        store2.close();
      }
    } finally {
      store.close();
    }
  });
});

test("syncCreatorsFromGremio auto-pausa creadores dados de baja sin tocar manuales", async () => {
  await withTempDb(async (dbPath) => {
    const store = new Store(dbPath);
    const originalFetch = globalThis.fetch;
    const prevSecret = env.BOT_SYNC_SECRET;
    env.BOT_SYNC_SECRET = "test-secret-sync";
    try {
      store.addStreamer("g-sync", makeStreamer({ id: "twitch:removed_creator", channel: "removed_creator", displayName: "Baja", managedByGremio: true, enabled: true }));
      store.addStreamer("g-sync", makeStreamer({ id: "twitch:manual_creator", channel: "manual_creator", displayName: "Manual", managedByGremio: false, enabled: true }));

      globalThis.fetch = async (url) => {
        if (String(url).includes("/bot-bridge/directory")) {
          return new Response(
            JSON.stringify({
              creators: [
                {
                  userId: "u-j2",
                  username: "J2Moon",
                  displayName: "J2Moon",
                  profileType: "streamer",
                  profileUrl: "https://www.gremioestelar.com/streamer/u-j2",
                  twitchUrl: "https://www.twitch.tv/j2moonvr",
                  kickUrl: "https://kick.com/j2moonvr",
                  themeColor: "#8a2be2",
                  role: "STREAMER",
                  effectivePlan: "STELLAR",
                  discordId: "999888777",
                },
              ],
              linkedMembers: [],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("{}", { status: 404 });
      };

      const fakeClient = {
        guilds: {
          cache: new Map([["g-sync", { id: "g-sync", members: { cache: new Map(), fetch: async () => null } }]]),
        },
      };

      const res = await syncCreatorsFromGremio(fakeClient as never, store);
      assert.equal(res.added, 2);
      assert.equal(res.paused, 1);
      assert.equal(store.getStreamer("g-sync", "twitch:j2moonvr")?.discordUserId, "999888777");
      assert.equal(store.getStreamer("g-sync", "twitch:j2moonvr")?.gremioProfileUrl, "https://www.gremioestelar.com/streamer/u-j2");
      assert.equal(store.getStreamer("g-sync", "twitch:removed_creator")?.enabled, false);
      assert.equal(store.getStreamer("g-sync", "twitch:manual_creator")?.enabled, true);
    } finally {
      globalThis.fetch = originalFetch;
      env.BOT_SYNC_SECRET = prevSecret;
      store.close();
    }
  });
});

test("notifyLive añade botón a Gremio Estelar y alerta al canal de coordinación si falta canal", async () => {
  clearMissingChannelAlerts();
  let sentComponents: any[] = [];
  let coordAlerts: string[] = [];

  const guildWithChannel = {
    id: "g-btn",
    channels: {
      fetch: async (id: string) =>
        id === "ch-ann"
          ? {
              id,
              isTextBased: () => true,
              send: async (payload: { components?: any[] }) => {
                sentComponents = payload.components ?? [];
                return { id: "m-1" };
              },
            }
          : null,
    },
  };
  await notifyLive(
    guildWithChannel as never,
    { notifyChannelId: "ch-ann", liveRoleId: null, offlineRoleId: null, streamers: [] },
    makeStreamer({ gremioProfileUrl: "https://www.gremioestelar.com/streamer/u-j2" }),
    { ok: true, isLive: true, title: "Live", url: "https://www.twitch.tv/j2moonvr" },
  );
  assert.equal(sentComponents[0]?.components?.length, 2);
  assert.equal(sentComponents[0]?.components?.[1]?.data?.label, "✨ Perfil en Gremio Estelar");

  const guildNoChannel = {
    id: "g-alert",
    channels: {
      fetch: async (id: string) =>
        id === env.AGENT_COORD_CHANNEL
          ? {
              id,
              isTextBased: () => true,
              send: async (text: string) => {
                coordAlerts.push(text);
                return { id: "a-1" };
              },
            }
          : null,
    },
  };
  await notifyLive(
    guildNoChannel as never,
    { notifyChannelId: null, liveRoleId: null, offlineRoleId: null, streamers: [] },
    makeStreamer(),
    { ok: true, isLive: true, title: "Live", url: "https://www.twitch.tv/j2moonvr" },
  );
  assert.equal(coordAlerts.length, 1);
  assert.match(coordAlerts[0]!, /\/config canal/);
});

test("POST /api/gremio-webhook valida X-Bot-Secret (401 inválido, 200 válido)", async () => {
  await withTempDb(async (dbPath) => {
    const store = new Store(dbPath);
    const prevSecret = env.BOT_SYNC_SECRET;
    const prevPort = env.WEB_PANEL_PORT;
    const prevHost = env.WEB_PANEL_HOST;
    env.BOT_SYNC_SECRET = "webhook-secret-9876";
    env.WEB_PANEL_PORT = 4097;
    env.WEB_PANEL_HOST = "127.0.0.1";
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (String(url).startsWith("http://127.0.0.1:4097")) return originalFetch(url, init);
      return new Response(JSON.stringify({ creators: [], linkedMembers: [] }), { status: 200 });
    };

    startWebServer(
      { guilds: { cache: new Map() }, user: { tag: "Test#0001" } } as never,
      store,
      { lastPollAt: null, isBusy: () => false, pollOnce: async () => ({ total: 0, live: 0, offline: 0, skipped: 0, errors: 0, liveNames: [] }) } as never,
    );
    await new Promise((r) => setTimeout(r, 100));

    try {
      const bad = await fetch("http://127.0.0.1:4097/api/gremio-webhook", {
        method: "POST",
        headers: { "X-Bot-Secret": "wrong" },
      });
      assert.equal(bad.status, 401);

      const good = await fetch("http://127.0.0.1:4097/api/gremio-webhook", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Bot-Secret": "webhook-secret-9876" },
        body: JSON.stringify({ event: "plan_updated" }),
      });
      assert.equal(good.status, 200);
      const body = (await good.json()) as { ok: boolean; synced: string };
      assert.equal(body.ok, true);
      assert.equal(body.synced, "queued");
    } finally {
      stopWebServer();
      globalThis.fetch = originalFetch;
      env.BOT_SYNC_SECRET = prevSecret;
      env.WEB_PANEL_PORT = prevPort;
      env.WEB_PANEL_HOST = prevHost;
      store.close();
    }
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

test("notifyLive adopta aviso en vivo activo (<12h) y envía uno nuevo si el previo está finalizado", async () => {
  let sendCount = 0;
  const makeGuild = (recentMessages: any[]) => ({
    id: "g-dedup",
    client: { user: { id: "bot-1" } },
    channels: {
      fetch: async () => ({
        id: "ch-dedup",
        isTextBased: () => true,
        messages: {
          fetch: async () => new Map(recentMessages.map((m) => [m.id, m])),
        },
        send: async () => {
          sendCount++;
          return { id: `sent-${sendCount}` };
        },
      }),
    },
  });

  const activeMsg = {
    id: "msg-live-1",
    author: { id: "bot-1" },
    createdTimestamp: Date.now() - 10 * 60_000,
    embeds: [{ url: "https://www.twitch.tv/j2moonvr/", title: "🟣 En vivo", color: 0x9146ff }],
  };
  const adopted = await notifyLive(
    makeGuild([activeMsg]) as never,
    { notifyChannelId: "ch-dedup", liveRoleId: null, offlineRoleId: null, streamers: [] },
    makeStreamer(),
    { ok: true, isLive: true, title: "Live", url: "https://www.twitch.tv/j2moonvr" },
  );
  assert.equal(adopted?.message.id, "msg-live-1");
  assert.equal(sendCount, 0);

  const offlineMsg = {
    id: "msg-off-1",
    author: { id: "bot-1" },
    createdTimestamp: Date.now() - 10 * 60_000,
    embeds: [{ url: "https://www.twitch.tv/j2moonvr", title: "📴 Directo finalizado — J2Moon", color: 0x2b2d31 }],
  };
  const fresh = await notifyLive(
    makeGuild([offlineMsg]) as never,
    { notifyChannelId: "ch-dedup", liveRoleId: null, offlineRoleId: null, streamers: [] },
    makeStreamer(),
    { ok: true, isLive: true, title: "Live", url: "https://www.twitch.tv/j2moonvr" },
  );
  assert.equal(fresh?.message.id, "sent-1");
  assert.equal(sendCount, 1);
});

test("prefetchTwitchUsers agrupa logins en una llamada Helix y deduplica OAuth concurrente", async () => {
  const originalFetch = globalThis.fetch;
  const prevId = env.TWITCH_CLIENT_ID;
  const prevSecret = env.TWITCH_CLIENT_SECRET;
  env.TWITCH_CLIENT_ID = "test-cid";
  env.TWITCH_CLIENT_SECRET = "test-csecret";
  clearTwitchCachesForTest();

  let oauthCalls = 0;
  const helixUrls: string[] = [];
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes("id.twitch.tv/oauth2/token")) {
      oauthCalls++;
      await new Promise((r) => setTimeout(r, 25));
      return new Response(JSON.stringify({ access_token: "tok-1", expires_in: 3600 }), { status: 200 });
    }
    if (url.includes("api.twitch.tv/helix/users")) {
      helixUrls.push(url);
      return new Response(
        JSON.stringify({
          data: [
            { id: "1", login: "j2moonvr", display_name: "J2Moon", profile_image_url: "https://cdn/j2.png", offline_image_url: "" },
            { id: "2", login: "meiro_kawa", display_name: "Meiro", profile_image_url: "https://cdn/meiro.png", offline_image_url: "" },
          ],
        }),
        { status: 200 },
      );
    }
    return new Response("{}", { status: 404 });
  };

  try {
    await Promise.all([getTwitchAvatar("j2moonvr"), getTwitchAvatar("meiro_kawa")]);
    assert.equal(oauthCalls, 1);

    clearTwitchCachesForTest();
    oauthCalls = 0;
    helixUrls.length = 0;

    await prefetchTwitchUsers(["J2MoonVR", "meiro_kawa", "invalid!handle", "missing_user"]);
    assert.equal(oauthCalls, 1);
    assert.equal(helixUrls.length, 1);
    assert.match(helixUrls[0]!, /login=j2moonvr/);
    assert.match(helixUrls[0]!, /login=meiro_kawa/);
    assert.match(helixUrls[0]!, /login=missing_user/);
    assert.doesNotMatch(helixUrls[0]!, /invalid/);
    assert.equal(await getTwitchAvatar("j2moonvr"), "https://cdn/j2.png");
    assert.equal(await getTwitchAvatar("missing_user"), null);
    assert.equal(helixUrls.length, 1);
  } finally {
    clearTwitchCachesForTest();
    globalThis.fetch = originalFetch;
    env.TWITCH_CLIENT_ID = prevId;
    env.TWITCH_CLIENT_SECRET = prevSecret;
  }
});
