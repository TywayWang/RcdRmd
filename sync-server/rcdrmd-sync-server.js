/**
 * RcdRmd - Local Cross-Browser Sync Server (Node.js)
 * Coordinates Bilibili tabs, workspaces & deleted video records across Edge, Chrome, and Canary.
 * Zero external dependencies: uses built-in 'http' and 'fs'.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = parseInt(process.env.RCDRMD_PORT, 10) || 32188;
const DATASET_FILE = process.env.RCDRMD_DATASET_FILE || path.join(__dirname, 'rcdrmd-dataset.json');

// Shared token that must accompany every data request.
// The real hardening is localhost-only binding; this token blocks casual
// drive-by requests from arbitrary web pages that don't know it.
const SYNC_TOKEN = 'rcdrmd-local-sync-token';

function isValidToken(req) {
  return req.headers['x-rcdrmd-token'] === SYNC_TOKEN;
}

function cleanTitle(text) {
  if (!text) return '';
  return text
    .replace(/_哔哩哔哩_bilibili.*/i, '')
    .replace(/_哔哩哔哩.*/i, '')
    .replace(/ - 哔哩哔哩.*/i, '')
    .replace(/ - bilibili.*/i, '')
    .trim();
}

const ERROR_TITLE_PATTERNS = [
  /^视频去哪[了儿呢\?？\s]*$/i,
  /^啊叻[？\?]?\s*视频不见了.*/i,
  /^(404(\s*not\s*found)?|404|bilibili-404|404-bilibili|出错了(\s*-\s*bilibili\.com)?)$/i,
  /^(稿件不可见|该稿件已被下架|稿件已被UP主删除|抱歉[，,].*已被删除|非常抱歉.*|该内容已不存在)$/i,
  /^(原视频已失效|视频已失效|该视频已失效|已失效|视频不存在|原视频不存在|视频不见了)$/i,
  /^(已删除的B站视频|Unknown Video Title|（原视频标题未获取）|原视频标题未获取|（未获取到标题）|未获取到标题)$/i,
  /^(B站视频|B站页面|B站标签页|B站首页)$/i
];

function isHomepageOrUrlTitle(text) {
  if (!text) return false;
  const t = text.trim();
  const lower = t.toLowerCase();
  return (
    t === '哔哩哔哩' ||
    lower === 'bilibili' ||
    t === '哔哩哔哩-bilibili' ||
    /^哔哩哔哩\s*[（(].*干杯/i.test(t) ||
    /^(https?:\/\/)?(www\.)?bilibili\.com(\/|$)/i.test(t)
  );
}

function isDeletedOrErrorText(text) {
  if (!text) return false;
  const raw = text.trim();
  const cleaned = cleanTitle(raw);
  for (const pat of ERROR_TITLE_PATTERNS) {
    if (pat.test(raw) || (cleaned && pat.test(cleaned))) {
      return true;
    }
  }
  return false;
}

function isValidVideoTitle(text) {
  if (!text) return false;
  const t = cleanTitle(text);
  if (!t) return false;
  if (
    t === 'B站视频' ||
    t === 'B站页面' ||
    t === 'B站标签页' ||
    t === 'B站首页' ||
    isHomepageOrUrlTitle(t)
  ) {
    return false;
  }
  return !isDeletedOrErrorText(t);
}

function isValidChannel(channel) {
  return Boolean(channel && typeof channel === 'string' && channel.trim() && channel.trim() !== '未知UP主');
}

function extractBvid(url) {
  if (!url) return '';
  const pathMatch = url.match(/\/video\/(BV[0-9a-zA-Z]+)/i);
  if (pathMatch) return pathMatch[1];
  const queryMatch = url.match(/[?&]bvid=(BV[0-9a-zA-Z]+)/i);
  return queryMatch ? queryMatch[1] : '';
}

function extractVideoKey(url) {
  if (!url) return '';
  const bvid = extractBvid(url);
  if (bvid) return bvid;
  const avMatch = url.match(/\/video\/(av\d+)/i);
  if (avMatch) return avMatch[1].toLowerCase();
  const bangumiMatch = url.match(/\/bangumi\/play\/((?:ep|ss)\d+)/i);
  if (bangumiMatch) return `bangumi:${bangumiMatch[1].toLowerCase()}`;
  const cheeseMatch = url.match(/\/cheese\/play\/((?:ep|ss)\d+)/i);
  if (cheeseMatch) return `cheese:${cheeseMatch[1].toLowerCase()}`;
  return '';
}

function lookupFromDatasetHistory(dataObj, item) {
  const url = item.originalUrl || item.url || '';
  const bvid = item.bvid || extractBvid(url);
  const videoKey = bvid || item.videoKey || extractVideoKey(url);
  const history = dataObj.allTrackedHistory || {};
  const candidates = [];
  if (bvid && history[bvid]) candidates.push(history[bvid]);
  if (videoKey && history[videoKey]) candidates.push(history[videoKey]);
  for (const bData of Object.values(dataObj.browsers || {})) {
    for (const t of (bData.tabs || [])) {
      const tUrl = t.url || '';
      const tBvid = t.bvid || extractBvid(tUrl);
      const tKey = tBvid || extractVideoKey(tUrl);
      if ((bvid && tBvid === bvid) || (videoKey && tKey === videoKey)) {
        candidates.push(t);
      }
    }
  }
  let title = '';
  let channel = '';
  for (const c of candidates) {
    if (!title && isValidVideoTitle(c.title)) title = cleanTitle(c.title);
    if (!channel && isValidChannel(c.channel)) channel = c.channel.trim();
    if (title && channel) break;
  }
  return { title, channel };
}

function loadDataset() {
  try {
    if (fs.existsSync(DATASET_FILE)) {
      const content = fs.readFileSync(DATASET_FILE, 'utf-8');
      return JSON.parse(content);
    }
  } catch (err) {
    console.error('[Sync Server] Error reading dataset:', err.message);
  }

  return {
    version: '1.0.0',
    updatedAt: new Date().toISOString(),
    browsers: {},
    deletedVideos: [],
    allTrackedHistory: {}
  };
}

function saveDataset(data) {
  try {
    data.updatedAt = new Date().toISOString();
    const tempFile = `${DATASET_FILE}.tmp`;
    fs.writeFileSync(tempFile, JSON.stringify(data, null, 2), 'utf-8');
    fs.renameSync(tempFile, DATASET_FILE);
  } catch (err) {
    console.error('[Sync Server] Error saving dataset:', err.message);
  }
}

let dataset = loadDataset();

function mergeHistoryEntry(videoKey, item, fallbackBrowser) {
  if (!videoKey || !item) return;
  const url = item.url || '';
  const bvid = item.bvid || extractBvid(url);
  const validTitle = isValidVideoTitle(item.title) ? cleanTitle(item.title) : '';
  const validChannel = isValidChannel(item.channel) ? item.channel.trim() : '';
  if (!validTitle && !validChannel) return;

  if (!dataset.allTrackedHistory) dataset.allTrackedHistory = {};
  const existing = dataset.allTrackedHistory[videoKey] || {};
  dataset.allTrackedHistory[videoKey] = {
    bvid: bvid || existing.bvid || '',
    videoKey,
    title: validTitle || (isValidVideoTitle(existing.title) ? cleanTitle(existing.title) : ''),
    channel: validChannel || (isValidChannel(existing.channel) ? existing.channel.trim() : ''),
    url: url || existing.url || '',
    browser: item.browser || fallbackBrowser || existing.browser || '',
    workspace: item.workspace || existing.workspace || '',
    lastSeen: item.lastSeen || new Date().toISOString()
  };
}

function mergeDeletedVideosList(incomingDeleted, fallbackBrowser) {
  if (!dataset.deletedVideos) dataset.deletedVideos = [];
  (incomingDeleted || []).forEach(delItem => {
    const r = (delItem.reason || '').toLowerCase();
    if (r.includes('http 412') || r.includes('http 403') || r.includes('http 429') || r.includes('http 5')) {
      return;
    }

    const histMatch = lookupFromDatasetHistory(dataset, delItem);
    if (!isValidVideoTitle(delItem.title) && histMatch.title) {
      delItem.title = histMatch.title;
    }
    if (!isValidChannel(delItem.channel) && histMatch.channel) {
      delItem.channel = histMatch.channel;
    }

    const matchIdx = dataset.deletedVideos.findIndex(v =>
      (v.bvid && delItem.bvid && v.bvid === delItem.bvid) ||
      (v.id && delItem.id && v.id === delItem.id)
    );

    if (matchIdx === -1) {
      dataset.deletedVideos.unshift({
        ...delItem,
        recordedByServerAt: delItem.recordedByServerAt || new Date().toISOString()
      });
      console.log(`[Sync Server] ⚠️ Registered DELETED video from ${fallbackBrowser || delItem.browser || 'Unknown'}: "${delItem.title}" (${delItem.channel})`);
    } else {
      const target = dataset.deletedVideos[matchIdx];
      if (isValidVideoTitle(delItem.title)) {
        target.title = cleanTitle(delItem.title);
      } else if (!isValidVideoTitle(target.title) && histMatch.title) {
        target.title = histMatch.title;
      }
      if (isValidChannel(delItem.channel)) {
        target.channel = delItem.channel.trim();
      } else if (!isValidChannel(target.channel) && histMatch.channel) {
        target.channel = histMatch.channel;
      }
    }
  });

  dataset.deletedVideos = dataset.deletedVideos
    .filter(v => {
      const r = (v.reason || '').toLowerCase();
      return !r.includes('http 412') && !r.includes('http 403') && !r.includes('http 429') && !r.includes('http 5');
    })
    .map(v => {
      if (!isValidVideoTitle(v.title) || !isValidChannel(v.channel)) {
        const histMatch = lookupFromDatasetHistory(dataset, v);
        if (!isValidVideoTitle(v.title) && histMatch.title) v.title = histMatch.title;
        if (!isValidChannel(v.channel) && histMatch.channel) v.channel = histMatch.channel;
      }
      return v;
    });
}

function setCorsHeaders(req, res) {
  // Only reflect the origin when the caller presents a valid token.
  // The extension talks to this server via its `host_permissions`, so it
  // bypasses CORS entirely and is unaffected by this tightening.
  if (isValidToken(req)) {
    res.setHeader('Access-Control-Allow-Origin', '*');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept, X-RcdRmd-Token');
}

const server = http.createServer((req, res) => {
  setCorsHeaders(req, res);

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url, `http://localhost:${PORT}`);

  // Authentication check: require the shared token on every data endpoint.
  // Without it, an arbitrary web page cannot read the dataset or inject
  // polluting records via a no-cors form/body POST.
  if ((req.method === 'GET' || req.method === 'POST') && !isValidToken(req)) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Unauthorized: missing or invalid X-RcdRmd-Token' }));
    return;
  }

  // Route: GET /api/status
  if (req.method === 'GET' && url.pathname === '/api/status') {
    const activeBrowsers = Object.keys(dataset.browsers || {});
    let totalTabs = 0;
    activeBrowsers.forEach(b => {
      totalTabs += (dataset.browsers[b].tabs || []).length;
    });

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      status: 'online',
      version: '1.0.0',
      port: PORT,
      activeBrowsers,
      totalTabsAcrossBrowsers: totalTabs,
      totalDeletedVideos: (dataset.deletedVideos || []).length,
      datasetFile: path.basename(DATASET_FILE),
      updatedAt: dataset.updatedAt
    }));
    return;
  }

  // Route: GET /api/dataset
  if (req.method === 'GET' && url.pathname === '/api/dataset') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(dataset, null, 2));
    return;
  }

  // Route: POST /api/sync
  if (req.method === 'POST' && url.pathname === '/api/sync') {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 10 * 1024 * 1024) {
        req.destroy();
      }
    });

    req.on('end', () => {
      try {
        const payload = JSON.parse(body || '{}');
        const browserName = payload.browser || 'Unknown Browser';
        const incomingTabs = Array.isArray(payload.tabs) ? payload.tabs : [];
        const incomingDeleted = Array.isArray(payload.deletedVideos) ? payload.deletedVideos : [];
        const incomingWindows = payload.windows || {};

        // 1. Update this browser's tabs & workspaces
        if (!dataset.browsers) dataset.browsers = {};
        dataset.browsers[browserName] = {
          name: browserName,
          lastHeartbeat: new Date().toISOString(),
          windows: incomingWindows,
          tabs: incomingTabs
        };

        // 2. Merge tracked video titles & channels in history without clobbering existing fields
        incomingTabs.forEach(t => {
          const bvid = t.bvid || extractBvid(t.url);
          const videoKey = bvid || extractVideoKey(t.url);
          mergeHistoryEntry(videoKey, t, browserName);
        });

        // 3. Merge deleted videos (ignoring any legacy false HTTP 412 / network errors)
        mergeDeletedVideosList(incomingDeleted, browserName);

        saveDataset(dataset);

        // 4. Flatten all opening tabs from all browsers
        const allOpeningTabs = [];
        Object.keys(dataset.browsers).forEach(bKey => {
          const bData = dataset.browsers[bKey];
          if (Array.isArray(bData.tabs)) {
            allOpeningTabs.push(...bData.tabs);
          }
        });

        console.log(`[Sync Server] Synced with "${browserName}" (${incomingTabs.length} tabs, ${incomingDeleted.length} deleted). Total across browsers: ${allOpeningTabs.length} tabs.`);

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          serverTime: new Date().toISOString(),
          activeBrowsers: Object.keys(dataset.browsers),
          allOpeningTabs: allOpeningTabs,
          deletedVideos: dataset.deletedVideos,
          allTrackedHistory: dataset.allTrackedHistory || {}
        }));
      } catch (err) {
        console.error('[Sync Server] Error processing sync request:', err);
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // Route: POST /api/dataset (persist full dataset snapshot directly to sync-server dataset file)
  if (req.method === 'POST' && url.pathname === '/api/dataset') {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 20 * 1024 * 1024) {
        req.destroy();
      }
    });

    req.on('end', () => {
      try {
        const payload = JSON.parse(body || '{}');
        if (payload.browsers && typeof payload.browsers === 'object') {
          if (!dataset.browsers) dataset.browsers = {};
          for (const [bName, bData] of Object.entries(payload.browsers)) {
            if (!bData || typeof bData !== 'object') continue;
            dataset.browsers[bName] = {
              name: bData.name || bName,
              lastHeartbeat: bData.lastHeartbeat || new Date().toISOString(),
              windows: bData.windows || {},
              tabs: Array.isArray(bData.tabs) ? bData.tabs : []
            };
          }
        }

        if (payload.allTrackedHistory && typeof payload.allTrackedHistory === 'object') {
          for (const [k, rec] of Object.entries(payload.allTrackedHistory)) {
            const bvid = (rec && rec.bvid) || extractBvid(rec && rec.url);
            const videoKey = bvid || (rec && rec.videoKey) || extractVideoKey(rec && rec.url) || k;
            mergeHistoryEntry(videoKey, rec, rec && rec.browser);
          }
        }

        if (Array.isArray(payload.deletedVideos)) {
          mergeDeletedVideosList(payload.deletedVideos, '');
        }

        saveDataset(dataset);

        const datasetFileName = path.basename(DATASET_FILE);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          datasetFile: datasetFileName,
          datasetPath: `sync-server/${datasetFileName}`,
          updatedAt: dataset.updatedAt,
          totalTrackedHistory: Object.keys(dataset.allTrackedHistory || {}).length
        }));
      } catch (err) {
        console.error('[Sync Server] Error saving dataset snapshot:', err);
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Endpoint not found' }));
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('====================================================');
  console.log(`  RcdRmd Local Cross-Browser Sync Hub`);
  console.log(`  Running on: http://127.0.0.1:${PORT}`);
  console.log(`  Dataset storage: ${path.basename(DATASET_FILE)}`);
  console.log(`  Ready for Microsoft Edge, Chrome & Chrome Canary`);
  console.log('====================================================');
});
