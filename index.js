/**
 * fb-scraper-bot (production-ish)
 *
 * IMPORTANT NOTE (compliance):
 * - Use this only for content you are allowed to access.
 * - No stealth / anti-bot evasion plugins are included.
 * - If Facebook blocks automation (e.g., "This browser is not supported"),
 *   we log status + save a debug screenshot to help diagnose, but we DO NOT
 *   attempt to bypass protections.
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import cron from "node-cron";
import puppeteer from "puppeteer";
import { google } from "googleapis";

// ---------------------------
// Helpers
// ---------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function nowIso() {
  return new Date().toISOString();
}

function asBool(v, defaultVal = false) {
  if (v === undefined || v === null || v === "") return defaultVal;
  const s = String(v).toLowerCase().trim();
  return s === "true" || s === "1" || s === "yes";
}

function safeJsonParse(str, fallback) {
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}

function parseGroupUrls(raw) {
  if (!raw) return [];
  // Accept JSON array, or comma/newline/space separated
  const arr = safeJsonParse(raw, null);
  if (Array.isArray(arr)) {
    return arr.map(String).map((s) => s.trim()).filter(Boolean);
  }
  return String(raw)
    .split(/[\n\r\t,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function normalizeGroupUrl(u) {
  let url = String(u).trim();
  if (!url) return url;

  // strip tracking params
  try {
    const parsed = new URL(url);
    parsed.search = "";
    url = parsed.toString();
  } catch {
    // keep as-is
  }

  // Normalize host
  url = url
    .replace("https://m.facebook.com/", "https://www.facebook.com/")
    .replace("https://mbasic.facebook.com/", "https://www.facebook.com/");

  return url;
}

function buildCandidateUrls(groupUrl) {
  // Try a few official hostnames
  const normalized = normalizeGroupUrl(groupUrl);
  const out = [];

  try {
    const u = new URL(normalized);
    if (u.hostname.endsWith("facebook.com") && u.pathname.includes("/groups/")) {
      // Prefer mbasic -> m -> www (tends to be more stable for scraping)
      u.hostname = "mbasic.facebook.com";
      out.push(u.toString());
      u.hostname = "m.facebook.com";
      out.push(u.toString());
      u.hostname = "www.facebook.com";
      out.push(u.toString());
      return [...new Set(out)];
    }
  } catch {
    // ignore
  }

  out.push(normalized);
  return [...new Set(out)];
}

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

async function withRetry(fn, { retries = 2, baseDelayMs = 800, label = "task" } = {}) {
  let lastErr;
  for (let i = 0; i <= retries; i++) {
    try {
      if (i > 0) {
        const d = baseDelayMs * Math.pow(2, i - 1);
        console.log(`⏳ Retry ${i}/${retries} for ${label} in ${d}ms...`);
        await sleep(d);
      }
      return await fn();
    } catch (e) {
      lastErr = e;
      console.error(`⚠️ ${label} failed (attempt ${i + 1}/${retries + 1}):`, e?.message || e);
    }
  }
  throw lastErr;
}

// ---------------------------
// Google Sheets
// ---------------------------

function getGoogleClient() {
  const raw = process.env.GOOGLE_CREDENTIALS;
  if (!raw) throw new Error("GOOGLE_CREDENTIALS not set");

  const creds = safeJsonParse(raw, null);
  if (!creds || !creds.client_email || !creds.private_key) {
    throw new Error("GOOGLE_CREDENTIALS invalid JSON or missing client_email/private_key");
  }

  const scopes = ["https://www.googleapis.com/auth/spreadsheets"]; // needs editor permission
  const auth = new google.auth.JWT({
    email: creds.client_email,
    key: creds.private_key,
    scopes,
  });

  return { sheets: google.sheets({ version: "v4", auth }) };
}

async function ensureHeaderRow({ sheets, sheetId, sheetName, header }) {
  const range = `${sheetName}!A1:K1`;
  const res = await sheets.spreadsheets.values.get({ spreadsheetId: sheetId, range });
  const row = res.data.values?.[0] || [];
  const isEmpty = row.length === 0 || row.every((c) => !String(c || "").trim());
  if (isEmpty) {
    await sheets.spreadsheets.values.update({
      spreadsheetId: sheetId,
      range,
      valueInputOption: "RAW",
      requestBody: { values: [header] },
    });
    console.log("✅ Header row created");
  }
}

async function appendRows({ sheets, sheetId, sheetName, rows }) {
  if (!rows.length) return;
  await sheets.spreadsheets.values.append({
    spreadsheetId: sheetId,
    range: `${sheetName}!A:K`,
    valueInputOption: "RAW",
    insertDataOption: "INSERT_ROWS",
    requestBody: { values: rows },
  });
}

async function getExistingPostUrlSet({ sheets, sheetId, sheetName, lookback = 2000 }) {
  // Reads existing postUrl column (C) to prevent re-appending old posts.
  // For small/medium sheets this is fine; for huge sheets, reduce lookback.
  try {
    const res = await sheets.spreadsheets.values.get({
      spreadsheetId: sheetId,
      range: `${sheetName}!C2:C`,
    });
    const values = res.data.values || [];
    const flat = values.map((r) => (r && r[0] ? String(r[0]).trim() : "")).filter(Boolean);
    const tail = flat.slice(Math.max(0, flat.length - lookback));
    return new Set(tail);
  } catch {
    return new Set();
  }
}

function makeFallbackKey(r) {
  // When postUrl is missing, de-dupe using a stable-ish signature.
  const parts = [r.groupUrl, r.groupName, r.author, r.timeText, r.content].map((x) => (x || "").trim());
  return parts.join(" | ").slice(0, 500);
}

// ---------------------------
// Scraping
// ---------------------------

function detectBlock(bodyText) {
  const t = (bodyText || "").toLowerCase();
  if (t.includes("this browser is not supported")) return "browser_not_supported";
  if (t.includes("log in") && t.includes("continue")) return "login_required";
  if (t.includes("join group") || t.includes("not a member") || t.includes("join required")) return "not_member_or_join_required";
  if (t.includes("checkpoint") || t.includes("security check")) return "checkpoint_or_security";
  return null;
}

async function applyCookies(page, cookiesJsonRaw) {
  if (!cookiesJsonRaw) return 0;
  const cookies = safeJsonParse(cookiesJsonRaw, null);
  if (!Array.isArray(cookies) || cookies.length === 0) return 0;

  const cleaned = cookies
    .map((c) => ({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path || "/",
      expires: c.expires,
      httpOnly: c.httpOnly,
      secure: c.secure,
      sameSite: c.sameSite,
    }))
    .filter((c) => c.name && c.value && c.domain);

  if (!cleaned.length) return 0;
  await page.setCookie(...cleaned);
  return cleaned.length;
}

async function takeDebugShot(page, label) {
  try {
    const outDir = path.resolve("./debug");
    ensureDir(outDir);
    const file = path.join(outDir, `${label}_${Date.now()}.png`);
    await page.screenshot({ path: file, fullPage: true });
    console.log(`🖼️ Saved ${file}`);
  } catch (e) {
    console.warn("(debug screenshot failed)", e?.message || e);
  }
}

async function openGroupAndExtract(page, groupUrl, { maxPosts = 10, navTimeoutMs = 45000 }) {
  const candidates = buildCandidateUrls(groupUrl);
  let lastDebug = null;

  for (const url of candidates) {
    console.log(`🔎 Scraping: ${url}`);
    try {
      // Try to force chronological order (best-effort; FB may ignore)
      const targetUrl = (() => {
        try {
          const u = new URL(url);
          if (!u.searchParams.has("sorting_setting")) {
            u.searchParams.set("sorting_setting", "CHRONOLOGICAL");
          }
          return u.toString();
        } catch {
          return url;
        }
      })();

      await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: navTimeoutMs });
      await sleep(900);

      const bodyText = await page.evaluate(() => document.body?.innerText || "");
      const blocked = detectBlock(bodyText);
      if (blocked) {
        console.log(`❌ STATUS: ${blocked}`);
        await takeDebugShot(page, `blocked_${blocked}`);
        lastDebug = { status: blocked, url };
        continue;
      }

      // Ultra-stable gentle scroll (configurable)
      const scrollLoops = Number(process.env.SCROLL_LOOPS || "12");
      const scrollPause = Number(process.env.SCROLL_PAUSE_MS || "900");
      for (let i = 0; i < scrollLoops; i++) {
        // Alternate between scrollTo and PageDown
        await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
        try {
          await page.keyboard.press("PageDown");
        } catch {}
        await sleep(scrollPause);
      }

      const extracted = await page.evaluate((limit, skipPinned) => {
        const abs = (href) => {
          try {
            return new URL(href, location.href).toString();
          } catch {
            return href;
          }
        };
        const txt = (el) => (el?.innerText || el?.textContent || "").trim();

        const looksPinned = (blob) => {
          const t = (blob || "").toLowerCase();
          return (
            t.includes("pinned post") ||
            t.includes("pinned") ||
            t.includes("โพสต์ที่ปักหมุด") ||
            t.includes("ปักหมุด")
          );
        };

        const containers = [];
        document.querySelectorAll("article").forEach((a) => containers.push(a));
        document.querySelectorAll("div[role='article']").forEach((a) => containers.push(a));
        document.querySelectorAll("div[data-ft]").forEach((a) => containers.push(a));
        document.querySelectorAll("div.story_body_container").forEach((a) => containers.push(a));
        // mbasic/mobile fallbacks
        document.querySelectorAll("div[data-sigil*='story']").forEach((a) => containers.push(a));
        document.querySelectorAll("div[id^='m_story_permalink']").forEach((a) => containers.push(a));

        const uniq = Array.from(new Set(containers)).slice(0, 120);
        const rows = [];

        for (const c of uniq) {
          let postUrl = "";
          const link = c.querySelector(
            "a[href*='/posts/'], a[href*='story_fbid'], a[href*='/permalink/'], a[href*='fbid=']"
          );
          if (link) postUrl = abs(link.getAttribute("href"));

          let author = "";
          const authorEl = c.querySelector("h3 a, strong a");
          if (authorEl) author = txt(authorEl);

          let timeText = "";
          const timeEl = c.querySelector("abbr, span[id*='timestamp']");
          if (timeEl) timeText = txt(timeEl);

          let content = "";
          const contentEl = c.querySelector("div[data-ad-preview='message'], div[dir='auto']");
          if (contentEl) content = txt(contentEl);

          const blob = txt(c);

          if (skipPinned && looksPinned(blob)) continue;
          let likes = "";
          let comments = "";
          const mLike = blob.match(/(\d+[\d,.]*)\s*(ถูกใจ|like|likes)/i);
          if (mLike) likes = mLike[1];
          const mCom = blob.match(/(\d+[\d,.]*)\s*(ความคิดเห็น|comment|comments)/i);
          if (mCom) comments = mCom[1];

          const hasSignal = (postUrl || author || content) && content !== "";
          if (!hasSignal) continue;

          rows.push({ postUrl, author, content, timeText, likes, comments });
          if (rows.length >= limit) break;
        }

        return rows;
      }, maxPosts, (process.env.SKIP_PINNED || "true").toLowerCase() !== "false");

      if (!extracted.length) {
        console.log("⚠️ No posts matched selector");
        await takeDebugShot(page, "no_posts");
        lastDebug = { status: "no_posts_matched_selector", url };
        continue;
      }

      const groupName = await page.evaluate(() => {
        const h1 = document.querySelector("h1")?.innerText?.trim();
        if (h1) return h1;
        return document.title?.trim() || "";
      });

      return { ok: true, urlUsed: url, groupName, posts: extracted };
    } catch (e) {
      console.log(`⚠️ navigation/extract failed for ${url}:`, e?.message || e);
      lastDebug = { status: "nav_or_extract_failed", url, error: String(e?.message || e) };
      await takeDebugShot(page, "nav_error");
    }
  }

  return { ok: false, urlUsed: candidates[0] || groupUrl, groupName: "", posts: [], debug: lastDebug };
}

// ---------------------------
// Main job
// ---------------------------

async function runOnce() {
  const groupUrls = parseGroupUrls(process.env.GROUP_URLS).map(normalizeGroupUrl);
  if (!groupUrls.length) {
    console.log("❌ GROUP_URLS empty");
    return;
  }

  const sheetId = process.env.GOOGLE_SHEET_ID;
  const sheetName = process.env.GOOGLE_SHEET_NAME || "ชีต1";
  if (!sheetId) {
    console.log("❌ GOOGLE_SHEET_ID not set");
    return;
  }

  const maxPosts = Number(process.env.MAX_POSTS_PER_GROUP || "10");
  const headless = asBool(process.env.HEADLESS, true);
  const navTimeoutMs = Number(process.env.NAV_TIMEOUT_MS || "45000");
  const perGroupDelayMs = Number(process.env.PER_GROUP_DELAY_MS || "1500");

  console.log("🔐 Getting Google access token...");
  const { sheets } = getGoogleClient();
  console.log("✅ Google token OK");

  const header = [
    "groupUrl",
    "group name",
    "postUrl",
    "auther",
    "Content",
    "timeText",
    "likes",
    "comments",
    "scraped_at",
    "updated_at",
  ];
  await ensureHeaderRow({ sheets, sheetId, sheetName, header });

  // De-dupe: keep only truly new posts (by postUrl)
  const lookback = Number(process.env.DEDUPE_LOOKBACK || "2000");
  const existingPostUrls = await getExistingPostUrlSet({ sheets, sheetId, sheetName, lookback });
  console.log(`🧹 Dedupe loaded: ${existingPostUrls.size} existing postUrl(s) (lookback=${lookback})`);

  const browser = await puppeteer.launch({
    headless: headless ? "new" : false,
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--disable-gpu",
      "--no-zygote",
    ],
  });

  try {
    const page = await browser.newPage();
    await page.setUserAgent(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
    );
    await page.setViewport({ width: 1366, height: 768 });
    await page.setDefaultNavigationTimeout(navTimeoutMs);

    const applied = await applyCookies(page, process.env.COOKIES_JSON);
    if (applied) console.log(`🍪 Cookies applied (${applied})`);

    // Prime domain
    await page.goto("https://www.facebook.com/", { waitUntil: "domcontentloaded" });
    await sleep(800);

    let totalRows = 0;

    for (const groupUrl of groupUrls) {
      const startedAt = nowIso();

      const res = await withRetry(
        () => openGroupAndExtract(page, groupUrl, { maxPosts, navTimeoutMs }),
        { retries: 1, baseDelayMs: 1200, label: `scrape(${groupUrl})` }
      );

      const scrapedAt = nowIso();

      if (!res.ok) {
        console.log("==============================");
        console.log(`URL: ${groupUrl}`);
        console.log(`STATUS: ❌ ${res.debug?.status || "failed"}`);
        console.log("Posts: 0");
        console.log("==============================");
        await sleep(perGroupDelayMs);
        continue;
      }

      const rows = res.posts.map((p) => [
        groupUrl,
        res.groupName || "",
        p.postUrl || "",
        p.author || "",
        p.content || "",
        p.timeText || "",
        p.likes || "",
        p.comments || "",
        startedAt,
        scrapedAt,
      ]);

      // Filter out already-saved posts
      const newRows = [];
      for (const r of rows) {
        const postUrl = String(r[2] || "").trim();
        if (postUrl) {
          if (existingPostUrls.has(postUrl)) continue;
          existingPostUrls.add(postUrl);
          newRows.push(r);
        } else {
          // Rare case: no postUrl. Keep it, but avoid duplicates inside the same run.
          const k = makeFallbackKey({
            groupUrl: r[0],
            groupName: r[1],
            postUrl: r[2],
            author: r[3],
            content: r[4],
            timeText: r[5],
          });
          if (!existingPostUrls.has(k)) {
            existingPostUrls.add(k);
            newRows.push(r);
          }
        }
      }

      console.log(`📦 Posts found: ${rows.length} | ✅ New: ${newRows.length} | ♻️ Skipped(old): ${rows.length - newRows.length}`);
      if (newRows.length) {
        await appendRows({ sheets, sheetId, sheetName, rows: newRows });
        totalRows += newRows.length;
      }

      console.log("==============================");
      console.log(`URL: ${groupUrl}`);
      console.log(`Group: ${res.groupName}`);
      console.log(`Posts: ${rows.length}`);
      console.log("==============================");

      await sleep(perGroupDelayMs);
    }

    console.log(`✅ Done. Total rows appended: ${totalRows}`);
  } finally {
    await browser.close();
  }
}

function start() {
  const cronExpr = process.env.CRON_SCHEDULE;
  const runOnStart = asBool(process.env.RUN_ON_START, true);

  if (runOnStart) {
    runOnce().catch((e) => console.error("❌ runOnce error:", e));
  }

  if (cronExpr) {
    console.log(`⏰ Cron enabled: ${cronExpr}`);
    cron.schedule(cronExpr, () => {
      runOnce().catch((e) => console.error("❌ cron run error:", e));
    });
  } else {
    console.log("ℹ️ CRON_SCHEDULE not set (run once mode)");
  }
}

start();
