const POSTS_PER_CRON_RUN = 1;

// Optional env variable BLOG_GAP_MINUTES: minimum gap between two blog posts (cron only).
// Example: 360 = at least 6 hours after the last post on Blogger. Default 0 = no gap check.
export default {
  // Visiting the URL publishes only 1 post (for testing, no gap check).
  async fetch(request, env) {
    return await generateAndPublish(env, getTopicTitle(), { checkGap: false });
  },
  // Cron run publishes POSTS_PER_CRON_RUN posts, each with a different topic.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runBatch(env));
  }
}

async function runBatch(env) {
  console.log(`CRON start: ${new Date().toISOString()}`);
  try {
    const topics = pickDistinctTopics(POSTS_PER_CRON_RUN);
    for (const topic of topics) {
      const res = await generateAndPublish(env, topic, { checkGap: true });
      const out = await res.text();
      let data = {};
      try { data = JSON.parse(out); } catch (e) {}

      if (data.status === "skipped") {
        // "no new blog post" or "gap not over yet"
        console.log(`CRON result: ${data.reason}`);
      } else if (res.ok && data.status === "success") {
        console.log(`CRON result: ${out}`);
        console.log(`BLOG POST OK: ${data.published_title} -> ${data.post_url}`);
      } else {
        console.log(`CRON result: ${out}`);
        console.error(`BLOG POST FAILED: ${data.error || out}`);
      }
    }
  } catch (e) {
    console.error(`CRON ERROR: ${e && e.stack ? e.stack : e}`);
  }
}

// Fixed nature/travel topic pool (GNews removed so posts always stay on-topic).
// Add or remove topics anytime.
const TOPICS = [
  "a breathtaking waterfall in India that most tourists don't know about",
  "a hidden valley in the Himalayas perfect for trekking",
  "an unexplored hill station in North East India",
  "a mysterious cave system in India worth visiting",
  "a stunning lake in India surrounded by mountains",
  "an offbeat beach destination in India",
  "a lesser-known wildlife sanctuary in India",
  "a scenic road trip route through the Western Ghats",
  "a breathtaking natural wonder outside India, like a waterfall, canyon, or fjord",
  "an ancient forest or national park known for biodiversity",
  "a high-altitude trek in Uttarakhand or Himachal Pradesh",
  "a spectacular river gorge or canyon in India",
  "a serene backwater or wetland destination in India",
  "a desert landscape with unique natural formations",
  "a volcanic landscape or hot spring destination",
  "a beautiful alpine meadow or bugyal in the Indian Himalayas",
  "a lesser-known national park in Central India known for tigers or birds",
  "a spectacular sunrise or sunset viewpoint in the mountains",
  "a glacier or snow-covered destination worth visiting",
  "a coastal cliff or island destination with pristine nature",
];

function getTopicTitle() {
  return TOPICS[Math.floor(Math.random() * TOPICS.length)];
}

function pickDistinctTopics(n) {
  const pool = [...TOPICS];
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool.slice(0, n);
}

// Gemini sometimes returns 503/429/524 (temporary overload or timeout). Retry a few times,
// and fall back to the lighter flash-lite model if the main model keeps failing.
// opts: { schema } -> JSON mode with schema, otherwise plain text. { maxTokens }.
const META_SCHEMA = {
  type: "OBJECT",
  properties: {
    title: { type: "STRING" },
    meta_description: { type: "STRING" },
    place_name: { type: "STRING" },
    labels: { type: "ARRAY", items: { type: "STRING" } },
    image_query: { type: "STRING" },
  },
  required: ["title", "meta_description", "place_name", "labels", "image_query"],
};

async function callGeminiWithRetry(env, prompt, opts = {}) {
  const models = ["gemini-3.5-flash", "gemini-3.5-flash-lite"];
  let lastError;

  const generationConfig = { maxOutputTokens: opts.maxTokens || 8000, temperature: 1.0 };
  if (opts.schema) {
    generationConfig.responseMimeType = "application/json";
    generationConfig.responseSchema = opts.schema;
  }

  for (const model of models) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      let retryable = false;
      try {
        const res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${env.GEMINI_KEY}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig }),
          }
        );
        // Read as text first: timeouts like "error code: 524" are NOT JSON.
        const rawBody = await res.text();
        let data;
        try {
          data = JSON.parse(rawBody);
        } catch (e) {
          data = { error: { code: res.status, message: `Non-JSON response (HTTP ${res.status}): ${rawBody.slice(0, 200)}` } };
          retryable = true;
        }
        const parts = data.candidates?.[0]?.content?.parts || [];
        const text = parts.filter((p) => !p.thought).map((p) => p.text || "").join("");
        if (res.ok && text) {
          return { text, finishReason: data.candidates?.[0]?.finishReason };
        }
        lastError = data;
        if (res.status >= 500 || data.error?.code === 503 || data.error?.code === 429) retryable = true;
      } catch (e) {
        lastError = { error: { message: `Gemini fetch failed: ${e.message}` } };
        retryable = true;
      }
      if (retryable) {
        await new Promise((r) => setTimeout(r, 2000 * attempt));
        continue;
      }
      break; // other error, no point retrying this model
    }
  }
  return { error: lastError };
}

// ---------- ARTICLE WRITER (3 short requests in parallel = no timeout, still 2000+ words) ----------
// Each part has a minimum word count. The minimums add up to MORE than 2000 words,
// so if every part passes, the article is always 2000+ words.
const ARTICLE_PARTS = [
  {
    min: 680, target: 850,
    sections: "1) Introduction (hook the reader, why this place is special); 2) Location and How to Reach (by air, rail, road, nearest town, distances); 3) Best Time to Visit (season by season, weather, what to avoid)",
  },
  {
    min: 760, target: 950,
    sections: "1) Top Attractions (use several <h3> sub-items, each with its own detailed paragraph); 2) Things to Do (activities, treks, photography, wildlife, experiences); 3) Hidden Gems and Offbeat Tips",
  },
  {
    min: 800, target: 1000,
    sections: "1) Local Culture and Food; 2) Where to Stay (types of stays, areas, booking advice); 3) Budget and Packing Tips; 4) Safety and Responsible Travel; 5) Conclusion",
  },
];

const countWords = (html) => String(html || "").replace(/<[^>]*>/g, " ").split(/\s+/).filter(Boolean).length;

async function writeArticlePart(env, meta, angle, part, index) {
  let lastInfo = "";
  for (let attempt = 1; attempt <= 3; attempt++) {
    const note = attempt > 1 ? ` The previous attempt was too short (${lastInfo}). Be much more detailed and write at least ${part.target} words.` : "";
    const prompt = `You are writing PART ${index + 1} of ${ARTICLE_PARTS.length} of one long English travel blog article about "${meta.place_name}" (post title: "${meta.title}"). Writing angle: ${angle}.
Write ONLY these sections, each as an <h2> heading followed by rich, detailed <p> paragraphs: ${part.sections}.
Rules: write at least ${part.target} words in this part (the full article must be over 2000 words). Output HTML only, using <h2>, <h3>, <p>, <ul>, <li>, <strong>. No <html>, <body> or <h1> tags, no markdown code fences, no title, and no text outside the sections. Do not repeat content that belongs to other parts. Engaging, descriptive tone. Do not invent exact prices, phone numbers or timings; keep them approximate.${note}`;
    const g = await callGeminiWithRetry(env, prompt, { maxTokens: 8000 });
    if (!g.text) {
      lastInfo = `gemini error ${JSON.stringify(g.error).slice(0, 150)}`;
      continue;
    }
    if (g.finishReason && g.finishReason !== "STOP") {
      lastInfo = `finish=${g.finishReason}`;
      continue;
    }
    const html = g.text.replace(/```html|```/g, "").trim();
    const words = countWords(html);
    if (words >= part.min) return { html, words };
    lastInfo = `${words} words`;
  }
  return { html: "", words: 0, info: `part ${index + 1}: ${lastInfo}` };
}

async function writeArticle(env, meta, angle) {
  const results = await Promise.all(ARTICLE_PARTS.map((part, i) => writeArticlePart(env, meta, angle, part, i)));
  const failed = results.find((r) => !r.html);
  if (failed) return { html: "", info: failed.info };
  const html = results.map((r) => r.html).join("\n");
  const words = results.reduce((n, r) => n + r.words, 0);
  if (words < 2000) return { html: "", info: `only ${words} words` };
  return { html, words };
}

// ---------- IMAGE HELPERS ----------

const escAttr = (s) => String(s || "").replace(/"/g, "&quot;").replace(/</g, "&lt;");

// Fetch up to `count` landscape photos from Pexels for a search query.
// Returns { images, error } so a failure is never silent.
async function searchPexels(env, query, count, page) {
  try {
    const url = `https://api.pexels.com/v1/search?query=${encodeURIComponent(query)}&per_page=${count}&orientation=landscape&page=${page}`;
    const res = await fetch(url, { headers: { Authorization: (env.PEXELS_KEY || "").trim() } });
    if (!res.ok) return { images: [], error: `Pexels HTTP ${res.status}` };
    const data = await res.json();
    const images = (data.photos || [])
      .map((p) => ({
        url: p.src?.large2x || p.src?.large || "",
        alt: p.alt || "",
        photographer: p.photographer || "Pexels",
        pageUrl: p.url || "https://www.pexels.com",
      }))
      .filter((i) => i.url);
    return { images, error: null };
  } catch (e) {
    return { images: [], error: `Pexels fetch failed: ${e.message}` };
  }
}

// Re-host a Pexels image on ImgBB (ImgBB downloads it from the URL itself).
// If ImgBB fails, the caller keeps the original Pexels URL so the post never loses its image.
async function uploadToImgBB(env, imageUrl) {
  try {
    const key = (env.IMGBB_KEY || "").trim();
    if (!key) return { url: null, error: "IMGBB_KEY missing" };
    const form = new FormData();
    form.append("image", imageUrl);
    const res = await fetch(`https://api.imgbb.com/1/upload?key=${encodeURIComponent(key)}`, { method: "POST", body: form });
    const data = await res.json().catch(() => ({}));
    const url = data?.data?.url || data?.data?.display_url;
    if (!res.ok || !url) return { url: null, error: `ImgBB HTTP ${res.status}` };
    return { url, error: null };
  } catch (e) {
    return { url: null, error: `ImgBB failed: ${e.message}` };
  }
}

async function hostImagesOnImgBB(env, images) {
  let uploaded = 0;
  let lastError = null;
  const hosted = await Promise.all(
    images.map(async (img) => {
      const { url, error } = await uploadToImgBB(env, img.url);
      if (url) { uploaded++; return { ...img, url }; }
      lastError = error;
      return img; // fallback: keep Pexels URL
    })
  );
  return { images: hosted, uploaded, error: lastError };
}

// Image search order (most accurate first):
// 1) the real place name (e.g. "Kumta Beach Karnataka") so the photos match the destination,
// 2) the generic scenery phrase from Gemini, 3) a safe "nature landscape" fallback.
// Generic phrases alone ("coastal trek") were returning unrelated photos (e.g. a temple).
async function getImagesForPost(env, imageQuery, count, placeName) {
  const parts = String(placeName || "").split(",").map((x) => x.trim()).filter(Boolean);
  const placeShort = parts[0] || "";
  const placeState = parts.slice(0, 2).join(" ");
  const attempts = [
    { q: placeState, page: 1 },
    { q: placeShort, page: 1 },
    { q: imageQuery, page: 1 },
    { q: imageQuery, page: 2 },
    { q: "nature landscape", page: Math.floor(Math.random() * 10) + 1 },
    { q: "nature landscape", page: 1 },
  ];
  const tried = new Set();
  let lastError = null;
  for (const a of attempts) {
    if (!a.q) continue;
    const key = a.q + "|" + a.page;
    if (tried.has(key)) continue;
    tried.add(key);
    const { images, error } = await searchPexels(env, a.q, count, a.page);
    if (images.length) {
      const hosted = await hostImagesOnImgBB(env, images);
      const host = hosted.uploaded === images.length
        ? "imgbb ok"
        : `imgbb ${hosted.uploaded}/${images.length}${hosted.error ? " (" + hosted.error + ")" : ""}`;
      return { images: hosted.images, status: `ok (query: ${a.q}, ${host})` };
    }
    if (error) lastError = error;
  }
  return { images: [], status: lastError || "no images found" };
}

function figureHtml(img, fallbackAlt) {
  const alt = escAttr(img.alt || fallbackAlt);
  return `<figure style="margin:24px 0;text-align:center;"><img src="${img.url}" alt="${alt}" loading="lazy" style="width:100%;max-width:100%;border-radius:8px;"/><figcaption style="font-size:12px;color:#777;margin-top:6px;">Photo by <a href="${img.pageUrl}" target="_blank" rel="nofollow noopener">${escAttr(img.photographer)}</a> on Pexels</figcaption></figure>`;
}

// Blogger-standard image markup for the FIRST image in the post.
// Blogger and most themes pick the first <img> in the post body as the
// post thumbnail (homepage, label pages, related posts, social previews).
function thumbnailHtml(img, alt) {
  const safeAlt = escAttr(alt || img.alt);
  return `<div class="separator" style="clear:both;text-align:center;margin-bottom:16px;"><a href="${img.url}" style="margin-left:1em;margin-right:1em;"><img border="0" src="${img.url}" alt="${safeAlt}" title="${safeAlt}" style="width:100%;max-width:100%;border-radius:8px;"/></a></div><p style="font-size:12px;color:#777;text-align:center;margin-top:-8px;">Photo by <a href="${img.pageUrl}" target="_blank" rel="nofollow noopener">${escAttr(img.photographer)}</a> on Pexels</p>`;
}

// Insert images after the 2nd, 4th and 6th <h2> section of the article.
function injectInlineImages(articleHtml, images, fallbackAlt) {
  if (!images.length) return articleHtml;
  const sections = articleHtml.split(/(?=<h2)/i);
  const slots = [1, 3, 5];
  let out = "";
  let idx = 0;
  sections.forEach((section, i) => {
    out += section;
    if (slots.includes(i) && idx < images.length) {
      out += figureHtml(images[idx++], fallbackAlt);
    }
  });
  return out;
}

// ---------- MAIN ----------

// Location map for the post.
// 1) With GEOAPIFY_KEY secret: Geoapify geocoding + static map image (free plan, no JS needed).
// 2) Fallback (no key / any error): keyless Google Maps embed.
async function mapHtml(env, placeName) {
  const place = String(placeName || "").trim();
  if (!place) return "";
  const safe = place.replace(/"/g, "");
  const gLink = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(place)}`;
  const key = (env.GEOAPIFY_KEY || "").trim();

  if (key) {
    try {
      const geo = await fetch(`https://api.geoapify.com/v1/geocode/search?text=${encodeURIComponent(place)}&limit=1&format=json&apiKey=${encodeURIComponent(key)}`);
      const gd = await geo.json();
      const r = gd.results && gd.results[0];
      if (geo.ok && r && typeof r.lat === "number" && typeof r.lon === "number") {
        const img = `https://maps.geoapify.com/v1/staticmap?style=osm-bright&width=800&height=420&center=lonlat:${r.lon},${r.lat}&zoom=9&marker=lonlat:${r.lon},${r.lat};type:awesome;color:%23e53935;size:large&apiKey=${encodeURIComponent(key)}`;
        return `<h2>Location Map: ${safe}</h2><div style="margin:20px 0;text-align:center"><a href="${gLink}" target="_blank" rel="noopener"><img src="${img}" alt="Map of ${safe}" style="width:100%;max-width:800px;border-radius:10px" loading="lazy"></a><p><a href="${gLink}" target="_blank" rel="noopener">Open ${safe} in Google Maps</a></p></div>`;
      }
    } catch (e) {}
  }

  const src = `https://maps.google.com/maps?q=${encodeURIComponent(place)}&output=embed`;
  return `<h2>Location Map: ${safe}</h2><div style="margin:20px 0"><iframe width="100%" height="380" style="border:0;border-radius:10px" loading="lazy" allowfullscreen referrerpolicy="no-referrer-when-downgrade" src="${src}" title="Map of ${safe}"></iframe></div>`;
}

// ---------- NO-REPEAT HELPERS ----------

const REGIONS = [
  "Kerala", "Karnataka", "Tamil Nadu", "Andhra Pradesh", "Telangana", "Maharashtra", "Goa", "Gujarat",
  "Rajasthan", "Madhya Pradesh", "Chhattisgarh", "Odisha", "West Bengal", "Sikkim", "Assam", "Meghalaya",
  "Arunachal Pradesh", "Nagaland", "Manipur", "Mizoram", "Tripura", "Uttarakhand", "Himachal Pradesh",
  "Jammu and Kashmir", "Ladakh", "Jharkhand", "Bihar", "Uttar Pradesh", "Andaman and Nicobar",
];
const ANGLES = [
  "hidden history and legends", "trekking and adventure guide", "budget travel plan", "best season and weather guide",
  "photography spots and sunrise views", "family trip itinerary", "local culture and food nearby", "offbeat facts most tourists miss",
];
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

async function getBloggerToken(env) {
  const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: env.CLIENT_ID, client_secret: env.CLIENT_SECRET, refresh_token: env.REFRESH_TOKEN, grant_type: "refresh_token" })
  });
  const tokenData = await tokenRes.json().catch(() => ({}));
  if (!tokenData.access_token) {
    throw new Error(`Token refresh failed: ${JSON.stringify(tokenData)}`);
  }
  return tokenData.access_token;
}

// Titles already published on this blog (read straight from Blogger, no KV needed).
async function getRecentTitles(env, accessToken) {
  try {
    const res = await fetch(
      `https://www.googleapis.com/blogger/v3/blogs/${env.BLOG_ID}/posts?fetchBodies=false&maxResults=100&fields=items(id,title,url,labels,published)`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    if (!res.ok) return [];
    const d = await res.json();
    return (d.items || []).filter((p) => p.title && p.url);
  } catch (e) {
    return [];
  }
}

// Auto internal links: "Read More" block with the most relevant older posts
// (same labels first, then random fill). Links come from Blogger itself, so they are always real.
function relatedPostsHtml(existing, newLabels, count) {
  if (!existing.length) return "";
  const want = new Set((newLabels || []).map((l) => String(l).toLowerCase()));
  const scored = existing.map((p) => ({
    p,
    score: (p.labels || []).filter((l) => want.has(String(l).toLowerCase())).length + Math.random() * 0.5,
  }));
  scored.sort((a, b) => b.score - a.score);
  const chosen = scored.slice(0, count).map((x) => x.p);
  const items = chosen
    .map((p) => `<li style="margin:6px 0;"><a href="${p.url}">${escAttr(p.title)}</a></li>`)
    .join("");
  rconst POSTS_PER_CRON_RUN = 1;

// Optional env variable BLOG_GAP_MINUTES: minimum gap between two blog posts (cron only).
// Example: 360 = at least 6 hours after the last post on Blogger. Default 0 = no gap check.
export default {
  // Visiting the URL publishes only 1 post (for testing, no gap check).
  async fetch(request, env) {
    return await generateAndPublish(env, getTopicTitle(), { checkGap: false });
  },
  // Cron run publishes POSTS_PER_CRON_RUN posts, each with a different topic.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runBatch(env));
  }
}

async function runBatch(env) {
  console.log(`CRON start: ${new Date().toISOString()}`);
  try {
    const topics = pickDistinctTopics(POSTS_PER_CRON_RUN);
    for (const topic of topics) {
      const res = await generateAndPublish(env, topic, { checkGap: true });
      const out = await res.text();
      let data = {};
      try { data = JSON.parse(out); } catch (e) {}

      if (data.status === "skipped") {
        // "no new blog post" or "gap not over yet"
        console.log(`CRON result: ${data.reason}`);
      } else if (res.ok && data.status === "success") {
        console.log(`CRON result: ${out}`);
        console.log(`BLOG POST OK: ${data.published_title} -> ${data.post_url}`);
      } else {
        console.log(`CRON result: ${out}`);
        console.error(`BLOG POST FAILED: ${data.error || out}`);
      }
    }
  } catch (e) {
    console.error(`CRON ERROR: ${e && e.stack ? e.stack : e}`);
  }
}

// Fixed nature/travel topic pool (GNews removed so posts always stay on-topic).
// Add or remove topics anytime.
const TOPICS = [
  "a breathtaking waterfall in India that most tourists don't know about",
  "a hidden valley in the Himalayas perfect for trekking",
  "an unexplored hill station in North East India",
  "a mysterious cave system in India worth visiting",
  "a stunning lake in India surrounded by mountains",
  "an offbeat beach destination in India",
  "a lesser-known wildlife sanctuary in India",
  "a scenic road trip route through the Western Ghats",
  "a breathtaking natural wonder outside India, like a waterfall, canyon, or fjord",
  "an ancient forest or national park known for biodiversity",
  "a high-altitude trek in Uttarakhand or Himachal Pradesh",
  "a spectacular river gorge or canyon in India",
  "a serene backwater or wetland destination in India",
  "a desert landscape with unique natural formations",
  "a volcanic landscape or hot spring destination",
  "a beautiful alpine meadow or bugyal in the Indian Himalayas",
  "a lesser-known national park in Central India known for tigers or birds",
  "a spectacular sunrise or sunset viewpoint in the mountains",
  "a glacier or snow-covered destination worth visiting",
  "a coastal cliff or island destination with pristine nature",
];

function getTopicTitle() {
  return TOPICS[Math.floor(Math.random() * TOPICS.length)];
}

function pickDistinctTopics(n) {
  const pool = [...TOPICS];
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool.slice(0, n);
}

// Gemini sometimes returns 503/429/524 (temporary overload or timeout). Retry a few times,
// and fall back to the lighter flash-lite model if the main model keeps failing.
// opts: { schema } -> JSON mode with schema, otherwise plain text. { maxTokens }.
const META_SCHEMA = {
  type: "OBJECT",
  properties: {
    title: { type: "STRING" },
    meta_description: { type: "STRING" },
    place_name: { type: "STRING" },
    labels: { type: "ARRAY", items: { type: "STRING" } },
    image_query: { type: "STRING" },
  },
  required: ["title", "meta_description", "place_name", "labels", "image_query"],
};

async function callGeminiWithRetry(env, prompt, opts = {}) {
  const models = ["gemini-3.5-flash", "gemini-3.5-flash-lite"];
  let lastError;

  const generationConfig = { maxOutputTokens: opts.maxTokens || 8000, temperature: 1.0 };
  if (opts.schema) {
    generationConfig.responseMimeType = "application/json";
    generationConfig.responseSchema = opts.schema;
  }

  for (const model of models) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      let retryable = false;
      try {
        const res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${env.GEMINI_KEY}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig }),
          }
        );
        // Read as text first: timeouts like "error code: 524" are NOT JSON.
        const rawBody = await res.text();
        let data;
        try {
          data = JSON.parse(rawBody);
        } catch (e) {
          data = { error: { code: res.status, message: `Non-JSON response (HTTP ${res.status}): ${rawBody.slice(0, 200)}` } };
          retryable = true;
        }
        const parts = data.candidates?.[0]?.content?.parts || [];
        const text = parts.filter((p) => !p.thought).map((p) => p.text || "").join("");
        if (res.ok && text) {
          return { text, finishReason: data.candidates?.[0]?.finishReason };
        }
        lastError = data;
        if (res.status >= 500 || data.error?.code === 503 || data.error?.code === 429) retryable = true;
      } catch (e) {
        lastError = { error: { message: `Gemini fetch failed: ${e.message}` } };
        retryable = true;
      }
      if (retryable) {
        await new Promise((r) => setTimeout(r, 2000 * attempt));
        continue;
      }
      break; // other error, no point retrying this model
    }
  }
  return { error: lastError };
}

// ---------- ARTICLE WRITER (3 short requests in parallel = no timeout, still 2000+ words) ----------
// Each part has a minimum word count. The minimums add up to MORE than 2000 words,
// so if every part passes, the article is always 2000+ words.
const ARTICLE_PARTS = [
  {
    min: 680, target: 850,
    sections: "1) Introduction (hook the reader, why this place is special); 2) Location and How to Reach (by air, rail, road, nearest town, distances); 3) Best Time to Visit (season by season, weather, what to avoid)",
  },
  {
    min: 760, target: 950,
    sections: "1) Top Attractions (use several <h3> sub-items, each with its own detailed paragraph); 2) Things to Do (activities, treks, photography, wildlife, experiences); 3) Hidden Gems and Offbeat Tips",
  },
  {
    min: 800, target: 1000,
    sections: "1) Local Culture and Food; 2) Where to Stay (types of stays, areas, booking advice); 3) Budget and Packing Tips; 4) Safety and Responsible Travel; 5) Conclusion",
  },
];

const countWords = (html) => String(html || "").replace(/<[^>]*>/g, " ").split(/\s+/).filter(Boolean).length;

async function writeArticlePart(env, meta, angle, part, index) {
  let lastInfo = "";
  for (let attempt = 1; attempt <= 3; attempt++) {
    const note = attempt > 1 ? ` The previous attempt was too short (${lastInfo}). Be much more detailed and write at least ${part.target} words.` : "";
    const prompt = `You are writing PART ${index + 1} of ${ARTICLE_PARTS.length} of one long English travel blog article about "${meta.place_name}" (post title: "${meta.title}"). Writing angle: ${angle}.
Write ONLY these sections, each as an <h2> heading followed by rich, detailed <p> paragraphs: ${part.sections}.
Rules: write at least ${part.target} words in this part (the full article must be over 2000 words). Output HTML only, using <h2>, <h3>, <p>, <ul>, <li>, <strong>. No <html>, <body> or <h1> tags, no markdown code fences, no title, and no text outside the sections. Do not repeat content that belongs to other parts. Engaging, descriptive tone. Do not invent exact prices, phone numbers or timings; keep them approximate.${note}`;
    const g = await callGeminiWithRetry(env, prompt, { maxTokens: 8000 });
    if (!g.text) {
      lastInfo = `gemini error ${JSON.stringify(g.error).slice(0, 150)}`;
      continue;
    }
    if (g.finishReason && g.finishReason !== "STOP") {
      lastInfo = `finish=${g.finishReason}`;
      continue;
    }
    const html = g.text.replace(/```html|```/g, "").trim();
    const words = countWords(html);
    if (words >= part.min) return { html, words };
    lastInfo = `${words} words`;
  }
  return { html: "", words: 0, info: `part ${index + 1}: ${lastInfo}` };
}

async function writeArticle(env, meta, angle) {
  const results = await Promise.all(ARTICLE_PARTS.map((part, i) => writeArticlePart(env, meta, angle, part, i)));
  const failed = results.find((r) => !r.html);
  if (failed) return { html: "", info: failed.info };
  const html = results.map((r) => r.html).join("\n");
  const words = results.reduce((n, r) => n + r.words, 0);
  if (words < 2000) return { html: "", info: `only ${words} words` };
  return { html, words };
}

// ---------- IMAGE HELPERS ----------

const escAttr = (s) => String(s || "").replace(/"/g, "&quot;").replace(/</g, "&lt;");

// Fetch up to `count` landscape photos from Pexels for a search query.
// Returns { images, error } so a failure is never silent.
async function searchPexels(env, query, count, page) {
  try {
    const url = `https://api.pexels.com/v1/search?query=${encodeURIComponent(query)}&per_page=${count}&orientation=landscape&page=${page}`;
    const res = await fetch(url, { headers: { Authorization: (env.PEXELS_KEY || "").trim() } });
    if (!res.ok) return { images: [], error: `Pexels HTTP ${res.status}` };
    const data = await res.json();
    const images = (data.photos || [])
      .map((p) => ({
        url: p.src?.large2x || p.src?.large || "",
        alt: p.alt || "",
        photographer: p.photographer || "Pexels",
        pageUrl: p.url || "https://www.pexels.com",
      }))
      .filter((i) => i.url);
    return { images, error: null };
  } catch (e) {
    return { images: [], error: `Pexels fetch failed: ${e.message}` };
  }
}

// Re-host a Pexels image on ImgBB (ImgBB downloads it from the URL itself).
// If ImgBB fails, the caller keeps the original Pexels URL so the post never loses its image.
async function uploadToImgBB(env, imageUrl) {
  try {
    const key = (env.IMGBB_KEY || "").trim();
    if (!key) return { url: null, error: "IMGBB_KEY missing" };
    const form = new FormData();
    form.append("image", imageUrl);
    const res = await fetch(`https://api.imgbb.com/1/upload?key=${encodeURIComponent(key)}`, { method: "POST", body: form });
    const data = await res.json().catch(() => ({}));
    const url = data?.data?.url || data?.data?.display_url;
    if (!res.ok || !url) return { url: null, error: `ImgBB HTTP ${res.status}` };
    return { url, error: null };
  } catch (e) {
    return { url: null, error: `ImgBB failed: ${e.message}` };
  }
}

async function hostImagesOnImgBB(env, images) {
  let uploaded = 0;
  let lastError = null;
  const hosted = await Promise.all(
    images.map(async (img) => {
      const { url, error } = await uploadToImgBB(env, img.url);
      if (url) { uploaded++; return { ...img, url }; }
      lastError = error;
      return img; // fallback: keep Pexels URL
    })
  );
  return { images: hosted, uploaded, error: lastError };
}

// Image search order (most accurate first):
// 1) the real place name (e.g. "Kumta Beach Karnataka") so the photos match the destination,
// 2) the generic scenery phrase from Gemini, 3) a safe "nature landscape" fallback.
// Generic phrases alone ("coastal trek") were returning unrelated photos (e.g. a temple).
async function getImagesForPost(env, imageQuery, count, placeName) {
  const parts = String(placeName || "").split(",").map((x) => x.trim()).filter(Boolean);
  const placeShort = parts[0] || "";
  const placeState = parts.slice(0, 2).join(" ");
  const attempts = [
    { q: placeState, page: 1 },
    { q: placeShort, page: 1 },
    { q: imageQuery, page: 1 },
    { q: imageQuery, page: 2 },
    { q: "nature landscape", page: Math.floor(Math.random() * 10) + 1 },
    { q: "nature landscape", page: 1 },
  ];
  const tried = new Set();
  let lastError = null;
  for (const a of attempts) {
    if (!a.q) continue;
    const key = a.q + "|" + a.page;
    if (tried.has(key)) continue;
    tried.add(key);
    const { images, error } = await searchPexels(env, a.q, count, a.page);
    if (images.length) {
      const hosted = await hostImagesOnImgBB(env, images);
      const host = hosted.uploaded === images.length
        ? "imgbb ok"
        : `imgbb ${hosted.uploaded}/${images.length}${hosted.error ? " (" + hosted.error + ")" : ""}`;
      return { images: hosted.images, status: `ok (query: ${a.q}, ${host})` };
    }
    if (error) lastError = error;
  }
  return { images: [], status: lastError || "no images found" };
}

function figureHtml(img, fallbackAlt) {
  const alt = escAttr(img.alt || fallbackAlt);
  return `<figure style="margin:24px 0;text-align:center;"><img src="${img.url}" alt="${alt}" loading="lazy" style="width:100%;max-width:100%;border-radius:8px;"/><figcaption style="font-size:12px;color:#777;margin-top:6px;">Photo by <a href="${img.pageUrl}" target="_blank" rel="nofollow noopener">${escAttr(img.photographer)}</a> on Pexels</figcaption></figure>`;
}

// Blogger-standard image markup for the FIRST image in the post.
// Blogger and most themes pick the first <img> in the post body as the
// post thumbnail (homepage, label pages, related posts, social previews).
function thumbnailHtml(img, alt) {
  const safeAlt = escAttr(alt || img.alt);
  return `<div class="separator" style="clear:both;text-align:center;margin-bottom:16px;"><a href="${img.url}" style="margin-left:1em;margin-right:1em;"><img border="0" src="${img.url}" alt="${safeAlt}" title="${safeAlt}" style="width:100%;max-width:100%;border-radius:8px;"/></a></div><p style="font-size:12px;color:#777;text-align:center;margin-top:-8px;">Photo by <a href="${img.pageUrl}" target="_blank" rel="nofollow noopener">${escAttr(img.photographer)}</a> on Pexels</p>`;
}

// Insert images after the 2nd, 4th and 6th <h2> section of the article.
function injectInlineImages(articleHtml, images, fallbackAlt) {
  if (!images.length) return articleHtml;
  const sections = articleHtml.split(/(?=<h2)/i);
  const slots = [1, 3, 5];
  let out = "";
  let idx = 0;
  sections.forEach((section, i) => {
    out += section;
    if (slots.includes(i) && idx < images.length) {
      out += figureHtml(images[idx++], fallbackAlt);
    }
  });
  return out;
}

// ---------- MAIN ----------

// Location map for the post.
// 1) With GEOAPIFY_KEY secret: Geoapify geocoding + static map image (free plan, no JS needed).
// 2) Fallback (no key / any error): keyless Google Maps embed.
async function mapHtml(env, placeName) {
  const place = String(placeName || "").trim();
  if (!place) return "";
  const safe = place.replace(/"/g, "");
  const gLink = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(place)}`;
  const key = (env.GEOAPIFY_KEY || "").trim();

  if (key) {
    try {
      const geo = await fetch(`https://api.geoapify.com/v1/geocode/search?text=${encodeURIComponent(place)}&limit=1&format=json&apiKey=${encodeURIComponent(key)}`);
      const gd = await geo.json();
      const r = gd.results && gd.results[0];
      if (geo.ok && r && typeof r.lat === "number" && typeof r.lon === "number") {
        const img = `https://maps.geoapify.com/v1/staticmap?style=osm-bright&width=800&height=420&center=lonlat:${r.lon},${r.lat}&zoom=9&marker=lonlat:${r.lon},${r.lat};type:awesome;color:%23e53935;size:large&apiKey=${encodeURIComponent(key)}`;
        return `<h2>Location Map: ${safe}</h2><div style="margin:20px 0;text-align:center"><a href="${gLink}" target="_blank" rel="noopener"><img src="${img}" alt="Map of ${safe}" style="width:100%;max-width:800px;border-radius:10px" loading="lazy"></a><p><a href="${gLink}" target="_blank" rel="noopener">Open ${safe} in Google Maps</a></p></div>`;
      }
    } catch (e) {}
  }

  const src = `https://maps.google.com/maps?q=${encodeURIComponent(place)}&output=embed`;
  return `<h2>Location Map: ${safe}</h2><div style="margin:20px 0"><iframe width="100%" height="380" style="border:0;border-radius:10px" loading="lazy" allowfullscreen referrerpolicy="no-referrer-when-downgrade" src="${src}" title="Map of ${safe}"></iframe></div>`;
}

// ---------- NO-REPEAT HELPERS ----------

const REGIONS = [
  "Kerala", "Karnataka", "Tamil Nadu", "Andhra Pradesh", "Telangana", "Maharashtra", "Goa", "Gujarat",
  "Rajasthan", "Madhya Pradesh", "Chhattisgarh", "Odisha", "West Bengal", "Sikkim", "Assam", "Meghalaya",
  "Arunachal Pradesh", "Nagaland", "Manipur", "Mizoram", "Tripura", "Uttarakhand", "Himachal Pradesh",
  "Jammu and Kashmir", "Ladakh", "Jharkhand", "Bihar", "Uttar Pradesh", "Andaman and Nicobar",
];
const ANGLES = [
  "hidden history and legends", "trekking and adventure guide", "budget travel plan", "best season and weather guide",
  "photography spots and sunrise views", "family trip itinerary", "local culture and food nearby", "offbeat facts most tourists miss",
];
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

async function getBloggerToken(env) {
  const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: env.CLIENT_ID, client_secret: env.CLIENT_SECRET, refresh_token: env.REFRESH_TOKEN, grant_type: "refresh_token" })
  });
  const tokenData = await tokenRes.json().catch(() => ({}));
  if (!tokenData.access_token) {
    throw new Error(`Token refresh failed: ${JSON.stringify(tokenData)}`);
  }
  return tokenData.access_token;
}

// Titles already published on this blog (read straight from Blogger, no KV needed).
async function getRecentTitles(env, accessToken) {
  try {
    const res = await fetch(
      `https://www.googleapis.com/blogger/v3/blogs/${env.BLOG_ID}/posts?fetchBodies=false&maxResults=100&fields=items(id,title,url,labels,published)`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    if (!res.ok) return [];
    const d = await res.json();
    return (d.items || []).filter((p) => p.title && p.url);
  } catch (e) {
    return [];
  }
}

// Auto internal links: "Read More" block with the most relevant older posts
// (same labels first, then random fill). Links come from Blogger itself, so they are always real.
function relatedPostsHtml(existing, newLabels, count) {
  if (!existing.length) return "";
  const want = new Set((newLabels || []).map((l) => String(l).toLowerCase()));
  const scored = existing.map((p) => ({
    p,
    score: (p.labels || []).filter((l) => want.has(String(l).toLowerCase())).length + Math.random() * 0.5,
  }));
  scored.sort((a, b) => b.score - a.score);
  const chosen = scored.slice(0, count).map((x) => x.p);
  const items = chosen
    .map((p) => `<li style="margin:6px 0;"><a href="${p.url}">${escAttr(p.title)}</a></li>`)
    .join("");
  return `<h2>Read More Nature &amp; Travel Guides</h2><ul>${items}</ul>`;
}

// Two-way linking: add the NEW post's link into 2 related OLD posts
// (inside a small "Latest from our blog" box, newest first, max 3 links per box).
async function backlinkOldPosts(env, accessToken, existing, newLabels, newTitle, newUrl) {
  const done = [];
  try {
    if (!newUrl || !existing.length) return done;
    const want = new Set((newLabels || []).map((l) => String(l).toLowerCase()));
    const targets = existing
      .filter((p) => p.id)
      .map((p) => ({ p, score: (p.labels || []).filter((l) => want.has(String(l).toLowerCase())).length + Math.random() * 0.5 }))
      .sort((a, b) => b.score - a.score)
      .slice(0, 2)
      .map((x) => x.p);

    const newLi = `<li style="margin:6px 0;"><a href="${newUrl}">${escAttr(newTitle)}</a></li>`;
    for (const t of targets) {
      try {
        const base = `https://www.googleapis.com/blogger/v3/blogs/${env.BLOG_ID}/posts/${t.id}`;
        const auth = { Authorization: `Bearer ${accessToken}` };
        const gr = await fetch(`${base}?fields=content`, { headers: auth });
        if (!gr.ok) continue;
        const content = (await gr.json()).content || "";
        if (content.includes(newUrl)) continue;

        const boxRe = /<div class="latest-links"[^>]*>[\s\S]*?<\/div>/i;
        const m = content.match(boxRe);
        let oldLis = [];
        if (m) oldLis = m[0].match(/<li[\s\S]*?<\/li>/gi) || [];
        const lis = [newLi, ...oldLis].slice(0, 3).join("");
        const box = `<div class="latest-links" style="margin-top:28px;padding:14px;border:1px solid #ddd;border-radius:8px;"><h3 style="margin-top:0;">Latest from our blog</h3><ul>${lis}</ul></div>`;
        const updated = m ? content.replace(boxRe, box) : content + box;

        const pr = await fetch(base, {
          method: "PATCH",
          headers: { ...auth, "Content-Type": "application/json" },
          body: JSON.stringify({ content: updated }),
        });
        if (pr.ok) done.push(t.title);
      } catch (e) {}
    }
  } catch (e) {}
  return done;
}

// True if the new place/title is already covered by an existing post title.
function isDuplicate(parsed, usedTitles) {
  const place = String(parsed.place_name || "").split(",")[0].trim().toLowerCase();
  const title = String(parsed.title || "").trim().toLowerCase();
  return usedTitles.some((t) => {
    const u = String(t).toLowerCase();
    return u === title || (place.length > 3 && u.includes(place));
  });
}

function skipped(reason) {
  return new Response(JSON.stringify({ status: "skipped", reason }, null, 2), { headers: { "Content-Type": "application/json" } });
}

async function generateAndPublish(env, topicTitle, opts = {}) {
  try {
    // 0) Blogger token + already-published titles (so Gemini never repeats a place).
    const accessToken = await getBloggerToken(env);
    const existingPosts = await getRecentTitles(env, accessToken);
    const usedTitles = existingPosts.map((p) => p.title);
    const avoid = [];

    // Gap check (cron only): skip if the last post on Blogger is too recent.
    const gapMin = Number(env.BLOG_GAP_MINUTES || 0);
    if (opts.checkGap && gapMin > 0) {
      const times = existingPosts.map((p) => Date.parse(p.published)).filter((t) => !isNaN(t));
      if (times.length) {
        const passed = (Date.now() - Math.max(...times)) / 60000;
        if (passed < gapMin) {
          return skipped(`gap not over yet (${Math.ceil(gapMin - passed)} min left)`);
        }
      }
    }

    // 1) Plan the post (short JSON), check it is a NEW place, then write the 2000+ word article in parts.
    let parsed;
    let lastInfo = "";
    for (let tryNo = 1; tryNo <= 3; tryNo++) {
      const region = pick(REGIONS);
      const angle = pick(ANGLES);
      const seed = Math.floor(Math.random() * 1000000);
      const extra = `\n\nIMPORTANT - AVOID REPEATS: These posts are already published, so you MUST choose a DIFFERENT place (not one of these, and not the same place with a new title):\n${[...usedTitles, ...avoid].slice(0, 120).join(" | ") || "(none yet)"}\nPick a lesser-known place, preferably around: ${region} (ignore this hint if the topic says outside India). Writing angle: ${angle}. Variation seed: ${seed}.`;

      const metaPrompt = `Based on this topic: "${topicTitle}", plan a nature/travel blog post.${extra} Return STRICT JSON only, no extra text, no markdown fences: {"title": "SEO-friendly catchy title under 70 characters", "meta_description": "SEO meta description under 160 characters", "place_name": "the exact main place or destination name with state and country for a Google Maps search, e.g. Ziro Valley, Arunachal Pradesh, India", "labels": ["4 to 5 short SEO keyword labels, e.g. Waterfalls, India Travel, Trekking"], "image_query": "a 2 to 4 word English stock-photo search phrase describing the main scenery of this topic, using generic visual words only (e.g. 'himalayan valley', 'forest waterfall', 'tropical beach cliff'), no place names"}`;

      const g = await callGeminiWithRetry(env, metaPrompt, { schema: META_SCHEMA, maxTokens: 2000 });
      if (!g.text) {
        throw new Error(`Gemini returned no content: ${JSON.stringify(g.error)}`);
      }
      let meta;
      try {
        meta = JSON.parse(g.text.replace(/```json|```/g, "").trim());
      } catch (e) {
        lastInfo = `bad JSON from Gemini: ${g.text.slice(0, 150)}`;
        continue;
      }
      if (!meta.title || !meta.place_name) {
        lastInfo = "missing fields";
        continue;
      }
      if (isDuplicate(meta, usedTitles)) {
        avoid.push(`${meta.title} (${meta.place_name})`);
        lastInfo = `duplicate place: ${meta.place_name}`;
        continue;
      }
      const art = await writeArticle(env, meta, angle);
      if (!art.html) {
        lastInfo = `article failed: ${art.info}`;
        continue;
      }
      parsed = { ...meta, article: art.html };
      break;
    }
    if (!parsed) {
      if (lastInfo.startsWith("duplicate place")) return skipped("no new blog post");
      throw new Error(`Could not get a valid NEW article after 3 tries: ${lastInfo}`);
    }

    // 2) Fetch topic-matched images (1 hero + up to 3 inline).
    const { images, status: imageStatus } = await getImagesForPost(env, parsed.image_query, 4, parsed.place_name);
    const safeTitle = String(parsed.title).replace(/"/g, "");
    const hero = images[0];
    const inlineImages = images.slice(1);

    // 4) Build post: hero image on top, inline images inside the article.
    const labels = Array.isArray(parsed.labels) ? parsed.labels.slice(0, 5) : ["Nature", "Travel"];
    const heroHtml = hero ? thumbnailHtml(hero, safeTitle) : "";
    const articleWithImages = injectInlineImages(parsed.article, inlineImages, safeTitle);

    const postBody = {
      kind: "blogger#post",
      title: parsed.title,
      labels: labels,
      searchDescription: String(parsed.meta_description).slice(0, 150),
      content: heroHtml + `<p><em>${parsed.meta_description}</em></p>` + articleWithImages + relatedPostsHtml(existingPosts, labels, 4) + (await mapHtml(env, parsed.place_name)),
    };

    const publishRes = await fetch(`https://www.googleapis.com/blogger/v3/blogs/${env.BLOG_ID}/posts/`, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify(postBody)
    });
    const publishData = await publishRes.json().catch(() => ({}));
    if (!publishRes.ok) {
      throw new Error(`Blogger publish failed: ${JSON.stringify(publishData)}`);
    }

    const backlinked = await backlinkOldPosts(env, accessToken, existingPosts, labels, parsed.title, publishData.url);

    return new Response(JSON.stringify({
      status: "success",
      published_title: parsed.title,
      post_url: publishData.url || "check Blogger dashboardeturn `<h2>Read More Nature &amp; Travel Guides</h2><ul>${items}</ul>`;
}

// Two-way linking: add the NEW post's link into 2 related OLD posts
// (inside a small "Latest from our blog" box, newest first, max 3 links per box).
async function backlinkOldPosts(env, accessToken, existing, newLabels, newTitle, newUrl) {
  const done = [];
  try {
    if (!newUrl || !existing.length) return done;
    const want = new Set((newLabels || []).map((l) => String(l).toLowerCase()));
    const targets = existing
      .filter((p) => p.id)
      .map((p) => ({ p, score: (p.labels || []).filter((l) => want.has(String(l).toLowerCase())).length + Math.random() * 0.5 }))
      .sort((a, b) => b.score - a.score)
      .slice(0, 2)
      .map((x) => x.p);

    const newLi = `<li style="margin:6px 0;"><a href="${newUrl}">${escAttr(newTitle)}</a></li>`;
    for (const t of targets) {
      try {
        const base = `https:
