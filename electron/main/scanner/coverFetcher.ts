import dns from 'node:dns/promises';
import net from 'node:net';
import { safeLog } from '../security/logger';

const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 5;
const MAX_HTML_BYTES = 2 * 1024 * 1024; // 2 MB
const MAX_IMAGE_BYTES = 15 * 1024 * 1024; // 15 MB

function isPrivateOrLoopbackIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // Multicast / reserved
    return false;
  }
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    if (lower === '::1' || lower === '::') return true;
    if (lower.startsWith('fc') || lower.startsWith('fd')) return true; // ULA
    if (lower.startsWith('fe8') || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb')) {
      return true; // Link-local
    }
    // IPv4-mapped IPv6 ::ffff:a.b.c.d
    const v4Mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (v4Mapped) {
      return isPrivateOrLoopbackIp(v4Mapped[1]);
    }
    return false;
  }
  return true;
}

async function assertSafePublicUrl(rawUrl: string): Promise<URL> {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('仅支持 http:// 或 https:// 链接');
  }
  const host = parsed.hostname.toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    throw new Error('不允许请求本地或内网地址');
  }

  if (net.isIP(host)) {
    if (isPrivateOrLoopbackIp(host)) {
      throw new Error('不允许请求本地或内网地址');
    }
    return parsed;
  }

  const resolved = await dns.lookup(host, { all: true });
  if (!resolved || resolved.length === 0) {
    throw new Error('无法解析目标域名');
  }
  for (const rec of resolved) {
    if (isPrivateOrLoopbackIp(rec.address)) {
      throw new Error('不允许请求本地或内网地址');
    }
  }
  return parsed;
}

async function readResponseBufferLimited(res: Response, maxBytes: number): Promise<Buffer> {
  const contentLength = res.headers.get('content-length');
  if (contentLength && Number(contentLength) > maxBytes) {
    throw new Error('目标资源体积过大');
  }
  if (!res.body) {
    const arr = await res.arrayBuffer();
    if (arr.byteLength > maxBytes) throw new Error('目标资源体积过大');
    return Buffer.from(arr);
  }
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          void reader.cancel().catch(() => {});
          throw new Error('目标资源体积过大');
        }
        chunks.push(Buffer.from(value));
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

async function safeFetch(
  rawUrl: string,
  options: { headers?: Record<string, string>; maxBytes: number }
): Promise<{ finalUrl: string; contentType: string; buffer: Buffer }> {
  let currentUrl = rawUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const safeUrl = await assertSafePublicUrl(currentUrl);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    let res: Response;
    try {
      res = await fetch(safeUrl.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'User-Agent': USER_AGENT,
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
          ...(options.headers ?? {})
        }
      });
    } finally {
      clearTimeout(timer);
    }

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) {
        throw new Error(`HTTP ${res.status}`);
      }
      currentUrl = new URL(location, safeUrl).toString();
      continue;
    }

    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }

    const buffer = await readResponseBufferLimited(res, options.maxBytes);
    const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
    return {
      finalUrl: safeUrl.toString(),
      contentType,
      buffer
    };
  }
  throw new Error('重定向次数过多');
}

function normalizeShareUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl.trim());
    // NetEase Cloud Music desktop URLs often use hash routing: https://music.163.com/#/song?id=123
    if (
      (parsed.hostname === 'music.163.com' || parsed.hostname === 'y.music.163.com') &&
      parsed.hash.startsWith('#/')
    ) {
      return `${parsed.origin}${parsed.hash.slice(1)}`;
    }
    return parsed.toString();
  } catch {
    return rawUrl.trim();
  }
}

function extractNeteaseSongId(urlStr: string): string | null {
  try {
    const u = new URL(normalizeShareUrl(urlStr));
    if (!/(^|\.)music\.163\.com$/i.test(u.hostname)) return null;
    if (u.pathname.includes('/song')) {
      const id = u.searchParams.get('id');
      if (id && /^\d+$/.test(id)) return id;
    }
    return null;
  } catch {
    return null;
  }
}

function extractYouTubeVideoId(urlStr: string): string | null {
  try {
    const u = new URL(urlStr);
    const host = u.hostname.toLowerCase();
    if (host === 'youtu.be') {
      const id = u.pathname.replace(/^\/+/, '').split('/')[0];
      return id && /^[a-zA-Z0-9_-]{6,20}$/.test(id) ? id : null;
    }
    if (host === 'youtube.com' || host.endsWith('.youtube.com')) {
      const v = u.searchParams.get('v');
      if (v && /^[a-zA-Z0-9_-]{6,20}$/.test(v)) return v;
      const shorts = u.pathname.match(/^\/shorts\/([a-zA-Z0-9_-]{6,20})/);
      if (shorts) return shorts[1];
    }
    return null;
  } catch {
    return null;
  }
}

function extractBilibiliBvid(urlStr: string): string | null {
  try {
    const u = new URL(urlStr);
    if (!/(^|\.)bilibili\.com$/i.test(u.hostname)) return null;
    const match = u.pathname.match(/\/video\/(BV[a-zA-Z0-9]+)/i);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

async function resolveNeteaseCoverUrl(songId: string): Promise<string | null> {
  try {
    const apiUrl = `https://music.163.com/api/song/detail/?id=${songId}&ids=%5B${songId}%5D`;
    const res = await safeFetch(apiUrl, {
      maxBytes: 512 * 1024,
      headers: {
        Referer: 'https://music.163.com/',
        Accept: 'application/json, text/plain, */*'
      }
    });
    const data = JSON.parse(res.buffer.toString('utf8')) as {
      songs?: Array<{
        album?: { picUrl?: string };
        al?: { picUrl?: string };
      }>;
    };
    const picUrl = data.songs?.[0]?.album?.picUrl ?? data.songs?.[0]?.al?.picUrl;
    if (picUrl && /^https?:\/\//i.test(picUrl)) {
      const httpsUrl = picUrl.replace(/^http:\/\//i, 'https://');
      return httpsUrl.includes('?') ? httpsUrl : `${httpsUrl}?param=480y480`;
    }
  } catch {
    // Fallback to HTML meta scraping
  }
  return null;
}

async function resolveBilibiliCoverUrl(bvid: string): Promise<string | null> {
  try {
    const apiUrl = `https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`;
    const res = await safeFetch(apiUrl, {
      maxBytes: 512 * 1024,
      headers: {
        Referer: 'https://www.bilibili.com/',
        Accept: 'application/json'
      }
    });
    const data = JSON.parse(res.buffer.toString('utf8')) as {
      data?: { pic?: string };
    };
    const pic = data.data?.pic;
    if (pic) {
      return pic.startsWith('//') ? `https:${pic}` : pic.replace(/^http:\/\//i, 'https://');
    }
  } catch {
    // Fallback to HTML meta scraping
  }
  return null;
}

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

function extractMetaImageFromHtml(html: string, baseUrl: string): string | null {
  const candidates: string[] = [];

  const metaTagRegex = /<meta\b[^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = metaTagRegex.exec(html)) !== null) {
    const tag = match[0];
    const propMatch = tag.match(/\b(?:property|name)\s*=\s*["']([^"']+)["']/i);
    if (!propMatch) continue;
    const key = propMatch[1].toLowerCase();
    if (
      key === 'og:image' ||
      key === 'og:image:secure_url' ||
      key === 'twitter:image' ||
      key === 'twitter:image:src'
    ) {
      const contentMatch = tag.match(/\bcontent\s*=\s*["']([^"']+)["']/i);
      if (contentMatch?.[1]) {
        candidates.push(decodeHtmlEntities(contentMatch[1].trim()));
      }
    }
  }

  // <link rel="image_src" href="...">
  const linkImageMatch = html.match(
    /<link\b[^>]*\brel\s*=\s*["']image_src["'][^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*>/i
  );
  if (linkImageMatch?.[1]) {
    candidates.push(decodeHtmlEntities(linkImageMatch[1].trim()));
  }

  // JSON-LD "images": ["..."] or "image": "..."
  const ldRegex = /<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  while ((match = ldRegex.exec(html)) !== null) {
    try {
      const parsed = JSON.parse(match[1].trim()) as {
        image?: string | string[] | { url?: string };
        images?: string[];
      };
      if (typeof parsed.image === 'string') {
        candidates.push(parsed.image);
      } else if (Array.isArray(parsed.image) && typeof parsed.image[0] === 'string') {
        candidates.push(parsed.image[0]);
      } else if (
        parsed.image &&
        typeof parsed.image === 'object' &&
        !Array.isArray(parsed.image) &&
        typeof parsed.image.url === 'string'
      ) {
        candidates.push(parsed.image.url);
      }
      if (Array.isArray(parsed.images) && typeof parsed.images[0] === 'string') {
        candidates.push(parsed.images[0]);
      }
    } catch {
      // Ignore malformed JSON-LD
    }
  }

  for (const raw of candidates) {
    if (!raw || raw.startsWith('data:')) continue;
    try {
      const resolved = new URL(raw, baseUrl).toString();
      if (/^https?:\/\//i.test(resolved)) {
        return resolved;
      }
    } catch {
      // Ignore invalid candidate
    }
  }

  return null;
}

async function downloadImageBuffer(imageUrl: string, refererUrl?: string): Promise<Buffer | null> {
  const headers: Record<string, string> = {
    Accept: 'image/avif,image/webp,image/apng,image/jpeg,image/png,image/*,*/*;q=0.8'
  };
  if (refererUrl) {
    try {
      headers.Referer = `${new URL(refererUrl).origin}/`;
    } catch {
      // Ignore invalid referer
    }
  }
  const res = await safeFetch(imageUrl, { maxBytes: MAX_IMAGE_BYTES, headers });
  if (res.buffer.length === 0) return null;
  if (res.contentType && !res.contentType.startsWith('image/') && !res.contentType.includes('octet-stream')) {
    return null;
  }
  return res.buffer;
}

/**
 * Fetches a cover image buffer from a music/media platform share URL (or direct image URL).
 * Supports NetEase Cloud Music, Bilibili, YouTube, and generic OpenGraph / Twitter Card / JSON-LD pages.
 */
export async function fetchCoverImageFromUrl(rawUrl: string): Promise<Buffer | null> {
  const normalizedUrl = normalizeShareUrl(rawUrl);

  try {
    // 1. Platform fast paths before scraping HTML
    const neteaseId = extractNeteaseSongId(normalizedUrl);
    if (neteaseId) {
      const picUrl = await resolveNeteaseCoverUrl(neteaseId);
      if (picUrl) {
        const buf = await downloadImageBuffer(picUrl, 'https://music.163.com/');
        if (buf) return buf;
      }
    }

    const ytId = extractYouTubeVideoId(normalizedUrl);
    if (ytId) {
      for (const variant of ['hqdefault.jpg', 'mqdefault.jpg']) {
        try {
          const buf = await downloadImageBuffer(`https://i.ytimg.com/vi/${ytId}/${variant}`);
          if (buf) return buf;
        } catch {
          // try next variant
        }
      }
    }

    const bvid = extractBilibiliBvid(normalizedUrl);
    if (bvid) {
      const picUrl = await resolveBilibiliCoverUrl(bvid);
      if (picUrl) {
        const buf = await downloadImageBuffer(picUrl, 'https://www.bilibili.com/');
        if (buf) return buf;
      }
    }

    // 2. Fetch page (follows short-link redirects like 163cn.tv, b23.tv, etc.)
    const page = await safeFetch(normalizedUrl, {
      maxBytes: MAX_HTML_BYTES,
      headers: {
        Accept: 'text/html,application/xhtml+xml,image/*,*/*;q=0.8'
      }
    });

    // Direct image URL
    if (page.contentType.startsWith('image/') && page.buffer.length > 0) {
      return page.buffer;
    }

    // Re-check platform fast paths after short-link redirect
    const redirectedNeteaseId = extractNeteaseSongId(page.finalUrl);
    if (redirectedNeteaseId && redirectedNeteaseId !== neteaseId) {
      const picUrl = await resolveNeteaseCoverUrl(redirectedNeteaseId);
      if (picUrl) {
        const buf = await downloadImageBuffer(picUrl, 'https://music.163.com/');
        if (buf) return buf;
      }
    }

    const redirectedBvid = extractBilibiliBvid(page.finalUrl);
    if (redirectedBvid && redirectedBvid !== bvid) {
      const picUrl = await resolveBilibiliCoverUrl(redirectedBvid);
      if (picUrl) {
        const buf = await downloadImageBuffer(picUrl, 'https://www.bilibili.com/');
        if (buf) return buf;
      }
    }

    // 3. Generic OpenGraph / Twitter Card / JSON-LD extraction
    const html = page.buffer.toString('utf8');
    const imageUrl = extractMetaImageFromHtml(html, page.finalUrl);
    if (!imageUrl) return null;

    return await downloadImageBuffer(imageUrl, page.finalUrl);
  } catch (err) {
    safeLog.warn('CoverFetcher', 'Failed to auto-extract cover from source URL', {
      reason: err instanceof Error ? err.name : 'unknown'
    });
    return null;
  }
}
