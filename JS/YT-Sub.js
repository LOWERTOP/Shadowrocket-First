/**
 * Shadowrocket YouTube timedtext 字幕翻译 v6
 * 升级点：内置三级自动回退（Google GTX -> Google Dict -> MyMemory）+ 短缓存去重
 */

const MAX_CHUNK_CHARS = 2000;
const MYMEMORY_CHUNK_CHARS = 450; // MyMemory 单次请求长度限制更严
const CACHE_KEY = "yt_sub_cache_v6";
const CACHE_MAX_ITEMS = 3;

const ARGS = parseArguments(typeof $argument !== "undefined" ? $argument : "");
const IS_TRANS_ONLY = ARGS.mode.toLowerCase() === "trans";
const TARGET_LANG = ARGS.lang || "zh-Hans";

!(async () => {
  const url = $request?.url || "";
  const rawBody = $response?.body;
  if (!rawBody) return $done({});

  const srcLang = extractSrcLang(url);
  const cacheId = buildCacheId(url, srcLang);
  if (cacheId) {
    const cachedBody = readCache(cacheId);
    if (cachedBody) {
      console.log(`[YT-Sub] 命中本地缓存 | id=${cacheId}`);
      return $done({ body: cachedBody });
    }
  }

  const trimmed = rawBody.trim();
  console.log(
    `[YT-Sub] 模式:${IS_TRANS_ONLY ? "仅译文" : "双语"} | ${srcLang}->${TARGET_LANG} | 长度:${rawBody.length}`
  );

  let newBody = null;
  if (trimmed.startsWith("{")) {
    newBody = await handleJson3(rawBody, srcLang);
  } else if (trimmed.startsWith("<")) {
    newBody = await handleXml(rawBody, srcLang);
  } else {
    console.log("[YT-Sub] 未知格式，透传放行");
  }

  if (newBody) {
    if (cacheId) writeCache(cacheId, newBody);
    return $done({ body: newBody });
  }
  return $done({});
})().catch((err) => {
  console.log(`[YT-Sub] 运行异常: ${err}`);
  $done({});
});

// ================= 0. 参数、语言与缓存 =================

function parseArguments(argStr) {
  const params = { mode: "bilingual", lang: "zh-Hans" };
  if (!argStr || typeof argStr !== "string") return params;

  argStr.split("&").forEach((pair) => {
    const [rawKey, ...rest] = pair.split("=");
    const key = (rawKey || "").trim();
    const val = decodeURIComponent(rest.join("=") || "").trim();
    if (key && val && !val.includes("{{{")) {
      params[key] = val;
    }
  });
  return params;
}

function extractSrcLang(url) {
  const m = url.match(/[?&]lang=([^&]+)/);
  return m ? decodeURIComponent(m[1]) : "en";
}

function buildCacheId(url, srcLang) {
  const v = (url.match(/[?&]v=([^&]+)/) || [])[1];
  if (!v) return "";
  const fmt = (url.match(/[?&]fmt=([^&]+)/) || [])[1] || "xml";
  return `${v}_${srcLang}_${TARGET_LANG}_${IS_TRANS_ONLY ? "t" : "b"}_${fmt}`;
}

function readCache(id) {
  try {
    const list = JSON.parse($persistentStore.read(CACHE_KEY) || "[]");
    const hit = list.find((item) => item.id === id);
    return hit ? hit.body : null;
  } catch (_) {
    return null;
  }
}

function writeCache(id, body) {
  if (body.length > 300000) return;
  try {
    let list = JSON.parse($persistentStore.read(CACHE_KEY) || "[]");
    list = list.filter((item) => item.id !== id);
    list.unshift({ id, body });
    if (list.length > CACHE_MAX_ITEMS) list = list.slice(0, CACHE_MAX_ITEMS);
    $persistentStore.write(JSON.stringify(list), CACHE_KEY);
  } catch (_) {}
}

// ================= 1. 处理 srv3 / xml =================

async function handleXml(xml, srcLang) {
  const regex = /<(p|text)\b([^>]*)>([\s\S]*?)<\/\1>/g;
  const matches = [];
  let m;

  while ((m = regex.exec(xml)) !== null) {
    const [fullMatch, tag, attrs, inner] = m;
    const cleanText = decodeXml(inner.replace(/<[^>]+>/g, ""))
      .replace(/\s+/g, " ")
      .trim();

    if (cleanText) {
      matches.push({ start: m.index, end: m.index + fullMatch.length, tag, attrs, text: cleanText });
    }
  }

  console.log(`[YT-Sub] XML 提取条数: ${matches.length}`);
  if (matches.length === 0) return null;

  const translated = await translateAllWithFallback(
    matches.map((item) => item.text),
    srcLang
  );
  if (!translated) return null;

  let successCount = 0;
  let result = xml;
  for (let i = matches.length - 1; i >= 0; i--) {
    const item = matches[i];
    const trans = (translated[i] || "").trim();
    if (!trans) continue;

    successCount++;
    const textOut = IS_TRANS_ONLY
      ? encodeXml(trans)
      : `${encodeXml(item.text)}\n${encodeXml(trans)}`;
    result =
      result.slice(0, item.start) +
      `<${item.tag}${item.attrs}>${textOut}</${item.tag}>` +
      result.slice(item.end);
  }

  if (successCount === 0) {
    console.log("[YT-Sub] 所有引擎均无有效译文，透传原字幕");
    return null;
  }
  console.log(`[YT-Sub] XML 回填完成: ${successCount}/${matches.length}`);
  return result;
}

// ================= 2. 处理 json3 =================

async function handleJson3(rawBody, srcLang) {
  let data;
  try {
    data = JSON.parse(rawBody);
  } catch (_) {
    return null;
  }
  if (!Array.isArray(data.events)) return null;

  const targets = [];
  data.events.forEach((ev, idx) => {
    if (!Array.isArray(ev.segs)) return;
    const text = ev.segs.map((s) => s.utf8 || "").join("").replace(/\s+/g, " ").trim();
    if (text) targets.push({ idx, text });
  });

  console.log(`[YT-Sub] JSON3 提取条数: ${targets.length}`);
  if (targets.length === 0) return null;

  const translated = await translateAllWithFallback(
    targets.map((t) => t.text),
    srcLang
  );
  if (!translated) return null;

  let successCount = 0;
  targets.forEach((target, i) => {
    const trans = (translated[i] || "").trim();
    if (!trans) return;
    successCount++;
    data.events[target.idx].segs = [
      { utf8: IS_TRANS_ONLY ? trans : `${target.text}\n${trans}` },
    ];
  });

  if (successCount === 0) {
    console.log("[YT-Sub] 所有引擎均无有效译文，透传原字幕");
    return null;
  }
  console.log(`[YT-Sub] JSON3 回填完成: ${successCount}/${targets.length}`);
  return JSON.stringify(data);
}

// ================= 3. 多引擎自动回退调度 =================

async function translateAllWithFallback(texts, srcLang) {
  const engines = [
    { name: "google-gtx", maxChars: MAX_CHUNK_CHARS, fn: requestGoogleGtx },
    { name: "google-dict", maxChars: MAX_CHUNK_CHARS, fn: requestGoogleDict },
    { name: "mymemory", maxChars: MYMEMORY_CHUNK_CHARS, fn: requestMyMemory },
  ];

  for (const engine of engines) {
    const chunks = splitByChars(texts, engine.maxChars);
    const flat = [];
    let failed = false;

    for (let i = 0; i < chunks.length; i++) {
      const res = await engine.fn(chunks[i], srcLang);
      if (!res.ok) {
        console.log(
          `[YT-Sub] 引擎 ${engine.name} 失败 (${res.status})，切换下一备用引擎`
        );
        failed = true;
        break;
      }
      for (let j = 0; j < chunks[i].length; j++) {
        flat.push(res.lines[j] || "");
      }
    }

    if (!failed && flat.some((line) => line.trim())) {
      console.log(`[YT-Sub] 使用引擎 ${engine.name} 翻译成功`);
      return flat;
    }
  }

  return null;
}

function splitByChars(texts, maxChars) {
  const chunks = [];
  let current = [];
  let currentLen = 0;
  for (const t of texts) {
    if (current.length > 0 && currentLen + t.length + 1 > maxChars) {
      chunks.push(current);
      current = [];
      currentLen = 0;
    }
    current.push(t);
    currentLen += t.length + 1;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

// 引擎 1：Google GTX
function requestGoogleGtx(texts) {
  return new Promise((resolve) => {
    $httpClient.post(
      {
        url: `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(
          TARGET_LANG
        )}&dt=t`,
        headers: {
          "Content-Type": "application/x-www-form-urlencoded;charset=utf-8",
          "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15",
        },
        body: `q=${encodeURIComponent(texts.join("\n"))}`,
      },
      (err, resp, data) => {
        const status = resp?.status || 0;
        if (err || status !== 200 || !data) {
          return resolve({ ok: false, status: err || status, lines: [] });
        }
        try {
          const parsed = JSON.parse(data);
          const full = (parsed[0] || []).map((seg) => seg[0] || "").join("");
          resolve({ ok: true, status, lines: full.split("\n") });
        } catch (_) {
          resolve({ ok: false, status: "parse_error", lines: [] });
        }
      }
    );
  });
}

// 引擎 2：Google Dict Chrome Extension
function requestGoogleDict(texts) {
  return new Promise((resolve) => {
    $httpClient.post(
      {
        url: `https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=auto&tl=${encodeURIComponent(
          TARGET_LANG
        )}`,
        headers: {
          "Content-Type": "application/x-www-form-urlencoded;charset=utf-8",
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        },
        body: `q=${encodeURIComponent(texts.join("\n"))}`,
      },
      (err, resp, data) => {
        const status = resp?.status || 0;
        if (err || status !== 200 || !data) {
          return resolve({ ok: false, status: err || status, lines: [] });
        }
        try {
          const parsed = JSON.parse(data);
          const full = Array.isArray(parsed)
            ? parsed.map((item) => (Array.isArray(item) ? item[0] : item)).join("")
            : "";
          if (!full) return resolve({ ok: false, status: "empty", lines: [] });
          resolve({ ok: true, status, lines: full.split("\n") });
        } catch (_) {
          resolve({ ok: false, status: "parse_error", lines: [] });
        }
      }
    );
  });
}

// 引擎 3：MyMemory（脱离 Google 出口的兜底）
function requestMyMemory(texts, srcLang) {
  return new Promise((resolve) => {
    const sl = normalizeMyMemoryLang(srcLang);
    const tl = normalizeMyMemoryLang(TARGET_LANG);
    const q = encodeURIComponent(texts.join("\n"));
    $httpClient.get(
      {
        url: `https://api.mymemory.translated.net/get?q=${q}&langpair=${encodeURIComponent(
          `${sl}|${tl}`
        )}`,
        headers: {
          "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15",
        },
      },
      (err, resp, data) => {
        const status = resp?.status || 0;
        if (err || status !== 200 || !data) {
          return resolve({ ok: false, status: err || status, lines: [] });
        }
        try {
          const parsed = JSON.parse(data);
          if (parsed?.responseStatus !== 200) {
            return resolve({ ok: false, status: parsed?.responseStatus || "err", lines: [] });
          }
          const full = parsed?.responseData?.translatedText || "";
          if (!full) return resolve({ ok: false, status: "empty", lines: [] });
          resolve({ ok: true, status, lines: full.split("\n") });
        } catch (_) {
          resolve({ ok: false, status: "parse_error", lines: [] });
        }
      }
    );
  });
}

function normalizeMyMemoryLang(lang) {
  if (!lang) return "en";
  const lower = lang.toLowerCase();
  if (lower === "zh-hans" || lower === "zh-cn") return "zh-CN";
  if (lower === "zh-hant" || lower === "zh-tw" || lower === "zh-hk") return "zh-TW";
  return lang.split("-")[0];
}

// ================= 4. XML 转义工具 =================

function decodeXml(str) {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'");
}

function encodeXml(str) {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
