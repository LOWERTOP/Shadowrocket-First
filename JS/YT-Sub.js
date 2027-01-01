/**
 * Shadowrocket / Quantumult X YouTube timedtext 字幕翻译 v10
 * 五级自动回退：百度官方 API（选填） -> Edge -> 腾讯 TranSmart -> Google GTX -> Google Dict
 * 特性：同语言自动跳过 / 15 分钟引擎冷却 / 最近 3 视频本地缓存 / 18 秒超时保底 / Google 错行拦截
 */

(() => {
// ================= Quantumult X / Shadowrocket 运行时兼容层 =================
const _isQuanX = typeof $task !== "undefined";
const _store = typeof $prefs !== "undefined"
  ? {
      read: (key) => $prefs.valueForKey(key),
      write: (val, key) => $prefs.setValueForKey(String(val), key),
    }
  : typeof $persistentStore !== "undefined"
  ? $persistentStore
  : { read: () => null, write: () => false };

function _parseStatus(raw) {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : 0;
  const m = String(raw || "").match(/\b(\d{3})\b/);
  return m ? Number(m[1]) : (Number(raw) || 0);
}

function _formatFetchError(err) {
  let msg = err?.error || err?.message;
  if (!msg) {
    if (typeof err === "string") {
      msg = err;
    } else if (err != null) {
      try {
        msg = JSON.stringify(err);
      } catch (_) {
        try {
          msg = String(err);
        } catch (__) {
          msg = "";
        }
      }
    }
  }
  return String(msg || "").trim() || "fetch_error";
}

function _httpPost(opts, cb) {
  if (_isQuanX) {
    const timeoutSec = Number(opts.timeout) > 0 ? Number(opts.timeout) : 10;
    const req = {
      url: opts.url,
      method: "POST",
      headers: opts.headers || {},
      opts: { timeout: timeoutSec },
    };
    if (opts.body !== undefined) req.body = opts.body;
    let settled = false;
    const finish = (err, resp, data) => {
      if (settled) return;
      settled = true;
      cb(err, resp, data);
    };
    const timer = setTimeout(
      () => finish("timeout", { status: 0, headers: {} }, ""),
      timeoutSec * 1000
    );
    $task.fetch(req).then(
      (resp) => {
        clearTimeout(timer);
        const rawStatus = resp?.statusCode != null && resp?.statusCode !== "" ? resp.statusCode : resp?.status;
        finish(
          null,
          {
            status: _parseStatus(rawStatus),
            headers: resp?.headers || {},
          },
          resp?.body ?? ""
        );
      },
      (err) => {
        clearTimeout(timer);
        finish(_formatFetchError(err), { status: 0, headers: {} }, "");
      }
    );
    return;
  }
  $httpClient.post(opts, cb);
}

function requestTimeoutSec() {
  const rem = TIME_BUDGET_MS - (Date.now() - START_TIME);
  if (rem <= 500) return 1;
  return Math.min(5, Math.max(1, Math.ceil(rem / 1000)));
}

const CACHE_KEY = "yt_sub_cache_v7";
const COOLDOWN_KEY = "yt_sub_cooldown_v7";
const CACHE_MAX_ITEMS = 3;
const COOLDOWN_MS = 15 * 60 * 1000;
const TIME_BUDGET_MS = 18000;
const START_TIME = Date.now();

const rawArg = typeof $argument === "string" ? $argument.trim() : "";
let argStr = rawArg;
if (
  !argStr &&
  _isQuanX &&
  typeof $environment !== "undefined" &&
  $environment &&
  typeof $environment.sourcePath === "string"
) {
  const hashIdx = $environment.sourcePath.indexOf("#");
  if (hashIdx >= 0) argStr = $environment.sourcePath.slice(hashIdx + 1);
}
const ARGS = parseArguments(argStr);
const MODE = normalizeMode(ARGS.mode);
const TARGET_LANG = ARGS.lang || "zh-Hans";
const DEBUG = parseBool(ARGS.debug, false);
const BAIDU_CRED = parseBaiduCred(ARGS.baiduEnabled, ARGS.baiduAppId, ARGS.baiduKey, ARGS.baidu);

function logInfo(msg) {
  console.log(`[YT-Sub] ${msg}`);
}

function logDebug(msg) {
  if (DEBUG) console.log(`[YT-Sub] ${msg}`);
}

!(async () => {
  const url = $request?.url || "";
  const rawBody = $response?.body;
  if (!rawBody) return $done({});

  const srcLang = extractSrcLang(url);
  if (isSameLanguage(srcLang, TARGET_LANG)) {
    logDebug(`源语言(${srcLang})与目标语言(${TARGET_LANG})一致，直接放行`);
    return $done({});
  }

  const cacheId = buildCacheId(url, srcLang);
  if (cacheId) {
    const cachedBody = readCache(cacheId);
    if (cachedBody) {
      logInfo(`命中本地缓存 | id=${cacheId}`);
      return $done({ body: cachedBody });
    }
  }

  const trimmed = rawBody.trim();
  logDebug(`模式:${MODE} | ${srcLang}->${TARGET_LANG} | 长度:${rawBody.length}`);

  let newBody = null;
  if (trimmed.startsWith("{")) {
    newBody = await handleJson3(rawBody, srcLang);
  } else if (trimmed.startsWith("<")) {
    newBody = await handleXml(rawBody, srcLang);
  } else {
    logDebug("未知字幕格式，透传放行");
  }

  if (newBody) {
    if (cacheId) writeCache(cacheId, newBody);
    return $done({ body: newBody });
  }
  return $done({});
})().catch((err) => {
  logInfo(`运行异常: ${err}`);
  $done({});
});

// ================= 0. 参数、语言与缓存 =================

function stripQuotes(raw) {
  return String(raw || "").trim().replace(/^["']|["']$/g, "").trim();
}

function parseBool(raw, defaultVal = false) {
  const cleaned = stripQuotes(raw).toLowerCase();
  if (!cleaned || cleaned.includes("{{{")) return defaultVal;
  if (["true", "1", "on", "yes"].includes(cleaned)) return true;
  if (["false", "0", "off", "no"].includes(cleaned)) return false;
  return defaultVal;
}

function parseArguments(argStr) {
  const params = {
    mode: "trans",
    lang: "zh-Hans",
    baidu: "",
    baiduEnabled: "false",
    baiduAppId: "",
    baiduKey: "",
    debug: "false",
  };
  if (!argStr || typeof argStr !== "string") return params;

  const cleaned = argStr.trim().replace(/^["']|["']$/g, "");
  cleaned.split("&").forEach((pair) => {
    const eqIdx = pair.indexOf("=");
    if (eqIdx === -1) return;
    const key = pair.slice(0, eqIdx).trim();
    let val = pair.slice(eqIdx + 1).trim();
    try {
      val = decodeURIComponent(val);
    } catch (_) {}
    val = stripQuotes(val);
    if (key && val && !val.includes("{{{")) {
      params[key] = val;
    }
  });
  return params;
}

function normalizeMode(mode) {
  const m = String(mode || "trans").toLowerCase();
  if (m === "top") return "top";
  if (m === "bottom" || m === "bilingual") return "bottom";
  return "trans";
}

function parseBaiduCred(enabledRaw, appidRaw, keyRaw, legacyRaw) {
  const BAIDU_PLACEHOLDER = "自行申请并填写";
  if (parseBool(enabledRaw, false)) {
    const appid = stripQuotes(appidRaw);
    const secret = stripQuotes(keyRaw);
    if (
      appid &&
      secret &&
      appid !== BAIDU_PLACEHOLDER &&
      secret !== BAIDU_PLACEHOLDER &&
      !appid.includes("{{{") &&
      !secret.includes("{{{")
    ) {
      return { appid, secret };
    }
    return null;
  }
  // 兼容旧版单字段 baidu=APPID:密钥 格式（未显式开启 3 参数时）
  if (!legacyRaw || typeof legacyRaw !== "string") return null;
  const cleaned = stripQuotes(legacyRaw);
  const idx = cleaned.indexOf(":");
  if (idx <= 0) return null;
  const appid = cleaned.slice(0, idx).trim();
  const secret = cleaned.slice(idx + 1).trim();
  if (!appid || !secret || appid === BAIDU_PLACEHOLDER || secret === BAIDU_PLACEHOLDER) return null;
  return { appid, secret };
}

function extractSrcLang(url) {
  const m = url.match(/[?&]lang=([^&]+)/);
  return m ? decodeURIComponent(m[1]) : "";
}

function normalizeBaseLang(lang) {
  if (!lang) return "";
  const lower = lang.toLowerCase().replace("_", "-");
  if (lower === "zh" || lower === "zh-cn" || lower === "zh-sg" || lower === "zh-hans") {
    return "zh-hans";
  }
  if (lower === "zh-tw" || lower === "zh-hk" || lower === "zh-mo" || lower === "zh-hant") {
    return "zh-hant";
  }
  return lower.split("-")[0];
}

function isSameLanguage(srcLang, targetLang) {
  if (!srcLang || !targetLang) return false;
  return normalizeBaseLang(srcLang) === normalizeBaseLang(targetLang);
}

function buildCacheId(url, srcLang) {
  const v = (url.match(/[?&]v=([^&]+)/) || [])[1];
  if (!v) return "";
  const fmt = (url.match(/[?&]fmt=([^&]+)/) || [])[1] || "xml";
  return `${v}_${srcLang || "auto"}_${TARGET_LANG}_${MODE}_${fmt}`;
}

function readCache(id) {
  try {
    const list = JSON.parse(_store.read(CACHE_KEY) || "[]");
    const hit = list.find((item) => item.id === id);
    return hit ? hit.body : null;
  } catch (_) {
    return null;
  }
}

function writeCache(id, body) {
  if (!body || body.length > 300000) return;
  try {
    let list = JSON.parse(_store.read(CACHE_KEY) || "[]");
    list = list.filter((item) => item.id !== id);
    list.unshift({ id, body });
    if (list.length > CACHE_MAX_ITEMS) list = list.slice(0, CACHE_MAX_ITEMS);
    _store.write(JSON.stringify(list), CACHE_KEY);
  } catch (_) {}
}

function readCooldownMap() {
  try {
    const map = JSON.parse(_store.read(COOLDOWN_KEY) || "{}");
    const now = Date.now();
    let changed = false;
    Object.keys(map).forEach((k) => {
      if (map[k] <= now) {
        delete map[k];
        changed = true;
      }
    });
    if (changed) _store.write(JSON.stringify(map), COOLDOWN_KEY);
    return map;
  } catch (_) {
    return {};
  }
}

function markCooldown(engineName) {
  try {
    const map = readCooldownMap();
    map[engineName] = Date.now() + COOLDOWN_MS;
    _store.write(JSON.stringify(map), COOLDOWN_KEY);
  } catch (_) {}
}

function formatLine(orig, trans) {
  if (MODE === "trans") return trans;
  if (MODE === "top") return `${trans}\n${orig}`;
  return `${orig}\n${trans}`;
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
      matches.push({
        start: m.index,
        end: m.index + fullMatch.length,
        tag,
        attrs,
        text: cleanText,
      });
    }
  }

  logDebug(`XML 提取条数: ${matches.length}`);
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
    const textOut =
      MODE === "trans"
        ? encodeXml(trans)
        : MODE === "top"
        ? `${encodeXml(trans)}\n${encodeXml(item.text)}`
        : `${encodeXml(item.text)}\n${encodeXml(trans)}`;

    result =
      result.slice(0, item.start) +
      `<${item.tag}${item.attrs}>${textOut}</${item.tag}>` +
      result.slice(item.end);
  }

  if (successCount === 0) {
    logInfo("无有效译文，透传原字幕");
    return null;
  }
  logInfo(`XML 回填完成: ${successCount}/${matches.length} (${Date.now() - START_TIME}ms)`);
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
    const text = ev.segs
      .map((s) => s.utf8 || "")
      .join("")
      .replace(/\s+/g, " ")
      .trim();
    if (text) targets.push({ idx, text });
  });

  logDebug(`JSON3 提取条数: ${targets.length}`);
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
    data.events[target.idx].segs = [{ utf8: formatLine(target.text, trans) }];
  });

  if (successCount === 0) {
    logInfo("无有效译文，透传原字幕");
    return null;
  }
  logInfo(`JSON3 回填完成: ${successCount}/${targets.length} (${Date.now() - START_TIME}ms)`);
  return JSON.stringify(data);
}

// ================= 3. 五级引擎调度与超时守卫 =================

async function translateAllWithFallback(texts, srcLang) {
  const allEngines = [];
  if (BAIDU_CRED) {
    allEngines.push({ name: "baidu", maxChars: 1800, maxItems: 60, fn: requestBaidu });
  }
  allEngines.push(
    { name: "edge", maxChars: 2400, maxItems: 50, fn: requestEdge },
    { name: "transmart", maxChars: 1800, maxItems: 40, fn: requestTransmart },
    { name: "google-gtx", maxChars: 1800, maxItems: 40, fn: requestGoogleGtx },
    { name: "google-dict", maxChars: 1800, maxItems: 40, fn: requestGoogleDict }
  );

  const cooldownMap = readCooldownMap();
  const activeEngines = allEngines.filter((e) => !cooldownMap[e.name]);
  const candidates = activeEngines.length > 0 ? activeEngines : allEngines;

  if (activeEngines.length < allEngines.length) {
    logDebug(`冷却跳过: ${allEngines.filter((e) => cooldownMap[e.name]).map((e) => e.name).join(",")}`);
  }

  for (const engine of candidates) {
    if (Date.now() - START_TIME >= TIME_BUDGET_MS) {
      logInfo("已达安全耗时上限，停止切换引擎");
      break;
    }

    const chunks = splitChunks(texts, engine.maxChars, engine.maxItems);
    const flat = new Array(texts.length).fill("");
    let offset = 0;
    let engineDead = false;
    let anySuccess = false;

    for (let i = 0; i < chunks.length; i++) {
      if (Date.now() - START_TIME >= TIME_BUDGET_MS) {
        logInfo(`耗时接近上限，保底返回已翻译的 ${offset}/${texts.length} 条`);
        break;
      }

      const chunk = chunks[i];
      const res = await engine.fn(chunk, srcLang);

      if (!res.ok) {
        if (res.lineMismatch) {
          logDebug(`引擎 ${engine.name} 第 ${i + 1} 片行数不匹配，跳过该片防错位`);
          offset += chunk.length;
          continue;
        }
        logInfo(`引擎 ${engine.name} 失败 (${res.status})，记入 15 分钟冷却并切换下一引擎`);
        markCooldown(engine.name);
        engineDead = true;
        break;
      }

      for (let j = 0; j < chunk.length; j++) {
        const line = (res.lines[j] || "").trim();
        if (line) {
          flat[offset + j] = line;
          anySuccess = true;
        }
      }
      offset += chunk.length;
    }

    if (anySuccess && (!engineDead || offset > 0)) {
      logInfo(`引擎 ${engine.name} 翻译完成`);
      return flat;
    }
  }

  logInfo("所有可用引擎均失败，透传原字幕");
  return null;
}

function splitChunks(texts, maxChars, maxItems) {
  const chunks = [];
  let current = [];
  let currentLen = 0;
  for (const t of texts) {
    if (
      current.length > 0 &&
      (currentLen + t.length + 1 > maxChars || current.length >= maxItems)
    ) {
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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ================= 4. 各翻译引擎实现 =================

// 引擎 1：百度翻译官方 API（需填 APPID:密钥）
async function requestBaidu(texts, _srcLang, retried = false) {
  const q = texts.join("\n");
  const salt = String(Date.now()) + String(Math.floor(Math.random() * 1000));
  const sign = md5(BAIDU_CRED.appid + q + salt + BAIDU_CRED.secret);
  const to = normalizeBaiduLang(TARGET_LANG);

  const res = await new Promise((resolve) => {
    const body =
      `q=${encodeURIComponent(q)}&from=auto&to=${encodeURIComponent(to)}` +
      `&appid=${encodeURIComponent(BAIDU_CRED.appid)}&salt=${salt}&sign=${sign}`;
    _httpPost(
      {
        url: "https://fanyi-api.baidu.com/api/trans/vip/translate",
        headers: { "Content-Type": "application/x-www-form-urlencoded;charset=utf-8" },
        body,
        timeout: requestTimeoutSec(),
      },
      (err, resp, data) => {
        const status = resp?.status || 0;
        if (err || status !== 200 || !data) {
          return resolve({ ok: false, status: err || status, lines: [] });
        }
        try {
          const parsed = JSON.parse(data);
          if (parsed.error_code) {
            return resolve({
              ok: false,
              status: `baidu_${parsed.error_code}`,
              errorCode: String(parsed.error_code),
              lines: [],
            });
          }
          const lines = (parsed.trans_result || []).map((item) => item.dst || "");
          if (lines.length !== texts.length) {
            return resolve({ ok: false, status: "line_mismatch", lineMismatch: true, lines: [] });
          }
          resolve({ ok: true, status, lines });
        } catch (_) {
          resolve({ ok: false, status: "parse_error", lines: [] });
        }
      }
    );
  });

  // 标准版 1 QPS 触发 54003 时自动退避重试一次
  if (!res.ok && res.errorCode === "54003" && !retried && Date.now() - START_TIME < TIME_BUDGET_MS - 2000) {
    logDebug("百度 API 触发 QPS 限流 (54003)，延迟 1.1s 重试");
    await sleep(1100);
    return requestBaidu(texts, _srcLang, true);
  }
  return res;
}

function normalizeBaiduLang(lang) {
  const lower = (lang || "zh-Hans").toLowerCase().replace("_", "-");
  const map = {
    "zh-hans": "zh",
    "zh-cn": "zh",
    zh: "zh",
    "zh-hant": "cht",
    "zh-tw": "cht",
    "zh-hk": "cht",
    ja: "jp",
    ko: "kor",
    fr: "fra",
    es: "spa",
    ar: "ara",
    vi: "vie",
    en: "en",
    ru: "ru",
    de: "de",
    pt: "pt",
    it: "it",
    th: "th",
  };
  return map[lower] || map[lower.split("-")[0]] || lower.split("-")[0];
}

// 引擎 2：微软 Edge 免 Token 数组接口
function requestEdge(texts) {
  return new Promise((resolve) => {
    const to = encodeURIComponent(TARGET_LANG);
    _httpPost(
      {
        url: `https://edge.microsoft.com/translate/translatetext?from=&to=${to}&isEnterpriseClient=false`,
        headers: {
          "Content-Type": "application/json",
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
        },
        body: JSON.stringify(texts),
        timeout: requestTimeoutSec(),
      },
      (err, resp, data) => {
        const status = resp?.status || 0;
        if (err || status !== 200 || !data) {
          return resolve({ ok: false, status: err || status, lines: [] });
        }
        try {
          const parsed = JSON.parse(data);
          if (!Array.isArray(parsed) || parsed.length !== texts.length) {
            return resolve({ ok: false, status: "bad_shape", lines: [] });
          }
          const lines = parsed.map((item) => {
            if (typeof item === "string") return item;
            return item?.translations?.[0]?.text || "";
          });
          resolve({ ok: true, status, lines });
        } catch (_) {
          resolve({ ok: false, status: "parse_error", lines: [] });
        }
      }
    );
  });
}

// 引擎 3：腾讯交互翻译 TranSmart 免 Key 批量数组接口
function requestTransmart(texts, srcLang) {
  return new Promise((resolve) => {
    const src = normalizeTransmartLang(srcLang) || "en";
    const dst = normalizeTransmartLang(TARGET_LANG) || "zh";
    _httpPost(
      {
        url: "https://transmart.qq.com/api/imt",
        headers: {
          "Content-Type": "application/json",
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
          Origin: "https://transmart.qq.com",
          Referer: "https://transmart.qq.com/",
        },
        body: JSON.stringify({
          header: {
            fn: "auto_translation_batch",
            client_key: "browser-chrome-131.0.0-Windows-10",
          },
          type: "plain",
          model_category: "normal",
          source: { lang: src, text_list: texts },
          target: { lang: dst },
        }),
        timeout: requestTimeoutSec(),
      },
      (err, resp, data) => {
        const status = resp?.status || 0;
        if (err || status !== 200 || !data) {
          return resolve({ ok: false, status: err || status, lines: [] });
        }
        try {
          const parsed = JSON.parse(data);
          const list = parsed?.auto_translation;
          if (!Array.isArray(list) || list.length !== texts.length) {
            return resolve({
              ok: false,
              status: parsed?.header?.ret_code || "bad_shape",
              lines: [],
            });
          }
          resolve({ ok: true, status, lines: list });
        } catch (_) {
          resolve({ ok: false, status: "parse_error", lines: [] });
        }
      }
    );
  });
}

function normalizeTransmartLang(lang) {
  if (!lang) return "";
  const lower = lang.toLowerCase().replace("_", "-");
  if (lower.startsWith("zh")) return "zh";
  return lower.split("-")[0];
}

// 引擎 4：Google GTX（带防错行校验）
function requestGoogleGtx(texts) {
  return new Promise((resolve) => {
    _httpPost(
      {
        url: `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(
          TARGET_LANG
        )}&dt=t`,
        headers: {
          "Content-Type": "application/x-www-form-urlencoded;charset=utf-8",
          "User-Agent":
            "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15",
        },
        body: `q=${encodeURIComponent(texts.join("\n"))}`,
        timeout: requestTimeoutSec(),
      },
      (err, resp, data) => {
        const status = resp?.status || 0;
        if (err || status !== 200 || !data) {
          return resolve({ ok: false, status: err || status, lines: [] });
        }
        try {
          const parsed = JSON.parse(data);
          const full = (parsed[0] || []).map((seg) => seg[0] || "").join("");
          const lines = full.split("\n");
          if (lines.length !== texts.length) {
            return resolve({ ok: false, status: "line_mismatch", lineMismatch: true, lines: [] });
          }
          resolve({ ok: true, status, lines });
        } catch (_) {
          resolve({ ok: false, status: "parse_error", lines: [] });
        }
      }
    );
  });
}

// 引擎 5：Google Dict（带防错行校验）
function requestGoogleDict(texts) {
  return new Promise((resolve) => {
    _httpPost(
      {
        url: `https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=auto&tl=${encodeURIComponent(
          TARGET_LANG
        )}`,
        headers: {
          "Content-Type": "application/x-www-form-urlencoded;charset=utf-8",
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        },
        body: `q=${encodeURIComponent(texts.join("\n"))}`,
        timeout: requestTimeoutSec(),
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
          const lines = full.split("\n");
          if (lines.length !== texts.length) {
            return resolve({ ok: false, status: "line_mismatch", lineMismatch: true, lines: [] });
          }
          resolve({ ok: true, status, lines });
        } catch (_) {
          resolve({ ok: false, status: "parse_error", lines: [] });
        }
      }
    );
  });
}

// ================= 5. XML 转义与纯 JS MD5 =================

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

function md5(str) {
  function utf8Encode(s) {
    return unescape(encodeURIComponent(s));
  }
  function add(x, y) {
    const lsw = (x & 0xffff) + (y & 0xffff);
    const msw = (x >> 16) + (y >> 16) + (lsw >> 16);
    return (msw << 16) | (lsw & 0xffff);
  }
  function rol(num, cnt) {
    return (num << cnt) | (num >>> (32 - cnt));
  }
  function cmn(q, a, b, x, s, t) {
    return add(rol(add(add(a, q), add(x, t)), s), b);
  }
  function ff(a, b, c, d, x, s, t) {
    return cmn((b & c) | (~b & d), a, b, x, s, t);
  }
  function gg(a, b, c, d, x, s, t) {
    return cmn((b & d) | (c & ~d), a, b, x, s, t);
  }
  function hh(a, b, c, d, x, s, t) {
    return cmn(b ^ c ^ d, a, b, x, s, t);
  }
  function ii(a, b, c, d, x, s, t) {
    return cmn(c ^ (b | ~d), a, b, x, s, t);
  }

  const s = utf8Encode(str);
  const len = s.length;
  const words = [];
  for (let i = 0; i < len; i++) {
    words[i >> 2] = (words[i >> 2] || 0) | ((s.charCodeAt(i) & 0xff) << ((i % 4) * 8));
  }
  words[len >> 2] = (words[len >> 2] || 0) | (0x80 << ((len % 4) * 8));
  words[(((len + 8) >> 6) << 4) + 14] = len * 8;

  let a = 1732584193;
  let b = -271733879;
  let c = -1732584194;
  let d = 271733878;

  for (let i = 0; i < words.length; i += 16) {
    const oa = a, ob = b, oc = c, od = d;
    const x = (idx) => words[i + idx] || 0;

    a = ff(a, b, c, d, x(0), 7, -680876936);
    d = ff(d, a, b, c, x(1), 12, -389564586);
    c = ff(c, d, a, b, x(2), 17, 606105819);
    b = ff(b, c, d, a, x(3), 22, -1044525330);
    a = ff(a, b, c, d, x(4), 7, -176418897);
    d = ff(d, a, b, c, x(5), 12, 1200080426);
    c = ff(c, d, a, b, x(6), 17, -1473231341);
    b = ff(b, c, d, a, x(7), 22, -45705983);
    a = ff(a, b, c, d, x(8), 7, 1770035416);
    d = ff(d, a, b, c, x(9), 12, -1958414417);
    c = ff(c, d, a, b, x(10), 17, -42063);
    b = ff(b, c, d, a, x(11), 22, -1990404162);
    a = ff(a, b, c, d, x(12), 7, 1804603682);
    d = ff(d, a, b, c, x(13), 12, -40341101);
    c = ff(c, d, a, b, x(14), 17, -1502002290);
    b = ff(b, c, d, a, x(15), 22, 1236535329);

    a = gg(a, b, c, d, x(1), 5, -165796510);
    d = gg(d, a, b, c, x(6), 9, -1069501632);
    c = gg(c, d, a, b, x(11), 14, 643717713);
    b = gg(b, c, d, a, x(0), 20, -373897302);
    a = gg(a, b, c, d, x(5), 5, -701558691);
    d = gg(d, a, b, c, x(10), 9, 38016083);
    c = gg(c, d, a, b, x(15), 14, -660478335);
    b = gg(b, c, d, a, x(4), 20, -405537848);
    a = gg(a, b, c, d, x(9), 5, 568446438);
    d = gg(d, a, b, c, x(14), 9, -1019803690);
    c = gg(c, d, a, b, x(3), 14, -187363961);
    b = gg(b, c, d, a, x(8), 20, 1163531501);
    a = gg(a, b, c, d, x(13), 5, -1444681467);
    d = gg(d, a, b, c, x(2), 9, -51403784);
    c = gg(c, d, a, b, x(7), 14, 1735328473);
    b = gg(b, c, d, a, x(12), 20, -1926607734);

    a = hh(a, b, c, d, x(5), 4, -378558);
    d = hh(d, a, b, c, x(8), 11, -2022574463);
    c = hh(c, d, a, b, x(11), 16, 1839030562);
    b = hh(b, c, d, a, x(14), 23, -35309556);
    a = hh(a, b, c, d, x(1), 4, -1530992060);
    d = hh(d, a, b, c, x(4), 11, 1272893353);
    c = hh(c, d, a, b, x(7), 16, -155497632);
    b = hh(b, c, d, a, x(10), 23, -1094730640);
    a = hh(a, b, c, d, x(13), 4, 681279174);
    d = hh(d, a, b, c, x(0), 11, -358537222);
    c = hh(c, d, a, b, x(3), 16, -722521979);
    b = hh(b, c, d, a, x(6), 23, 76029189);
    a = hh(a, b, c, d, x(9), 4, -640364487);
    d = hh(d, a, b, c, x(12), 11, -421815835);
    c = hh(c, d, a, b, x(15), 16, 530742520);
    b = hh(b, c, d, a, x(2), 23, -995338651);

    a = ii(a, b, c, d, x(0), 6, -198630844);
    d = ii(d, a, b, c, x(7), 10, 1126891415);
    c = ii(c, d, a, b, x(14), 15, -1416354905);
    b = ii(b, c, d, a, x(5), 21, -57434055);
    a = ii(a, b, c, d, x(12), 6, 1700485571);
    d = ii(d, a, b, c, x(3), 10, -1894986606);
    c = ii(c, d, a, b, x(10), 15, -1051523);
    b = ii(b, c, d, a, x(1), 21, -2054922799);
    a = ii(a, b, c, d, x(8), 6, 1873313359);
    d = ii(d, a, b, c, x(15), 10, -30611744);
    c = ii(c, d, a, b, x(6), 15, -1560198380);
    b = ii(b, c, d, a, x(13), 21, 1309151649);
    a = ii(a, b, c, d, x(4), 6, -145523070);
    d = ii(d, a, b, c, x(11), 10, -1120210379);
    c = ii(c, d, a, b, x(2), 15, 718787259);
    b = ii(b, c, d, a, x(9), 21, -343485551);

    a = add(a, oa);
    b = add(b, ob);
    c = add(c, oc);
    d = add(d, od);
  }

  const hex = "0123456789abcdef";
  let out = "";
  [a, b, c, d].forEach((n) => {
    for (let j = 0; j < 4; j++) {
      out += hex[(n >> (j * 8 + 4)) & 0xf] + hex[(n >> (j * 8)) & 0xf];
    }
  });
  return out;
}
})();
