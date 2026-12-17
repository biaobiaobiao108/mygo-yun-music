// YunLu Music for MyGo Music.
//
// The plugin talks to a self-hosted YunLu Music server through its HTTP API.
// It keeps the server address and account in MyGo's plugin settings, and the
// session cookies and recently seen songs in the plugin's own data directory.

const SEARCH_PAGE = 30;
const LIST_PAGE = 100;
const PLAYLIST_CAP = 500;
const PLAYLIST_META_CAP = 500;
const META_CAP = 1000;
const LIST_TTL = 15_000;
const LIBRARY_TTL = 60_000;
const BOARDS_TTL = 10 * 60_000;
const CONFIG_TTL = 5 * 60_000;
const HTTP_TIMEOUT = 15_000;
const USER_SETTINGS_TTL = 60_000;
const PLAYBACK_CACHE_TTL = 5 * 60_000;
const PLAYBACK_CACHE_CAP = 100;
const SONG_URL_TTL = 5 * 60_000;
const SONG_URL_CAP = 16;
// The host gives a plugin call 30s; keep multi-request work inside it.
const CALL_BUDGET = 25_000;

function setting(key) {
  return String(host.setting(key) || "");
}

function tr(text) {
  return host.t(text);
}

function fail(code, message) {
  const error = new Error(message || code);
  error.code = code;
  return error;
}

let authState = null;
let songState = null;
let configCache = { at: 0, data: null, pending: null };
let listCache = { at: 0, data: null, pending: null };
let libraryCache = {
  albums: { at: 0, data: null, pending: null },
  artists: { at: 0, data: null, pending: null },
};
let boardsCache = { source: "", at: 0, data: null, pending: null };
let discoverCache = { source: "", at: 0, data: null, pending: null };
let playbackSettingsCache = { at: 0, data: null, pending: null };
let playbackCache = new Map();
let playlistMeta = new Map();
let songUrlCache = new Map();
let queuedCache = new Set();
let playerLoginPending = null;
let userLoginPending = null;
let songsSaveTimer = null;

function auth() {
  if (!authState) {
    const saved = host.storage.get("auth");
    authState = saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
  }
  if (!authState.playerCookie) authState.playerCookie = "";
  if (!authState.userCookie) authState.userCookie = "";
  if (typeof authState.userName !== "string") authState.userName = "";
  if (authState.signedOut !== true) authState.signedOut = false;
  return authState;
}

function saveAuth() {
  host.storage.set("auth", auth());
}

function songs() {
  if (!songState) {
    const saved = host.storage.get("songs");
    songState = saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
  }
  return songState;
}

function saveSongs() {
  // Coalesce bursts: storage is rewritten whole, and this cache is best-effort.
  if (songsSaveTimer) return;
  songsSaveTimer = setTimeout(() => {
    songsSaveTimer = null;
    host.storage.set("songs", songs());
  }, 1000);
}

function resetAuth() {
  authState = {
    playerCookie: "",
    userCookie: "",
    userName: "",
    signedOut: false,
  };
  playerLoginPending = null;
  userLoginPending = null;
  saveAuth();
}

function resetUserAuth() {
  const state = auth();
  authState = { ...state, userCookie: "", userName: "", signedOut: false };
  playerLoginPending = null;
  userLoginPending = null;
  saveAuth();
}

function resetPlayerAuth() {
  const state = auth();
  authState = { ...state, playerCookie: "" };
  playerLoginPending = null;
  userLoginPending = null;
  saveAuth();
}

function resetSongs() {
  songState = {};
  if (songsSaveTimer) {
    clearTimeout(songsSaveTimer);
    songsSaveTimer = null;
  }
  host.storage.remove("songs");
}

function emptySlot() {
  return { at: 0, data: null, pending: null };
}

function clearCaches() {
  configCache = { at: 0, data: null, pending: null };
  listCache = emptySlot();
  libraryCache = { albums: emptySlot(), artists: emptySlot() };
  boardsCache = { source: "", at: 0, data: null, pending: null };
  discoverCache = { source: "", at: 0, data: null, pending: null };
  playbackSettingsCache = { at: 0, data: null, pending: null };
  playbackCache.clear();
  playlistMeta.clear();
  songUrlCache.clear();
  queuedCache.clear();
}

function clearListCache() {
  listCache = emptySlot();
}

function serverBase() {
  let raw = setting("server").trim();
  if (!raw) throw fail("setup", tr("Set the server address in the plugin's settings."));
  if (!/^https?:\/\//i.test(raw)) raw = `http://${raw}`;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw fail("setup", tr("The server address isn't a valid http or https address."));
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw fail("setup", tr("The server address isn't a valid http or https address."));
  }
  if (parsed.username || parsed.password) {
    throw fail("setup", tr("The server address must not include a username or password."));
  }
  let path = parsed.pathname.replace(/\/+$/, "");
  if (/\/music$/i.test(path)) path = path.slice(0, -6);
  return parsed.origin + path;
}

function accountInfo(name) {
  return { id: name, name, imageUrl: pluginIcon() };
}

function fileUrl(path) {
  let text = String(path ?? "").replace(/\\/g, "/");
  if (!text) return "";
  if (!text.startsWith("/")) text = `/${text}`;
  return `file://${encodeURI(text).replace(/#/g, "%23").replace(/\?/g, "%3F")}`;
}

function pluginIcon() {
  const dir = String(host.dir ?? "")
    .trim()
    .replace(/[\\/]+$/, "");
  return dir ? fileUrl(`${dir}/icon.png`) : absoluteUrl("/music/assets/yun-yin-favicon.png");
}

function absoluteUrl(value) {
  const text = String(value ?? "").trim();
  if (!text) return "";
  if (/^https?:\/\//i.test(text)) return text;
  if (text.startsWith("/") && !text.startsWith("//")) return serverBase() + text;
  try {
    const url = new URL(text, `${serverBase()}/`);
    return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : text;
  } catch {
    return text;
  }
}

function sourceId() {
  const value = setting("source").trim().toLowerCase();
  if (value === "wy" || value === "tx") return value;
  return playbackSettingsCache.data?.defaultSource === "tx" ? "tx" : "wy";
}

async function configuredSource() {
  const value = setting("source").trim().toLowerCase();
  if (value === "wy" || value === "tx") return value;
  const settings = await playbackSettings();
  return settings.defaultSource === "tx" ? "tx" : "wy";
}

function username() {
  return setting("username").trim();
}

function password() {
  return setting("password");
}

function playerPassword() {
  return setting("playerPassword");
}

function hasAccount() {
  return Boolean(username() && password());
}

function stripSourcePrefix(value, source) {
  let text = String(value ?? "");
  if (source) {
    const double = `${source}__`;
    if (text.startsWith(double)) text = text.slice(double.length);
    else if (text.startsWith(`${source}_`)) text = text.slice(source.length + 1);
  }
  return text;
}

function songMeta(song) {
  return song && song.meta && typeof song.meta === "object" ? song.meta : {};
}

function songSource(song) {
  return String(song?.source ?? songMeta(song).source ?? "").trim();
}

function rawSongmid(song) {
  const meta = songMeta(song);
  return stripSourcePrefix(
    song?.songmid ?? meta.songmid ?? meta.songId ?? song?.songId ?? song?.id ?? song?.hash ?? "",
    songSource(song),
  );
}

function trackIdFor(song) {
  const source = songSource(song);
  const mid = rawSongmid(song);
  return source && mid ? `t:${source}:${mid}` : "";
}

function parseTrackId(id) {
  const text = String(id ?? "");
  const at = text.startsWith("t:") ? text.indexOf(":", 2) : -1;
  const songmid = at >= 3 ? text.slice(at + 1) : "";
  if (!songmid) throw fail("unavailable", tr("The server didn't return a playable address."));
  return { source: text.slice(2, at), songmid };
}

function albumIdFor(source, id) {
  return `al:${source}:${id}`;
}

function albumNameId(source, name) {
  return `al:${source}:n:${encodeURIComponent(name)}`;
}

function artistIdFor(source, id) {
  return `ar:${source}:${id}`;
}

function artistNameId(source, name) {
  return `ar:${source}:n:${encodeURIComponent(name)}`;
}

function playlistIdFor(source, id) {
  return `p:${source}:${id}`;
}

function boardIdFor(source, id) {
  return `b:${source}:${id}`;
}

function userListId(id) {
  return `u:${id}`;
}

function parseEntityId(id, prefix) {
  const text = String(id ?? "");
  if (!text.startsWith(`${prefix}:`)) return null;
  const rest = text.slice(prefix.length + 1);
  const at = rest.indexOf(":");
  if (at < 1) return null;
  const source = rest.slice(0, at);
  const tail = rest.slice(at + 1);
  if (tail.startsWith("n:")) {
    try {
      return { source, raw: "", name: decodeURIComponent(tail.slice(2)) };
    } catch {
      return null;
    }
  }
  return { source, raw: tail, name: "" };
}

function parseUserListId(id) {
  const text = String(id ?? "");
  return text.startsWith("u:") ? text.slice(2) : "";
}

function songKey(song) {
  const source = songSource(song);
  const mid = rawSongmid(song);
  return source && mid ? `${source}:${mid}` : "";
}

function musicInfoId(song) {
  const meta = songMeta(song);
  return String(song?.id ?? song?.songmid ?? song?.hash ?? meta.songId ?? meta.songmid ?? "").trim();
}

function rememberSongs(list) {
  if (!Array.isArray(list) || !list.length) return;
  const cache = songs();
  let changed = false;
  for (const song of list) {
    if (!song || typeof song !== "object") continue;
    const id = trackIdFor(song);
    if (!id) continue;
    delete cache[id];
    cache[id] = song;
    changed = true;
  }
  if (!changed) return;
  const keys = Object.keys(cache);
  const extra = keys.length - META_CAP;
  for (let i = 0; i < extra; i += 1) delete cache[keys[i]];
  saveSongs();
}

function lookupSong(id) {
  const song = songs()[id];
  return song && typeof song === "object" ? song : null;
}

function rememberPlaylists(list) {
  if (!Array.isArray(list) || !list.length) return;
  for (const playlist of list) {
    const parsed = parseEntityId(playlist?.id, "p");
    if (!parsed || !parsed.raw) continue;
    const key = `${parsed.source}:${parsed.raw}`;
    playlistMeta.delete(key);
    playlistMeta.set(key, playlist);
  }
  while (playlistMeta.size > PLAYLIST_META_CAP) {
    playlistMeta.delete(playlistMeta.keys().next().value);
  }
}

function lookupPlaylist(source, raw) {
  return playlistMeta.get(`${source}:${raw}`) || null;
}

function songForList(song) {
  const copy = { ...song };
  if (!musicInfoId(copy)) {
    const mid = rawSongmid(copy);
    if (mid) copy.id = mid;
  }
  return copy;
}

function splitArtistNames(value) {
  if (Array.isArray(value)) {
    return value
      .map((item) => (item && typeof item === "object" ? (item.name ?? item.singer ?? "") : item))
      .map((item) => String(item ?? "").trim())
      .filter(Boolean);
  }
  return String(value ?? "")
    .split(/[、,，;；|]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function toArtists(value, source) {
  if (Array.isArray(value)) {
    const out = [];
    for (const item of value) {
      if (item && typeof item === "object") {
        const name = String(item.name ?? item.singer ?? "").trim();
        if (!name) continue;
        const raw = item.id ?? item.artistId ?? item.singerId ?? item.mid ?? "";
        out.push({
          id: raw ? artistIdFor(source, stripSourcePrefix(raw, source)) : artistNameId(source, name),
          name,
        });
      } else {
        const name = String(item ?? "").trim();
        if (name) out.push({ id: artistNameId(source, name), name });
      }
    }
    return out;
  }
  return splitArtistNames(value).map((name) => ({
    id: artistNameId(source, name),
    name,
  }));
}

function parseInterval(value) {
  if (value === null || value === undefined || value === "") return 0;
  const text = String(value).trim();
  if (typeof value === "number" || /^\d+(?:\.\d+)?$/.test(text)) {
    const number = Number(value);
    if (!Number.isFinite(number) || number <= 0) return 0;
    // A song's length in seconds stays under about an hour; larger is milliseconds.
    return number > 3600 ? Math.round(number) : Math.round(number * 1000);
  }
  const parts = text.split(":").map(Number);
  if (!parts.length || parts.some((part) => !Number.isFinite(part))) return 0;
  if (parts.length === 2) return Math.round((parts[0] * 60 + parts[1]) * 1000);
  if (parts.length === 3) return Math.round((parts[0] * 3600 + parts[1] * 60 + parts[2]) * 1000);
  return 0;
}

function dateOnly(value) {
  if (value === null || value === undefined || value === "") return "";
  if (typeof value === "number" || /^-?\d+$/.test(String(value))) {
    const number = Number(value);
    if (!Number.isFinite(number) || number === 0) return "";
    // <1e11 is seconds (up to 1973+); >=1e11 is milliseconds, even for old dates.
    const date = new Date(Math.abs(number) >= 1e11 ? number : number * 1000);
    return Number.isNaN(date.getTime()) ? "" : date.toISOString().slice(0, 10);
  }
  return String(value).slice(0, 10);
}

function webUrl(source, songmid) {
  if (!songmid) return "";
  if (source === "wy") return `https://music.163.com/#/song?id=${encodeURIComponent(songmid)}`;
  if (source === "tx") return `https://y.qq.com/n/yqq/song/${encodeURIComponent(songmid)}.html`;
  return "";
}

function firstSongImage(list) {
  const first = Array.isArray(list) ? list[0] : null;
  return absoluteUrl(
    first?.img ?? first?.picUrl ?? first?.meta?.picUrl ?? first?.album?.picUrl ?? first?.album?.img ?? "",
  );
}

function toTrack(song) {
  const source = songSource(song);
  const meta = songMeta(song);
  const name = String(song?.name ?? meta.name ?? song?.title ?? "").trim();
  const artistValue =
    Array.isArray(song?.artists) && song.artists.length ? song.artists : (song?.singer ?? meta.singer);
  const artists = toArtists(artistValue, source);
  const albumName = String(song?.albumName ?? meta.albumName ?? song?.album?.name ?? "").trim();
  const albumRaw = song?.albumId ?? meta.albumId ?? song?.album?.id ?? "";
  const image = absoluteUrl(song?.img ?? song?.picUrl ?? meta.picUrl ?? song?.album?.picUrl);
  const album = {
    id: albumRaw
      ? albumIdFor(source, stripSourcePrefix(albumRaw, source))
      : albumName
        ? albumNameId(source, albumName)
        : "",
    name: albumName,
    imageUrl: image,
  };
  if (artists.length) album.artists = artists.slice(0, 1);
  return {
    id: trackIdFor(song),
    name,
    artists,
    album,
    duration: parseInterval(song?.interval ?? meta.interval),
    url: webUrl(source, rawSongmid(song)),
  };
}

function toAlbum(item, source) {
  const raw = item?.id ?? item?.albumId ?? item?.albumMid ?? item?.mid ?? "";
  const name = String(item?.name ?? item?.albumName ?? "").trim();
  const image = absoluteUrl(item?.picUrl ?? item?.img ?? item?.cover ?? item?.album?.picUrl);
  const artistName = String(item?.artistName ?? item?.singer ?? "").trim();
  const artistRaw = item?.artistId ?? item?.artistMid ?? item?.singerId ?? item?.singerMid ?? "";
  const artists =
    Array.isArray(item?.artists) && item.artists.length ? toArtists(item.artists, source) : toArtists(artistName, source);
  if (artists.length && artistRaw) {
    artists[0] = {
      ...artists[0],
      id: artistIdFor(source, stripSourcePrefix(artistRaw, source)),
    };
  }
  return {
    id: raw !== "" ? albumIdFor(source, stripSourcePrefix(raw, source)) : name ? albumNameId(source, name) : "",
    name,
    imageUrl: image,
    artists,
    released: dateOnly(item?.publishTime ?? item?.released ?? item?.aDate),
  };
}

function toArtist(item, source) {
  const raw = item?.id ?? item?.artistId ?? item?.artistMid ?? item?.mid ?? "";
  const name = String(item?.name ?? item?.singer ?? "").trim();
  const image = absoluteUrl(item?.picUrl ?? item?.avatar ?? item?.img);
  return {
    id: raw !== "" ? artistIdFor(source, stripSourcePrefix(raw, source)) : name ? artistNameId(source, name) : "",
    name,
    imageUrl: image,
  };
}

function toPlaylist(item, source) {
  const raw = stripSourcePrefix(item?.id ?? item?.listId ?? item?.dissid ?? "", source);
  const count = Number(item?.trackCount ?? item?.total ?? item?.songCount ?? 0);
  return {
    id: raw !== "" ? playlistIdFor(source, raw) : "",
    name: String(item?.name ?? "").trim(),
    imageUrl: absoluteUrl(item?.picUrl ?? item?.img ?? item?.cover),
    description: String(item?.desc ?? item?.description ?? "").trim(),
    owner: String(item?.creator ?? item?.author ?? item?.nickname ?? "").trim(),
    trackCount: Number.isFinite(count) && count > 0 ? count : undefined,
  };
}

function toBoard(board, source) {
  const raw = stripSourcePrefix(board?.bangid ?? board?.id ?? "", source);
  const image = absoluteUrl(board?.img ?? board?.picUrl ?? board?.cover);
  return {
    id: boardIdFor(source, raw),
    name: String(board?.name ?? "").trim(),
    imageUrl: image || pluginIcon(),
    description: tr("Chart"),
  };
}

function toUserPlaylist(item) {
  const list = Array.isArray(item?.list) ? item.list : [];
  const count = Number(item?.trackCount ?? list.length);
  return {
    id: userListId(String(item?.id ?? "")),
    name: String(item?.name ?? "").trim(),
    imageUrl: absoluteUrl(item?.img) || firstSongImage(list),
    trackCount: Number.isFinite(count) && count > 0 ? count : undefined,
    mine: !item?.source,
    saved: Boolean(item?.source),
  };
}

function toComment(item) {
  let time = Number(item?.time) || 0;
  if (time > 0 && time < 1e11) time *= 1000;
  return {
    id: String(item?.id ?? ""),
    author: String(item?.userName ?? item?.author ?? "").trim(),
    avatarUrl: absoluteUrl(item?.avatar ?? item?.avatarUrl),
    text: String(item?.text ?? ""),
    time,
    likes: Number(item?.likedCount ?? item?.likes ?? 0) || 0,
    liked: Boolean(item?.liked),
  };
}

function cookieHeader() {
  const state = auth();
  return [state.playerCookie, state.userCookie].filter(Boolean).join("; ");
}

async function raw(path, options = {}) {
  const base = serverBase();
  let url = base + path;
  if (options.query) {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(options.query)) {
      if (value === undefined || value === null || value === "") continue;
      params.set(key, String(value));
    }
    const query = params.toString();
    if (query) url += `${url.includes("?") ? "&" : "?"}${query}`;
  }
  const headers = {};
  const cookie = cookieHeader();
  if (cookie) headers.Cookie = cookie;
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Number(options.timeout) || HTTP_TIMEOUT);
  let response;
  let text = "";
  try {
    response = await fetch(url, {
      method: options.method || "GET",
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: controller.signal,
    });
    text = await response.text();
  } catch {
    if (controller.signal.aborted) throw new Error(tr("The server took too long to respond."));
    throw new Error(tr("Couldn't reach the server. Check the address and network."));
  } finally {
    clearTimeout(timer);
  }
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  return {
    status: response.status,
    ok: response.ok,
    data,
    text,
    headers: response.headers,
  };
}

function setCookie(headers, name) {
  let lines = [];
  if (headers && typeof headers.getSetCookie === "function") {
    try {
      lines = headers.getSetCookie();
    } catch {}
  }
  if (!lines.length && headers && typeof headers.get === "function") {
    const value = headers.get("set-cookie");
    if (value) lines = [value];
  }
  for (const line of lines) {
    const first = String(line).split(";")[0].trim();
    if (first.startsWith(`${name}=`)) return first;
  }
  return "";
}

function decode(result) {
  if (result.ok) {
    if (result.data && typeof result.data === "object" && result.data.success === false) {
      const message =
        String(result.data.message ?? result.data.error ?? "").trim() || tr("This server doesn't allow that change.");
      throw fail("unavailable", message);
    }
    return result.data !== null ? result.data : result.text;
  }
  const message =
    String(result.data?.message ?? result.data?.error ?? result.text ?? "")
      .trim()
      .slice(0, 500) || `HTTP ${result.status}`;
  if (result.status === 401) throw fail("signIn", message);
  if (
    result.status === 403 ||
    result.status === 404 ||
    result.status === 409 ||
    result.status === 422 ||
    result.status === 429
  ) {
    const error = fail("unavailable", message);
    error.status = result.status;
    throw error;
  }
  throw new Error(message);
}

async function serverConfig() {
  const slot = configCache;
  if (slot.data && Date.now() - slot.at < CONFIG_TTL) return slot.data;
  if (slot.pending) return slot.pending;
  const pending = raw("/api/music/config")
    .then((result) => {
      if (!result.ok) throw decode(result);
      const data = result.data && typeof result.data === "object" ? result.data : {};
      const config = { playerAuth: Boolean(data["player.enableAuth"]) };
      if (configCache === slot) configCache = { at: Date.now(), data: config, pending: null };
      return config;
    })
    .catch((error) => {
      if (configCache === slot) slot.pending = null;
      throw error;
    });
  slot.pending = pending;
  return pending;
}

async function loginPlayerNow() {
  const state = auth();
  const value = playerPassword();
  if (!value) throw fail("setup", tr("This server asks for a player password. Set it in the plugin's settings."));
  const result = await raw("/api/music/auth", {
    method: "POST",
    body: { password: value },
  });
  if (state !== authState) throw new Error(tr("The server settings changed. Try again."));
  if (!result.ok) {
    const message =
      String(result.data?.message ?? result.data?.error ?? result.text ?? "").trim() ||
      tr("Couldn't log in to the server.");
    if (result.status === 401) throw fail("setup", message);
    if (result.status === 403 || result.status === 429) throw fail("unavailable", message);
    throw new Error(message);
  }
  const cookie = setCookie(result.headers, "lx_player_session");
  if (!cookie) throw new Error(tr("The server didn't set a session cookie."));
  state.playerCookie = cookie;
  saveAuth();
}

async function loginPlayer() {
  if (playerLoginPending) return playerLoginPending;
  const pending = loginPlayerNow();
  playerLoginPending = pending;
  try {
    return await pending;
  } finally {
    if (playerLoginPending === pending) playerLoginPending = null;
  }
}

async function ensurePlayer() {
  const config = await serverConfig();
  if (!config.playerAuth) return;
  if (auth().playerCookie) return;
  if (!playerPassword()) {
    throw fail("setup", tr("This server asks for a player password. Set it in the plugin's settings."));
  }
  await loginPlayer();
}

async function loginUserNow() {
  const state = auth();
  if (!hasAccount()) throw fail("setup", tr("Set your YunLu Music account in the plugin's settings."));
  const result = await raw("/api/user/login", {
    method: "POST",
    body: { username: username(), password: password() },
  });
  if (state !== authState) throw new Error(tr("The account settings changed. Try again."));
  if (!result.ok) {
    clearUserCookie();
    const message =
      String(result.data?.message ?? result.data?.error ?? result.text ?? "").trim() ||
      tr("Couldn't log in to the server.");
    if (result.status === 401) throw fail("signIn", message);
    if (result.status === 403 || result.status === 429) throw fail("unavailable", message);
    throw new Error(message);
  }
  const cookie = setCookie(result.headers, "lx_user_session");
  if (!cookie) throw new Error(tr("The server didn't set a session cookie."));
  const name = String(result.data?.username || username());
  state.userCookie = cookie;
  state.userName = name;
  state.signedOut = false;
  saveAuth();
  return name;
}

async function loginUser() {
  if (userLoginPending) return userLoginPending;
  const pending = loginUserNow();
  userLoginPending = pending;
  try {
    return await pending;
  } finally {
    if (userLoginPending === pending) userLoginPending = null;
  }
}

async function ensureUser() {
  if (!hasAccount()) return null;
  const state = auth();
  if (state.signedOut) return null;
  if (state.userCookie) return state.userName || username();
  return loginUser();
}

function clearPlayerCookie() {
  auth().playerCookie = "";
  saveAuth();
}

function clearUserCookie() {
  auth().userCookie = "";
  auth().userName = "";
  saveAuth();
}

async function api(path, options = {}) {
  const state = auth();
  const retried = Boolean(options.retried);
  const needsUser =
    options.user !== undefined ? Boolean(options.user) : path.startsWith("/api/user") || path.includes("/user/");
  if (path.startsWith("/api/music")) await ensurePlayer();
  if (needsUser) {
    const name = await ensureUser();
    if (!name) throw fail("signIn", tr("Sign in to YunLu Music first."));
  }
  if (state !== authState) throw new Error(tr("The account settings changed. Try again."));
  const sentPlayerCookie = state.playerCookie;
  const sentUserCookie = state.userCookie;
  const request = { ...options };
  delete request.user;
  delete request.retried;
  const result = await raw(path, request);
  if (state !== authState) throw new Error(tr("The account settings changed. Try again."));
  if (result.status === 401 && !retried) {
    if (path.startsWith("/api/music")) {
      if (state.playerCookie === sentPlayerCookie) clearPlayerCookie();
      configCache = { at: 0, data: null, pending: null };
      await ensurePlayer();
    }
    if (needsUser) {
      if (state.userCookie === sentUserCookie) clearUserCookie();
      await ensureUser();
    }
    if (state !== authState) throw new Error(tr("The account settings changed. Try again."));
    return api(path, { ...options, retried: true });
  }
  return decode(result);
}

async function userList(force = false) {
  const slot = listCache;
  if (!force && slot.data && Date.now() - slot.at < LIST_TTL) return slot.data;
  if (slot.pending) return slot.pending;
  const pending = api("/api/user/list", { user: true }).then(
    (data) => {
      if (listCache === slot) {
        slot.data = data;
        slot.at = Date.now();
        slot.pending = null;
      }
      return data;
    },
    (error) => {
      if (listCache === slot) slot.pending = null;
      throw error;
    },
  );
  slot.pending = pending;
  return pending;
}

async function library(kind, force = false) {
  const slot = libraryCache[kind];
  if (!force && slot.data && Date.now() - slot.at < LIBRARY_TTL) return slot.data;
  if (slot.pending) return slot.pending;
  const pending = api(`/api/user/library/${kind}`, { user: true }).then(
    (data) => {
      const list = Array.isArray(data) ? data : [];
      if (libraryCache[kind] === slot) {
        slot.data = list;
        slot.at = Date.now();
        slot.pending = null;
      }
      return list;
    },
    (error) => {
      if (libraryCache[kind] === slot) slot.pending = null;
      throw error;
    },
  );
  slot.pending = pending;
  return pending;
}

function normalizePlaybackSettings(value) {
  const settings = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const quality = String(settings.preferredQuality || "").toLowerCase();
  return {
    defaultSource: settings.defaultSource === "tx" ? "tx" : "wy",
    preferredQuality: ["hires", "flac", "320k", "128k"].includes(quality) ? quality : "flac",
    enableAutoSwitchSource: settings.enableAutoSwitchSource !== false,
    enableAutoDegradeQuality: settings.enableAutoDegradeQuality !== false,
    enableServerCache: settings.enableServerCache !== false,
    enableServerLyricCache: settings.enableServerLyricCache !== false,
    embedLyricToFile: settings.embedLyricToFile !== false,
  };
}

async function playbackSettings() {
  const slot = playbackSettingsCache;
  if (slot.data && Date.now() - slot.at < USER_SETTINGS_TTL) return slot.data;
  if (slot.pending) return slot.pending;
  const state = auth();
  const pending = (async () => {
    const useUser = hasAccount() && !state.signedOut;
    const currentAccount = useUser ? await account() : null;
    if (useUser && !currentAccount) throw fail("signIn", tr("Sign in to YunLu Music first."));
    if (state !== authState) throw new Error(tr("The account settings changed. Try again."));
    const options = { user: useUser, query: useUser ? { user: currentAccount.name } : undefined };
    try {
      return normalizePlaybackSettings(await api("/api/user/playback-settings", options));
    } catch (error) {
      if (error?.status !== 404) throw error;
      try {
        return normalizePlaybackSettings(await api("/api/user/settings", options));
      } catch (legacyError) {
        // Servers with neither endpoint: fall back to the defaults.
        if (legacyError?.status !== 404) throw legacyError;
        return normalizePlaybackSettings(null);
      }
    }
  })()
    .then((settings) => {
      if (playbackSettingsCache === slot) {
        playbackSettingsCache = {
          at: Date.now(),
          data: settings,
          pending: null,
        };
      }
      return settings;
    })
    .catch((error) => {
      if (playbackSettingsCache === slot) slot.pending = null;
      throw error;
    });
  slot.pending = pending;
  return pending;
}

function cacheTaskId(song) {
  const id = songKey(song)
    .replace(/[^A-Za-z0-9_-]/g, "_")
    .slice(0, 160);
  return id || `mygo_${Date.now()}`;
}

function rememberPlayback(id, entry) {
  playbackCache.delete(id);
  playbackCache.set(id, entry);
  while (playbackCache.size > PLAYBACK_CACHE_CAP) {
    playbackCache.delete(playbackCache.keys().next().value);
  }
}

async function enqueuePlaybackCache(id) {
  const entry = playbackCache.get(id);
  if (!entry || entry.fromCache) return;
  if (Date.now() - entry.at > PLAYBACK_CACHE_TTL) {
    playbackCache.delete(id);
    return;
  }
  const song = lookupSong(id) || entry.song;
  if (!song || !entry.sourceUrl) return;
  const cacheKey = `${id}:${entry.quality}`;
  if (queuedCache.has(cacheKey)) return;
  const settings = await playbackSettings();
  if (settings.enableServerCache === false) return;
  queuedCache.add(cacheKey);
  try {
    await api("/api/music/cache/queue", {
      method: "POST",
      user: true,
      timeout: 10_000,
      body: {
        tasks: [
          {
            id: cacheTaskId(song),
            songInfo: songForList(song),
            quality: entry.quality,
            background: true,
            cacheLyric: settings.enableServerLyricCache !== false,
            embedLyric: settings.embedLyricToFile !== false,
            resolvedUrl: entry.sourceUrl,
          },
        ],
      },
    });
  } catch (error) {
    queuedCache.delete(cacheKey);
    if (error?.code !== "unavailable") {
      console.warn("YunLu Music: couldn't queue the server cache:", error?.message || error);
    }
  }
}

function setLibrary(kind, list) {
  // Replace the slot so an in-flight fetch cannot overwrite this newer data.
  libraryCache[kind] = { at: Date.now(), data: list, pending: null };
}

async function withCasRetry(run) {
  try {
    return await run();
  } catch (error) {
    if (error?.status !== 409) throw error;
    return run();
  }
}

async function boardsFor(source) {
  const slot = boardsCache;
  if (slot.data && slot.source === source && Date.now() - slot.at < BOARDS_TTL) return slot.data;
  if (slot.pending && slot.source === source) return slot.pending;
  const next = { source, at: 0, data: null, pending: null };
  boardsCache = next;
  const pending = api("/api/music/leaderboard/boards", {
    query: { source },
  }).then(
    (data) => {
      const list = Array.isArray(data?.list) ? data.list : [];
      const mapped = list.map((item) => toBoard(item, source));
      if (boardsCache === next) {
        next.data = mapped;
        next.at = Date.now();
        next.pending = null;
      }
      return mapped;
    },
    (error) => {
      if (boardsCache === next) next.pending = null;
      throw error;
    },
  );
  next.pending = pending;
  return pending;
}

async function discoverFor(source) {
  const slot = discoverCache;
  if (slot.data && slot.source === source && Date.now() - slot.at < BOARDS_TTL) return slot.data;
  if (slot.pending && slot.source === source) return slot.pending;
  const next = { source, at: 0, data: null, pending: null };
  discoverCache = next;
  const pending = api("/api/music/songList/list", {
    query: { source, page: 1 },
  }).then(
    (data) => {
      const list = Array.isArray(data?.list) ? data.list : [];
      const mapped = list.map((item) => toPlaylist(item, source));
      rememberPlaylists(mapped);
      if (discoverCache === next) {
        next.data = mapped;
        next.at = Date.now();
        next.pending = null;
      }
      return mapped;
    },
    (error) => {
      if (discoverCache === next) next.pending = null;
      throw error;
    },
  );
  next.pending = pending;
  return pending;
}

function albumRaw(item, fallback) {
  const source = String(item?.source || fallback || sourceId()).trim() || sourceId();
  return {
    source,
    raw: stripSourcePrefix(item?.albumId ?? item?.albumMid ?? item?.id ?? item?.mid ?? "", source),
  };
}

function artistRaw(item, fallback) {
  const source = String(item?.source || fallback || sourceId()).trim() || sourceId();
  return {
    source,
    raw: stripSourcePrefix(
      item?.artistId ?? item?.artistMid ?? item?.singerId ?? item?.singerMid ?? item?.id ?? item?.mid ?? "",
      source,
    ),
  };
}

async function savedAlbumKeys() {
  if (!hasAccount()) return new Set();
  try {
    const fallback = await configuredSource().catch(() => sourceId());
    const items = await library("albums");
    const keys = new Set();
    for (const item of items) {
      const info = albumRaw(item, fallback);
      if (info.raw) keys.add(`${info.source}:${info.raw}`);
    }
    return keys;
  } catch {
    return new Set();
  }
}

async function followedArtistKeys() {
  if (!hasAccount()) return new Set();
  try {
    const fallback = await configuredSource().catch(() => sourceId());
    const items = await library("artists");
    const keys = new Set();
    for (const item of items) {
      const info = artistRaw(item, fallback);
      if (info.raw) keys.add(`${info.source}:${info.raw}`);
    }
    return keys;
  } catch {
    return new Set();
  }
}

async function savedPlaylistKeys() {
  if (!hasAccount()) return new Set();
  try {
    const data = await userList();
    const keys = new Set();
    for (const item of data.userList || []) {
      if (item.source && item.sourceListId) keys.add(`${item.source}:${item.sourceListId}`);
    }
    return keys;
  } catch {
    return new Set();
  }
}

function sameAlbum(item, source, raw, name, fallback) {
  const info = albumRaw(item, fallback);
  if (info.source !== source) return false;
  if (raw && info.raw) return String(info.raw) === String(raw);
  return Boolean(name && String(item?.name ?? item?.albumName ?? "").trim() === name);
}

function sameArtist(item, source, raw, name, fallback) {
  const info = artistRaw(item, fallback);
  if (info.source !== source) return false;
  if (raw && info.raw) return String(info.raw) === String(raw);
  return Boolean(name && String(item?.name ?? item?.singer ?? "").trim() === name);
}

async function isSavedAlbum(source, raw) {
  const keys = await savedAlbumKeys();
  return keys.has(`${source}:${raw}`);
}

async function isFollowedArtist(source, raw) {
  const keys = await followedArtistKeys();
  return keys.has(`${source}:${raw}`);
}

async function isSavedPlaylist(source, raw) {
  const keys = await savedPlaylistKeys();
  return keys.has(`${source}:${raw}`);
}

async function albumPage(id) {
  const parsed = parseEntityId(id, "al");
  if (!parsed) throw fail("unavailable", tr("The album wasn't found."));
  const source = parsed.source;
  let raw = parsed.raw;
  let name = parsed.name;
  let image = "";
  let artists = [];
  let released = "";
  if (!raw && name) {
    const list = await api("/api/music/search", {
      query: { name, source, type: "album", limit: 10, page: 1 },
    });
    const first =
      (Array.isArray(list) ? list.find((item) => String(item?.name ?? item?.albumName ?? "").trim() === name) : null) ||
      (Array.isArray(list) ? list[0] : null);
    if (!first) throw fail("unavailable", tr("No matching album found."));
    raw = stripSourcePrefix(first.id ?? first.albumId ?? first.albumMid ?? "", source);
    name = String(first.name ?? name);
    image = absoluteUrl(first.picUrl ?? first.img);
    const artistName = String(first.artistName ?? first.singer ?? "").trim();
    const artistRaw = first.artistId ?? first.artistMid ?? "";
    artists = artistName
      ? [
          {
            id: artistRaw
              ? artistIdFor(source, stripSourcePrefix(artistRaw, source))
              : artistNameId(source, artistName),
            name: artistName,
          },
        ]
      : [];
    released = dateOnly(first.publishTime);
  }
  if (!raw) throw fail("unavailable", tr("The album wasn't found."));
  const savedPromise = isSavedAlbum(source, raw);
  const data = await api("/api/music/albumSongs", {
    query: { source, id: raw },
  });
  const list = Array.isArray(data?.list) ? data.list : [];
  rememberSongs(list);
  const first = list[0] || null;
  const album = {
    id: albumIdFor(source, raw),
    name: String(data?.name || name || first?.albumName || first?.meta?.albumName || "").trim(),
    imageUrl: absoluteUrl(image || first?.img || first?.meta?.picUrl),
    artists: artists.length ? artists : toArtists(first?.singer ?? first?.artists, source),
    released: dateOnly(data?.publishTime) || released,
  };
  album.saved = await savedPromise;
  return { album, tracks: list.map(toTrack) };
}

async function artistPage(id) {
  const parsed = parseEntityId(id, "ar");
  if (!parsed) throw fail("unavailable", tr("The artist wasn't found."));
  const source = parsed.source;
  let raw = parsed.raw;
  let name = parsed.name;
  let image = "";
  if (!raw && name) {
    const list = await api("/api/music/search", {
      query: { name, source, type: "singer", limit: 10, page: 1 },
    });
    const first =
      (Array.isArray(list) ? list.find((item) => String(item?.name ?? item?.singer ?? "").trim() === name) : null) ||
      (Array.isArray(list) ? list[0] : null);
    if (!first) throw fail("unavailable", tr("No matching artist found."));
    raw = stripSourcePrefix(first.id ?? first.artistId ?? first.artistMid ?? "", source);
    name = String(first.name ?? name);
    image = absoluteUrl(first.picUrl ?? first.avatar ?? first.img);
  }
  if (!raw) throw fail("unavailable", tr("The artist wasn't found."));
  const followingPromise = isFollowedArtist(source, raw);
  const [detail, firstPage, secondPage, albums] = await Promise.all([
    api("/api/music/artistDetail", { query: { source, id: raw } }).catch(() => null),
    api("/api/music/artistSongs", {
      query: { source, id: raw, page: 1, limit: LIST_PAGE, order: "hot" },
    }),
    api("/api/music/artistSongs", {
      query: { source, id: raw, page: 2, limit: LIST_PAGE, order: "hot" },
    }).catch(() => null),
    api("/api/music/artistAlbums", {
      query: { source, id: raw, page: 1, limit: LIST_PAGE },
    }).catch(() => null),
  ]);
  const songs = [];
  for (const page of [firstPage, secondPage]) {
    if (page && Array.isArray(page.list)) songs.push(...page.list);
  }
  const unique = [];
  const seen = new Set();
  for (const song of songs) {
    const key = songKey(song);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    unique.push(song);
    if (unique.length >= 200) break;
  }
  rememberSongs(unique);
  const artist = {
    id: artistIdFor(source, raw),
    name: String(detail?.name || name || "").trim(),
    imageUrl: absoluteUrl(detail?.avatar || detail?.picUrl || image),
  };
  artist.following = await followingPromise;
  const albumItems = albums && Array.isArray(albums.list) ? albums.list : [];
  return {
    artist,
    tracks: unique.map(toTrack),
    albums: albumItems.map((item) => toAlbum(item, source)),
  };
}

function pageTimeout(deadline) {
  return Math.max(1000, Math.min(HTTP_TIMEOUT, deadline - Date.now()));
}

// Fetch up to PLAYLIST_CAP tracks. Page 1 gives the total (when the server
// sends one); the rest are fetched in parallel. Without a total, pages are
// taken until the first short or failed one. With degrade, a failed later
// page keeps the pages before it and reports complete: false.
async function fetchPaged(fetchPage, degrade = false) {
  const deadline = Date.now() + CALL_BUDGET;
  const first = await fetchPage(1, pageTimeout(deadline));
  const firstList = Array.isArray(first?.list) ? first.list : [];
  let all = [...firstList];
  let info = first?.info && typeof first.info === "object" ? first.info : {};
  const serverTotal = Number(first?.total) || 0;
  if (
    firstList.length < LIST_PAGE ||
    all.length >= PLAYLIST_CAP ||
    (serverTotal > 0 && all.length >= serverTotal)
  ) {
    return { songs: all.slice(0, PLAYLIST_CAP), total: serverTotal || all.length, info, complete: true };
  }
  const pageCount =
    serverTotal > 0 ? Math.min(5, Math.ceil(Math.min(serverTotal, PLAYLIST_CAP) / LIST_PAGE)) : 5;
  const rest = await Promise.all(
    Array.from({ length: pageCount - 1 }, (_, i) => i + 2).map(async (page) => {
      try {
        const data = await fetchPage(page, pageTimeout(deadline));
        return { list: Array.isArray(data?.list) ? data.list : [], info: data?.info };
      } catch (error) {
        if (serverTotal > 0 && !degrade) throw error;
        return null;
      }
    }),
  );
  let complete = true;
  for (const entry of rest) {
    if (!entry) {
      complete = false;
      break;
    }
    if (entry.info && typeof entry.info === "object") info = entry.info;
    all = all.concat(entry.list);
    if (entry.list.length < LIST_PAGE || all.length >= PLAYLIST_CAP) break;
  }
  return { songs: all.slice(0, PLAYLIST_CAP), total: serverTotal || all.length, info, complete };
}

async function onlinePlaylist(source, raw) {
  let result;
  try {
    result = await fetchPaged(
      (page, timeout) =>
        api("/api/music/songList/detail", { query: { source, id: raw, page, limit: LIST_PAGE }, timeout }),
      true,
    );
  } catch (error) {
    if (error?.code === "signIn" || error?.code === "setup") throw error;
    const cached = lookupPlaylist(source, raw);
    const message = tr("Playlist details are temporarily unavailable.");
    console.warn("YunLu Music: couldn't load playlist details:", error?.message || error);
    return {
      info: cached
        ? {
            name: cached.name,
            img: cached.imageUrl,
            desc: [cached.description, message].filter(Boolean).join("\n"),
            author: cached.owner,
          }
        : { desc: message },
      songs: [],
      total: cached?.trackCount || 0,
      complete: false,
    };
  }
  rememberSongs(result.songs);
  let info = result.info;
  if (!result.complete) {
    const message = tr("Playlist details are temporarily unavailable.");
    info = { ...info, desc: [info.desc, message].filter(Boolean).join("\n") };
  }
  return { info, songs: result.songs, total: result.total, complete: result.complete };
}

async function boardDetail(source, raw) {
  const result = await fetchPaged((page, timeout) =>
    api("/api/music/leaderboard/list", { query: { source, bangid: raw, page, limit: LIST_PAGE }, timeout }),
  );
  rememberSongs(result.songs);
  const boards = await boardsFor(source).catch(() => []);
  const board = boards.find((item) => {
    const parsed = parseEntityId(item.id, "b");
    return parsed && String(parsed.raw) === String(raw);
  });
  return {
    name: board?.name || tr("Chart"),
    imageUrl: board?.imageUrl || "",
    songs: result.songs,
    total: result.total,
  };
}

export async function setSetting({ key }) {
  const name = String(key || "");
  if (name === "server") {
    resetAuth();
    resetSongs();
    clearCaches();
    return;
  }
  if (name === "username" || name === "password") {
    resetUserAuth();
    resetSongs();
    clearCaches();
    return;
  }
  if (name === "playerPassword") {
    resetPlayerAuth();
    return;
  }
  if (name === "source") clearCaches();
}

export async function signIn() {
  if (!hasAccount()) throw fail("setup", tr("Set your YunLu Music account in the plugin's settings."));
  clearCaches();
  auth().signedOut = false;
  saveAuth();
  await ensurePlayer();
  const name = await loginUser();
  clearCaches();
  return accountInfo(name);
}

export async function signOut() {
  const state = auth();
  if (state.userCookie) {
    try {
      await raw("/api/user/logout", { method: "POST" });
    } catch {}
  }
  if (state !== authState) throw new Error(tr("The account settings changed. Try again."));
  authState = { ...auth(), userCookie: "", userName: "", signedOut: true };
  playerLoginPending = null;
  userLoginPending = null;
  saveAuth();
  clearCaches();
}

export async function account() {
  try {
    if (!hasAccount() || auth().signedOut) return null;
    if (!auth().userCookie) return accountInfo(await loginUser());
    const state = auth();
    const result = await raw("/api/user/auth/verify");
    if (state !== authState) throw new Error(tr("The account settings changed. Try again."));
    if (result.ok && result.data && result.data.valid === true) {
      const name = String(result.data.username || auth().userName || username());
      if (auth().userName !== name) {
        auth().userName = name;
        saveAuth();
      }
      return accountInfo(name);
    }
    if (!result.ok && result.status !== 401) throw decode(result);
    clearUserCookie();
    return accountInfo(await loginUser());
  } catch (error) {
    if (error && error.code === "signIn") return null;
    throw error;
  }
}

export async function search({ query, kind, offset }) {
  const source = await configuredSource();
  const text = String(query || "");
  const start = Math.max(0, Number(offset) || 0);
  const page = Math.floor(start / SEARCH_PAGE) + 1;
  if (kind === "tracks") {
    const list = await api("/api/music/search", {
      query: { name: text, source, type: "song", limit: SEARCH_PAGE, page },
    });
    const items = Array.isArray(list) ? list : [];
    rememberSongs(items);
    return { tracks: items.map(toTrack), more: items.length >= SEARCH_PAGE };
  }
  if (kind === "albums") {
    const list = await api("/api/music/search", {
      query: { name: text, source, type: "album", limit: SEARCH_PAGE, page },
    });
    const items = Array.isArray(list) ? list : [];
    const saved = await savedAlbumKeys();
    return {
      albums: items.map((item) => {
        const album = toAlbum(item, source);
        const parsed = parseEntityId(album.id, "al");
        album.saved = Boolean(parsed && saved.has(`${parsed.source}:${parsed.raw}`));
        return album;
      }),
      more: items.length >= SEARCH_PAGE,
    };
  }
  if (kind === "artists") {
    const list = await api("/api/music/search", {
      query: { name: text, source, type: "singer", limit: SEARCH_PAGE, page },
    });
    const items = Array.isArray(list) ? list : [];
    const following = await followedArtistKeys();
    return {
      artists: items.map((item) => {
        const artist = toArtist(item, source);
        const parsed = parseEntityId(artist.id, "ar");
        artist.following = Boolean(parsed && following.has(`${parsed.source}:${parsed.raw}`));
        return artist;
      }),
      more: items.length >= SEARCH_PAGE,
    };
  }
  if (kind === "playlists") {
    const data = await api("/api/music/songList/search", {
      query: { text, source, page, limit: SEARCH_PAGE },
    });
    const items = Array.isArray(data?.list) ? data.list : [];
    const total = Number(data?.total) || 0;
    const saved = await savedPlaylistKeys();
    const playlists = items.map((item) => {
      const playlist = toPlaylist(item, source);
      const parsed = parseEntityId(playlist.id, "p");
      playlist.saved = Boolean(parsed && saved.has(`${parsed.source}:${parsed.raw}`));
      return playlist;
    });
    rememberPlaylists(playlists);
    return {
      playlists,
      more: total ? start + items.length < total : items.length >= SEARCH_PAGE,
    };
  }
  if (kind === "shows") return { shows: [], more: false };
  return { more: false };
}

export async function suggest({ query }) {
  const source = await configuredSource();
  try {
    const tips = await api("/api/music/tipSearch", {
      query: { name: String(query || ""), source },
    });
    return Array.isArray(tips) ? tips.map(String).filter(Boolean).slice(0, 10) : [];
  } catch {
    return [];
  }
}

export async function home() {
  const source = await configuredSource();
  const sections = [];
  if (hasAccount()) {
    const [recentTracks, lists] = await Promise.all([
      recent().catch(() => []),
      playlists().catch(() => []),
    ]);
    if (recentTracks.length)
      sections.push({
        title: tr("Recently Played"),
        tracks: recentTracks.slice(0, 10),
        morePage: "recent",
      });
    if (lists.length)
      sections.push({
        title: tr("Your Playlists"),
        playlists: lists.slice(0, 12),
        morePage: "playlists",
      });
  }
  const results = await Promise.all([
    boardsFor(source).then(
      (value) => ({ value, error: null }),
      (error) => ({ value: [], error }),
    ),
    discoverFor(source).then(
      (value) => ({ value, error: null }),
      (error) => ({ value: [], error }),
    ),
  ]);
  const boards = results[0].value;
  const discover = results[1].value;
  if (boards.length)
    sections.push({
      title: tr("Charts"),
      playlists: boards.slice(0, 12),
      morePage: "charts",
    });
  if (discover.length)
    sections.push({
      title: tr("Discover"),
      playlists: discover.slice(0, 12),
      morePage: "discover",
    });
  if (!sections.length) {
    const error = results.find((result) => result.error)?.error;
    if (error) throw error;
    throw fail("unavailable", tr("Nothing to show from this server yet."));
  }
  return { sections };
}

export async function browse({ page }) {
  const source = await configuredSource();
  const name = String(page || "");
  if (name === "recent")
    return {
      title: tr("Recently Played"),
      sections: [{ tracks: await recent() }],
    };
  if (name === "playlists")
    return {
      title: tr("Your Playlists"),
      sections: [{ playlists: await playlists() }],
    };
  if (name === "charts")
    return {
      title: tr("Charts"),
      sections: [{ playlists: await boardsFor(source) }],
    };
  if (name === "discover")
    return {
      title: tr("Discover"),
      sections: [{ playlists: await discoverFor(source) }],
    };
  throw fail("unavailable", tr("No such page."));
}

export async function album({ id }) {
  return albumPage(id);
}

export async function artist({ id }) {
  return artistPage(id);
}

export async function playlists() {
  if (!hasAccount()) return [];
  const data = await userList();
  return (data.userList || []).map(toUserPlaylist);
}

export async function playlist({ id }) {
  const text = String(id || "");
  if (text.startsWith("u:")) {
    const raw = parseUserListId(text);
    const data = await userList();
    const item = (data.userList || []).find((entry) => String(entry.id) === raw);
    if (!item) throw fail("unavailable", tr("The playlist wasn't found."));
    const list = Array.isArray(item.list) ? item.list : [];
    rememberSongs(list);
    // The web player lists a playlist the listener made newest first, and an
    // imported one in its source's order.
    const ordered = item.source ? list : list.slice().reverse();
    return { ...toUserPlaylist(item), tracks: ordered.map(toTrack) };
  }
  const online = parseEntityId(text, "p");
  if (online) {
    const savedPromise = isSavedPlaylist(online.source, online.raw);
    const detail = await onlinePlaylist(online.source, online.raw);
    return {
      id: text,
      name: String(detail.info.name || tr("Playlist")),
      imageUrl: absoluteUrl(detail.info.img),
      description: String(detail.info.desc || ""),
      owner: String(detail.info.author || ""),
      trackCount: detail.total || detail.songs.length,
      saved: await savedPromise,
      tracks: detail.songs.map(toTrack),
      complete: detail.complete !== false,
    };
  }
  const board = parseEntityId(text, "b");
  if (board) {
    const savedPromise = isSavedPlaylist(board.source, board.raw);
    const detail = await boardDetail(board.source, board.raw);
    return {
      id: text,
      name: detail.name,
      imageUrl: detail.imageUrl,
      description: tr("Chart"),
      trackCount: detail.total || detail.songs.length,
      saved: await savedPromise,
      tracks: detail.songs.map(toTrack),
    };
  }
  throw fail("unavailable", tr("The playlist wasn't found."));
}

export async function createPlaylist({ name }) {
  const clean = String(name || "").trim();
  if (!clean) throw fail("unavailable", tr("The playlist name is empty."));
  const id = `list_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  await api("/api/user/playlists", {
    method: "POST",
    user: true,
    body: {
      action: "create",
      playlist: {
        id,
        name: clean,
        icon: "music",
        list: [],
        locationUpdateTime: null,
      },
    },
  });
  clearListCache();
  return {
    id: userListId(id),
    name: clean,
    mine: true,
    trackCount: 0,
    tracks: [],
  };
}

export async function renamePlaylist({ id, name }) {
  const raw = parseUserListId(id);
  if (!raw) throw fail("unavailable", tr("The playlist wasn't found."));
  const clean = String(name || "").trim();
  if (!clean) throw fail("unavailable", tr("The playlist name is empty."));
  await api("/api/user/playlists", {
    method: "POST",
    user: true,
    body: { action: "rename", id: raw, name: clean },
  });
  clearListCache();
}

export async function deletePlaylist({ id }) {
  const raw = parseUserListId(id);
  if (!raw) throw fail("unavailable", tr("The playlist wasn't found."));
  await api("/api/user/playlists", {
    method: "POST",
    user: true,
    body: { action: "delete", id: raw },
  });
  clearListCache();
}

export async function addToPlaylist({ id, trackIds }) {
  const raw = parseUserListId(id);
  if (!raw) throw fail("unavailable", tr("The playlist wasn't found."));
  const songs = [];
  for (const trackId of trackIds || []) {
    const song = lookupSong(trackId);
    if (!song) throw fail("unavailable", tr("Open or play this song first, then try again."));
    songs.push(songForList(song));
  }
  if (!songs.length) throw fail("unavailable", tr("Open or play this song first, then try again."));
  await api("/api/music/user/list/add", {
    method: "POST",
    user: true,
    body: { listId: raw, musicInfos: songs },
  });
  clearListCache();
}

export async function removeFromPlaylist({ id, trackIds }) {
  const raw = parseUserListId(id);
  if (!raw) throw fail("unavailable", tr("The playlist wasn't found."));
  const data = await userList(true);
  const item = (data.userList || []).find((entry) => String(entry.id) === raw);
  if (!item) throw fail("unavailable", tr("The playlist wasn't found."));
  const keys = new Set();
  for (const trackId of trackIds || []) {
    try {
      const parsed = parseTrackId(trackId);
      keys.add(`${parsed.source}:${parsed.songmid}`);
    } catch {}
  }
  const songIds = (item.list || [])
    .filter((song) => keys.has(songKey(song)))
    .map(musicInfoId)
    .filter(Boolean);
  if (!songIds.length && (trackIds || []).length) {
    throw fail("unavailable", tr("None of those songs is in this playlist."));
  }
  if (!songIds.length) return;
  await api("/api/music/user/list/remove", {
    method: "POST",
    user: true,
    body: { listId: raw, songIds },
  });
  clearListCache();
}

export async function movePlaylistTrack({ id, from, to }) {
  const raw = parseUserListId(id);
  if (!raw) throw fail("unavailable", tr("The playlist wasn't found."));
  const start = Number(from);
  const end = Number(to);
  if (!Number.isInteger(start) || !Number.isInteger(end)) {
    throw fail("unavailable", tr("That position is not in this playlist."));
  }
  await withCasRetry(async () => {
    const expected = await userList(true);
    const data = JSON.parse(JSON.stringify(expected));
    const item = (data.userList || []).find((entry) => String(entry.id) === raw);
    if (!item || !Array.isArray(item.list)) throw fail("unavailable", tr("The playlist wasn't found."));
    const own = !item.source;
    const list = own ? item.list.slice().reverse() : item.list.slice();
    if (start < 0 || start >= list.length || end < 0 || end > list.length) {
      throw fail("unavailable", tr("That position is not in this playlist."));
    }
    if (start === end) return;
    const [moved] = list.splice(start, 1);
    list.splice(end, 0, moved);
    item.list = own ? list.reverse() : list;
    await api("/api/user/list/compare-and-swap", {
      method: "POST",
      user: true,
      body: { expected, next: data },
    });
    clearListCache();
  });
}

export async function savePlaylist({ id, on }) {
  const text = String(id || "");
  const parsed = parseEntityId(text, "p") || parseEntityId(text, "b");
  if (!parsed) throw fail("unavailable", tr("The playlist wasn't found."));
  const data = await userList(true);
  const existing = (data.userList || []).find(
    (item) => String(item.source || "") === parsed.source && String(item.sourceListId || "") === String(parsed.raw),
  );
  if (on && existing) return;
  if (!on) {
    if (!existing) return;
    await api("/api/user/playlists", {
      method: "POST",
      user: true,
      body: { action: "delete", id: existing.id },
    });
    clearListCache();
    return;
  }
  const page = await playlist({ id: text });
  if (page.complete === false) throw fail("unavailable", tr("Playlist details are temporarily unavailable."));
  const songs = page.tracks
    .map((track) => lookupSong(track.id))
    .filter(Boolean)
    .map(songForList);
  if (!songs.length) throw fail("unavailable", tr("The playlist has no tracks."));
  const listId = `list_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  await api("/api/user/playlists", {
    method: "POST",
    user: true,
    body: {
      action: "toggle",
      playlist: {
        id: listId,
        name: page.name,
        source: parsed.source,
        sourceListId: parsed.raw,
        img: page.imageUrl,
        list: songs,
        locationUpdateTime: null,
      },
    },
  });
  clearListCache();
}

export async function liked({ offset }) {
  const data = await userList();
  const all = Array.isArray(data.loveList) ? data.loveList.slice().reverse() : [];
  const start = Math.max(0, Number(offset) || 0);
  const page = all.slice(start, start + LIST_PAGE);
  rememberSongs(page);
  return { tracks: page.map(toTrack), more: start + LIST_PAGE < all.length };
}

export async function isLiked({ ids }) {
  const data = await userList();
  const keys = new Set((data.loveList || []).map(songKey).filter(Boolean));
  const out = {};
  for (const id of ids || []) {
    let key = "";
    try {
      const parsed = parseTrackId(id);
      key = `${parsed.source}:${parsed.songmid}`;
    } catch {}
    out[id] = Boolean(key && keys.has(key));
  }
  return out;
}

export async function like({ id, on }) {
  const parsed = parseTrackId(id);
  const key = `${parsed.source}:${parsed.songmid}`;
  const data = await userList(true);
  const love = Array.isArray(data.loveList) ? data.loveList : [];
  const existing = love.find((song) => songKey(song) === key);
  if (on && !existing) {
    const song = lookupSong(id);
    if (!song) throw fail("unavailable", tr("Open or play this song first, then try again."));
    await api("/api/music/user/list/add", {
      method: "POST",
      user: true,
      body: { listId: "love", musicInfos: [songForList(song)] },
    });
    clearListCache();
  } else if (!on && existing) {
    await api("/api/music/user/list/remove", {
      method: "POST",
      user: true,
      body: { listId: "love", songIds: [musicInfoId(existing)] },
    });
    clearListCache();
  }
}

export async function recent() {
  const data = await api("/api/user/play-history", { user: true });
  const items = Array.isArray(data?.items) ? data.items.slice(0, 50) : [];
  rememberSongs(items);
  return items.map(toTrack);
}

export async function played({ id }) {
  if (!hasAccount() || auth().signedOut) return;
  const cacheTask = enqueuePlaybackCache(id).catch(() => {});
  const song = lookupSong(id);
  if (!song) {
    await cacheTask;
    return;
  }
  const playback = playbackCache.get(id);
  const item = {
    ...songForList(song),
    ...(playback?.quality ? { quality: playback.quality } : {}),
    playedAt: Date.now(),
  };
  try {
    await api("/api/user/play-history/events", {
      method: "POST",
      user: true,
      timeout: 10_000,
      body: {
        events: [
          {
            id: `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
            song: item,
          },
        ],
      },
    });
  } catch (error) {
    if (error?.code !== "unavailable") return;
    try {
      await api("/api/user/play-history", {
        method: "POST",
        user: true,
        timeout: 10_000,
        body: { items: [item] },
      });
    } catch {}
  } finally {
    await cacheTask;
  }
}

function toLibraryAlbum(item, fallback) {
  const source = String(item?.source || fallback || sourceId()).trim() || sourceId();
  const raw = stripSourcePrefix(item?.albumId ?? item?.albumMid ?? item?.id ?? item?.mid ?? "", source);
  const name = String(item?.name ?? item?.albumName ?? "").trim();
  return {
    id: raw ? albumIdFor(source, raw) : albumNameId(source, name),
    name,
    imageUrl: absoluteUrl(item?.picUrl ?? item?.img),
    artists: toArtists(item?.singer ?? item?.artistName, source),
    released: dateOnly(item?.publishTime),
    saved: true,
  };
}

export async function savedAlbums({ offset }) {
  const fallback = await configuredSource().catch(() => sourceId());
  const items = await library("albums");
  const start = Math.max(0, Number(offset) || 0);
  const page = items.slice(start, start + LIST_PAGE);
  return {
    albums: page.map((item) => toLibraryAlbum(item, fallback)),
    more: start + LIST_PAGE < items.length,
  };
}

export async function saveAlbum({ id, on }) {
  const parsed = parseEntityId(id, "al");
  if (!parsed) throw fail("unavailable", tr("The album wasn't found."));
  const fallback = await configuredSource().catch(() => sourceId());
  if (on) {
    const page = await albumPage(id);
    const real = parseEntityId(page.album.id, "al");
    if (!real) throw fail("unavailable", tr("The album wasn't found."));
    await withCasRetry(async () => {
      const items = [...(await library("albums", true))];
      if (items.some((item) => sameAlbum(item, real.source, real.raw, page.album.name, fallback))) return;
      const expected = items.slice();
      items.push({
        id: real.raw,
        name: page.album.name,
        albumName: page.album.name,
        singer: (page.album.artists || []).map((artist) => artist.name).join("、"),
        picUrl: page.album.imageUrl,
        publishTime: page.album.released,
        source: real.source,
      });
      await api("/api/user/library/compare-and-swap", {
        method: "POST",
        user: true,
        body: { kind: "albums", expected, next: items },
      });
      setLibrary("albums", items);
    });
    return;
  }
  await withCasRetry(async () => {
    const items = [...(await library("albums", true))];
    const next = items.filter((item) => !sameAlbum(item, parsed.source, parsed.raw, parsed.name, fallback));
    if (next.length === items.length) return;
    await api("/api/user/library/compare-and-swap", {
      method: "POST",
      user: true,
      body: { kind: "albums", expected: items, next },
    });
    setLibrary("albums", next);
  });
}

export async function followArtist({ id, on }) {
  const parsed = parseEntityId(id, "ar");
  if (!parsed) throw fail("unavailable", tr("The artist wasn't found."));
  const fallback = await configuredSource().catch(() => sourceId());
  if (on) {
    const page = await artistPage(id);
    const real = parseEntityId(page.artist.id, "ar");
    if (!real) throw fail("unavailable", tr("The artist wasn't found."));
    await withCasRetry(async () => {
      const items = [...(await library("artists", true))];
      if (items.some((item) => sameArtist(item, real.source, real.raw, page.artist.name, fallback))) return;
      const expected = items.slice();
      items.push({
        id: real.raw,
        name: page.artist.name,
        singer: page.artist.name,
        picUrl: page.artist.imageUrl,
        source: real.source,
      });
      await api("/api/user/library/compare-and-swap", {
        method: "POST",
        user: true,
        body: { kind: "artists", expected, next: items },
      });
      setLibrary("artists", items);
    });
    return;
  }
  await withCasRetry(async () => {
    const items = [...(await library("artists", true))];
    const next = items.filter((item) => !sameArtist(item, parsed.source, parsed.raw, parsed.name, fallback));
    if (next.length === items.length) return;
    await api("/api/user/library/compare-and-swap", {
      method: "POST",
      user: true,
      body: { kind: "artists", expected: items, next },
    });
    setLibrary("artists", next);
  });
}

export async function lyrics({ id }) {
  const parsed = parseTrackId(id);
  const song = lookupSong(id);
  const data = await api("/api/music/lyric", {
    query: {
      source: parsed.source,
      songmid: parsed.songmid,
      name: song?.name || "",
      singer: song?.singer || song?.meta?.singer || "",
    },
  });
  return {
    lrc: String(data?.lyric ?? data?.lrc ?? ""),
    translation: String(data?.tlyric ?? data?.translation ?? ""),
  };
}

export async function comments({ trackId, offset }) {
  const parsed = parseTrackId(trackId);
  const song = lookupSong(trackId) || {
    source: parsed.source,
    songmid: parsed.songmid,
  };
  const start = Math.max(0, Number(offset) || 0);
  const page = Math.floor(start / 20) + 1;
  const data = await api("/api/music/comment", {
    method: "POST",
    body: { songInfo: song, type: "all", page, limit: 20 },
  });
  const total = Number(data?.total) || 0;
  return {
    comments: Array.isArray(data?.comments) ? data.comments.map(toComment) : [],
    total,
    more: page * 20 < total,
  };
}

function qualityAttempts(quality, degrade = true) {
  const level = String(quality || "").toLowerCase();
  let attempts;
  if (level === "hires") {
    attempts = [
      { quality: "hires", level: "lossless" },
      { quality: "flac", level: "lossless" },
      { quality: "320k", level: "high" },
      { quality: "128k", level: "standard" },
    ];
  } else if (level === "lossless" || level === "flac") {
    attempts = [
      { quality: "flac", level: "lossless" },
      { quality: "320k", level: "high" },
      { quality: "128k", level: "standard" },
    ];
  } else if (level === "standard" || level === "128k") {
    attempts = [{ quality: "128k", level: "standard" }];
  } else {
    attempts = [
      { quality: "320k", level: "high" },
      { quality: "128k", level: "standard" },
    ];
  }
  return degrade ? attempts : attempts.slice(0, 1);
}

function audioType(url, quality, data) {
  const path = String(url).split(/[?#]/)[0].toLowerCase();
  if (path.endsWith(".flac")) return "flac";
  if (path.endsWith(".mp3")) return "mp3";
  if (path.endsWith(".ogg") || path.endsWith(".oga")) return "ogg";
  if (path.endsWith(".m4a")) return "m4a";
  if (path.endsWith(".aac")) return "aac";
  if (path.endsWith(".wav")) return "wav";
  if (/\.(opus|ape)$/.test(path)) return "";
  // Extension-less addresses: trust the type the server reported, if any.
  const reported = String(data?.type ?? data?.format ?? data?.ext ?? "")
    .trim()
    .toLowerCase()
    .replace(/^\./, "");
  if (reported === "oga") return "ogg";
  if (["mp3", "flac", "ogg", "m4a", "aac", "wav"].includes(reported)) return reported;
  if (reported === "opus" || reported === "ape") return "";
  return quality === "flac" ? "flac" : "mp3";
}

function playbackQuality(type, reported, fallback) {
  const value = String(reported || "").toLowerCase();
  if (value === "flac" || value === "lossless" || value === "hires" || value === "master" || value === "atmos") {
    return { level: "lossless", cache: "flac" };
  }
  if (value === "128k" || value === "standard") return { level: "standard", cache: "128k" };
  if (value === "320k" || value === "high") return { level: "high", cache: "320k" };
  if (type === "flac" || type === "wav") return { level: "lossless", cache: "flac" };
  return { level: fallback === "128k" ? "standard" : "high", cache: fallback };
}

function streamUrl(rawUrl, type, song, data) {
  const base = serverBase();
  const url = rawUrl.startsWith("//") ? `${base.split(":")[0]}:${rawUrl}` : rawUrl;
  if (url.startsWith("/")) return base + url;
  if (url.startsWith(`${base}/`) || url === base) return url;
  const token = String(data?.downloadToken ?? "").trim();
  if (!token) return url;
  const name = `${String(song?.name || "audio").trim() || "audio"}.${type}`;
  const query = new URLSearchParams({
    url,
    token,
    inline: "1",
    filename: name,
  });
  return `${base}/api/music/download?${query}`;
}

export async function stream({ id, quality }) {
  const parsed = parseTrackId(id);
  let song = lookupSong(id);
  if (!song) song = { source: parsed.source, songmid: parsed.songmid };
  const deadline = Date.now() + CALL_BUDGET;
  const requested = String(quality || "").toLowerCase();
  const knownQuality = ["hires", "flac", "320k", "128k", "lossless", "high", "standard"].includes(requested)
    ? requested
    : "";
  const cachedFor = (cacheQuality) => {
    const key = `${id}:${cacheQuality}`;
    const cached = songUrlCache.get(key);
    if (!cached) return null;
    if (Date.now() - cached.at >= SONG_URL_TTL) {
      songUrlCache.delete(key);
      return null;
    }
    songUrlCache.delete(key);
    songUrlCache.set(key, cached);
    rememberPlayback(id, { ...cached.playback, at: Date.now() });
    const cookie = cookieHeader();
    return {
      ...cached.result,
      headers: cookie && cached.result.url.startsWith(`${serverBase()}/`) ? { Cookie: cookie } : undefined,
    };
  };
  if (knownQuality) {
    const hit = cachedFor(knownQuality);
    if (hit) return hit;
  }
  const settings = await playbackSettings();
  const requestedQuality = knownQuality || settings.preferredQuality;
  const cacheKey = `${id}:${requestedQuality}`;
  if (!knownQuality) {
    const hit = cachedFor(requestedQuality);
    if (hit) return hit;
  }
  let lastError = null;
  for (const attempt of qualityAttempts(requestedQuality, settings.enableAutoDegradeQuality !== false)) {
    const remaining = deadline - Date.now();
    if (remaining < 1000) break;
    try {
      const useUser = hasAccount() && !auth().signedOut;
      const request = {
        method: "POST",
        body: {
          songInfo: song,
          quality: attempt.quality,
          enableAutoSwitchApiSource: settings.enableAutoSwitchSource !== false,
        },
        user: useUser,
        timeout: Math.min(14_000, remaining),
      };
      let data;
      try {
        data = await api("/api/music/url", request);
      } catch (error) {
        if (!useUser || error?.code !== "signIn") throw error;
        data = await api("/api/music/url", { ...request, user: false });
      }
      const rawUrl = String(data?.url ?? "").trim();
      if (!rawUrl) throw fail("unavailable", tr("The server didn't return an audio address."));
      const type = audioType(rawUrl, attempt.quality, data);
      if (!type) throw fail("unavailable", tr("MyGo Music can't play this audio format. Try another quality."));
      const qualityInfo = playbackQuality(type, data?.quality, attempt.quality);
      const url = streamUrl(rawUrl, type, song, data);
      const sourceUrl = rawUrl.startsWith("//")
        ? `${serverBase().split(":")[0]}:${rawUrl}`
        : rawUrl.startsWith("/")
          ? serverBase() + rawUrl
          : rawUrl;
      const cookie = cookieHeader();
      const entry = {
        song: songForList(song),
        quality: qualityInfo.cache,
        sourceUrl,
        fromCache: Boolean(data?.fromCache) || url.includes("/api/music/cache/file/"),
        at: Date.now(),
      };
      const result = {
        url,
        type,
        quality: qualityInfo.level,
        headers: cookie && url.startsWith(`${serverBase()}/`) ? { Cookie: cookie } : undefined,
      };
      rememberPlayback(id, entry);
      songUrlCache.delete(cacheKey);
      songUrlCache.set(cacheKey, { at: Date.now(), result, playback: entry });
      while (songUrlCache.size > SONG_URL_CAP) songUrlCache.delete(songUrlCache.keys().next().value);
      return result;
    } catch (error) {
      if (error && (error.code === "signIn" || error.code === "setup")) throw error;
      lastError = error;
    }
  }
  throw lastError || fail("unavailable", tr("The server didn't return a playable address."));
}
