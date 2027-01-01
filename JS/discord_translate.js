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

  const START_TIME = Date.now();
  const TIME_BUDGET_MS = 9500;
  const DEFAULT_TRANSLATE_COUNT = 50;
  const DEFAULT_TARGET_LANGUAGE = "zh-CN";
  const COOLDOWN_KEY = "discord_trans_cooldown_v1";
  const CACHE_KEY = "discord_trans_cache_v1";
  const COOLDOWN_MS = 15 * 60 * 1000;
  const BAIDU_LONG_COOLDOWN_MS = 60 * 60 * 1000;
  const BAIDU_LONG_ERROR_CODES = new Set(["52003", "54001", "54004", "58000", "58001", "58002"]);
  const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
  const CACHE_MAX_ENTRIES = 500;

  function log(msg) {
    console.log(`Discord translate: ${msg}`);
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function stripQuotes(s) {
    return String(s || "").trim().replace(/^"|"$/g, "").trim();
  }

  function isUnexpandedPlaceholder(s) {
    return /^\{\{\{.*\}\}\}$/.test(s);
  }

  function parseBool(raw, defaultVal) {
    const cleaned = stripQuotes(raw).toLowerCase();
    if (!cleaned || isUnexpandedPlaceholder(cleaned)) return defaultVal;
    if (["true", "1", "on", "yes"].includes(cleaned)) return true;
    if (["false", "0", "off", "no"].includes(cleaned)) return false;
    return defaultVal;
  }

  const BAIDU_PLACEHOLDER = "自行申请并填写";

  function parseBaiduCred(enabledRaw, appidRaw, secretRaw) {
    if (!parseBool(enabledRaw, false)) return null;
    const appid = stripQuotes(appidRaw);
    const secret = stripQuotes(secretRaw);
    if (
      !appid ||
      !secret ||
      appid === BAIDU_PLACEHOLDER ||
      secret === BAIDU_PLACEHOLDER ||
      isUnexpandedPlaceholder(appid) ||
      isUnexpandedPlaceholder(secret)
    ) {
      return null;
    }
    return { appid, secret };
  }

  // 读取模块参数：翻译条目数量|翻译目标语言|百度翻译|翻译账户|翻译密钥|译文在前（兼容仅传前 2 项的老格式）
  const rawArg = typeof $argument === "string" ? $argument.trim() : "";
  let rawArgs = [];
  if (rawArg) {
    rawArgs = rawArg.split("|");
  } else if (
    _isQuanX &&
    typeof $environment !== "undefined" &&
    $environment &&
    typeof $environment.sourcePath === "string"
  ) {
    const hashIdx = $environment.sourcePath.indexOf("#");
    if (hashIdx >= 0) {
      let frag = $environment.sourcePath.slice(hashIdx + 1);
      let decodedWhole = false;
      if (!frag.includes("|") && /%7c/i.test(frag)) {
        try {
          frag = decodeURIComponent(frag);
          decodedWhole = true;
        } catch (_) {}
      }
      rawArgs = frag.split("|").map((s) => {
        if (decodedWhole) return s;
        try {
          return decodeURIComponent(s);
        } catch (_) {
          return s;
        }
      });
    }
  }
  const parsedCount = Number(stripQuotes(rawArgs[0]));
  const MAX_TRANSLATE_COUNT =
    Number.isInteger(parsedCount) && parsedCount > 0
      ? Math.min(parsedCount, 1000)
      : DEFAULT_TRANSLATE_COUNT;

  const targetRaw = stripQuotes(rawArgs[1]);
  const TARGET_LANGUAGE =
    targetRaw && !isUnexpandedPlaceholder(targetRaw) && /^[a-zA-Z0-9-]+$/.test(targetRaw)
      ? targetRaw
      : DEFAULT_TARGET_LANGUAGE;

  const BAIDU_CRED = parseBaiduCred(rawArgs[2], rawArgs[3], rawArgs[4]);
  const TRANSLATION_FIRST = parseBool(rawArgs[5], false);
  const IS_CHINESE_TARGET = TARGET_LANGUAGE.toLowerCase().startsWith("zh");

  const LANGUAGE_FLAGS = {
    "zh-CN": "🇨🇳",
    "zh-Hans": "🇨🇳",
    "zh-SG": "🇸🇬",
    "zh-TW": "🇹🇼",
    "zh-Hant": "🇹🇼",
    "zh-HK": "🇭🇰",
    "en": "🇺🇸",
    "en-US": "🇺🇸",
    "en-GB": "🇬🇧",
    "en-AU": "🇦🇺",
    "en-CA": "🇨🇦",
    "ja": "🇯🇵",
    "ko": "🇰🇷",
    "fr": "🇫🇷",
    "fr-CA": "🇨🇦",
    "de": "🇩🇪",
    "es": "🇪🇸",
    "es-MX": "🇲🇽",
    "pt": "🇧🇷",
    "pt-BR": "🇧🇷",
    "pt-PT": "🇵🇹",
    "ru": "🇷🇺",
    "it": "🇮🇹",
    "nl": "🇳🇱",
    "pl": "🇵🇱",
    "tr": "🇹🇷",
    "th": "🇹🇭",
    "vi": "🇻🇳",
    "id": "🇮🇩",
    "ms": "🇲🇾",
    "ar": "🇸🇦",
    "hi": "🇮🇳",
    "uk": "🇺🇦",
    "sv": "🇸🇪",
    "da": "🇩🇰",
    "no": "🇳🇴",
    "fi": "🇫🇮",
    "cs": "🇨🇿",
    "el": "🇬🇷",
    "he": "🇮🇱",
    "ro": "🇷🇴",
    "hu": "🇭🇺",
  };
  const TRANSLATE_FLAG = LANGUAGE_FLAGS[TARGET_LANGUAGE] || "🌐";

  function remainingMs() {
    return TIME_BUDGET_MS - (Date.now() - START_TIME);
  }

  function requestTimeoutSec() {
    const rem = remainingMs();
    if (rem <= 500) return 1;
    return Math.min(4, Math.max(1, Math.ceil(rem / 1000)));
  }

  // ================= 持久化冷却与消息级缓存 =================
  function readStoreJson(key, fallback) {
    try {
      const raw = _store.read(key);
      if (!raw) return fallback;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : fallback;
    } catch (_) {
      return fallback;
    }
  }

  function writeStoreJson(key, val) {
    try {
      _store.write(JSON.stringify(val), key);
    } catch (_) {}
  }

  function readCooldownMap() {
    const map = readStoreJson(COOLDOWN_KEY, {});
    const now = Date.now();
    let changed = false;
    for (const k of Object.keys(map)) {
      if (!map[k] || map[k] <= now) {
        delete map[k];
        changed = true;
      }
    }
    if (changed) writeStoreJson(COOLDOWN_KEY, map);
    return map;
  }

  function markCooldown(engineName, durationMs = COOLDOWN_MS) {
    const map = readCooldownMap();
    map[engineName] = Date.now() + durationMs;
    writeStoreJson(COOLDOWN_KEY, map);
  }

  function readCacheMap() {
    const map = readStoreJson(CACHE_KEY, {});
    const now = Date.now();
    let changed = false;
    for (const k of Object.keys(map)) {
      const entry = map[k];
      if (!entry || typeof entry.t !== "string" || !entry.ts || now - entry.ts > CACHE_TTL_MS) {
        delete map[k];
        changed = true;
      }
    }
    if (changed) writeStoreJson(CACHE_KEY, map);
    return map;
  }

  function writeCacheMap(map) {
    const keys = Object.keys(map);
    if (keys.length > CACHE_MAX_ENTRIES) {
      keys.sort((a, b) => (map[a]?.ts || 0) - (map[b]?.ts || 0));
      const removeCount = keys.length - CACHE_MAX_ENTRIES;
      for (let i = 0; i < removeCount; i++) {
        delete map[keys[i]];
      }
    }
    writeStoreJson(CACHE_KEY, map);
  }

  // ================= Discord 语法占位符保护 =================
  const PROTECTED_PATTERNS = [
    /```[\s\S]*?```/g,                  // 多行代码块
    /`[^`\n]+`/g,                       // 行内代码
    /https?:\/\/[^\s<>()]+/g,           // URL 链接
    /<@&?!?\d+>/g,                      // @user / @role
    /<#\d+>/g,                          // #channel
    /<a?:[a-zA-Z0-9_]+:\d+>/g,          // 自定义表情 <:name:id> / <a:name:id>
  ];

  function protectSyntax(text) {
    const tokens = [];
    let out = String(text || "");
    for (const re of PROTECTED_PATTERNS) {
      re.lastIndex = 0;
      out = out.replace(re, (match) => {
        const idx = tokens.length;
        tokens.push(match);
        return `[[D${idx}]]`;
      });
    }
    return { protectedText: out, tokens };
  }

  function restoreSyntax(text, tokens) {
    if (!tokens || tokens.length === 0) return String(text || "");
    // 容错：引擎偶尔会把占位符改成小写、加空格或转成全角括号
    const re = /[[\[【［]\s*[\[【［]\s*[dD]\s*(\d+)\s*[\]】］]\s*[\]】］]/g;
    return String(text || "").replace(re, (full, idxStr) => {
      const idx = Number(idxStr);
      return Number.isInteger(idx) && idx >= 0 && idx < tokens.length ? tokens[idx] : full;
    });
  }

  function stripProtectedPlaceholders(protectedText) {
    return String(protectedText || "").replace(/\[\[D\d+\]\]/g, "");
  }

  function hasTranslatableContent(plainText) {
    // 仅含空白、标点或纯 emoji 时跳过，避免浪费翻译配额
    const stripped = String(plainText || "").replace(/[\s\p{P}\p{S}]+/gu, "");
    return stripped.length > 0;
  }

  function shouldTranslateMessage(content) {
    if (typeof content !== "string") return null;
    const trimmed = content.trim();
    if (trimmed.length <= 1) return null;
    const { protectedText, tokens } = protectSyntax(trimmed);
    const plain = stripProtectedPlaceholders(protectedText);
    if (!hasTranslatableContent(plain)) return null;
    if (IS_CHINESE_TARGET) {
      const zhCount = (plain.match(/[\u4e00-\u9fa5]/g) || []).length;
      const plainLen = plain.replace(/\s+/g, "").length;
      if (plainLen > 0 && zhCount / plainLen >= 0.4) return null;
    }
    return { original: trimmed, protectedText, tokens };
  }

  // ================= 文本格式化 =================
  function formatTranslation(orig, translatedText) {
    const t = String(translatedText || "").trim();
    if (!t || t === orig.trim()) return orig;
    let flagAdded = false;
    const formatted = t
      .split(/\r?\n/)
      .map((line) => {
        if (!line.trim()) return "";
        const prefix = flagAdded ? "" : `${TRANSLATE_FLAG}：`;
        flagAdded = true;
        return `> ${prefix}**${line}**`;
      })
      .join("\n");
    return TRANSLATION_FIRST ? `${formatted}\n${orig}` : `${orig}\n${formatted}`;
  }

  // ================= 分片与语种辅助 =================
  function splitChunks(items, maxChars, maxItems) {
    const chunks = [];
    let current = [];
    let currentLen = 0;
    for (let i = 0; i < items.length; i++) {
      const len = items[i].text.length;
      if (current.length > 0 && (currentLen + len + 1 > maxChars || current.length >= maxItems)) {
        chunks.push(current);
        current = [];
        currentLen = 0;
      }
      current.push(items[i]);
      currentLen += len + 1;
    }
    if (current.length > 0) chunks.push(current);
    return chunks;
  }

  function detectTransmartSrcLang(texts) {
    const sample = texts.slice(0, 5).join(" ");
    if (/[\u3040-\u30ff]/.test(sample)) return "ja";
    if (/[\uac00-\ud7af]/.test(sample)) return "ko";
    if (/[\u0400-\u04ff]/.test(sample)) return "ru";
    if (/[\u4e00-\u9fa5]/.test(sample)) return "zh";
    return "en";
  }

  function normalizeBaiduLang(lang) {
    const lower = (lang || "zh-CN").toLowerCase().replace("_", "-");
    const map = {
      "zh-hans": "zh",
      "zh-cn": "zh",
      "zh-sg": "zh",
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

  function normalizeTransmartLang(lang) {
    const lower = (lang || "zh-CN").toLowerCase().replace("_", "-");
    if (lower.startsWith("zh")) return "zh";
    return lower.split("-")[0];
  }

  // ================= 五级翻译引擎 =================
  // 1) 百度官方翻译 API（选填）
  async function requestBaidu(texts, retried = false) {
    const q = texts.join("\n");
    const salt = String(Date.now()) + String(Math.floor(Math.random() * 1000));
    const sign = md5(BAIDU_CRED.appid + q + salt + BAIDU_CRED.secret);
    const to = normalizeBaiduLang(TARGET_LANGUAGE);
    const body =
      `q=${encodeURIComponent(q)}&from=auto&to=${encodeURIComponent(to)}` +
      `&appid=${encodeURIComponent(BAIDU_CRED.appid)}&salt=${salt}&sign=${sign}`;

    const res = await new Promise((resolve) => {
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
              const code = String(parsed.error_code);
              return resolve({ ok: false, status: `baidu_${code}`, errorCode: code, lines: [] });
            }
            const lines = (parsed.trans_result || []).map((item) => item.dst || "");
            if (lines.length !== texts.length) {
              return resolve({ ok: false, status: "line_mismatch", lines: [] });
            }
            resolve({ ok: true, status, lines });
          } catch (_) {
            resolve({ ok: false, status: "parse_error", lines: [] });
          }
        }
      );
    });

    if (!res.ok && res.errorCode === "54003" && !retried && remainingMs() > 2500) {
      log("baidu 54003 QPS limit, retry in 1.1s");
      await sleep(1100);
      return requestBaidu(texts, true);
    }
    return res;
  }

  // 2) 微软 Edge 免 Token 数组接口
  function requestEdge(texts) {
    return new Promise((resolve) => {
      const to = encodeURIComponent(TARGET_LANGUAGE);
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

  // 3) 腾讯 TranSmart 免 Key 数组接口
  function requestTransmart(texts) {
    return new Promise((resolve) => {
      const src = detectTransmartSrcLang(texts);
      const dst = normalizeTransmartLang(TARGET_LANGUAGE);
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

  // 4) Google GTX (POST + 行数校验)
  function requestGoogleGtx(texts) {
    return new Promise((resolve) => {
      _httpPost(
        {
          url: `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(
            TARGET_LANGUAGE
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
            // Google 偶发在末尾多加一个换行
            if (lines.length === texts.length + 1 && lines[lines.length - 1] === "") {
              lines.pop();
            }
            if (lines.length !== texts.length) {
              return resolve({ ok: false, status: "line_mismatch", lines: [] });
            }
            resolve({ ok: true, status, lines });
          } catch (_) {
            resolve({ ok: false, status: "parse_error", lines: [] });
          }
        }
      );
    });
  }

  // 5) Google Dict (POST + 行数校验)
  function requestGoogleDict(texts) {
    return new Promise((resolve) => {
      _httpPost(
        {
          url: `https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=auto&tl=${encodeURIComponent(
            TARGET_LANGUAGE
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
            if (lines.length === texts.length + 1 && lines[lines.length - 1] === "") {
              lines.pop();
            }
            if (lines.length !== texts.length) {
              return resolve({ ok: false, status: "line_mismatch", lines: [] });
            }
            resolve({ ok: true, status, lines });
          } catch (_) {
            resolve({ ok: false, status: "parse_error", lines: [] });
          }
        }
      );
    });
  }

  // ================= 多级回退 + 部分成功保留 =================
  async function translateWithFallback(pendingItems) {
    const engines = [];
    if (BAIDU_CRED) {
      engines.push({ name: "baidu", maxChars: 1800, maxItems: 30, fn: requestBaidu });
    }
    engines.push(
      { name: "edge", maxChars: 2400, maxItems: 40, fn: requestEdge },
      { name: "transmart", maxChars: 1800, maxItems: 30, fn: requestTransmart },
      { name: "google-gtx", maxChars: 1800, maxItems: 25, fn: requestGoogleGtx },
      { name: "google-dict", maxChars: 1800, maxItems: 25, fn: requestGoogleDict }
    );

    const cooldownMap = readCooldownMap();
    const activeEngines = engines.filter((e) => !cooldownMap[e.name]);
    const bypassCooldown = activeEngines.length === 0;
    const candidateEngines = bypassCooldown ? engines : activeEngines;
    if (bypassCooldown) {
      log("all engines in cooldown, bypassing cooldown");
    }

    const results = new Array(pendingItems.length).fill(null);
    const engineHits = {};

    for (const engine of candidateEngines) {
      if (remainingMs() <= 500) break;
      const unresolved = [];
      for (let i = 0; i < pendingItems.length; i++) {
        if (results[i] === null) {
          unresolved.push({ pos: i, text: pendingItems[i].protectedText });
        }
      }
      if (unresolved.length === 0) break;

      const chunks = splitChunks(unresolved, engine.maxChars, engine.maxItems);
      for (const chunk of chunks) {
        if (remainingMs() <= 500) break;
        const texts = chunk.map((c) => c.text);
        const res = await engine.fn(texts);
        if (!res.ok) {
          const isLongBaidu =
            engine.name === "baidu" && res.errorCode && BAIDU_LONG_ERROR_CODES.has(res.errorCode);
          const cdMs = isLongBaidu ? BAIDU_LONG_COOLDOWN_MS : COOLDOWN_MS;
          markCooldown(engine.name, cdMs);
          log(`cooldown ${engine.name} (${isLongBaidu ? "60m" : "15m"}) reason=${res.status}`);
          break; // 当前引擎切下一个引擎；已完成分片结果保留在 results 中
        }
        let chunkHits = 0;
        for (let k = 0; k < chunk.length; k++) {
          const line = res.lines[k];
          if (typeof line === "string" && line.trim()) {
            results[chunk[k].pos] = restoreSyntax(line.trim(), pendingItems[chunk[k].pos].tokens);
            chunkHits++;
          }
        }
        if (chunkHits > 0) {
          engineHits[engine.name] = (engineHits[engine.name] || 0) + chunkHits;
        }
      }
    }

    const hitSummary = Object.keys(engineHits)
      .map((name) => `${name}=${engineHits[name]}`)
      .join(", ");
    const totalDone = results.filter((r) => r !== null).length;
    log(`done ${totalDone}/${pendingItems.length}${hitSummary ? " [" + hitSummary + "]" : ""}`);
    return results;
  }

  // ================= 纯 JS MD5（百度翻译签名） =================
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

  // ================= 主流程 =================
  async function main() {
    const body = $response.body;
    if (!body) return $done({});

    let messages;
    try {
      messages = JSON.parse(body);
    } catch (_) {
      return $done({});
    }
    if (!Array.isArray(messages) || messages.length === 0) return $done({});

    const cacheMap = readCacheMap();
    const pending = [];
    let cacheHits = 0;
    let selected = 0;

    for (let i = 0; i < messages.length && selected < MAX_TRANSLATE_COUNT; i++) {
      const msg = messages[i];
      if (!msg) continue;
      const checked = shouldTranslateMessage(msg.content);
      if (!checked) continue;
      selected++;

      const cacheKey = msg.id ? `${TARGET_LANGUAGE}:${msg.id}` : "";
      if (cacheKey && cacheMap[cacheKey]) {
        const cachedText = cacheMap[cacheKey].t;
        messages[i].content = formatTranslation(msg.content, cachedText);
        cacheHits++;
        continue;
      }

      pending.push({
        index: i,
        cacheKey,
        originalContent: msg.content,
        protectedText: checked.protectedText,
        tokens: checked.tokens,
      });
    }

    if (cacheHits > 0) {
      log(`cache hit ${cacheHits}/${selected}`);
    }

    if (pending.length === 0) {
      return cacheHits > 0 ? $done({ body: JSON.stringify(messages) }) : $done({});
    }

    const translated = await translateWithFallback(pending);
    let updated = cacheHits > 0;
    let cacheDirty = false;
    const now = Date.now();

    for (let i = 0; i < pending.length; i++) {
      const t = translated[i];
      if (!t) continue;
      const item = pending[i];
      messages[item.index].content = formatTranslation(item.originalContent, t);
      updated = true;
      if (item.cacheKey) {
        cacheMap[item.cacheKey] = { t, ts: now };
        cacheDirty = true;
      }
    }

    if (cacheDirty) writeCacheMap(cacheMap);
    return updated ? $done({ body: JSON.stringify(messages) }) : $done({});
  }

  main().catch((err) => {
    log(`error: ${err?.message || err}`);
    $done({});
  });
})();
