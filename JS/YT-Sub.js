/**
 * Shadowrocket YouTube timedtext Google 双语翻译 v3
 * 兼容：srv3 / xml & json3，免 Token 直连 Google 翻译接口
 */

const TARGET_LANG = "zh-Hans";
const CHUNK_SIZE = 30;       // 每片合并条数（控制在 1500 字符内防截断）
const MAX_CONCURRENCY = 3;   // 最大并发分片数

!(async () => {
  const url = $request?.url || "";
  const rawBody = $response?.body;
  if (!rawBody) return $done({});

  const trimmed = rawBody.trim();
  console.log(`[YT-Sub] 命中请求: ${url.slice(0, 80)}... | 长度: ${rawBody.length}`);

  let newBody = null;
  if (trimmed.startsWith("{")) {
    console.log("[YT-Sub] 识别格式: json3");
    newBody = await handleJson3(rawBody);
  } else if (trimmed.startsWith("<")) {
    console.log("[YT-Sub] 识别格式: srv3 / xml");
    newBody = await handleXml(rawBody);
  } else {
    console.log("[YT-Sub] 未知格式，透传放行");
  }

  $done(newBody ? { body: newBody } : {});
})().catch((err) => {
  console.log(`[YT-Sub] 运行异常: ${err}`);
  $done({});
});

// ================= 1. 处理 srv3 / xml 格式 =================

async function handleXml(xml) {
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

  console.log(`[YT-Sub] XML 提取有效字幕条数: ${matches.length}`);
  if (matches.length === 0) return null;

  const translated = await translateAll(matches.map((item) => item.text));
  if (!translated) return null;

  let result = xml;
  for (let i = matches.length - 1; i >= 0; i--) {
    const item = matches[i];
    const trans = translated[i];
    if (!trans) continue;

    const bilingual = `${encodeXml(item.text)}\n${encodeXml(trans)}`;
    const replacement = `<${item.tag}${item.attrs}>${bilingual}</${item.tag}>`;
    result = result.slice(0, item.start) + replacement + result.slice(item.end);
  }

  console.log("[YT-Sub] XML 双语回填完成");
  return result;
}

// ================= 2. 处理 json3 格式 =================

async function handleJson3(rawBody) {
  let data;
  try {
    data = JSON.parse(rawBody);
  } catch (e) {
    return null;
  }
  if (!Array.isArray(data.events)) return null;

  const targets = [];
  data.events.forEach((ev, idx) => {
    if (!Array.isArray(ev.segs)) return;
    const text = ev.segs.map((s) => s.utf8 || "").join("").replace(/\s+/g, " ").trim();
    if (text) targets.push({ idx, text });
  });

  console.log(`[YT-Sub] JSON3 提取有效字幕条数: ${targets.length}`);
  if (targets.length === 0) return null;

  const translated = await translateAll(targets.map((t) => t.text));
  if (!translated) return null;

  targets.forEach((target, i) => {
    if (translated[i]) {
      data.events[target.idx].segs = [{ utf8: `${target.text}\n${translated[i]}` }];
    }
  });

  console.log("[YT-Sub] JSON3 双语回填完成");
  return JSON.stringify(data);
}

// ================= 3. Google 免费翻译调度 =================

async function translateAll(texts) {
  const chunks = [];
  for (let i = 0; i < texts.length; i += CHUNK_SIZE) {
    chunks.push(texts.slice(i, i + CHUNK_SIZE));
  }

  const results = new Array(chunks.length);
  for (let i = 0; i < chunks.length; i += MAX_CONCURRENCY) {
    const batch = chunks.slice(i, i + MAX_CONCURRENCY);
    const batchRes = await Promise.all(
      batch.map((chunk) => translateBatchGoogle(chunk))
    );
    batchRes.forEach((res, idx) => {
      results[i + idx] = res;
    });
  }

  const flat = [];
  for (let i = 0; i < chunks.length; i++) {
    const chunkRes = results[i];
    for (let j = 0; j < chunks[i].length; j++) {
      flat.push(chunkRes?.[j] || "");
    }
  }
  return flat;
}

function translateBatchGoogle(texts) {
  return new Promise((resolve) => {
    // 用换行符拼接批量提交，Google 翻译会严格保留换行结构
    const joined = texts.join("\n");
    $httpClient.post(
      {
        url: `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${TARGET_LANG}&dt=t`,
        headers: {
          "Content-Type": "application/x-www-form-urlencoded;charset=utf-8",
          "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15",
        },
        body: `q=${encodeURIComponent(joined)}`,
      },
      (err, resp, data) => {
        if (err || resp?.status !== 200 || !data) {
          console.log(`[YT-Sub] Google 翻译失败: ${err || resp?.status}`);
          return resolve(null);
        }
        try {
          const parsed = JSON.parse(data);
          const fullTrans = (parsed[0] || []).map((seg) => seg[0] || "").join("");
          resolve(fullTrans.split("\n"));
        } catch (e) {
          console.log(`[YT-Sub] Google 响应解析失败: ${e}`);
          resolve(null);
        }
      }
    );
  });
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
