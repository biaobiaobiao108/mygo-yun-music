import { beforeEach, describe, expect, test } from "bun:test";

function makeHost(settings = {}, initial = {}) {
  const data = initial && Object.keys(initial).length ? JSON.parse(JSON.stringify(initial)) : {};
  const values = { ...settings };
  return {
    dir: "C:\\Plugins\\yun-music",
    setting: (key) => values[key] ?? "",
    t: (text) => text,
    storage: {
      get: (key) => data[key],
      set: (key, value) => {
        data[key] = value === undefined ? undefined : JSON.parse(JSON.stringify(value));
      },
      remove: (key) => {
        delete data[key];
      },
    },
    __data: data,
    __settings: values,
  };
}

function response(body, status = 200, cookies = []) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      getSetCookie: () => cookies,
      get: (name) => (String(name).toLowerCase() === "set-cookie" ? cookies.join(", ") : null),
    },
    text: async () => (body === undefined ? "" : JSON.stringify(body)),
  };
}

function plain(text, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { getSetCookie: () => [], get: () => null },
    text: async () => text,
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function waitFor(predicate) {
  for (let i = 0; i < 50; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error("condition did not become true");
}

const song = {
  id: 186016,
  songmid: 186016,
  name: "晴天",
  singer: "周杰伦",
  albumName: "叶惠美",
  albumId: 18875,
  source: "wy",
  interval: "04:29",
  img: "https://p1.music.126.net/cover.jpg",
  types: [{ type: "128k", size: "3.5M" }],
};

const loveSong = {
  id: "186016",
  songmid: 186016,
  name: "晴天",
  singer: "周杰伦",
  albumName: "叶惠美",
  source: "wy",
  interval: "04:29",
  img: "https://p1.music.126.net/cover.jpg",
};

let routes = [];
let calls = [];

function route(method, path, handler) {
  routes.push({ method: method.toUpperCase(), path, handler });
}

function dispatch(url, init = {}) {
  const parsed = new URL(url);
  const method = String(init.method || "GET").toUpperCase();
  calls.push({
    method,
    path: parsed.pathname,
    query: parsed.searchParams,
    headers: init.headers || {},
    body: init.body,
  });
  const found = routes.find((item) => item.method === method && item.path === parsed.pathname);
  if (!found) return Promise.resolve(response({ message: `unexpected ${method} ${parsed.pathname}` }, 500));
  return Promise.resolve(found.handler(parsed, init));
}

function configOff() {
  route("GET", "/api/music/config", () => response({ "player.enableAuth": false }));
}

function accountRoutes(listData) {
  configOff();
  route("POST", "/api/user/login", () =>
    response({ success: true, username: "tester" }, 200, ["lx_user_session=user123; Path=/; HttpOnly"]),
  );
  route("GET", "/api/user/auth/verify", () => response({ valid: true, username: "tester" }));
  route("GET", "/api/user/list", () => response(listData));
}

function playbackRoutes(settings = {}) {
  routes = routes.filter((item) => item.path !== "/api/user/playback-settings");
  route("GET", "/api/user/playback-settings", () =>
    response({
      defaultSource: "wy",
      preferredQuality: "flac",
      enableAutoSwitchSource: true,
      enableAutoDegradeQuality: true,
      enableServerCache: true,
      enableServerLyricCache: true,
      embedLyricToFile: true,
      ...settings,
    }),
  );
}

globalThis.host = makeHost();
const plugin = await import("../index.js");

beforeEach(async () => {
  routes = [];
  calls = [];
  globalThis.host = makeHost({
    server: "http://music.local:9527",
    source: "wy",
  });
  playbackRoutes();
  await plugin.setSetting({ key: "server" });
  globalThis.fetch = async (url, init = {}) => dispatch(String(url), init);
});

describe("mapping", () => {
  test("search maps tracks", async () => {
    configOff();
    route("GET", "/api/music/search", (parsed) => {
      expect(parsed.searchParams.get("type")).toBe("song");
      expect(parsed.searchParams.get("limit")).toBe("30");
      return response([song]);
    });
    const result = await plugin.search({
      query: "晴天",
      kind: "tracks",
      offset: 0,
    });
    expect(result.tracks.length).toBe(1);
    expect(result.tracks[0].id).toBe("t:wy:186016");
    expect(result.tracks[0].name).toBe("晴天");
    expect(result.tracks[0].duration).toBe(269000);
    expect(result.tracks[0].artists[0].name).toBe("周杰伦");
    expect(result.tracks[0].album.id).toBe("al:wy:18875");
    expect(result.tracks[0].url).toContain("music.163.com");
    expect(result.more).toBe(false);
  });

  test("search follows the web player's default source when no override is set", async () => {
    globalThis.host = makeHost({
      server: "http://music.local:9527",
      source: "",
    });
    await plugin.setSetting({ key: "server" });
    configOff();
    playbackRoutes({ defaultSource: "tx" });
    let requestedSource = "";
    route("GET", "/api/music/search", (parsed) => {
      requestedSource = parsed.searchParams.get("source");
      return response([{ ...song, source: "tx", songmid: 42, id: 42 }]);
    });
    const result = await plugin.search({
      query: "晴天",
      kind: "tracks",
      offset: 0,
    });
    expect(requestedSource).toBe("tx");
    expect(result.tracks[0].id).toBe("t:tx:42");
  });

  test("search maps albums, artists and playlists", async () => {
    configOff();
    route("GET", "/api/music/search", (parsed) => {
      const type = parsed.searchParams.get("type");
      if (type === "album") {
        return response([
          {
            id: 18875,
            name: "叶惠美",
            picUrl: "https://p1.music.126.net/album.jpg",
            artistName: "周杰伦",
            artistId: 6452,
            publishTime: 1057017600000,
          },
        ]);
      }
      if (type === "singer")
        return response([
          {
            id: 6452,
            name: "周杰伦",
            picUrl: "https://p1.music.126.net/a.jpg",
          },
        ]);
      return response([]);
    });
    route("GET", "/api/music/songList/search", (parsed) => {
      expect(parsed.searchParams.get("text")).toBe("x");
      return response({
        list: [
          {
            id: 123,
            name: "歌单",
            img: "https://p1.music.126.net/p.jpg",
            author: "某人",
            total: 5,
          },
        ],
        total: 5,
      });
    });

    const albums = await plugin.search({
      query: "x",
      kind: "albums",
      offset: 0,
    });
    expect(albums.albums[0].id).toBe("al:wy:18875");
    expect(albums.albums[0].artists[0].id).toBe("ar:wy:6452");
    expect(albums.albums[0].released).toBe("2003-07-01");

    const artists = await plugin.search({
      query: "x",
      kind: "artists",
      offset: 0,
    });
    expect(artists.artists[0].id).toBe("ar:wy:6452");
    expect(artists.artists[0].name).toBe("周杰伦");

    const playlists = await plugin.search({
      query: "x",
      kind: "playlists",
      offset: 0,
    });
    expect(playlists.playlists[0].id).toBe("p:wy:123");
    expect(playlists.playlists[0].owner).toBe("某人");
    expect(playlists.playlists[0].trackCount).toBe(5);
  });

  test("album, artist and playlist pages map", async () => {
    configOff();
    route("GET", "/api/music/albumSongs", () => response({ list: [song], name: "叶惠美", publishTime: 1057017600000 }));
    const album = await plugin.album({ id: "al:wy:18875" });
    expect(album.album.name).toBe("叶惠美");
    expect(album.album.released).toBe("2003-07-01");
    expect(album.tracks[0].id).toBe("t:wy:186016");

    route("GET", "/api/music/artistDetail", () =>
      response({
        id: 6452,
        name: "周杰伦",
        avatar: "https://p1.music.126.net/a.jpg",
      }),
    );
    route("GET", "/api/music/artistSongs", (parsed) =>
      response({
        list: parsed.searchParams.get("page") === "1" ? [song] : [],
        total: 1,
      }),
    );
    route("GET", "/api/music/artistAlbums", () =>
      response({
        list: [
          {
            id: 18875,
            name: "叶惠美",
            img: "https://p1.music.126.net/album.jpg",
            singer: "周杰伦",
          },
        ],
      }),
    );
    const artist = await plugin.artist({ id: "ar:wy:6452" });
    expect(artist.artist.name).toBe("周杰伦");
    expect(artist.tracks[0].id).toBe("t:wy:186016");
    expect(artist.albums[0].id).toBe("al:wy:18875");

    route("GET", "/api/music/songList/detail", () =>
      response({
        list: [song],
        total: 1,
        info: {
          name: "歌单",
          img: "https://p1.music.126.net/p.jpg",
          author: "某人",
          desc: "简介",
        },
      }),
    );
    const playlist = await plugin.playlist({ id: "p:wy:123" });
    expect(playlist.name).toBe("歌单");
    expect(playlist.owner).toBe("某人");
    expect(playlist.tracks[0].id).toBe("t:wy:186016");
  });

  test("server-relative images are made absolute", async () => {
    configOff();
    route("GET", "/api/music/leaderboard/boards", () =>
      response({
        list: [{ bangid: "1", name: "飙升榜", img: "/music/assets/chart.png" }],
      }),
    );
    const page = await plugin.browse({ page: "charts" });
    expect(page.sections[0].playlists[0].imageUrl).toBe("http://music.local:9527/music/assets/chart.png");
  });

  test("a chart page keeps the chart cover", async () => {
    configOff();
    route("GET", "/api/music/leaderboard/list", () => response({ list: [song], total: 1 }));
    route("GET", "/api/music/leaderboard/boards", () =>
      response({
        list: [
          {
            bangid: "1",
            name: "飙升榜",
            img: "https://p1.music.126.net/chart.jpg",
          },
        ],
      }),
    );
    const page = await plugin.playlist({ id: "b:wy:1" });
    expect(page.name).toBe("飙升榜");
    expect(page.imageUrl).toBe("https://p1.music.126.net/chart.jpg");
  });

  test("lyrics map", async () => {
    configOff();
    route("GET", "/api/music/lyric", () => response({ lyric: "[00:01.00]line", tlyric: "[00:01.00]翻译" }));
    const result = await plugin.lyrics({ id: "t:wy:1" });
    expect(result.lrc).toContain("line");
    expect(result.translation).toContain("翻译");
  });
});

describe("playback", () => {
  test("stream uses the relay and direct cache urls", async () => {
    configOff();
    let mode = "relay";
    route("POST", "/api/music/url", () =>
      mode === "relay"
        ? response({
            url: "https://cdn.example.com/a.flac",
            downloadToken: "tok",
            type: "flac",
          })
        : response({
            url: "/api/music/cache/file/_open/a.flac?folder=cache",
            downloadToken: "tok",
          }),
    );
    const relayed = await plugin.stream({ id: "t:wy:1", quality: "lossless" });
    expect(relayed.type).toBe("flac");
    expect(relayed.quality).toBe("lossless");
    expect(relayed.url).toBe(
      "http://music.local:9527/api/music/download?url=https%3A%2F%2Fcdn.example.com%2Fa.flac&token=tok&inline=1&filename=audio.flac",
    );
    await plugin.setSetting({ key: "source" });
    mode = "cache";
    const cached = await plugin.stream({ id: "t:wy:1", quality: "lossless" });
    expect(cached.url).toBe("http://music.local:9527/api/music/cache/file/_open/a.flac?folder=cache");
  });

  test("stream falls back a quality", async () => {
    configOff();
    route("POST", "/api/music/url", (_parsed, init) => {
      const body = JSON.parse(init.body);
      if (body.quality === "flac") return response({ message: "no flac" }, 422);
      return response({
        url: "https://cdn.example.com/a.mp3",
        downloadToken: "tok",
      });
    });
    const result = await plugin.stream({ id: "t:wy:1", quality: "lossless" });
    expect(result.type).toBe("mp3");
    expect(result.quality).toBe("high");
  });

  test("stream reports the quality the server actually returned", async () => {
    configOff();
    route("POST", "/api/music/url", () =>
      response({
        url: "https://cdn.example.com/a.mp3",
        downloadToken: "tok",
        quality: "128k",
      }),
    );
    const result = await plugin.stream({ id: "t:wy:1", quality: "high" });
    expect(result.type).toBe("mp3");
    expect(result.quality).toBe("standard");
  });

  test("stream follows the web player's source-switch setting", async () => {
    configOff();
    playbackRoutes({ enableAutoSwitchSource: false });
    let body = null;
    route("POST", "/api/music/url", (_parsed, init) => {
      body = JSON.parse(init.body);
      return response({
        url: "https://cdn.example.com/a.mp3",
        downloadToken: "tok",
      });
    });
    await plugin.stream({ id: "t:wy:1", quality: "high" });
    expect(body.enableAutoSwitchApiSource).toBe(false);
  });

  test("stream doesn't lower the quality when the web player disables it", async () => {
    configOff();
    playbackRoutes({ enableAutoDegradeQuality: false });
    route("POST", "/api/music/url", () => response({ message: "no flac" }, 422));
    let error;
    try {
      await plugin.stream({ id: "t:wy:1", quality: "lossless" });
    } catch (caught) {
      error = caught;
    }
    expect(error?.code).toBe("unavailable");
    expect(calls.filter((call) => call.method === "POST" && call.path === "/api/music/url")).toHaveLength(1);
  });

  test("stream reuses a recent playback address", async () => {
    configOff();
    let requests = 0;
    route("POST", "/api/music/url", () => {
      requests += 1;
      return response({
        url: "https://cdn.example.com/a.mp3",
        downloadToken: "tok",
      });
    });
    await plugin.stream({ id: "t:wy:1", quality: "high" });
    await plugin.stream({ id: "t:wy:1", quality: "high" });
    expect(requests).toBe(1);
  });

  test("stream relays protocol-relative audio urls", async () => {
    configOff();
    route("POST", "/api/music/url", () => response({ url: "//cdn.example.com/a.mp3", downloadToken: "tok" }));
    const result = await plugin.stream({ id: "t:wy:1", quality: "high" });
    expect(result.url).toBe(
      "http://music.local:9527/api/music/download?url=http%3A%2F%2Fcdn.example.com%2Fa.mp3&token=tok&inline=1&filename=audio.mp3",
    );
  });
});

describe("authentication", () => {
  test("player password is stored and sent", async () => {
    globalThis.host = makeHost({
      server: "http://music.local:9527",
      source: "wy",
      playerPassword: "pw",
    });
    await plugin.setSetting({ key: "server" });
    route("GET", "/api/music/config", () => response({ "player.enableAuth": true }));
    route("POST", "/api/music/auth", () =>
      response({ success: true }, 200, ["lx_player_session=player123; Path=/; HttpOnly"]),
    );
    let cookie = "";
    route("GET", "/api/music/search", (_parsed, init) => {
      cookie = init.headers.Cookie || "";
      return response([song]);
    });
    await plugin.search({ query: "x", kind: "tracks", offset: 0 });
    expect(cookie).toContain("lx_player_session=player123");
  });

  test("missing player password asks for setup", async () => {
    route("GET", "/api/music/config", () => response({ "player.enableAuth": true }));
    let error;
    try {
      await plugin.search({ query: "x", kind: "tracks", offset: 0 });
    } catch (caught) {
      error = caught;
    }
    expect(error?.code).toBe("setup");
  });

  test("a rejected player password is a setup error", async () => {
    globalThis.host = makeHost({
      server: "http://music.local:9527",
      source: "wy",
      playerPassword: "wrong",
    });
    await plugin.setSetting({ key: "server" });
    route("GET", "/api/music/config", () => response({ "player.enableAuth": true }));
    route("POST", "/api/music/auth", () => response({ message: "播放器密码错误" }, 401));
    let error;
    try {
      await plugin.search({ query: "x", kind: "tracks", offset: 0 });
    } catch (caught) {
      error = caught;
    }
    expect(error?.code).toBe("setup");
    expect(error?.message).toBe("播放器密码错误");
  });

  test("concurrent account checks share one login", async () => {
    globalThis.host = makeHost({
      server: "http://music.local:9527",
      source: "wy",
      username: "tester",
      password: "secret",
    });
    await plugin.setSetting({ key: "server" });
    configOff();
    let logins = 0;
    route("POST", "/api/user/login", () => {
      logins += 1;
      return response({ success: true, username: "tester" }, 200, ["lx_user_session=user123; Path=/; HttpOnly"]);
    });
    const [first, second] = await Promise.all([plugin.account(), plugin.account()]);
    expect(first.name).toBe("tester");
    expect(second.name).toBe("tester");
    expect(logins).toBe(1);
  });

  test("regular account requests do not verify the session each time", async () => {
    globalThis.host = makeHost({
      server: "http://music.local:9527",
      source: "wy",
      username: "tester",
      password: "secret",
    });
    await plugin.setSetting({ key: "server" });
    configOff();
    route("POST", "/api/user/login", () =>
      response({ success: true, username: "tester" }, 200, ["lx_user_session=user123; Path=/; HttpOnly"]),
    );
    let verifies = 0;
    route("GET", "/api/user/auth/verify", () => {
      verifies += 1;
      return response({ valid: true, username: "tester" });
    });
    route("GET", "/api/user/list", () => response({ userList: [], loveList: [] }));
    await plugin.account();
    expect(verifies).toBe(0);
    await plugin.account();
    expect(verifies).toBe(1);
    await plugin.playlists();
    expect(verifies).toBe(1);
  });

  test("changing player password keeps the listener signed in", async () => {
    globalThis.host = makeHost({
      server: "http://music.local:9527",
      source: "wy",
      username: "tester",
      password: "secret",
      playerPassword: "old",
    });
    await plugin.setSetting({ key: "server" });
    accountRoutes({ defaultList: [], loveList: [], userList: [] });
    await plugin.account();
    const signedIn = { ...globalThis.host.__data.auth };
    await plugin.setSetting({ key: "playerPassword" });
    expect(globalThis.host.__data.auth).toEqual({
      ...signedIn,
      playerCookie: "",
    });
    await plugin.setSetting({ key: "username" });
    expect(globalThis.host.__data.auth.userCookie).toBe("");
    expect(globalThis.host.__data.auth.signedOut).toBe(false);
  });

  test("account login, playlists, likes and removal", async () => {
    globalThis.host = makeHost({
      server: "http://music.local:9527",
      source: "wy",
      username: "tester",
      password: "secret",
    });
    await plugin.setSetting({ key: "server" });
    accountRoutes({
      defaultList: [],
      loveList: [loveSong],
      userList: [{ id: "list_1", name: "我的歌单", list: [loveSong] }],
    });
    const otherSong = { ...song, id: 999, songmid: 999, name: "其他" };
    route("GET", "/api/music/search", () => response([otherSong]));
    let addBody = null;
    let removeBody = null;
    route("POST", "/api/music/user/list/add", (_parsed, init) => {
      addBody = JSON.parse(init.body);
      return response({ success: true });
    });
    route("POST", "/api/music/user/list/remove", (_parsed, init) => {
      removeBody = JSON.parse(init.body);
      return response({ success: true });
    });

    const lists = await plugin.playlists();
    expect(lists[0].id).toBe("u:list_1");
    expect(lists[0].name).toBe("我的歌单");
    expect(lists[0].mine).toBe(true);

    const account = await plugin.account();
    expect(account.imageUrl).toBe("file:///C:/Plugins/yun-music/icon.png");

    const liked = await plugin.liked({ offset: 0 });
    expect(liked.tracks[0].id).toBe("t:wy:186016");
    const flags = await plugin.isLiked({ ids: ["t:wy:186016", "t:wy:2"] });
    expect(flags["t:wy:186016"]).toBe(true);
    expect(flags["t:wy:2"]).toBe(false);

    await plugin.search({ query: "其他", kind: "tracks", offset: 0 });
    await plugin.like({ id: "t:wy:999", on: true });
    expect(addBody.listId).toBe("love");
    expect(addBody.musicInfos[0].id).toBe(999);

    await plugin.like({ id: "t:wy:186016", on: false });
    expect(removeBody.listId).toBe("love");
    expect(removeBody.songIds).toEqual(["186016"]);
  });

  test("favorite writes accept legacy text responses", async () => {
    globalThis.host = makeHost({
      server: "http://music.local:9527",
      source: "wy",
      username: "tester",
      password: "secret",
    });
    await plugin.setSetting({ key: "server" });
    accountRoutes({
      defaultList: [],
      loveList: [loveSong],
      userList: [],
    });
    const otherSong = { ...song, id: 1000, songmid: 1000, name: "旧服务端" };
    route("GET", "/api/music/search", () => response([otherSong]));
    route("POST", "/api/music/user/list/add", () => plain("添加成功"));
    route("POST", "/api/music/user/list/remove", () => plain("删除成功"));

    await plugin.search({ query: "旧服务端", kind: "tracks", offset: 0 });
    await plugin.like({ id: "t:wy:1000", on: true });
    await plugin.like({ id: "t:wy:186016", on: false });
    expect(calls.filter((call) => call.path === "/api/music/user/list/add")).toHaveLength(1);
    expect(calls.filter((call) => call.path === "/api/music/user/list/remove")).toHaveLength(1);
  });
});

describe("pages and writes", () => {
  test("online playlist falls back to search metadata when details fail", async () => {
    configOff();
    route("GET", "/api/music/songList/search", () =>
      response({
        list: [{ id: 123, name: "测试歌单", img: "/cover.jpg", creator: "某人", trackCount: 5 }],
        total: 1,
      }),
    );
    route("GET", "/api/music/songList/detail", () => response({ message: "获取歌单详情失败" }, 500));

    const found = await plugin.search({ query: "测试", kind: "playlists", offset: 0 });
    expect(found.playlists[0].id).toBe("p:wy:123");
    const page = await plugin.playlist({ id: found.playlists[0].id });
    expect(page.name).toBe("测试歌单");
    expect(page.imageUrl).toBe("http://music.local:9527/cover.jpg");
    expect(page.owner).toBe("某人");
    expect(page.trackCount).toBe(5);
    expect(page.tracks).toEqual([]);
    expect(page.complete).toBe(false);
    expect(page.description).toContain("temporarily unavailable");

    const unknown = await plugin.playlist({ id: "p:wy:999" });
    expect(unknown.name).toBe("Playlist");
    expect(unknown.tracks).toEqual([]);
  });

  test("home has charts and discover", async () => {
    configOff();
    route("GET", "/api/music/leaderboard/boards", () =>
      response({
        list: [
          {
            bangid: "1",
            name: "飙升榜",
            img: "https://p1.music.126.net/chart.jpg",
          },
          { bangid: "2", name: "新歌榜" },
        ],
      }),
    );
    route("GET", "/api/music/songList/list", () =>
      response({
        list: [
          {
            id: "9",
            name: "发现歌单",
            img: "https://p1.music.126.net/p.jpg",
            author: "某人",
            total: 3,
          },
        ],
      }),
    );
    const page = await plugin.home();
    expect(page.sections.map((section) => section.title)).toEqual(["Charts", "Discover"]);
    expect(page.sections[0].playlists[0].id).toBe("b:wy:1");
    expect(page.sections[0].playlists[0].imageUrl).toBe("https://p1.music.126.net/chart.jpg");
    expect(page.sections[0].playlists[1].imageUrl).toBe("file:///C:/Plugins/yun-music/icon.png");
    expect(page.sections[1].playlists[0].id).toBe("p:wy:9");
  });

  test("saveAlbum writes the library", async () => {
    globalThis.host = makeHost({
      server: "http://music.local:9527",
      source: "wy",
      username: "tester",
      password: "secret",
    });
    await plugin.setSetting({ key: "server" });
    accountRoutes({ defaultList: [], loveList: [], userList: [] });
    route("GET", "/api/music/albumSongs", () => response({ list: [song], name: "叶惠美" }));
    route("GET", "/api/user/library/albums", () => response([]));
    let saved = null;
    route("POST", "/api/user/library/compare-and-swap", (_parsed, init) => {
      saved = JSON.parse(init.body).next;
      return response({ success: true });
    });
    await plugin.saveAlbum({ id: "al:wy:18875", on: true });
    expect(Array.isArray(saved)).toBe(true);
    expect(saved[0].id).toBe("18875");
    expect(saved[0].name).toBe("叶惠美");
    expect(saved[0].source).toBe("wy");
  });

  test("unsaving an album leaves another edition with the same name", async () => {
    globalThis.host = makeHost({
      server: "http://music.local:9527",
      source: "wy",
      username: "tester",
      password: "secret",
    });
    await plugin.setSetting({ key: "server" });
    accountRoutes({ defaultList: [], loveList: [], userList: [] });
    route("GET", "/api/user/library/albums", () =>
      response([
        { id: "1", name: "同名专辑", source: "wy" },
        { id: "2", name: "同名专辑", source: "wy" },
      ]),
    );
    let saved = null;
    route("POST", "/api/user/library/compare-and-swap", (_parsed, init) => {
      saved = JSON.parse(init.body).next;
      return response({ success: true });
    });
    await plugin.saveAlbum({ id: "al:wy:2", on: false });
    expect(saved.map((item) => item.id)).toEqual(["1"]);
  });

  test("savePlaylist toggles an online playlist", async () => {
    globalThis.host = makeHost({
      server: "http://music.local:9527",
      source: "wy",
      username: "tester",
      password: "secret",
    });
    await plugin.setSetting({ key: "server" });
    accountRoutes({ defaultList: [], loveList: [], userList: [] });
    route("GET", "/api/music/songList/detail", () =>
      response({
        list: [song],
        total: 1,
        info: { name: "歌单", img: "https://p1.music.126.net/p.jpg" },
      }),
    );
    let mutation = null;
    route("POST", "/api/user/playlists", (_parsed, init) => {
      mutation = JSON.parse(init.body);
      return response({ success: true, added: true });
    });
    await plugin.savePlaylist({ id: "p:wy:123", on: true });
    expect(mutation.action).toBe("toggle");
    expect(mutation.playlist.source).toBe("wy");
    expect(mutation.playlist.sourceListId).toBe("123");
    expect(mutation.playlist.list.length).toBe(1);
  });

  test("user playlists list newest first and move in that order", async () => {
    globalThis.host = makeHost({
      server: "http://music.local:9527",
      source: "wy",
      username: "tester",
      password: "secret",
    });
    await plugin.setSetting({ key: "server" });
    const otherSong = { ...song, id: 999, songmid: 999, name: "其他" };
    accountRoutes({
      defaultList: [],
      loveList: [],
      userList: [
        { id: "list_1", name: "我的歌单", list: [song, otherSong] },
        {
          id: "list_2",
          name: "导入",
          source: "wy",
          sourceListId: "123",
          list: [song, otherSong],
        },
      ],
    });
    let saved = null;
    route("POST", "/api/user/list/compare-and-swap", (_parsed, init) => {
      saved = JSON.parse(init.body).next;
      return response({ success: true });
    });

    const own = await plugin.playlist({ id: "u:list_1" });
    expect(own.tracks.map((track) => track.name)).toEqual(["其他", "晴天"]);
    const imported = await plugin.playlist({ id: "u:list_2" });
    expect(imported.tracks.map((track) => track.name)).toEqual(["晴天", "其他"]);

    await plugin.movePlaylistTrack({ id: "u:list_1", from: 0, to: 1 });
    expect(saved.userList.find((list) => list.id === "list_1").list.map((item) => item.name)).toEqual(["其他", "晴天"]);
  });

  test("played writes a playback event and falls back for older servers", async () => {
    globalThis.host = makeHost({
      server: "http://music.local:9527",
      source: "wy",
      username: "tester",
      password: "secret",
    });
    await plugin.setSetting({ key: "server" });
    accountRoutes({ defaultList: [], loveList: [], userList: [] });
    route("GET", "/api/music/search", () => response([song]));
    let eventBody = null;
    route("POST", "/api/user/play-history/events", (_parsed, init) => {
      eventBody = JSON.parse(init.body);
      return response({ items: [] });
    });
    await plugin.search({ query: "晴天", kind: "tracks", offset: 0 });
    await plugin.played({ id: "t:wy:186016" });
    expect(eventBody.events[0].id).toMatch(/^\d+-[a-z0-9]+$/);
    expect(eventBody.events[0].song.songmid).toBe(186016);

    routes = routes.filter((item) => item.path !== "/api/user/play-history/events");
    route("POST", "/api/user/play-history/events", () => response({ message: "not found" }, 404));
    let legacyBody = null;
    route("POST", "/api/user/play-history", (_parsed, init) => {
      legacyBody = JSON.parse(init.body);
      return response({ items: [] });
    });
    await plugin.played({ id: "t:wy:186016" });
    expect(legacyBody.items[0].songmid).toBe(186016);
  });

  test("played queues an online playback for the server cache", async () => {
    globalThis.host = makeHost({
      server: "http://music.local:9527",
      source: "wy",
      username: "tester",
      password: "secret",
    });
    await plugin.setSetting({ key: "server" });
    accountRoutes({ defaultList: [], loveList: [], userList: [] });
    route("GET", "/api/music/search", () => response([song]));
    let streamCookie = "";
    route("POST", "/api/music/url", (_parsed, init) => {
      streamCookie = init.headers.Cookie || "";
      return response({
        url: "https://cdn.example.com/a.mp3",
        downloadToken: "tok",
      });
    });
    playbackRoutes({
      enableServerCache: true,
      enableServerLyricCache: false,
      embedLyricToFile: false,
    });
    let queue = null;
    let queueCalls = 0;
    route("POST", "/api/music/cache/queue", (_parsed, init) => {
      queueCalls += 1;
      queue = JSON.parse(init.body);
      return response({ success: true, data: [] });
    });
    let history = null;
    route("POST", "/api/user/play-history/events", (_parsed, init) => {
      history = JSON.parse(init.body);
      return response({ items: [] });
    });

    await plugin.search({ query: "晴天", kind: "tracks", offset: 0 });
    await plugin.stream({ id: "t:wy:186016", quality: "high" });
    await plugin.played({ id: "t:wy:186016" });
    await plugin.played({ id: "t:wy:186016" });

    expect(queue.tasks.length).toBe(1);
    expect(queue.tasks[0].resolvedUrl).toBe("https://cdn.example.com/a.mp3");
    expect(queue.tasks[0].quality).toBe("320k");
    expect(queue.tasks[0].background).toBe(true);
    expect(queue.tasks[0].cacheLyric).toBe(false);
    expect(queue.tasks[0].embedLyric).toBe(false);
    expect(queue.tasks[0].songInfo.songmid).toBe(186016);
    expect(queueCalls).toBe(1);
    expect(history.events[0].song.quality).toBe("320k");
    expect(streamCookie).toContain("lx_user_session=user123");
  });

  test("played respects the server cache setting and skips cached playback", async () => {
    globalThis.host = makeHost({
      server: "http://music.local:9527",
      source: "wy",
      username: "tester",
      password: "secret",
    });
    await plugin.setSetting({ key: "server" });
    accountRoutes({ defaultList: [], loveList: [], userList: [] });
    route("GET", "/api/music/search", () => response([song]));
    route("POST", "/api/music/url", () => response({ url: "https://cdn.example.com/a.mp3", downloadToken: "tok" }));
    playbackRoutes({ enableServerCache: false });
    let queued = false;
    route("POST", "/api/music/cache/queue", () => {
      queued = true;
      return response({ success: true, data: [] });
    });
    route("POST", "/api/user/play-history/events", () => response({ items: [] }));

    await plugin.search({ query: "晴天", kind: "tracks", offset: 0 });
    await plugin.stream({ id: "t:wy:186016", quality: "high" });
    await plugin.played({ id: "t:wy:186016" });
    expect(queued).toBe(false);

    await plugin.setSetting({ key: "source" });
    routes = routes.filter((item) => !(item.method === "POST" && item.path === "/api/music/url"));
    route("POST", "/api/music/url", () =>
      response({
        url: "/api/music/cache/file/_open/a.mp3?folder=cache",
        fromCache: true,
      }),
    );
    playbackRoutes({ enableServerCache: true });
    await plugin.stream({ id: "t:wy:186016", quality: "high" });
    await plugin.played({ id: "t:wy:186016" });
    expect(queued).toBe(false);
  });

  test("an in-flight playlist load cannot repopulate another server's cache", async () => {
    globalThis.host = makeHost({
      server: "http://first.local:9527",
      source: "wy",
      username: "tester",
      password: "secret",
    });
    await plugin.setSetting({ key: "server" });
    configOff();
    route("POST", "/api/user/login", () =>
      response({ success: true, username: "tester" }, 200, ["lx_user_session=user123; Path=/; HttpOnly"]),
    );
    const first = deferred();
    route("GET", "/api/user/list", () => first.promise);
    const early = plugin.playlists();
    await waitFor(() => calls.some((call) => call.method === "GET" && call.path === "/api/user/list"));

    globalThis.host.__settings.server = "http://second.local:9527";
    await plugin.setSetting({ key: "server" });
    routes = routes.filter((item) => !(item.method === "GET" && item.path === "/api/user/list"));
    route("GET", "/api/user/list", () =>
      response({
        userList: [{ id: "new_list", name: "新歌单", list: [] }],
        loveList: [],
      }),
    );

    const fresh = await plugin.playlists();
    expect(fresh[0].name).toBe("新歌单");
    first.resolve(
      response({
        userList: [{ id: "old_list", name: "旧歌单", list: [] }],
        loveList: [],
      }),
    );
    await expect(early).rejects.toThrow("settings changed");
    expect((await plugin.playlists())[0].name).toBe("新歌单");
  });

  test("changing the server forgets sessions and songs", async () => {
    configOff();
    route("GET", "/api/music/search", () => response([song]));
    await plugin.search({ query: "x", kind: "tracks", offset: 0 });
    await new Promise((resolve) => setTimeout(resolve, 1100));
    expect(globalThis.host.__data.songs).toBeDefined();
    await plugin.setSetting({ key: "server" });
    expect(globalThis.host.__data.songs).toBeUndefined();
    expect(globalThis.host.__data.auth).toEqual({
      playerCookie: "",
      userCookie: "",
      userName: "",
      signedOut: false,
    });
  });
});

describe("server address", () => {
  test("loads playback settings only after signing in and targets that account", async () => {
    globalThis.host = makeHost({ server: "http://music.local:9527", username: "tester", password: "secret" });
    await plugin.setSetting({ key: "server" });
    accountRoutes({ defaultList: [], loveList: [], userList: [] });
    routes = routes.filter((item) => item.path !== "/api/user/playback-settings");
    route("GET", "/api/user/playback-settings", (parsed, init) => {
      expect(init.headers.Cookie).toContain("lx_user_session=user123");
      expect(parsed.searchParams.get("user")).toBe("tester");
      return response({ defaultSource: "tx", enableAutoSwitchSource: false });
    });
    route("GET", "/api/music/search", (parsed) => {
      expect(parsed.searchParams.get("source")).toBe("tx");
      return response([song]);
    });
    await plugin.search({ query: "x", kind: "tracks", offset: 0 });
    expect(calls.findIndex((call) => call.path === "/api/user/login")).toBeLessThan(
      calls.findIndex((call) => call.path === "/api/user/playback-settings"),
    );
  });

  test("verifies an existing session before loading settings and recovers from failure", async () => {
    globalThis.host = makeHost({ server: "http://music.local:9527", username: "tester", password: "secret" });
    await plugin.setSetting({ key: "server" });
    route("GET", "/api/user/auth/verify", () => response({ valid: false }));
    let logins = 0;
    route("POST", "/api/user/login", () =>
      response({ username: "tester" }, 200, [`lx_user_session=${++logins === 1 ? "expired" : "fresh"}; Path=/`]),
    );
    await plugin.account();
    routes = routes.filter((item) => item.path !== "/api/user/playback-settings");
    let count = 0;
    route("GET", "/api/user/playback-settings", (_parsed, init) => {
      expect(init.headers.Cookie).toContain("lx_user_session=fresh");
      return ++count === 1 ? response({ message: "server error" }, 500) : response({ defaultSource: "tx" });
    });
    configOff();
    route("GET", "/api/music/search", (parsed) => {
      expect(parsed.searchParams.get("source")).toBe("tx");
      return response([song]);
    });
    await expect(plugin.search({ query: "x", kind: "tracks", offset: 0 })).rejects.toThrow("server error");
    await plugin.search({ query: "x", kind: "tracks", offset: 0 });
    expect(count).toBe(2);
  });

  test("uses legacy settings only when the playback settings endpoint is missing", async () => {
    globalThis.host = makeHost({ server: "http://music.local:9527", username: "tester", password: "secret" });
    await plugin.setSetting({ key: "server" });
    accountRoutes({ defaultList: [], loveList: [], userList: [] });
    routes = routes.filter((item) => item.path !== "/api/user/playback-settings");
    route("GET", "/api/user/playback-settings", () => response({ message: "not found" }, 404));
    route("GET", "/api/user/settings", (parsed, init) => {
      expect(parsed.searchParams.get("user")).toBe("tester");
      expect(init.headers.Cookie).toContain("lx_user_session=user123");
      return response({ defaultSource: "tx" });
    });
    route("GET", "/api/music/search", (parsed) => {
      expect(parsed.searchParams.get("source")).toBe("tx");
      return response([song]);
    });
    await plugin.search({ query: "x", kind: "tracks", offset: 0 });
  });

  test("does not fall back to public settings if the session expires during the settings request", async () => {
    globalThis.host = makeHost({ server: "http://music.local:9527", username: "tester", password: "secret" });
    await plugin.setSetting({ key: "server" });
    accountRoutes({ defaultList: [], loveList: [], userList: [] });
    routes = routes.filter((item) => item.path !== "/api/user/playback-settings");
    route("GET", "/api/user/playback-settings", () => response({ message: "session expired" }, 403));
    await expect(plugin.search({ query: "x", kind: "tracks", offset: 0 })).rejects.toThrow("session expired");
    expect(calls.some((call) => call.path === "/api/user/settings")).toBe(false);
  });

  test("a stale 401 cannot retry a write under another account", async () => {
    globalThis.host = makeHost({
      server: "http://music.local:9527",
      source: "wy",
      username: "old",
      password: "secret",
    });
    await plugin.setSetting({ key: "server" });
    configOff();
    route("POST", "/api/user/login", () => response({ username: "old" }, 200, ["lx_user_session=old; Path=/"]));
    const delayed = deferred();
    route("POST", "/api/user/playlists", () => delayed.promise);
    const pending = plugin.createPlaylist({ name: "test" });
    await waitFor(() => calls.some((call) => call.path === "/api/user/playlists"));
    globalThis.host.__settings.username = "new";
    await plugin.setSetting({ key: "username" });
    delayed.resolve(response({ message: "expired" }, 401));
    await expect(pending).rejects.toThrow("settings changed");
    expect(calls.filter((call) => call.path === "/api/user/playlists").length).toBe(1);
  });

  test("recovers after a transient configuration HTTP failure", async () => {
    let attempts = 0;
    route("GET", "/api/music/config", () =>
      ++attempts === 1 ? response({ message: "unavailable" }, 500) : response({ "player.enableAuth": false }),
    );
    route("GET", "/api/music/search", () => response([song]));
    await expect(plugin.search({ query: "x", kind: "tracks", offset: 0 })).rejects.toThrow();
    expect((await plugin.search({ query: "x", kind: "tracks", offset: 0 })).tracks.length).toBe(1);
  });

  test("does not save a playlist when a later page fails", async () => {
    globalThis.host = makeHost({
      server: "http://music.local:9527",
      source: "wy",
      username: "tester",
      password: "secret",
    });
    await plugin.setSetting({ key: "server" });
    accountRoutes({ defaultList: [], loveList: [], userList: [] });
    route("GET", "/api/music/songList/detail", (parsed) =>
      parsed.searchParams.get("page") === "1"
        ? response({
            list: Array.from({ length: 100 }, (_, i) => ({
              ...song,
              id: i,
              songmid: i,
            })),
            total: 200,
            info: { name: "test" },
          })
        : response({ message: "failed" }, 500),
    );
    const page = await plugin.playlist({ id: "p:wy:123" });
    expect(page.tracks).toHaveLength(100);
    expect(page.complete).toBe(false);
    expect(page.description).toContain("temporarily unavailable");
    await expect(plugin.savePlaylist({ id: "p:wy:123", on: true })).rejects.toThrow();
    expect(calls.some((call) => call.path === "/api/user/playlists")).toBe(false);
  });

  test("accepts a browser address and removes /music", async () => {
    globalThis.host = makeHost({
      server: "music.local:9527/music/#/home",
      source: "wy",
    });
    await plugin.setSetting({ key: "server" });
    configOff();
    route("GET", "/api/music/search", () => response([song]));
    const result = await plugin.search({
      query: "x",
      kind: "tracks",
      offset: 0,
    });
    expect(result.tracks.length).toBe(1);
    expect(calls.map((call) => call.path)).toEqual(["/api/music/config", "/api/music/search"]);
  });

  test("rejects credentials in the address", async () => {
    globalThis.host = makeHost({
      server: "http://user:secret@music.local:9527",
      source: "wy",
    });
    await plugin.setSetting({ key: "server" });
    let error;
    try {
      await plugin.search({ query: "x", kind: "tracks", offset: 0 });
    } catch (caught) {
      error = caught;
    }
    expect(error?.code).toBe("setup");
    expect(calls.length).toBe(0);
  });
});

describe("formats, dates and paging", () => {
  test("stream accepts m4a without degrading", async () => {
    configOff();
    let requests = 0;
    route("POST", "/api/music/url", () => {
      requests += 1;
      return response({ url: "https://cdn.example.com/a.m4a", quality: "320k", downloadToken: "tok" });
    });
    const result = await plugin.stream({ id: "t:wy:1", quality: "lossless" });
    expect(result.type).toBe("m4a");
    expect(result.quality).toBe("high");
    expect(requests).toBe(1);
  });

  test("stream accepts wav as lossless and aac from the reported type", async () => {
    configOff();
    route("POST", "/api/music/url", () => response({ url: "https://cdn.example.com/a.wav", downloadToken: "tok" }));
    const wav = await plugin.stream({ id: "t:wy:1", quality: "lossless" });
    expect(wav.type).toBe("wav");
    expect(wav.quality).toBe("lossless");
    await plugin.setSetting({ key: "source" });
    routes = routes.filter((item) => !(item.method === "POST" && item.path === "/api/music/url"));
    route("POST", "/api/music/url", () =>
      response({ url: "https://cdn.example.com/audio?token=1", type: "aac", quality: "128k", downloadToken: "tok" }),
    );
    const aac = await plugin.stream({ id: "t:wy:1", quality: "high" });
    expect(aac.type).toBe("aac");
    expect(aac.quality).toBe("standard");
  });

  test("album dates before 2001 in milliseconds read as their year", async () => {
    configOff();
    route("GET", "/api/music/search", (parsed) => {
      expect(parsed.searchParams.get("type")).toBe("album");
      return response([{ id: 1, name: "Old", picUrl: "https://x/a.jpg", artistName: "X", artistId: 9, publishTime: 631152000000 }]);
    });
    const result = await plugin.search({ query: "x", kind: "albums", offset: 0 });
    expect(result.albums[0].released).toBe("1990-01-01");
  });

  test("a numeric interval under an hour is milliseconds, not seconds", async () => {
    configOff();
    route("GET", "/api/music/search", () => response([{ ...song, interval: 9000 }]));
    const result = await plugin.search({ query: "x", kind: "tracks", offset: 0 });
    expect(result.tracks[0].duration).toBe(9000);
  });

  test("a playlist without a total is read until a short page", async () => {
    configOff();
    const sizes = { 1: 100, 2: 100, 3: 20 };
    route("GET", "/api/music/songList/detail", (parsed) => {
      const page = Number(parsed.searchParams.get("page"));
      const start = (page - 1) * 100;
      return response({
        list: Array.from({ length: sizes[page] || 0 }, (_, i) => ({ ...song, id: start + i, songmid: start + i })),
        info: { name: "PL" },
      });
    });
    const page = await plugin.playlist({ id: "p:wy:1" });
    expect(page.tracks.length).toBe(220);
    expect(page.trackCount).toBe(220);
  });
});

describe("comments, suggest and session", () => {
  test("comments map and paginate", async () => {
    configOff();
    route("POST", "/api/music/comment", (_parsed, init) => {
      const body = JSON.parse(init.body);
      expect(body.type).toBe("all");
      return response({
        comments: [
          { id: "1", userName: "A", avatar: "https://x/a.jpg", text: "hi", time: 1700000000, likedCount: 3 },
        ],
        total: 21,
      });
    });
    const result = await plugin.comments({ trackId: "t:wy:1", offset: 0 });
    expect(result.comments[0].author).toBe("A");
    expect(result.comments[0].time).toBe(1700000000000);
    expect(result.comments[0].likes).toBe(3);
    expect(result.more).toBe(true);
  });

  test("suggest returns tips, and nothing when the server fails", async () => {
    configOff();
    route("GET", "/api/music/tipSearch", () => response(["晴天", "晴天娃娃"]));
    expect(await plugin.suggest({ query: "晴" })).toEqual(["晴天", "晴天娃娃"]);
    routes = routes.filter((item) => item.path !== "/api/music/tipSearch");
    route("GET", "/api/music/tipSearch", () => response({ message: "down" }, 500));
    expect(await plugin.suggest({ query: "晴" })).toEqual([]);
  });

  test("signIn signs in and signOut forgets the user", async () => {
    globalThis.host = makeHost({
      server: "http://music.local:9527",
      source: "wy",
      username: "tester",
      password: "secret",
    });
    await plugin.setSetting({ key: "server" });
    accountRoutes({ defaultList: [], loveList: [], userList: [] });
    route("POST", "/api/user/logout", () => plain("ok"));
    const account = await plugin.signIn();
    expect(account.name).toBe("tester");
    expect(globalThis.host.__data.auth.signedOut).toBe(false);
    await plugin.signOut();
    expect(globalThis.host.__data.auth.signedOut).toBe(true);
    expect(globalThis.host.__data.auth.userCookie).toBe("");
    let error;
    try {
      await plugin.playlists();
    } catch (caught) {
      error = caught;
    }
    expect(error?.code).toBe("signIn");
  });
});

describe("playlist writes and library", () => {
  test("create, rename, delete, add and remove round-trip", async () => {
    globalThis.host = makeHost({
      server: "http://music.local:9527",
      source: "wy",
      username: "tester",
      password: "secret",
    });
    await plugin.setSetting({ key: "server" });
    accountRoutes({
      defaultList: [],
      loveList: [],
      userList: [{ id: "list_1", name: "我的歌单", list: [loveSong] }],
    });
    const otherSong = { ...song, id: 999, songmid: 999, name: "其他" };
    route("GET", "/api/music/search", () => response([otherSong]));
    const mutations = [];
    route("POST", "/api/user/playlists", (_parsed, init) => {
      mutations.push(JSON.parse(init.body));
      return response({ success: true });
    });
    let addBody = null;
    let removeBody = null;
    route("POST", "/api/music/user/list/add", (_parsed, init) => {
      addBody = JSON.parse(init.body);
      return plain("添加成功");
    });
    route("POST", "/api/music/user/list/remove", (_parsed, init) => {
      removeBody = JSON.parse(init.body);
      return plain("删除成功");
    });

    const created = await plugin.createPlaylist({ name: "新歌单" });
    expect(created.id).toMatch(/^u:list_/);
    expect(mutations[0].action).toBe("create");
    await plugin.renamePlaylist({ id: "u:list_1", name: "改名" });
    expect(mutations[1]).toEqual({ action: "rename", id: "list_1", name: "改名" });
    await plugin.deletePlaylist({ id: "u:list_1" });
    expect(mutations[2]).toEqual({ action: "delete", id: "list_1" });

    await plugin.search({ query: "其他", kind: "tracks", offset: 0 });
    await plugin.addToPlaylist({ id: "u:list_1", trackIds: ["t:wy:999"] });
    expect(addBody.listId).toBe("list_1");
    expect(addBody.musicInfos[0].id).toBe(999);
    await plugin.removeFromPlaylist({ id: "u:list_1", trackIds: ["t:wy:186016"] });
    expect(removeBody.songIds).toEqual(["186016"]);
  });

  test("followArtist writes the library and savedAlbums reads it", async () => {
    globalThis.host = makeHost({
      server: "http://music.local:9527",
      source: "wy",
      username: "tester",
      password: "secret",
    });
    await plugin.setSetting({ key: "server" });
    accountRoutes({ defaultList: [], loveList: [], userList: [] });
    route("GET", "/api/music/artistDetail", () =>
      response({ id: 6452, name: "周杰伦", avatar: "https://x/a.jpg" }),
    );
    route("GET", "/api/music/artistSongs", () => response({ list: [song], total: 1 }));
    route("GET", "/api/music/artistAlbums", () => response({ list: [] }));
    route("GET", "/api/user/library/artists", () => response([]));
    route("GET", "/api/user/library/albums", () =>
      response([{ id: "1", name: "叶惠美", source: "wy", singer: "周杰伦", picUrl: "https://x/a.jpg", publishTime: 1057017600000 }]),
    );
    let saved = null;
    route("POST", "/api/user/library/compare-and-swap", (_parsed, init) => {
      saved = JSON.parse(init.body);
      return response({ success: true });
    });
    await plugin.followArtist({ id: "ar:wy:6452", on: true });
    expect(saved.kind).toBe("artists");
    expect(saved.next[0].id).toBe("6452");

    const albums = await plugin.savedAlbums({ offset: 0 });
    expect(albums.albums[0].released).toBe("2003-07-01");
    expect(albums.albums[0].saved).toBe(true);
  });

  test("a 409 from the compare-and-swap is retried once", async () => {
    globalThis.host = makeHost({
      server: "http://music.local:9527",
      source: "wy",
      username: "tester",
      password: "secret",
    });
    await plugin.setSetting({ key: "server" });
    const otherSong = { ...song, id: 999, songmid: 999, name: "其他" };
    accountRoutes({
      defaultList: [],
      loveList: [],
      userList: [{ id: "list_1", name: "我的歌单", list: [song, otherSong] }],
    });
    let attempts = 0;
    let saved = null;
    route("POST", "/api/user/list/compare-and-swap", (_parsed, init) => {
      attempts += 1;
      if (attempts === 1) return response({ message: "conflict" }, 409);
      saved = JSON.parse(init.body).next;
      return response({ success: true });
    });
    await plugin.movePlaylistTrack({ id: "u:list_1", from: 0, to: 1 });
    expect(attempts).toBe(2);
    expect(saved.userList.find((list) => list.id === "list_1").list.map((item) => item.name)).toEqual(["其他", "晴天"]);
  });
});

describe("old servers", () => {
  test("playback settings default when both endpoints are missing", async () => {
    globalThis.host = makeHost({ server: "http://music.local:9527", username: "tester", password: "secret" });
    await plugin.setSetting({ key: "server" });
    accountRoutes({ defaultList: [], loveList: [], userList: [] });
    routes = routes.filter((item) => item.path !== "/api/user/playback-settings");
    route("GET", "/api/user/playback-settings", () => response({ message: "not found" }, 404));
    route("GET", "/api/user/settings", () => response({ message: "not found" }, 404));
    let requestedSource = "";
    route("GET", "/api/music/search", (parsed) => {
      requestedSource = parsed.searchParams.get("source");
      return response([song]);
    });
    const result = await plugin.search({ query: "x", kind: "tracks", offset: 0 });
    expect(requestedSource).toBe("wy");
    expect(result.tracks.length).toBe(1);
  });
});
