// 스토리브릿지 분석 서버 (AWS Lambda Function URL)
// 브라우저가 보낸 음성 조각과 평가 요청을 OpenAI로 대신 전달한다. 녹화는 저장하지 않는다.
// 연습 기록(리포트 JSON과 녹화)은 입장 코드별 폴더로 S3에 저장한다.
// 경로: GET /api/health · POST /api/verify · POST /api/transcribe · POST /api/chat · POST /api/sessions/{list,put,video,del} · POST /api/best/{list,put,del} · POST /api/books/{get,pdf} · POST /api/tts
import { createHash, createHmac } from "node:crypto";
const OA = "https://api.openai.com/v1";
const NAMES = new Set(["lecture_eval", "progress_note", "ui_translate"]);
const hits = new Map(); // 함수 인스턴스 단위의 대략적 사용량 제한
let KEY = "";
const BUCKET = process.env.DATA_BUCKET || "", REGION = process.env.AWS_REGION || "ap-northeast-2";
let S3;
async function s3() { if (!S3) { const m = await import("@aws-sdk/client-s3"); S3 = { m, c: new m.S3Client({}) }; } return S3; }
// S3 미리 서명 주소 (SigV4 쿼리 서명). 녹화는 Lambda를 거치지 않고 브라우저가 S3에 바로 올리고 내려받는다.
function presign(method, key, expires = 3600, extra = {}) {
  const enc = x => encodeURIComponent(x).replace(/[!'()*]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase());
  const host = `${BUCKET}.s3.${REGION}.amazonaws.com`, uri = "/" + key.split("/").map(enc).join("/");
  const now = new Date().toISOString().replace(/[-:]|\.\d{3}/g, ""), day = now.slice(0, 8), scope = `${day}/${REGION}/s3/aws4_request`;
  const q = { "X-Amz-Algorithm": "AWS4-HMAC-SHA256", "X-Amz-Credential": `${process.env.AWS_ACCESS_KEY_ID}/${scope}`, "X-Amz-Date": now, "X-Amz-Expires": String(expires), "X-Amz-SignedHeaders": "host", ...extra };
  if (process.env.AWS_SESSION_TOKEN) q["X-Amz-Security-Token"] = process.env.AWS_SESSION_TOKEN;
  const qs = Object.keys(q).sort().map(k => `${enc(k)}=${enc(q[k])}`).join("&");
  const hash = x => createHash("sha256").update(x).digest("hex"), hmac = (k, x) => createHmac("sha256", k).update(x).digest();
  const toSign = ["AWS4-HMAC-SHA256", now, scope, hash([method, uri, qs, `host:${host}\n`, "host", "UNSIGNED-PAYLOAD"].join("\n"))].join("\n");
  const sig = createHmac("sha256", hmac(hmac(hmac(hmac("AWS4" + process.env.AWS_SECRET_ACCESS_KEY, day), REGION), "s3"), "aws4_request")).update(toSign).digest("hex");
  return `https://${host}${uri}?${qs}&X-Amz-Signature=${sig}`;
}

async function openaiKey() {
  if (KEY) return KEY;
  if (process.env.OPENAI_API_KEY) return (KEY = process.env.OPENAI_API_KEY.trim());
  try {
    const { SSMClient, GetParameterCommand } = await import("@aws-sdk/client-ssm"); // Lambda 런타임에 들어 있다
    const r = await new SSMClient({}).send(new GetParameterCommand({ Name: process.env.KEY_PARAM, WithDecryption: true }));
    KEY = (r.Parameter?.Value || "").trim();
  } catch (e) { console.error("openai key not available:", e.name); }
  return KEY;
}
const J = (statusCode, o) => ({ statusCode, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }, body: JSON.stringify(o) });
const fail = (code, message) => J(code, { error: { message } });

export const handler = async (ev) => {
  const path = (ev.rawPath || "/").replace(/\/+$/, "") || "/";
  const method = ev.requestContext?.http?.method || "GET";
  const h = ev.headers || {}, q = ev.queryStringParameters || {};
  const key = await openaiKey();
  const codes = (process.env.DEMO_CODE || "").split(",").map(x => x.trim()).filter(Boolean), mine0 = (h["x-demo-code"] || "").trim();

  if (path === "/api/health") return J(200, { ok: true, server: true, key: !!key, code: codes.length > 0, store: !!BUCKET });
  if (method !== "POST") return fail(405, "POST only");
  // 사용량 제한을 코드 확인보다 먼저 해서, 코드를 마구 넣어 보는 시도도 제한에 걸리게 한다
  const ip = ev.requestContext?.http?.sourceIp || "x", now = Date.now(), win = 10 * 60 * 1000, lim = +(process.env.RATE_LIMIT || 120);
  const cost = path === "/api/transcribe" ? 2 : 1;
  const mine = (hits.get(ip) || []).filter(t => now - t < win); for (let i = 0; i < cost; i++) mine.push(now); hits.set(ip, mine);
  if (mine.length > lim) return fail(429, "잠시 뒤에 다시 해 주세요 (사용량 제한)");
  if (codes.length && !codes.includes(mine0)) return fail(401, "입장 코드가 맞지 않아요");
  if (path === "/api/verify") return J(200, { ok: true });

  const body = ev.body ? Buffer.from(ev.body, ev.isBase64Encoded ? "base64" : "utf8") : Buffer.alloc(0);
  const auth = { Authorization: "Bearer " + key };
  try {
    if (path.startsWith("/api/sessions/")) {
      if (!BUCKET) return fail(501, "저장 기능이 꺼져 있어요");
      const pre = `u/${createHash("sha256").update(mine0 || "open").digest("hex").slice(0, 32)}/`; // 입장 코드마다 폴더 하나
      const op = path.slice("/api/sessions/".length), b = body.length ? JSON.parse(body.toString("utf8")) : {};
      const { m, c } = await s3();
      if (op === "list") {
        const l = await c.send(new m.ListObjectsV2Command({ Bucket: BUCKET, Prefix: pre, MaxKeys: 400 }));
        const objs = l.Contents || [], vids = new Set(objs.filter(o => o.Key.endsWith(".media")).map(o => o.Key.slice(pre.length, -6)));
        const js = objs.filter(o => o.Key.endsWith(".json")).sort((x, y) => (x.Key < y.Key ? 1 : -1)).slice(0, 50);
        const items = await Promise.all(js.map(async o => {
          const g = await c.send(new m.GetObjectCommand({ Bucket: BUCKET, Key: o.Key }));
          const r = JSON.parse(await g.Body.transformToString()); r.hasVideo = vids.has(String(r.id)); return r;
        }));
        return J(200, { items });
      }
      const id = String(b.id || ""); if (!/^\d{10,16}$/.test(id)) return fail(400, "bad id");
      if (op === "put") {
        const txt = JSON.stringify({ ...(b.rec || {}), id: +id }); if (txt.length > 400000) return fail(413, "리포트가 너무 커요");
        await c.send(new m.PutObjectCommand({ Bucket: BUCKET, Key: `${pre}${id}.json`, Body: txt, ContentType: "application/json" }));
        return J(200, { ok: true, upload: b.video ? presign("PUT", `${pre}${id}.media`) : null });
      }
      if (op === "video") { // dl이 오면 브라우저가 바로 내려받도록 파일 이름을 붙인다
        const dl = /^[A-Za-z0-9._-]{3,80}$/.test(String(b.dl || "")) ? { "response-content-disposition": `attachment; filename="${b.dl}"` } : {};
        return J(200, { url: presign("GET", `${pre}${id}.media`, 3600, dl) });
      }
      if (op === "del") {
        await c.send(new m.DeleteObjectsCommand({ Bucket: BUCKET, Delete: { Objects: [{ Key: `${pre}${id}.json` }, { Key: `${pre}${id}.media` }] } }));
        return J(200, { ok: true });
      }
      return fail(404, "not found");
    }
    if (path.startsWith("/api/best/")) { // 함께 배우기: 강사가 나누기로 한 잘한 순간 (글만. 이름·녹화는 없다)
      if (!BUCKET) return fail(501, "저장 기능이 꺼져 있어요");
      const me = createHash("sha256").update(mine0 || "open").digest("hex").slice(0, 32);
      const op = path.slice("/api/best/".length), b = body.length ? JSON.parse(body.toString("utf8")) : {};
      const { m, c } = await s3();
      if (op === "list") {
        const l = await c.send(new m.ListObjectsV2Command({ Bucket: BUCKET, Prefix: "best/", MaxKeys: 500 }));
        const objs = (l.Contents || []).sort((x, y) => y.LastModified - x.LastModified).slice(0, 60);
        const items = await Promise.all(objs.map(async o => {
          const r = JSON.parse(await (await c.send(new m.GetObjectCommand({ Bucket: BUCKET, Key: o.Key }))).Body.transformToString());
          const { owner, ...pub } = r; return { ...pub, mine: owner === me }; // 누가 나눴는지는 내보내지 않는다
        }));
        return J(200, { items });
      }
      const id = String(b.id || ""); if (!/^\d{10,16}_\d{1,5}$/.test(id)) return fail(400, "bad id");
      const k = `best/${me.slice(0, 16)}_${id}.json`; // 열쇠에 내 코드의 해시가 들어가므로 남의 것은 고치거나 지울 수 없다
      const s = (x, n) => String(x == null ? "" : x).slice(0, n);
      if (op === "put") {
        await c.send(new m.PutObjectCommand({ Bucket: BUCKET, Key: k, ContentType: "application/json",
          Body: JSON.stringify({ owner: me, id, title: s(b.title, 80), q: s(b.q, 400), fb: s(b.fb, 600), aud: s(b.aud, 40), book: s(b.book, 80), d: s(b.d, 20) }) }));
        return J(200, { ok: true });
      }
      if (op === "del") { await c.send(new m.DeleteObjectCommand({ Bucket: BUCKET, Key: k })); return J(200, { ok: true }); }
      return fail(404, "not found");
    }
    if (path === "/api/books/pdf") { // 목록에 있는 책의 PDF 미리보기 주소 (10분 동안만 열림)
      const id = String((body.length ? JSON.parse(body.toString("utf8")) : {}).id || ""); if (!/^[a-z0-9-]{2,40}$/.test(id) || !BUCKET) return fail(400, "bad id");
      return J(200, { url: presign("GET", `books/${id}.pdf`, 600) });
    }
    if (path === "/api/books/get") { // 목록에 있는 책의 본문 (입장 코드가 있어야 받는다)
      const id = String((body.length ? JSON.parse(body.toString("utf8")) : {}).id || ""); if (!/^[a-z0-9-]{2,40}$/.test(id) || !BUCKET) return fail(400, "bad id");
      const { m, c } = await s3();
      try { const g = await c.send(new m.GetObjectCommand({ Bucket: BUCKET, Key: `books/${id}.txt` })); return J(200, { text: await g.Body.transformToString() }); }
      catch (e) { return fail(404, "책 본문이 없어요"); }
    }
    if (!key) return fail(503, "서버에 OpenAI 키가 아직 없어요");
    if (path === "/api/tts") { // 모범 발음: 글을 자연스러운 한국어 음성(mp3)으로
      const b = JSON.parse(body.toString("utf8") || "{}"), text = String(b.text || "").trim().slice(0, 300);
      if (!text) return fail(400, "읽을 글이 없어요");
      const slow = !!b.slow, tried = [];
      // 1순위: Amazon Polly의 한국어 전용 목소리(서연). 한국어로만 학습된 목소리라 받침과 연음이 표준 발음에 가깝다
      if (b.engine !== "openai") {
        try {
          const { PollyClient, SynthesizeSpeechCommand } = await import("@aws-sdk/client-polly");
          const xml = text.replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" }[ch]));
          const out = await new PollyClient({}).send(new SynthesizeSpeechCommand({ Engine: "neural", VoiceId: "Seoyeon", LanguageCode: "ko-KR", OutputFormat: "mp3", TextType: "ssml",
            Text: `<speak><prosody rate="${slow ? "75%" : "95%"}">${xml}</prosody></speak>` }));
          return { statusCode: 200, headers: { "Content-Type": "audio/mpeg", "Cache-Control": "no-store", "X-Tts-Model": "polly-seoyeon" }, body: Buffer.from(await out.AudioStream.transformToByteArray()).toString("base64"), isBase64Encoded: true };
        } catch (e) { console.error("polly failed", e.name, e.message); tried.push("polly: " + e.name); }
      }
      if (!key) return fail(502, "음성을 만들지 못했어요");
      const VOICES = ["alloy", "ash", "ballad", "coral", "echo", "fable", "nova", "onyx", "sage", "shimmer"], voice = VOICES.includes(b.voice) ? b.voice : (process.env.TTS_VOICE || "nova");
      for (const model of [...new Set([b.model === "tts-1-hd" ? "tts-1-hd" : (process.env.TTS_MODEL || "gpt-4o-mini-tts"), "gpt-4o-mini-tts", "tts-1-hd", "tts-1"])]) {
        const plain = /^tts-1/.test(model);
        const r = await fetch(OA + "/audio/speech", { method: "POST", headers: { ...auth, "Content-Type": "application/json" },
          body: JSON.stringify(plain ? { model, voice: ["alloy", "echo", "fable", "onyx", "nova", "shimmer"].includes(voice) ? voice : "nova", input: text, response_format: "mp3", speed: slow ? 0.8 : 1 }
            : { model, voice, input: text, response_format: "mp3",
                instructions: "한국어 표준 발음으로 말하는 유치원·초등학교 선생님처럼 다정하고 또렷하게 읽는다. 받침을 분명히 소리 낸다. " + (slow ? "아이가 따라 말할 수 있도록 평소보다 천천히, 낱말 사이를 조금 띄어 읽는다." : "자연스러운 빠르기로 읽는다.") }) });
        if (r.ok) return { statusCode: 200, headers: { "Content-Type": "audio/mpeg", "Cache-Control": "no-store", "X-Tts-Model": model }, body: Buffer.from(await r.arrayBuffer()).toString("base64"), isBase64Encoded: true };
        const j = await r.json().catch(() => ({})); tried.push(model + ": " + (j.error?.message || r.status));
        if (r.status === 401 || r.status === 429) break;
      }
      console.error("tts failed", tried); return fail(502, "음성을 만들지 못했어요");
    }
    if (path === "/api/transcribe") {
      if (body.length > 4.4 * 1048576) return fail(413, "조각이 너무 커요");
      const name = String(q.name || "audio.wav").slice(0, 80), type = h["content-type"] || "audio/wav";
      const fd = new FormData();
      fd.append("file", new Blob([body], { type }), name);
      fd.append("model", process.env.STT_MODEL || "whisper-1"); fd.append("language", "ko");
      fd.append("response_format", "verbose_json"); fd.append("timestamp_granularities[]", "segment");
      if (q.prompt) fd.append("prompt", String(q.prompt).slice(0, 400));
      const r = await fetch(OA + "/audio/transcriptions", { method: "POST", headers: auth, body: fd });
      const j = await r.json();
      if (!r.ok) return fail(r.status, j.error?.message || "OpenAI 오류");
      return J(200, j);
    }
    if (path === "/api/chat") {
      if (body.length > 5.5 * 1048576) return fail(413, "입력이 너무 길어요");
      const { system, user, name, schema, images } = JSON.parse(body.toString("utf8") || "{}");
      if (String(system || "").length + String(user || "").length > 360000) return fail(413, "입력이 너무 길어요");
      // 화면 장면(녹화에서 뽑은 사진 몇 장)이 오면 글과 함께 보여 준다
      const shots = (Array.isArray(images) ? images : []).filter(x => x && /^data:image\/jpeg;base64,/.test(x.data || "")).slice(0, 12);
      const content = shots.length ? [{ type: "text", text: String(user || "") }, ...shots.flatMap(x => [{ type: "text", text: `[${Math.round(+x.t || 0)}초 화면]` }, { type: "image_url", image_url: { url: x.data, detail: "low" } }])] : String(user || "");
      if (!NAMES.has(name)) return fail(400, "unknown task");
      const model = process.env.LLM_MODEL || "gpt-6-luna";
      const r = await fetch(OA + "/chat/completions", {
        method: "POST", headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({
          model, messages: [{ role: "system", content: String(system || "") }, { role: "user", content }],
          response_format: { type: "json_schema", json_schema: { name, strict: true, schema } },
          ...(/^(gpt-[5-9]|o[1-9])/.test(model) ? { reasoning_effort: "low" } : {}),
        }),
      });
      const j = await r.json();
      if (!r.ok) return fail(r.status, j.error?.message || "OpenAI 오류");
      const msg = j.choices?.[0]?.message;
      if (!msg || msg.refusal) return fail(422, msg?.refusal || "응답이 비어 있어요");
      return J(200, { content: JSON.parse(msg.content), model: j.model });
    }
    return fail(404, "not found");
  } catch (e) {
    console.error(path, e);
    return fail(500, e.message);
  }
};
