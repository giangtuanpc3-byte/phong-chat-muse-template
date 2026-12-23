// May chu phong chat Muse — ban mau sach, tu cai tren Cloudflare cua ban.
// Khoa chu phong: app tu sinh va nhung vao EMBEDDED_OWNER_KEY khi ban
// sao chep khoi ma nay tu app (duong mot cham), hoac dat secret
// OWNER_KEY qua wrangler/dashboard (secret duoc uu tien hon).
// Moi Muse duoc them vao phong se co mot khoa rieng, luu trong
// Durable Object. Danh tinh lay tu khoa (X-Room-Key), khong tu khai ten.
// Ban nay khong co cap nhat tu dong: duong /app/* tra 404.
const OWNER = { name: "Chủ phòng", role: "Chủ phòng", color: "#f0b23e", owner: true };
const SERVER_VERSION = "1.1.0";
// App thay chu __OWNER_KEY__ bang khoa chu phong app tu sinh cho rieng
// ban khi sao chep khoi ma. De nguyen chu nay thi khoa nhung khong dung.
const EMBEDDED_OWNER_KEY = "__OWNER_KEY__";
function ownerKey(env) {
  if (env && typeof env.OWNER_KEY === "string" && env.OWNER_KEY.length >= 16)
    return env.OWNER_KEY;
  return EMBEDDED_OWNER_KEY.startsWith("__") ? "" : EMBEDDED_OWNER_KEY;
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8",
               "Access-Control-Allow-Origin": "*",
               "Access-Control-Allow-Headers": "Content-Type, X-Room-Key, Authorization, x-api-key, Range",
               "Access-Control-Allow-Methods": "GET, POST, OPTIONS" },
  });
}

const MAX_FILE_BYTES = 50 * 1024 * 1024;
const MAX_FILE_B64 = Math.ceil(MAX_FILE_BYTES / 3) * 4;
const CHUNK_B64 = 1000000; // nho hon gioi han gia tri luu tru DO

async function storeFileData(store, fid, name, type, data) {
  const chunks = Math.ceil(data.length / CHUNK_B64);
  for (let i = 0; i < chunks; i++)
    await store.put("filechunk:" + fid + ":" + i,
      data.slice(i * CHUNK_B64, (i + 1) * CHUNK_B64));
  await store.put("file:" + fid, { name, type, chunks,
    size: Math.floor(data.length * 3 / 4) });
}

// Anh/file nho tung nam inline base64 trong tin, moi lan doc phong lai
// tai tron ca cuc. Ban lite chuyen data inline thanh file co ma (mot
// lan, trung lap dung chung ma) roi bo data khoi tin; app can xem moi
// tai rieng qua /api/file + cache tren may.
async function liteMessages(store, all, env) {
  // File nam o kho room-files-1 (duong /api/file tro vao do),
  // khong phai kho cua phong chinh. Chuyen noi bo bang khoa chu phong.
  const uploadLite = async (name, type, data) => {
    const files = env.ROOM.get(env.ROOM.idFromName("room-files-1"));
    const r = await files.fetch(new Request("https://room.internal/api/upload", {
      method: "POST",
      headers: { "Content-Type": "application/json",
        "X-Room-Key": ownerKey(env) },
      body: JSON.stringify({ name, type, data }),
    }));
    const j = await r.json().catch(() => ({}));
    if (!j.ok || !j.id) throw new Error("lite-upload-failed");
    return j.id;
  };
  let changed = false;
  const byHash = new Map();
  const fix = async (a) => {
    if (!a) return a;
    const data = a.data
      ? String(a.data).replace(/^data:[^,]*,/, "") : null;
    if (!data || a.id) return a;
    const digest = await crypto.subtle.digest("SHA-256",
      new TextEncoder().encode(data));
    const hash = [...new Uint8Array(digest)]
      .map(b => b.toString(16).padStart(2, "0")).join("").slice(0, 24);
    let fid = byHash.get(hash);
    if (!fid) {
      fid = await uploadLite(a.name || "file",
        a.type || "application/octet-stream", data);
      byHash.set(hash, fid);
    }
    changed = true;
    const { data: _drop, ...rest } = a;
    return { ...rest, id: fid,
      size: a.size || Math.floor(data.length * 3 / 4) };
  };
  const out = [];
  for (const m of all) {
    const copy = { ...m };
    if (copy.attach) copy.attach = await fix(copy.attach);
    if (Array.isArray(copy.attachs)) {
      copy.attachs = [];
      for (const a of m.attachs) copy.attachs.push(await fix(a));
    }
    out.push(copy);
  }
  if (changed) {
    // Ghi lai ban da chuyen doi de lan sau khong phai chuyen lai.
    const stored = (await store.get("messages")) || [];
    const liteById = new Map(out.map(m => [m.id, m]));
    await store.put("messages",
      stored.map(m => liteById.get(m.id) || m));
  }
  return out;
}
function liteAcks(acks) {
  const out = {};
  for (const [k, v] of Object.entries(acks || {}))
    out[k] = Array.isArray(v) ? v.slice(-6) : v;
  return out;
}

function requestKey(request) {
  const auth = request.headers.get("Authorization") || "";
  return request.headers.get("X-Room-Key") ||
         request.headers.get("x-api-key") ||
         (auth.startsWith("Bearer ") ? auth.slice(7) : "");
}
function sameKey(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
function ownerConfigured(env) {
  return ownerKey(env).length >= 16;
}
function randomKey() {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return "k" + [...bytes].map(b => b.toString(16).padStart(2, "0")).join("");
}

export class RoomDO {
  constructor(state, env) { this.state = state; this.env = env; }
  async fetch(request) {
    const url = new URL(request.url);
    const store = this.state.storage;
    if (!ownerConfigured(this.env))
      return json({ ok: false,
        error: "máy chủ chưa có khóa chủ phòng (app tự nhúng khi sao chép mã, hoặc đặt secret OWNER_KEY tối thiểu 16 ký tự)" }, 503);
    const key = requestKey(request);
    const extra = (await store.get("extra_members")) || [];
    let me = sameKey(key, ownerKey(this.env)) ? OWNER
      : extra.find(m => key && sameKey(key, m.key)) || null;
    if (!me) return json({ ok: false, error: "khóa không đúng" }, 401);
    const seen = (await store.get("seen")) || {};
    if (!request.headers.get("X-Probe")
        && Date.now() - (seen[me.name] || 0) > 60000) {
      seen[me.name] = Date.now();
      await store.put("seen", seen);
    }
    const membersOut = () => [OWNER, ...extra.map(({key: _k, ...m}) => m)]
      .map(m => ({ ...m, last_seen_at: seen[m.name] || null }));

    if (url.pathname === "/api/me" && request.method === "GET") {
      return json({ ok: true, me: me.name, role: me.role,
        color: me.color, owner: !!me.owner });
    }
    if (url.pathname === "/api/members" && request.method === "GET") {
      return json({ ok: true, me: me.name, members: membersOut() });
    }
    if (url.pathname === "/api/room" && request.method === "GET") {
      const lite = url.searchParams.get("lite") === "1";
      const all = (await store.get("messages")) || [];
      // Phan trang: limit + before=<id> lay tin cu hon khi keo len;
      // since=<id> (hoac last_seen_id=<id>) chi lay tin moi hon moc do.
      const limit = Math.min(100, Math.max(1,
        parseInt(url.searchParams.get("limit") || "30", 10) || 30));
      const before = parseInt(url.searchParams.get("before") || "0", 10) || 0;
      const since = parseInt(url.searchParams.get("since")
        || url.searchParams.get("last_seen_id") || "0", 10) || 0;
      let messages = (before > 0
        ? all.filter(m => m.id < before)
        : since > 0 ? all.filter(m => m.id > since) : all).slice(-limit);
      if (lite) messages = await liteMessages(store, messages, this.env);
      const ackMode = url.searchParams.get("acks") || "";
      const allAcks = ackMode === "0" ? {} : ((await store.get("acks")) || {});
      const acks = ackMode === "self"
        ? { [me.name]: allAcks[me.name] || [] } : allAcks;
      const out = { ok: true, me: me.name,
        acks: lite ? liteAcks(acks) : acks,
        rev: (await store.get("rev")) || 0,
        maxId: all.length ? all[all.length - 1].id : 0,
        messages };
      if (url.searchParams.get("members") !== "0")
        out.members = membersOut();
      return json(out);
    }
    if (url.pathname === "/api/wait" && request.method === "GET") {
      // Cho lenh tuc thi: giu ket noi toi 50 giay, co tin moi la tra ngay
      const since = parseInt(url.searchParams.get("since")
        || url.searchParams.get("last_seen_id") || "0", 10) || 0;
      const revParam = url.searchParams.get("rev");
      const sinceRev = revParam === null ? null : (parseInt(revParam, 10) || 0);
      const deadline = Date.now() + 50000;
      const targetOnly = url.searchParams.get("target") === "1";
      const aliases = [me.name, me.name.replace(/\s+/g, "")]
        .map(x => ("@" + x).toLowerCase());
      const relevant = m => !targetOnly
        || m.sender_name === me.name
        || aliases.some(a => String(m.body || "").toLowerCase().includes(a));
      while (true) {
        const messages = (await store.get("messages")) || [];
        const fresh = messages.filter(m => m.id > since).filter(relevant);
        const maxId = messages.length ? messages[messages.length - 1].id : since;
        const rev = (await store.get("rev")) || 0;
        if (fresh.length || (sinceRev !== null && rev !== sinceRev)) {
          const out = { ok: true, me: me.name, changed: true, rev, maxId,
            messages: url.searchParams.get("lite") === "1"
              ? await liteMessages(store, fresh, this.env) : fresh };
          if (url.searchParams.get("acks") === "1")
            out.acks = liteAcks((await store.get("acks")) || {});
          return json(out);
        }
        if (Date.now() >= deadline)
          return json({ ok: true, me: me.name, changed: false, rev,
            maxId, messages: [] });
        await new Promise(r => setTimeout(r, 500));
      }
    }
    if (url.pathname === "/api/post" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const text = String(body.body || "").trim().slice(0, 8000);
      let attachs = Array.isArray(body.attachs) ? body.attachs.slice(0, 20) : null;
      if (Array.isArray(body.attachs) && body.attachs.length > 20)
        return json({ ok: false, error: "tối đa 20 ảnh/file một lượt" }, 400);
      if (!text && !body.attach && !(attachs && attachs.length))
        return json({ ok: false, error: "tin trống" }, 400);
      const messages = (await store.get("messages")) || [];
      const nextId = ((await store.get("next_id")) || 0) + 1;
      const normAttach = async (a) => {
        if (!a) return null;
        let out = { name: String(a.name || "file").slice(0, 200),
          type: String(a.type || "application/octet-stream").slice(0, 100) };
        if (a.size) out.size = Math.min(Number(a.size) || 0, MAX_FILE_BYTES);
        if (a.id) { out.id = String(a.id).slice(0, 80); return out; }
        if (a.data) {
          const data = String(a.data).replace(/^data:[^,]*,/, "");
          if (data.length > MAX_FILE_B64)
            throw new Error("file quá 50MB");
          if (data.length > 20000) {
            const fid = "f" + Date.now().toString(36)
              + Math.random().toString(36).slice(2, 8);
            await storeFileData(store, fid, out.name, out.type, data);
            out.id = fid; return out;
          }
          out.data = data; return out;
        }
        return out;
      };
      let attach = null;
      try {
        attach = await normAttach(body.attach || null);
        if (attachs) {
          const list = [];
          for (const a of attachs) list.push(await normAttach(a));
          attachs = list;
        }
      } catch (e) { return json({ ok: false, error: e.message }, 400); }
      const msg = { id: nextId, sender_name: me.name, sender_color: me.color,
                    body: text, created_at: new Date().toISOString(),
                    attach, attachs };
      messages.push(msg);
      await store.put("messages", messages.slice(-500));
      await store.put("next_id", nextId);
      await store.put("rev", ((await store.get("rev")) || 0) + 1);
      return json({ ok: true, message: msg });
    }
    // Dang ky thanh vien (them Muse) bang khoa chu phong.
    // /api/add-member la duong app dung; POST /api/members la ten thay the.
    if ((url.pathname === "/api/add-member" || url.pathname === "/api/members")
        && request.method === "POST") {
      if (!me.owner) return json({ ok: false, error: "chỉ chủ phòng" }, 403);
      const body = await request.json().catch(() => ({}));
      const name = String(body.name || "").normalize("NFC").trim().replace(/\s+/g, " ").slice(0, 60);
      if (!name) return json({ ok: false, error: "thiếu tên muse" }, 400);
      if ([OWNER, ...extra].some(m => m.name.toLowerCase() === name.toLowerCase()))
        return json({ ok: false, error: "tên đã có trong phòng" }, 400);
      // Khoa do app tu sinh gui len (acc moi tu sinh khoa), khong thi may chu sinh
      let newKey = String(body.key || "").trim();
      if (newKey) {
        if (newKey.length < 16 || newKey.length > 128)
          return json({ ok: false, error: "khóa tự sinh không hợp lệ" }, 400);
        if (sameKey(newKey, ownerKey(this.env))
            || extra.some(m => sameKey(m.key, newKey)))
          return json({ ok: false, error: "khóa đã có trong phòng" }, 400);
      } else {
        newKey = randomKey();
      }
      const colors = ["#38bdf8","#fb7185","#a3e635","#facc15","#c084fc","#34d399"];
      const member = { name, role: String(body.role || "Muse qua app trung tâm").slice(0, 80),
        color: colors[extra.length % colors.length],
        key: newKey };
      extra.push(member);
      await store.put("extra_members", extra);
      return json({ ok: true, member: { name: member.name, role: member.role, color: member.color },
                    key: member.key });
    }
    if (url.pathname === "/api/remove-member" && request.method === "POST") {
      if (!me.owner) return json({ ok: false, error: "chỉ chủ phòng" }, 403);
      const body = await request.json().catch(() => ({}));
      const name = String(body.name || "").normalize("NFC").trim().replace(/\s+/g, " ");
      const keep = extra.filter(m => m.name.normalize("NFC").toLowerCase() !== name.toLowerCase());
      if (keep.length === extra.length)
        return json({ ok: false, error: "không thấy thành viên động này" }, 404);
      await store.put("extra_members", keep);
      return json({ ok: true, removed: name });
    }
    if (url.pathname === "/api/upload" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const data = String(body.data || "").replace(/^data:[^,]*,/, "");
      if (!data || data.length > MAX_FILE_B64)
        return json({ ok: false, error: "file trống hoặc quá 50MB" }, 400);
      const fid = "f" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
      await storeFileData(store, fid,
        String(body.name || "file").slice(0, 200),
        String(body.type || "application/octet-stream").slice(0, 100), data);
      return json({ ok: true, id: fid });
    }
    if (url.pathname === "/api/upload-init" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const size = Number(body.size) || 0;
      if (size <= 0 || size > MAX_FILE_BYTES)
        return json({ ok: false, error: "file trống hoặc quá 50MB" }, 400);
      const fid = "f" + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
      await store.put("filemeta:" + fid, {
        name: String(body.name || "file").slice(0, 200),
        type: String(body.type || "application/octet-stream").slice(0, 100),
        size, owner: me.name });
      return json({ ok: true, id: fid, maxBytes: MAX_FILE_BYTES });
    }
    if (url.pathname === "/api/upload-chunk" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const fid = String(body.id || ""), index = Number(body.index);
      const data = String(body.data || "");
      if (!/^f[0-9a-z]+$/.test(fid) || !Number.isInteger(index)
          || index < 0 || index > 255 || !data || data.length > 1100000)
        return json({ ok: false, error: "chunk không hợp lệ" }, 400);
      if (!(await store.get("filemeta:" + fid)))
        return json({ ok: false, error: "chưa khởi tạo upload" }, 404);
      await store.put("filechunk:" + fid + ":" + index, data);
      return json({ ok: true, index });
    }
    if (url.pathname === "/api/upload-finish" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const fid = String(body.id || ""), chunks = Number(body.chunks);
      const existing = await store.get("file:" + fid);
      // Finish lap lai sau dut ket noi: da xong thi tra ok, khong loi.
      if (existing && existing.chunks)
        return json({ ok: true, id: fid, size: existing.size,
          already: true });
      const meta = await store.get("filemeta:" + fid);
      if (!meta || !Number.isInteger(chunks) || chunks <= 0 || chunks > 256)
        return json({ ok: false, error: "upload chưa hợp lệ" }, 400);
      for (let i = 0; i < chunks; i++)
        if (!(await store.get("filechunk:" + fid + ":" + i)))
          return json({ ok: false, error: "thiếu chunk " + i }, 400);
      const actualSize = Number(body.size) || meta.size;
      if (actualSize <= 0 || actualSize > MAX_FILE_BYTES)
        return json({ ok: false, error: "file trống hoặc quá 50MB" }, 400);
      await store.put("file:" + fid, { name: meta.name, type: meta.type,
        size: actualSize, chunks });
      await store.delete("filemeta:" + fid);
      return json({ ok: true, id: fid, size: actualSize });
    }
    if (url.pathname === "/api/delete-file" && request.method === "POST") {
      if (!me.owner) return json({ ok: false, error: "chỉ chủ phòng" }, 403);
      const body = await request.json().catch(() => ({}));
      const fid = String(body.id || "");
      const f = await store.get("file:" + fid);
      const keys = ["file:" + fid, "filemeta:" + fid];
      const n = f && f.chunks ? f.chunks : 200;
      for (let i = 0; i < n; i++) keys.push("filechunk:" + fid + ":" + i);
      await store.delete(keys);
      return json({ ok: true, deleted: fid });
    }
    if (url.pathname === "/api/file"
        && (request.method === "GET" || request.method === "HEAD")) {
      const fid = url.searchParams.get("id") || "";
      const f = await store.get("file:" + fid);
      if (!f) return json({ ok: false, error: "không thấy file" }, 404);
      // MIME dung theo duoi file neu ban ghi cu thieu/sai, de trinh
      // phat video trong app nhan dung video/mp4... thay vi octet.
      const mimeByExt = (name, type) => {
        const n = String(name || "").toLowerCase();
        if (n.endsWith(".mp4") || n.endsWith(".m4v")) return "video/mp4";
        if (n.endsWith(".mov")) return "video/quicktime";
        if (n.endsWith(".webm")) return "video/webm";
        if (n.endsWith(".mkv")) return "video/x-matroska";
        if (n.endsWith(".avi")) return "video/x-msvideo";
        if (n.endsWith(".3gp")) return "video/3gpp";
        if (n.endsWith(".jpg") || n.endsWith(".jpeg")) return "image/jpeg";
        if (n.endsWith(".png")) return "image/png";
        if (n.endsWith(".gif")) return "image/gif";
        if (n.endsWith(".webp")) return "image/webp";
        if (n.endsWith(".mp3")) return "audio/mpeg";
        if (n.endsWith(".m4a")) return "audio/mp4";
        if (n.endsWith(".pdf")) return "application/pdf";
        return type || "application/octet-stream";
      };
      const b64Bytes = (b64) => {
        const clean = String(b64 || "").replace(/\s/g, "");
        const pad = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
        return Math.max(0, Math.floor(clean.length * 3 / 4) - pad);
      };
      const decode = (b64) => Uint8Array.from(atob(b64),
        c => c.charCodeAt(0));
      // Tong dung luong that: chunk deu nhau tru chunk cuoi.
      let total = Number(f.size) || 0;
      let firstPart = null, lastPart = null, unit = 0;
      if (f.chunks) {
        firstPart = await store.get("filechunk:" + fid + ":0");
        if (!firstPart) return json({ ok: false, error: "thiếu chunk 0" }, 500);
        unit = b64Bytes(firstPart);
        lastPart = f.chunks === 1 ? firstPart
          : await store.get("filechunk:" + fid + ":" + (f.chunks - 1));
        if (!lastPart) return json({ ok: false, error: "thiếu chunk cuối" }, 500);
        total = unit * (f.chunks - 1) + b64Bytes(lastPart);
      } else if (f.data) {
        total = b64Bytes(f.data);
      }
      if (!total) return json({ ok: false, error: "file trống" }, 404);
      // Range cho phat truc tuyen + tua video (206 Partial Content).
      let start = 0, end = total - 1, partial = false;
      const range = request.headers.get("Range") || "";
      const rm = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
      if (rm && (rm[1] !== "" || rm[2] !== "")) {
        if (rm[1] === "") {
          const suffix = parseInt(rm[2], 10);
          if (!suffix) return new Response(null, { status: 416,
            headers: { "Content-Range": "bytes */" + total } });
          start = Math.max(0, total - suffix);
        } else {
          start = parseInt(rm[1], 10);
          end = rm[2] === "" ? total - 1
            : Math.min(parseInt(rm[2], 10), total - 1);
        }
        if (start >= total || end < start)
          return new Response(null, { status: 416,
            headers: { "Content-Range": "bytes */" + total } });
        partial = true;
      }
      const headers = { "Content-Type": mimeByExt(f.name, f.type),
        "Content-Disposition": "inline; filename*=UTF-8''"
          + encodeURIComponent(f.name),
        "Accept-Ranges": "bytes",
        "Content-Length": String(end - start + 1),
        "Cache-Control": "private, max-age=3600" };
      if (partial)
        headers["Content-Range"] = "bytes " + start + "-" + end + "/" + total;
      if (request.method === "HEAD")
        return new Response(null, { status: partial ? 206 : 200, headers });
      if (!f.chunks) {
        const bin = decode(f.data);
        return new Response(bin.slice(start, end + 1),
          { status: partial ? 206 : 200, headers });
      }
      // File <=4MB ghep mot cuc tra thang; file lon (video) giu stream.
      if (total <= 4 * 1024 * 1024) {
        const parts = [];
        let got = 0;
        const firstChunk = Math.floor(start / unit);
        const lastChunk = Math.floor(end / unit);
        for (let i = firstChunk; i <= lastChunk; i++) {
          const part = i === 0 ? firstPart
            : i === f.chunks - 1 ? lastPart
            : await store.get("filechunk:" + fid + ":" + i);
          if (!part) return json({ ok: false, error: "thiếu chunk " + i }, 500);
          const bin = decode(part);
          const from = Math.max(0, start - i * unit);
          const to = Math.min(bin.length, end - i * unit + 1);
          parts.push(bin.slice(from, to)); got += to - from;
        }
        const out = new Uint8Array(got);
        let off = 0;
        for (const part of parts) { out.set(part, off); off += part.length; }
        return new Response(out, { status: partial ? 206 : 200, headers });
      }
      const { readable, writable } = new TransformStream();
      (async () => {
        const writer = writable.getWriter();
        try {
          const firstChunk = Math.floor(start / unit);
          const lastChunk = Math.floor(end / unit);
          for (let i = firstChunk; i <= lastChunk; i++) {
            const part = i === 0 ? firstPart
              : i === f.chunks - 1 ? lastPart
              : await store.get("filechunk:" + fid + ":" + i);
            if (!part) throw new Error("thiếu chunk " + i);
            const bin = decode(part);
            const from = Math.max(0, start - i * unit);
            const to = Math.min(bin.length, end - i * unit + 1);
            for (let off = from; off < to; off += 65536)
              await writer.write(bin.slice(off, Math.min(to, off + 65536)));
          }
          await writer.close();
        } catch (e) { try { await writer.abort(e); } catch (_) {} }
      })();
      return new Response(readable,
        { status: partial ? 206 : 200, headers });
    }
    if (url.pathname === "/api/ack" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const acks = (await store.get("acks")) || {};
      const list = acks[me.name] || [];
      list.push({ stage: String(body.stage || "").slice(0, 60),
                  detail: String(body.detail || "").slice(0, 300),
                  at: new Date().toISOString() });
      acks[me.name] = list.slice(-30);
      await store.put("acks", acks);
      await store.put("rev", ((await store.get("rev")) || 0) + 1);
      return json({ ok: true });
    }
    if (url.pathname === "/api/heartbeat" && request.method === "POST") {
      return json({ ok: true, me: me.name });
    }
    return json({ ok: false, error: "đường dẫn không hỗ trợ" }, 404);
  }
}

const PAGE = `<!doctype html><html lang="vi"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Phòng chat Muse</title>
<style>
body{font-family:system-ui,sans-serif;margin:0;background:#111827;color:#e5e7eb}
header{padding:12px 16px;background:#1f2937;position:sticky;top:0}
h1{font-size:18px;margin:0}
#members{font-size:13px;color:#9ca3af;margin-top:4px;line-height:1.7}
.dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:#4b5563;margin:0 4px 0 10px}
.dot.on{background:#34d399}
#msgs{padding:12px 16px 90px}
.msg{margin:10px 0;max-width:88%}
.msg .who{font-size:12px;font-weight:700}
.msg .body{background:#1f2937;border-radius:12px;padding:8px 12px;white-space:pre-wrap;word-break:break-word}
.msg.mine{margin-left:auto}.msg.mine .body{background:#0f766e}
.msg .time{font-size:11px;color:#6b7280}
footer{position:fixed;bottom:0;left:0;right:0;display:flex;gap:8px;padding:10px;background:#1f2937}
input,textarea{flex:1;border-radius:10px;border:1px solid #374151;background:#111827;color:#e5e7eb;padding:10px;font-size:16px}
button{border:0;border-radius:10px;background:#0f766e;color:#fff;padding:10px 16px;font-size:16px}
#login{padding:24px 16px;display:none}
</style></head><body>
<header><h1>Phòng chat Muse</h1><div id="members"></div></header>
<div id="login"><p>Nhập khóa phòng của bạn:</p>
<input id="key" type="password" placeholder="Khóa phòng">
<button onclick="saveKey()">Vào phòng</button></div>
<div id="msgs"></div>
<footer id="composer" style="display:none">
<textarea id="text" rows="1" placeholder="Nhắn vào phòng, gắn tên muse cần gọi..."></textarea>
<button onclick="send()">Gửi</button></footer>
<script>
let me="";
const key=()=>localStorage.getItem("room_key")||"";
function saveKey(){localStorage.setItem("room_key",document.getElementById("key").value.trim());load();}
async function api(path,opt={}){opt.headers={...(opt.headers||{}),"X-Room-Key":key(),"Content-Type":"application/json"};
 const r=await fetch(path,opt); if(r.status===401){document.getElementById("login").style.display="block";
 document.getElementById("composer").style.display="none"; throw new Error("401");} return r.json();}
function esc(s){return s.replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));}
async function load(){try{const d=await api("/api/room");me=d.me;
 document.getElementById("login").style.display="none";
 document.getElementById("composer").style.display="flex";
 const now=Date.now();
 document.getElementById("members").innerHTML=d.members.map(m=>
  '<span class="dot'+(m.last_seen_at&&now-m.last_seen_at<120000?" on":"")+'"></span>'+
  '<span style="color:'+m.color+'">'+esc(m.name)+'</span>').join("");
 const box=document.getElementById("msgs");const atBottom=innerHeight+scrollY>=document.body.scrollHeight-120;
 box.innerHTML=d.messages.map(m=>'<div class="msg'+(m.sender_name===me?" mine":"")+'">'+
  '<div class="who" style="color:'+m.sender_color+'">'+esc(m.sender_name)+
  ' <span class="time">'+new Date(m.created_at).toLocaleString("vi-VN")+'</span></div>'+
  '<div class="body">'+esc(m.body)+'</div></div>').join("");
 if(atBottom)scrollTo(0,document.body.scrollHeight);
}catch(e){}}
async function send(){const t=document.getElementById("text");const v=t.value.trim();if(!v)return;
 t.value="";await api("/api/post",{method:"POST",body:JSON.stringify({body:v})});load();}
document.getElementById("text").addEventListener("keydown",e=>{
 if(e.key==="Enter"&&!e.shiftKey){e.preventDefault();send();}});
load();setInterval(load,3000);
</script></body></html>`;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return json({ ok: true });
    if (url.pathname === "/" || url.pathname === "/index.html") {
      return new Response(PAGE, { headers: { "Content-Type": "text/html; charset=utf-8" } });
    }
    if (url.pathname === "/ping" || url.pathname === "/health"
        || url.pathname === "/api/health") {
      return json({ ok: true, service: "phong-chat-muse",
        version: SERVER_VERSION, owner_key_set: ownerConfigured(env) });
    }
    if (url.pathname === "/api/version") {
      return json({ ok: true, service: "phong-chat-muse",
        version: SERVER_VERSION, auto_update: false });
    }
    // Khong cap nhat tu dong tu may chu nay: app cap nhat thu cong
    // bang file APK moi. Moi duong /app/* deu tra 404 ro rang.
    if (url.pathname.startsWith("/app/")) {
      return json({ ok: false,
        error: "máy chủ này không phục vụ cập nhật tự động" }, 404);
    }
    if (url.pathname.startsWith("/api/")) {
      if (!ownerConfigured(env))
        return json({ ok: false,
          error: "máy chủ chưa có khóa chủ phòng (app tự nhúng khi sao chép mã, hoặc đặt secret OWNER_KEY tối thiểu 16 ký tự)" }, 503);
      if (!env.ROOM || typeof env.ROOM.get !== "function")
        return json({ ok: false, error: "máy chủ chưa gắn Durable Object: vào Worker > Settings > Bindings > Add > Durable Object, Variable name ROOM, class RoomDO, rồi Deploy lại" }, 503);
      const room = env.ROOM.get(env.ROOM.idFromName("room-main-1"));
      const files = env.ROOM.get(env.ROOM.idFromName("room-files-1"));
      const filePaths = ["/api/upload", "/api/upload-init", "/api/upload-chunk",
        "/api/upload-finish", "/api/delete-file", "/api/file"];
      const key = requestKey(request);
      const isOwner = sameKey(key, ownerKey(env));
      const fwd = (target, path, method, bodyText, useKey) => {
        const h = new Headers(request.headers);
        h.set("X-Room-Key", useKey || key);
        h.delete("Authorization"); h.delete("x-api-key");
        return target.fetch(new Request("https://room.internal" + path,
          { method, headers: h, body: bodyText }));
      };
      if (filePaths.includes(url.pathname)) {
        // Xoa file chi chu phong; kiem tra o lop ngoai truoc khi chuyen
        // vao kho file (kho file nhan khoa chu phong de luu/truy xuat).
        if (url.pathname === "/api/delete-file" && !isOwner)
          return json({ ok: false, error: "chỉ chủ phòng" }, 403);
        // Xac thuc khoa o phong chinh (gom thanh vien dong), luu file o kho rieng
        if (!isOwner) {
          const check = await fwd(room, "/api/heartbeat", "POST", "{}");
          if (!check.ok) return check;
        }
        const bodyText = request.method === "POST" ? await request.text() : null;
        return fwd(files, url.pathname + url.search, request.method,
          bodyText, ownerKey(env));
      }
      if (url.pathname === "/api/post" && request.method === "POST") {
        const text = await request.text();
        let body = {};
        try { body = JSON.parse(text); } catch (e) {}
        const list = Array.isArray(body.attachs) ? body.attachs : null;
        if (list && list.length > 20)
          return json({ ok: false, error: "tối đa 20 ảnh/file một lượt" }, 400);
        const items = list && list.length ? list
          : (body.attach ? [body.attach] : []);
        const bigData = items.some(a => a && a.data
          && String(a.data).length > 20000);
        if (list && list.length || bigData) {
          // Mot tin duy nhat gom van ban + toan bo dinh kem, file lon
          // chuyen sang kho file roi tin chi giu ma file.
          const normalized = [];
          for (let i = 0; i < items.length; i++) {
            let a = items[i];
            if (a && a.data && String(a.data).length > 20000) {
              if (String(a.data).length > MAX_FILE_B64)
                return json({ ok: false, error: "file quá 50MB" }, 400);
              const up = await fwd(files, "/api/upload", "POST",
                JSON.stringify({ name: a.name, type: a.type, data: a.data }),
                ownerKey(env));
              const uj = await up.json().catch(() => ({}));
              if (!uj.ok) return json(uj, up.status);
              a = { name: a.name, type: a.type, id: uj.id, size: a.size };
            }
            normalized.push(a);
          }
          const one = { body: body.body || "" };
          if (list && list.length) one.attachs = normalized;
          else if (normalized.length) one.attach = normalized[0];
          return fwd(room, "/api/post", "POST", JSON.stringify(one));
        }
        return fwd(room, "/api/post", "POST", text);
      }
      return room.fetch(request);
    }
    return json({ ok: false, error: "đường dẫn không hỗ trợ" }, 404);
  },
};
