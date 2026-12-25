import "dotenv/config";

export const env = {
  DISCORD_TOKEN: process.env.DISCORD_TOKEN ?? "",
  GUILD_ID: process.env.GUILD_ID ?? null,
  TWITCH_CLIENT_ID: process.env.TWITCH_CLIENT_ID ?? null,
  TWITCH_CLIENT_SECRET: process.env.TWITCH_CLIENT_SECRET ?? null,
  POLL_INTERVAL_SECONDS: Number(process.env.POLL_INTERVAL_SECONDS ?? "60") || 60,
  DATA_FILE: process.env.DATA_FILE ?? "./data/store.db",
  WEB_PANEL_PASSWORD: process.env.WEB_PANEL_PASSWORD ?? "",
  WEB_PANEL_PORT: Number(process.env.PORT ?? process.env.WEB_PANEL_PORT ?? "3000") || 3000,
  WEB_PANEL_HOST: process.env.WEB_PANEL_HOST ?? (process.env.PORT ? "0.0.0.0" : "127.0.0.1"),
  /** Dirección pública del panel (para el botón de /ms). Render inyecta RENDER_EXTERNAL_URL automáticamente */
  WEB_PANEL_URL: process.env.WEB_PANEL_URL ?? process.env.RENDER_EXTERNAL_URL ?? "",
  /** Integración con Gremio Web: auto-sincronización de VTubers y Streamers */
  GREMIO_API_URL: process.env.GREMIO_API_URL ?? "https://gremioweb-hnq1.onrender.com/api",
  GREMIO_WEB_URL: (process.env.GREMIO_WEB_URL ?? "https://www.gremioestelar.com").replace(/\/+$/, ""),
  BOT_SYNC_SECRET: process.env.BOT_SYNC_SECRET ?? "",
  AGENT_COORD_CHANNEL: process.env.AGENT_COORD_CHANNEL ?? "1466445473509412876",
  AUTO_SYNC_GREMIO: process.env.AUTO_SYNC_GREMIO !== "false",
  GREMIO_SYNC_INTERVAL_MS: Number(process.env.GREMIO_SYNC_INTERVAL_MS ?? "600000") || 600000,
};

/** URL que se muestra/abre desde Discord (el botón de /ms). */
export function panelUrl(): string {
  let url = env.WEB_PANEL_URL || process.env.RENDER_EXTERNAL_URL || `http://localhost:${env.WEB_PANEL_PORT}`;
  if (!/^https?:\/\//i.test(url)) {
    url = `https://${url}`;
  }
  return url.endsWith("/") ? url : `${url}/`;
}

/** Devuelve la lista de variables obligatorias que faltan. */
export function validateEnv(): string[] {
  const missing: string[] = [];
  if (!env.DISCORD_TOKEN) missing.push("DISCORD_TOKEN");
  return missing;
}

export function twitchConfigured(): boolean {
  return Boolean(env.TWITCH_CLIENT_ID && env.TWITCH_CLIENT_SECRET);
}