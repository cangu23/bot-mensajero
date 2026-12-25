import type { Client, Guild } from "discord.js";
import { env } from "./env.js";
import { log } from "./logger.js";
import { adapters } from "./platforms/index.js";
import type { Store } from "./store.js";
import type { GuildConfig, Platform, Streamer } from "./types.js";
import { parseColor } from "./util.js";

interface CreatorProfileItem {
  id?: string;
  userId?: string;
  displayName?: string | null;
  twitchUrl?: string | null;
  youtubeUrl?: string | null;
  kickUrl?: string | null;
  themeColor?: string | null;
  avatarUrl?: string | null;
  isApproved?: boolean;
  profileType?: "vtuber" | "streamer";
  profileUrl?: string | null;
  discordId?: string | null;
  user?: {
    id: string;
    username: string;
    role?: string;
    avatarUrl?: string | null;
  };
}

export interface LinkedMemberItem {
  discordId: string;
  userId: string;
  username: string;
  role: string;
  effectivePlan: string;
}

interface DirectoryApiResponse {
  creators?: CreatorProfileItem[];
  linkedMembers?: LinkedMemberItem[];
}

interface ApiResponse {
  data?: CreatorProfileItem[];
  meta?: {
    total: number;
  };
}

interface ParsedStreamTarget {
  platform: Platform;
  channel: string;
  displayName: string;
  color: number | null;
  discordId: string | null;
  profileUrl: string | null;
  avatarUrl: string | null;
}

const ytHandleCache = new Map<string, string>();
let syncIntervalHandle: NodeJS.Timeout | null = null;
let isSyncRunning = false;

function buildProfileUrl(profile: CreatorProfileItem, fallbackType: "vtuber" | "streamer"): string | null {
  if (profile.profileUrl && /^https:\/\//i.test(profile.profileUrl)) {
    return profile.profileUrl;
  }
  const uid = profile.userId || profile.user?.id;
  if (!uid) return null;
  return `${env.GREMIO_WEB_URL}/${profile.profileType ?? fallbackType}/${uid}`;
}

/**
 * Extrae los canales de Twitch, YouTube o Kick a partir de las URLs de un perfil
 */
export function extractStreamTargets(
  profile: CreatorProfileItem,
  fallbackType: "vtuber" | "streamer" = "streamer",
): ParsedStreamTarget[] {
  const targets: ParsedStreamTarget[] = [];
  const displayName = (profile.displayName?.trim() || profile.user?.username?.trim() || "Creador Estelar").trim();
  const color = parseColor(profile.themeColor ?? null);
  const discordId = profile.discordId?.trim() || null;
  const profileUrl = buildProfileUrl(profile, fallbackType);
  const rawAvatar = (profile.avatarUrl || profile.user?.avatarUrl || "").trim();
  const avatarUrl = /^https?:\/\//i.test(rawAvatar) ? rawAvatar : null;

  // 1. Twitch
  if (profile.twitchUrl) {
    const match = profile.twitchUrl.match(/(?:twitch\.tv\/)([a-zA-Z0-9_]{3,25})/i);
    if (match && match[1]) {
      targets.push({
        platform: "twitch",
        channel: match[1].toLowerCase(),
        displayName,
        color,
        discordId,
        profileUrl,
        avatarUrl,
      });
    }
  }

  // 2. YouTube (@handle o /channel/UC...)
  if (profile.youtubeUrl) {
    const matchHandle = profile.youtubeUrl.match(/(?:youtube\.com\/|youtu\.be\/)(@[^/?#\s]+)/i);
    const matchChannel = profile.youtubeUrl.match(/(?:youtube\.com\/channel\/)(UC[a-zA-Z0-9_\-]{22})/i);

    if (matchHandle && matchHandle[1]) {
      let handle = matchHandle[1];
      try {
        handle = decodeURIComponent(handle);
      } catch {
        // conservar handle original si no es un URI válido
      }
      targets.push({
        platform: "youtube",
        channel: handle,
        displayName,
        color,
        discordId,
        profileUrl,
        avatarUrl,
      });
    } else if (matchChannel && matchChannel[1]) {
      targets.push({
        platform: "youtube",
        channel: matchChannel[1],
        displayName,
        color,
        discordId,
        profileUrl,
        avatarUrl,
      });
    }
  }

  // 3. Kick
  if (profile.kickUrl) {
    const match = profile.kickUrl.match(/(?:kick\.com\/)([a-zA-Z0-9_\-]+)/i);
    if (match && match[1]) {
      targets.push({
        platform: "kick",
        channel: match[1].toLowerCase(),
        displayName,
        color,
        discordId,
        profileUrl,
        avatarUrl,
      });
    }
  }

  return targets;
}

const SYNCABLE_ROLE_KEYS = ["VTUBER", "STREAMER", "MAID", "ASTRO", "NOVA", "STELLAR"] as const;

/**
 * Sincroniza roles de Discord mapeados en cfg.roleMap para miembros vinculados en la web.
 * Solo añade o quita los roleIds declarados en cfg.roleMap; nunca toca otros roles.
 */
export async function syncGuildMemberRoles(
  guild: Guild,
  cfg: GuildConfig,
  linkedMembers: LinkedMemberItem[],
): Promise<void> {
  const roleMap = cfg.roleMap ?? {};
  const mappedEntries = SYNCABLE_ROLE_KEYS.filter((k) => Boolean(roleMap[k]));
  if (mappedEntries.length === 0 || linkedMembers.length === 0) return;

  for (const memberInfo of linkedMembers) {
    try {
      const member =
        guild.members.cache.get(memberInfo.discordId) ??
        (await guild.members.fetch(memberInfo.discordId).catch(() => null));
      if (!member) continue;

      const userRoles = new Set(
        (memberInfo.role || "")
          .split(",")
          .map((r) => r.trim().toUpperCase())
          .filter(Boolean),
      );
      const effectivePlan = (memberInfo.effectivePlan || "FREE").toUpperCase();

      const desiredRoleIds = new Set<string>();
      for (const key of mappedEntries) {
        const rid = roleMap[key];
        if (!rid) continue;
        const shouldHave =
          key === "ASTRO" || key === "NOVA" || key === "STELLAR"
            ? effectivePlan === key
            : userRoles.has(key);
        if (shouldHave) desiredRoleIds.add(rid);
      }

      const managedRoleIds = new Set(mappedEntries.map((k) => roleMap[k]!).filter(Boolean));
      for (const rid of managedRoleIds) {
        const hasRole = member.roles.cache.has(rid);
        if (desiredRoleIds.has(rid) && !hasRole) {
          await member.roles.add(rid).catch(() => {});
        } else if (!desiredRoleIds.has(rid) && hasRole) {
          await member.roles.remove(rid).catch(() => {});
        }
      }
    } catch {
      // No romper el ciclo de sync por un usuario puntual o permisos insuficientes
    }
  }
}

/**
 * Consulta la API de Gremio Web (puente privado si BOT_SYNC_SECRET existe,
 * con fallback automático al directorio público) y sincroniza creadores y roles.
 */
export async function syncCreatorsFromGremio(
  client: Client,
  store: Store,
): Promise<{ added: number; updated: number; paused: number; total: number }> {
  if (isSyncRunning) {
    return { added: 0, updated: 0, paused: 0, total: 0 };
  }

  isSyncRunning = true;
  let addedCount = 0;
  let updatedCount = 0;
  let pausedCount = 0;

  try {
    const baseApi = env.GREMIO_API_URL.replace(/\/+$/, "");
    let allProfiles: Array<{ profile: CreatorProfileItem; kind: "vtuber" | "streamer" }> = [];
    let linkedMembers: LinkedMemberItem[] = [];
    let apiSucceeded = false;

    // 1. Intentar puente privado (incluye discordId, profileUrl, linkedMembers)
    if (env.BOT_SYNC_SECRET.trim()) {
      try {
        const res = await fetch(`${baseApi}/bot-bridge/directory`, {
          headers: {
            "User-Agent": "BotMensajero-AutoSync/2.0",
            "X-Bot-Secret": env.BOT_SYNC_SECRET.trim(),
          },
          signal: AbortSignal.timeout(15000),
        });
        if (res.ok) {
          const json = (await res.json()) as DirectoryApiResponse;
          if (Array.isArray(json.creators)) {
            allProfiles = json.creators.map((c) => ({
              profile: c,
              kind: c.profileType === "vtuber" ? "vtuber" : "streamer",
            }));
            linkedMembers = Array.isArray(json.linkedMembers) ? json.linkedMembers : [];
            apiSucceeded = true;
          }
        } else {
          log(`✧ [GremioSync] Puente privado devolvió HTTP ${res.status}; usando respaldo público`);
        }
      } catch (err) {
        log(`✧ [GremioSync] Error en puente privado (${err instanceof Error ? err.message : err}); usando respaldo público`);
      }
    }

    // 2. Fallback público si no hay BOT_SYNC_SECRET o aún no está desplegado en backend
    if (!apiSucceeded) {
      const [vtubersRes, streamersRes] = await Promise.allSettled([
        fetch(`${baseApi}/vtubers?limit=100`, {
          headers: { "User-Agent": "BotMensajero-AutoSync/1.0" },
          signal: AbortSignal.timeout(15000),
        }),
        fetch(`${baseApi}/streamers?limit=100`, {
          headers: { "User-Agent": "BotMensajero-AutoSync/1.0" },
          signal: AbortSignal.timeout(15000),
        }),
      ]);

      let gotAny = false;
      if (vtubersRes.status === "fulfilled" && vtubersRes.value.ok) {
        const json = (await vtubersRes.value.json()) as ApiResponse;
        if (Array.isArray(json.data)) {
          allProfiles.push(...json.data.map((profile) => ({ profile, kind: "vtuber" as const })));
          gotAny = true;
        }
      } else {
        log("✧ [GremioSync] No se pudo obtener el directorio de VTubers");
      }

      if (streamersRes.status === "fulfilled" && streamersRes.value.ok) {
        const json = (await streamersRes.value.json()) as ApiResponse;
        if (Array.isArray(json.data)) {
          allProfiles.push(...json.data.map((profile) => ({ profile, kind: "streamer" as const })));
          gotAny = true;
        }
      } else {
        log("✧ [GremioSync] No se pudo obtener el directorio de Streamers");
      }
      apiSucceeded = gotAny;
    }

    if (!apiSucceeded || allProfiles.length === 0) {
      return { added: 0, updated: 0, paused: 0, total: 0 };
    }

    // Extraer todos los canales válidos (resolviendo @handles de YouTube a channelId UC...)
    const streamTargetsMap = new Map<string, ParsedStreamTarget>();
    const legacyYoutubeHandles = new Map<string, string>();

    for (const { profile, kind } of allProfiles) {
      const targets = extractStreamTargets(profile, kind);
      for (const t of targets) {
        let resolvedTarget = t;
        if (t.platform === "youtube" && t.channel.startsWith("@")) {
          const cached = ytHandleCache.get(t.channel);
          let channelId = cached ?? null;
          if (!channelId) {
            const resolved = await adapters.youtube.resolve(t.channel).catch(() => null);
            if (resolved?.channel) {
              channelId = resolved.channel;
              ytHandleCache.set(t.channel, channelId);
            }
          }
          if (!channelId) {
            log(`✧ [GremioSync] No se pudo resolver YouTube ${t.channel} para ${t.displayName}`);
            continue;
          }
          resolvedTarget = { ...t, channel: channelId };
          legacyYoutubeHandles.set(`youtube:${channelId}`, `youtube:${t.channel}`);
        }
        const id = `${resolvedTarget.platform}:${resolvedTarget.channel}`;
        if (!streamTargetsMap.has(id)) {
          streamTargetsMap.set(id, resolvedTarget);
        }
      }
    }

    // Sincronizar en todos los servidores donde está el bot
    const guilds = Array.from(client.guilds.cache.values());

    for (const guild of guilds) {
      for (const [id, target] of streamTargetsMap.entries()) {
        const legacyId = legacyYoutubeHandles.get(id);
        if (legacyId && store.getStreamer(guild.id, legacyId)) {
          store.removeStreamer(guild.id, legacyId);
        }

        const existing = store.getStreamer(guild.id, id);

        if (!existing) {
          const newStreamer: Streamer = {
            id,
            platform: target.platform,
            channel: target.channel,
            displayName: target.displayName,
            discordUserId: target.discordId ?? null,
            mentionRoleId: null,
            liveRoleId: null,
            offlineRoleId: null,
            notifyChannelId: null,
            color: target.color ?? null,
            message: null,
            enabled: true,
            gremioProfileUrl: target.profileUrl ?? null,
            managedByGremio: true,
            avatarUrl: target.avatarUrl ?? null,
          };

          store.addStreamer(guild.id, newStreamer);
          addedCount++;
        } else {
          let dirty = false;
          if (target.displayName && existing.displayName !== target.displayName) {
            existing.displayName = target.displayName;
            dirty = true;
          }
          if (target.discordId && existing.discordUserId !== target.discordId) {
            existing.discordUserId = target.discordId;
            dirty = true;
          }
          if (target.profileUrl && existing.gremioProfileUrl !== target.profileUrl) {
            existing.gremioProfileUrl = target.profileUrl;
            dirty = true;
          }
          if (target.avatarUrl && existing.avatarUrl !== target.avatarUrl) {
            existing.avatarUrl = target.avatarUrl;
            dirty = true;
          }
          if (!existing.managedByGremio) {
            existing.managedByGremio = true;
            dirty = true;
          }
          if (!existing.enabled && existing.managedByGremio) {
            existing.enabled = true;
            dirty = true;
          }
          if (dirty) {
            store.updateStreamer(guild.id, existing);
            updatedCount++;
          }
        }
      }

      // Auto-pausa de creadores gestionados por la web que ya no están activos en el directorio
      const cfg = store.getGuild(guild.id);
      if (streamTargetsMap.size > 0) {
        for (const existing of cfg.streamers) {
          if (existing.managedByGremio && existing.enabled && !streamTargetsMap.has(existing.id)) {
            existing.enabled = false;
            store.updateStreamer(guild.id, existing);
            pausedCount++;
            log(`⏸ [GremioSync] Pausado ${existing.displayName} (${existing.id}): ya no está activo en Gremio Web`);
          }
        }
      }

      // Sincronización de roles web -> Discord (solo si el puente privado devolvió miembros)
      if (linkedMembers.length > 0) {
        await syncGuildMemberRoles(guild, cfg, linkedMembers);
      }
    }

    log(
      `✦ [GremioSync] Sincronización completada: ${addedCount} agregados, ${updatedCount} actualizados, ${pausedCount} pausados (${streamTargetsMap.size} vigentes)`,
    );

    return {
      added: addedCount,
      updated: updatedCount,
      paused: pausedCount,
      total: streamTargetsMap.size,
    };
  } catch (err: any) {
    log(`★ [GremioSync] Error durante la sincronización automática: ${err?.message || err}`);
    return { added: addedCount, updated: updatedCount, paused: pausedCount, total: 0 };
  } finally {
    isSyncRunning = false;
  }
}

/**
 * Reporta al backend de Gremio Web el inicio o fin de un directo (especialmente útil para Kick/YouTube).
 */
export async function reportLiveToGremio(payload: {
  platform: Platform;
  channel: string;
  isLive: boolean;
  title?: string;
  url?: string;
}): Promise<void> {
  if (!env.BOT_SYNC_SECRET.trim()) return;
  try {
    const baseApi = env.GREMIO_API_URL.replace(/\/+$/, "");
    await fetch(`${baseApi}/bot-bridge/stream-live`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Bot-Secret": env.BOT_SYNC_SECRET.trim(),
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(5000),
    });
  } catch (err) {
    log(`✧ [GremioSync] No se pudo reportar estado en vivo: ${err instanceof Error ? err.message : err}`);
  }
}

/**
 * Reporta estadísticas de un directo finalizado a Gremio Web (duración, pico y recompensas).
 */
export async function reportStreamEndToGremio(payload: {
  platform: Platform;
  channel: string;
  startedAt?: string;
  endedAt?: string;
  durationMinutes: number;
  peakViewers: number;
  title?: string;
  url?: string;
}): Promise<void> {
  if (!env.BOT_SYNC_SECRET.trim()) return;
  try {
    const baseApi = env.GREMIO_API_URL.replace(/\/+$/, "");
    await fetch(`${baseApi}/bot-bridge/stream-ended`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Bot-Secret": env.BOT_SYNC_SECRET.trim(),
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(5000),
    });
  } catch (err) {
    log(`✧ [GremioSync] No se pudo reportar fin de directo: ${err instanceof Error ? err.message : err}`);
  }
}

/**
 * Inicia el temporizador de auto-sincronización periódica
 */
export function startGremioSync(client: Client, store: Store): void {
  if (!env.AUTO_SYNC_GREMIO) {
    log("✧ [GremioSync] Sincronización automática deshabilitada por configuración");
    return;
  }

  if (syncIntervalHandle) return;

  log(`✦ [GremioSync] Servicio de auto-sincronización activado (cada ${Math.round(env.GREMIO_SYNC_INTERVAL_MS / 60000)} min)`);

  // Primer barrido a los 6 segundos de arrancar
  setTimeout(() => {
    void syncCreatorsFromGremio(client, store);
  }, 6000).unref?.();

  syncIntervalHandle = setInterval(() => {
    void syncCreatorsFromGremio(client, store);
  }, env.GREMIO_SYNC_INTERVAL_MS);

  syncIntervalHandle.unref?.();
}

/**
 * Detiene el temporizador de sincronización
 */
export function stopGremioSync(): void {
  if (syncIntervalHandle) {
    clearInterval(syncIntervalHandle);
    syncIntervalHandle = null;
    log("✧ [GremioSync] Servicio de sincronización detenido.");
  }
}
