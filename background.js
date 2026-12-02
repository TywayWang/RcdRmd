/**
 * RcdRmd - Background Service Worker
 * Manages multi-window / workspace Bilibili tab tracking, deletion detection,
 * 30-min alarm sync, 2-hour local dataset file backup & lookup,
 * cross-browser coordination, and yellow notification icon/badge states.
 */

const SYNC_SERVER_DEFAULT_URL = 'http://127.0.0.1:32188';
const SYNC_TOKEN = 'rcdrmd-local-sync-token';
const SYNC_ALARM_NAME = 'rcdrmd-30min-sync';
const SYNC_INTERVAL_MINUTES = 30;
const LOCAL_SAVE_ALARM_NAME = 'rcdrmd-2hour-local-save';
const LOCAL_SAVE_INTERVAL_MINUTES = 120;
const LOCAL_SAVE_INTERVAL_MS = LOCAL_SAVE_INTERVAL_MINUTES * 60 * 1000;
const LOCAL_BACKUP_FILENAME = 'RcdRmd/rcdrmd-dataset.json';
const OPFS_DATASET_FILENAME = 'rcdrmd-dataset.json';

// Detect browser identity (Edge, Chrome Canary, or Chrome)
async function getBrowserName() {
  const { customBrowserName } = await chrome.storage.local.get('customBrowserName');
  if (customBrowserName && customBrowserName.trim()) {
    return customBrowserName.trim();
  }

  const ua = navigator.userAgent || '';
  if (ua.includes('Edg/')) {
    return 'Microsoft Edge';
  }

  if (ua.includes('Chrome/')) {
    if (ua.includes('Canary') || (navigator.userAgentData && navigator.userAgentData.brands &&
        navigator.userAgentData.brands.some(b => b.brand.toLowerCase().includes('canary')))) {
      return 'Google Chrome Canary';
    }
    return 'Google Chrome';
  }

  return 'Chromium Browser';
}

// Get or auto-assign a workspace/window name
async function getWorkspaceName(windowId) {
  const { windowNames = {} } = await chrome.storage.local.get('windowNames');
  if (windowNames[windowId]) {
    return windowNames[windowId];
  }

  const assigned = `工作区 ${windowId}`;
  windowNames[windowId] = assigned;
  await chrome.storage.local.set({ windowNames });
  return assigned;
}

// Clean titles from Bilibili
function cleanTitle(text) {
  if (!text) return '';
  return text
    .replace(/_哔哩哔哩_bilibili.*/i, '')
    .replace(/_哔哩哔哩.*/i, '')
    .replace(/ - 哔哩哔哩.*/i, '')
    .replace(/ - bilibili.*/i, '')
    .trim();
}

// Error title patterns representing Bilibili video deletion / removal pages
const ERROR_TITLE_PATTERNS = [
  /^视频去哪[了儿呢\?？\s]*$/i,
  /^啊叻[？\?]?\s*视频不见了.*/i,
  /^(404(\s*not\s*found)?|404|bilibili-404|404-bilibili|出错了(\s*-\s*bilibili\.com)?)$/i,
  /^(稿件不可见|该稿件已被下架|稿件已被UP主删除|抱歉[，,].*已被删除|非常抱歉.*|该内容已不存在)$/i,
  /^(原视频已失效|视频已失效|该视频已失效|已失效|视频不存在|原视频不存在|视频不见了)$/i,
  /^(已删除的B站视频|Unknown Video Title|（原视频标题未获取）|原视频标题未获取|（未获取到标题）|未获取到标题)$/i,
  /^(B站视频|B站页面|B站标签页|B站首页)$/i
];

// Check if text is a generic Bilibili homepage title or URL rather than a video title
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

// Check if text indicates a removed/deleted video or error state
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

// Check if title is a valid, real video title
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

// Check if channel (UP主) name is valid and non-placeholder
function isValidChannel(channel) {
  if (!channel || typeof channel !== 'string') return false;
  const c = channel.trim();
  return Boolean(c && c !== '未知UP主');
}

// Extract BVID from URL (path or query parameter)
function extractBvid(url) {
  if (!url) return '';
  const pathMatch = url.match(/\/video\/(BV[0-9a-zA-Z]+)/i);
  if (pathMatch) return pathMatch[1];
  const queryMatch = url.match(/[?&]bvid=(BV[0-9a-zA-Z]+)/i);
  return queryMatch ? queryMatch[1] : '';
}

// Extract stable video identifier across BV, av, bangumi, cheese, or festival URLs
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

  const festivalMatch = url.match(/\/festival\/([^/?#]+)/i);
  if (festivalMatch) return `festival:${festivalMatch[1]}`;

  return '';
}

// Normalize video URL by stripping tracking query parameters while keeping identity
function normalizeVideoUrl(url) {
  if (!url) return '';
  try {
    const parsed = new URL(url);
    const bvidQuery = parsed.searchParams.get('bvid');
    if (bvidQuery && /^BV[0-9a-zA-Z]+$/i.test(bvidQuery)) {
      return `${parsed.origin}${parsed.pathname}?bvid=${bvidQuery}`;
    }
    return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
  } catch (e) {
    return url.split('#')[0].split('?')[0].replace(/\/+$/, '');
  }
}

// Merge a video metadata record into a history dictionary without clobbering valid title/channel
function mergeHistoryRecord(historyMap, record) {
  if (!historyMap || !record) return false;
  const rawUrl = record.originalUrl || record.url || '';
  if (rawUrl && isLandingPageOrError(rawUrl) && !record.bvid) return false;
  const bvid = record.bvid || extractBvid(rawUrl) || '';
  const videoKey = bvid || record.videoKey || extractVideoKey(rawUrl);
  const normUrl = isLandingPageOrError(rawUrl) ? '' : normalizeVideoUrl(rawUrl);
  const key = videoKey || normUrl;
  if (!key) return false;

  const incomingTitle = isValidVideoTitle(record.title) ? cleanTitle(record.title) : '';
  const incomingChannel = isValidChannel(record.channel) ? record.channel.trim() : '';
  if (!incomingTitle && !incomingChannel) return false;

  const existing = historyMap[key] || {};
  const mergedTitle = incomingTitle || (isValidVideoTitle(existing.title) ? cleanTitle(existing.title) : '');
  const mergedChannel = incomingChannel || (isValidChannel(existing.channel) ? existing.channel.trim() : '');

  historyMap[key] = {
    bvid: bvid || existing.bvid || '',
    videoKey: key,
    title: mergedTitle,
    channel: mergedChannel,
    url: record.originalUrl || record.url || existing.url || (bvid ? `https://www.bilibili.com/video/${bvid}` : ''),
    browser: record.browser || existing.browser || '',
    workspace: record.workspace || existing.workspace || '',
    lastSeen: record.lastSeen || record.lastUpdated || new Date().toISOString()
  };

  // Mirror under bvid too if primary key was different
  if (bvid && key !== bvid) {
    historyMap[bvid] = historyMap[key];
  }
  return true;
}

// Extract all video/tab records from any dataset file structure
function extractRecordsFromDatasetObj(rawDataset) {
  const records = [];
  if (!rawDataset) return records;

  if (Array.isArray(rawDataset)) {
    return rawDataset.filter(Boolean);
  }
  if (typeof rawDataset !== 'object') return records;

  const collectMap = (mapObj) => {
    if (mapObj && typeof mapObj === 'object' && !Array.isArray(mapObj)) {
      for (const [k, v] of Object.entries(mapObj)) {
        if (v && typeof v === 'object') {
          records.push({
            ...v,
            bvid: v.bvid || (/^BV[0-9a-zA-Z]+$/i.test(k) ? k : extractBvid(v.originalUrl || v.url))
          });
        }
      }
    }
  };

  collectMap(rawDataset.allTrackedHistory);
  collectMap(rawDataset.videoHistory);
  collectMap(rawDataset.localDatasetHistory);

  if (rawDataset.browsers && typeof rawDataset.browsers === 'object') {
    for (const [bName, bData] of Object.entries(rawDataset.browsers)) {
      if (bData && Array.isArray(bData.tabs)) {
        for (const t of bData.tabs) {
          if (t && typeof t === 'object') {
            records.push({ ...t, browser: t.browser || bName });
          }
        }
      }
    }
  }

  if (Array.isArray(rawDataset.tabs)) {
    records.push(...rawDataset.tabs.filter(Boolean));
  }
  if (Array.isArray(rawDataset.openVideos)) {
    records.push(...rawDataset.openVideos.filter(Boolean));
  }
  if (Array.isArray(rawDataset.deletedVideos)) {
    records.push(...rawDataset.deletedVideos.filter(Boolean));
  }

  return records;
}

// Read persisted local dataset JSON file from Origin Private File System (OPFS)
async function readLocalDatasetFromOpfs() {
  try {
    if (typeof navigator === 'undefined' || !navigator.storage || typeof navigator.storage.getDirectory !== 'function') {
      return null;
    }
    const root = await navigator.storage.getDirectory();
    const handle = await root.getFileHandle(OPFS_DATASET_FILENAME);
    const file = await handle.getFile();
    const text = await file.text();
    return text ? JSON.parse(text) : null;
  } catch (err) {
    return null;
  }
}

// Write persisted local dataset JSON file to Origin Private File System (OPFS)
async function writeLocalDatasetToOpfs(dataset) {
  try {
    if (typeof navigator === 'undefined' || !navigator.storage || typeof navigator.storage.getDirectory !== 'function') {
      return false;
    }
    const root = await navigator.storage.getDirectory();
    const handle = await root.getFileHandle(OPFS_DATASET_FILENAME, { create: true });
    const writable = await handle.createWritable();
    await writable.write(JSON.stringify(dataset, null, 2));
    await writable.close();
    return true;
  } catch (err) {
    console.warn('[RcdRmd] Unable to write OPFS dataset file:', err?.message || err);
    return false;
  }
}

// Encode dataset JSON to a UTF-8 safe data URL for chrome.downloads in MV3 Service Workers
function jsonToDataUrl(obj) {
  const jsonStr = JSON.stringify(obj, null, 2);
  if (typeof TextEncoder !== 'undefined' && typeof btoa === 'function') {
    const bytes = new TextEncoder().encode(jsonStr);
    let binary = '';
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
    }
    return `data:application/json;base64,${btoa(binary)}`;
  }
  return `data:application/json;charset=utf-8,${encodeURIComponent(jsonStr)}`;
}

// Load cumulative history & tab records from local dataset files (OPFS + storage + optional sync server)
async function loadLocalDatasetContext(includeRemoteFetch = false) {
  const {
    localDatasetHistory = {},
    syncServerUrl = SYNC_SERVER_DEFAULT_URL,
    syncServerStatus = 'offline'
  } = await chrome.storage.local.get(['localDatasetHistory', 'syncServerUrl', 'syncServerStatus']);

  const mergedHistory = {};
  const localTabs = [];

  for (const rec of extractRecordsFromDatasetObj({ allTrackedHistory: localDatasetHistory })) {
    mergeHistoryRecord(mergedHistory, rec);
  }

  const opfsDataset = await readLocalDatasetFromOpfs();
  if (opfsDataset) {
    for (const rec of extractRecordsFromDatasetObj(opfsDataset)) {
      mergeHistoryRecord(mergedHistory, rec);
    }
    if (opfsDataset.browsers && typeof opfsDataset.browsers === 'object') {
      for (const bData of Object.values(opfsDataset.browsers)) {
        if (bData && Array.isArray(bData.tabs)) {
          localTabs.push(...bData.tabs);
        }
      }
    }
  }

  if (includeRemoteFetch && syncServerStatus === 'connected' && typeof fetch === 'function') {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1500);
      const resp = await fetch(`${syncServerUrl}/api/dataset`, {
        headers: { 'X-RcdRmd-Token': SYNC_TOKEN },
        signal: controller.signal
      });
      clearTimeout(timer);
      if (resp && resp.ok) {
        const remoteDataset = await resp.json();
        for (const rec of extractRecordsFromDatasetObj(remoteDataset)) {
          mergeHistoryRecord(mergedHistory, rec);
        }
        if (remoteDataset?.browsers && typeof remoteDataset.browsers === 'object') {
          for (const bData of Object.values(remoteDataset.browsers)) {
            if (bData && Array.isArray(bData.tabs)) {
              localTabs.push(...bData.tabs);
            }
          }
        }
      }
    } catch (e) {
      // Ignore unreachable sync server during fallback lookup
    }
  }

  return {
    localDatasetHistory: mergedHistory,
    localDatasetTabs: localTabs,
    opfsDataset
  };
}

// Search browser history for original video title if local memory was lost
async function lookupTitleFromBrowserHistory(bvid, originalUrl) {
  if (typeof chrome === 'undefined' || !chrome.history || !chrome.history.search) {
    return null;
  }
  const targetKey = bvid || extractVideoKey(originalUrl);
  const normTargetUrl = normalizeVideoUrl(originalUrl);

  return new Promise((resolve) => {
    try {
      const query = bvid || targetKey || normTargetUrl || originalUrl || '';
      if (!query) return resolve(null);
      chrome.history.search({ text: query, maxResults: 25 }, (items) => {
        if (!items || !items.length) return resolve(null);
        for (const item of items) {
          if (!item.url) continue;
          const itemKey = extractVideoKey(item.url);
          const normItemUrl = normalizeVideoUrl(item.url);
          const matches =
            (bvid && item.url.includes(bvid)) ||
            (targetKey && itemKey === targetKey) ||
            (normTargetUrl && normItemUrl === normTargetUrl) ||
            (originalUrl && item.url === originalUrl);
          if (matches) {
            const cleaned = cleanTitle(item.title);
            if (isValidVideoTitle(cleaned)) {
              return resolve(cleaned);
            }
          }
        }
        resolve(null);
      });
    } catch (e) {
      resolve(null);
    }
  });
}

// Find a matching entry inside an object-map or array by tabId, bvid, videoKey, or normalized URL
function findMatchingRecord(collection, { tabId, bvid, videoKey, normUrl, requireValidTitle = false, requireValidChannel = false }) {
  if (!collection) return null;
  const isArray = Array.isArray(collection);
  const list = isArray ? collection : Object.values(collection);

  const satisfies = (entry) => {
    if (!entry) return false;
    if (requireValidTitle && !isValidVideoTitle(entry.title)) return false;
    if (requireValidChannel && !isValidChannel(entry.channel)) return false;
    return true;
  };

  if (!isArray) {
    if (tabId && collection[tabId] && satisfies(collection[tabId])) return collection[tabId];
    if (bvid && collection[bvid] && satisfies(collection[bvid])) return collection[bvid];
    if (videoKey && collection[videoKey] && satisfies(collection[videoKey])) return collection[videoKey];
    if (normUrl && collection[normUrl] && satisfies(collection[normUrl])) return collection[normUrl];
  }

  return list.find((entry) => {
    if (!satisfies(entry)) return false;
    const entryUrl = entry.originalUrl || entry.url || '';
    const entryBvid = entry.bvid || extractBvid(entryUrl);
    const entryKey = entry.videoKey || extractVideoKey(entryUrl);
    const entryNormUrl = normalizeVideoUrl(entryUrl);
    return (
      (bvid && entryBvid === bvid) ||
      (videoKey && entryKey === videoKey) ||
      (normUrl && entryNormUrl && entryNormUrl === normUrl)
    );
  }) || null;
}

// Fully resolve video title and channel across all local stores, local dataset files, and history
async function resolveTitleAndChannel(item, storageContext = null) {
  const ctx = storageContext || await chrome.storage.local.get([
    'videoHistory', 'trackedTabs', 'lastSyncDataset', 'crossBrowserTabs', 'localDatasetHistory'
  ]);
  const videoHistory = ctx.videoHistory || {};
  const trackedTabs = ctx.trackedTabs || {};
  const lastSyncDataset = ctx.lastSyncDataset || {};
  const crossBrowserTabs = ctx.crossBrowserTabs || [];

  let localDatasetHistory = ctx.localDatasetHistory;
  let localDatasetTabs = ctx.localDatasetTabs;
  if (!localDatasetHistory || !localDatasetTabs) {
    const loadedLocal = await loadLocalDatasetContext(false);
    localDatasetHistory = localDatasetHistory || loadedLocal.localDatasetHistory;
    localDatasetTabs = localDatasetTabs || loadedLocal.localDatasetTabs;
  }

  const originalUrl = item.originalUrl || item.url || '';
  const bvid = item.bvid || extractBvid(originalUrl) || '';
  const videoKey = bvid || item.videoKey || extractVideoKey(originalUrl) || '';
  const normUrl = normalizeVideoUrl(originalUrl);
  const tabId = item.tabId;
  const lookupKey = { tabId, bvid, videoKey, normUrl };

  const storesInPriority = [
    trackedTabs,
    lastSyncDataset,
    videoHistory,
    localDatasetHistory,
    localDatasetTabs,
    crossBrowserTabs
  ];

  let resolvedTitle = isValidVideoTitle(item.title) ? cleanTitle(item.title) : '';
  if (!resolvedTitle) {
    for (const store of storesInPriority) {
      const found = findMatchingRecord(store, { ...lookupKey, requireValidTitle: true });
      if (found) {
        resolvedTitle = cleanTitle(found.title);
        break;
      }
    }
  }

  let resolvedChannel = isValidChannel(item.channel) ? item.channel.trim() : '';
  if (!resolvedChannel) {
    for (const store of storesInPriority) {
      const found = findMatchingRecord(store, { ...lookupKey, requireValidChannel: true });
      if (found) {
        resolvedChannel = found.channel.trim();
        break;
      }
    }
  }

  // If title or channel is still missing and sync server might have a newer file copy, query it
  if ((!resolvedTitle || !resolvedChannel) && !ctx._remoteChecked) {
    const remoteLoaded = await loadLocalDatasetContext(true);
    if (!resolvedTitle) {
      const foundRemote = findMatchingRecord(remoteLoaded.localDatasetHistory, { ...lookupKey, requireValidTitle: true }) ||
        findMatchingRecord(remoteLoaded.localDatasetTabs, { ...lookupKey, requireValidTitle: true });
      if (foundRemote) resolvedTitle = cleanTitle(foundRemote.title);
    }
    if (!resolvedChannel) {
      const foundRemoteCh = findMatchingRecord(remoteLoaded.localDatasetHistory, { ...lookupKey, requireValidChannel: true }) ||
        findMatchingRecord(remoteLoaded.localDatasetTabs, { ...lookupKey, requireValidChannel: true });
      if (foundRemoteCh) resolvedChannel = foundRemoteCh.channel.trim();
    }
  }

  // Fallback to browser history
  if (!resolvedTitle && (bvid || videoKey || normUrl)) {
    const histTitle = await lookupTitleFromBrowserHistory(bvid, originalUrl);
    if (isValidVideoTitle(histTitle)) {
      resolvedTitle = histTitle;
    }
  }

  return {
    title: resolvedTitle || (isValidVideoTitle(item.title) ? cleanTitle(item.title) : '（原视频标题未获取）'),
    channel: resolvedChannel || '未知UP主'
  };
}

// Shared helper to repair any deletedVideos missing valid titles or channels
async function repairDeletedVideosList(deletedVideos, storageCtx, videoHistory) {
  let repairedCount = 0;
  for (const v of deletedVideos) {
    const needsTitle = !isValidVideoTitle(v.title);
    const needsChannel = !isValidChannel(v.channel);
    if (needsTitle || needsChannel) {
      const rep = await resolveTitleAndChannel(v, storageCtx);
      if (needsTitle && isValidVideoTitle(rep.title)) {
        v.title = rep.title;
        repairedCount++;
      } else if (needsTitle) {
        v.title = '（原视频标题未获取）';
      }
      if (needsChannel && isValidChannel(rep.channel)) {
        v.channel = rep.channel;
        repairedCount++;
      }
      if (isValidVideoTitle(v.title) || isValidChannel(v.channel)) {
        mergeHistoryRecord(videoHistory, {
          bvid: v.bvid,
          originalUrl: v.originalUrl || (v.bvid ? `https://www.bilibili.com/video/${v.bvid}` : ''),
          title: v.title,
          channel: v.channel,
          browser: v.browser
        });
      }
    }
  }
  return repairedCount;
}

// Check if URL is any Bilibili page
function isBilibiliUrl(url) {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.hostname.endsWith('bilibili.com');
  } catch (e) {
    return false;
  }
}

// Check if URL is a Bilibili video page
function isBilibiliVideoUrl(url) {
  if (!url) return false;
  return /bilibili\.com\/video\/(BV|av)/i.test(url) ||
         /bilibili\.com\/bangumi\/play\//i.test(url) ||
         /bilibili\.com\/festival\//i.test(url) ||
         /bilibili\.com\/cheese\/play\//i.test(url) ||
         /bilibili\.com\/list\/.*[?&]bvid=BV/i.test(url);
}

// Check if URL is landing page or error page
function isLandingPageOrError(url) {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    if (parsed.hostname.endsWith('bilibili.com')) {
      if (parsed.pathname === '/' || parsed.pathname === '' || parsed.pathname === '/index.html') {
        return true;
      }
      if (parsed.pathname.includes('/404')) {
        return true;
      }
    }
  } catch (e) {
    // Ignore invalid URL
  }
  return false;
}

// Update Action Badge and Icon (Yellow notification symbol)
async function updateBadgeAndIcon() {
  try {
    const { deletedVideos = [] } = await chrome.storage.local.get('deletedVideos');
    const unacknowledgedCount = deletedVideos.filter(v => !v.acknowledged).length;

    if (unacknowledgedCount > 0) {
      await chrome.action.setBadgeText({ text: String(unacknowledgedCount) });
      await chrome.action.setBadgeBackgroundColor({ color: '#FFB800' });
      if (chrome.action.setBadgeTextColor) {
        await chrome.action.setBadgeTextColor({ color: '#000000' });
      }
      await chrome.action.setIcon({
        path: {
          "16": "icons/icon-yellow-16.png",
          "32": "icons/icon-yellow-32.png",
          "48": "icons/icon-yellow-48.png",
          "128": "icons/icon-yellow-128.png"
        }
      });
      await chrome.action.setTitle({
        title: `RcdRmd: 发现 ${unacknowledgedCount} 个已被UP主删除的B站视频！点击查看`
      });
    } else {
      await chrome.action.setBadgeText({ text: '' });
      await chrome.action.setIcon({
        path: {
          "16": "icons/icon-16.png",
          "32": "icons/icon-32.png",
          "48": "icons/icon-48.png",
          "128": "icons/icon-128.png"
        }
      });
      await chrome.action.setTitle({
        title: 'RcdRmd - Bilibili Deleted Video Tracker'
      });
    }
  } catch (err) {
    console.error('[RcdRmd] Error updating badge/icon:', err);
  }
}


// Build consolidated dataset snapshot for local file storage (OPFS + Downloads + Sync Hub)
async function buildLocalDatasetSnapshot(contextOverrides = {}) {
  const stored = await chrome.storage.local.get([
    'trackedTabs',
    'videoHistory',
    'localDatasetHistory',
    'deletedVideos',
    'windowNames',
    'crossBrowserTabs'
  ]);

  const trackedTabs = contextOverrides.trackedTabs || stored.trackedTabs || {};
  const videoHistory = { ...(stored.videoHistory || {}), ...(contextOverrides.videoHistory || {}) };
  const localDatasetHistory = { ...(stored.localDatasetHistory || {}), ...(contextOverrides.localDatasetHistory || {}) };
  const deletedVideos = contextOverrides.deletedVideos || stored.deletedVideos || [];
  const windowNames = contextOverrides.windowNames || stored.windowNames || {};
  const crossBrowserTabs = contextOverrides.crossBrowserTabs || stored.crossBrowserTabs || [];
  const browserName = contextOverrides.browserName || await getBrowserName();

  const existingOpfs = contextOverrides.opfsDataset !== undefined
    ? contextOverrides.opfsDataset
    : await readLocalDatasetFromOpfs();

  // Merge cumulative history from OPFS, storage, trackedTabs, and crossBrowserTabs
  const allTrackedHistory = {};
  if (existingOpfs) {
    for (const rec of extractRecordsFromDatasetObj(existingOpfs)) {
      mergeHistoryRecord(allTrackedHistory, rec);
    }
  }
  for (const rec of extractRecordsFromDatasetObj({ videoHistory, localDatasetHistory })) {
    mergeHistoryRecord(allTrackedHistory, rec);
  }
  for (const t of Object.values(trackedTabs)) {
    mergeHistoryRecord(allTrackedHistory, t);
    mergeHistoryRecord(videoHistory, t);
  }
  for (const t of crossBrowserTabs) {
    mergeHistoryRecord(allTrackedHistory, t);
  }

  // Construct current browser's open tabs snapshot (strictly preserving per-window/workspace separation)
  const currentTabsList = Object.values(trackedTabs).map(t => {
    const wsName = t.workspace || windowNames[t.windowId] || `工作区 ${t.windowId}`;
    const bvid = t.bvid || extractBvid(t.url) || '';
    const videoKey = bvid || extractVideoKey(t.url) || normalizeVideoUrl(t.url);
    const histMatch = allTrackedHistory[bvid] || allTrackedHistory[videoKey] || {};
    const title = isValidVideoTitle(t.title)
      ? cleanTitle(t.title)
      : (isValidVideoTitle(histMatch.title) ? histMatch.title : (t.title || 'B站标签页'));
    const channel = isValidChannel(t.channel)
      ? t.channel.trim()
      : (isValidChannel(histMatch.channel) ? histMatch.channel.trim() : '');

    return {
      tabId: t.tabId,
      windowId: t.windowId,
      workspace: wsName,
      bvid: bvid,
      title: title,
      channel: channel,
      url: t.url || '',
      browser: browserName,
      isBilibiliVideo: Boolean(t.isBilibiliVideo),
      openedAt: t.openedAt || new Date().toISOString(),
      lastUpdated: t.lastUpdated || new Date().toISOString()
    };
  });

  const windowsSummary = {};
  for (const t of currentTabsList) {
    const ws = t.workspace || `工作区 ${t.windowId}`;
    windowsSummary[ws] = (windowsSummary[ws] || 0) + 1;
  }

  const browsers = (existingOpfs && existingOpfs.browsers && typeof existingOpfs.browsers === 'object')
    ? { ...existingOpfs.browsers }
    : {};
  browsers[browserName] = {
    name: browserName,
    lastHeartbeat: new Date().toISOString(),
    windows: windowsSummary,
    tabs: currentTabsList
  };

  const nowIso = new Date().toISOString();
  return {
    dataset: {
      version: '1.0.0',
      updatedAt: nowIso,
      saveIntervalMinutes: LOCAL_SAVE_INTERVAL_MINUTES,
      browsers,
      deletedVideos,
      allTrackedHistory
    },
    mergedVideoHistory: videoHistory,
    allTrackedHistory
  };
}

// Persist local dataset file to OPFS, chrome.storage.local, and Downloads (2-hour local backup)
async function saveLocalDatasetFile(triggerReason = '2hour-alarm', contextOverrides = {}) {
  try {
    const { dataset, mergedVideoHistory, allTrackedHistory } = await buildLocalDatasetSnapshot(contextOverrides);
    const savedAt = dataset.updatedAt;

    await writeLocalDatasetToOpfs(dataset);

    const storagePatch = {
      localDatasetHistory: allTrackedHistory,
      videoHistory: mergedVideoHistory,
      lastLocalFileSaveTime: savedAt,
      lastLocalSaveReason: triggerReason
    };

    if (typeof chrome !== 'undefined' && chrome.downloads && typeof chrome.downloads.download === 'function') {
      const { lastLocalSaveDownloadId = null } = await chrome.storage.local.get('lastLocalSaveDownloadId');
      const dataUrl = jsonToDataUrl(dataset);
      const downloadId = await new Promise((resolve) => {
        try {
          chrome.downloads.download(
            {
              url: dataUrl,
              filename: LOCAL_BACKUP_FILENAME,
              conflictAction: 'overwrite',
              saveAs: false
            },
            (id) => {
              if (chrome.runtime && chrome.runtime.lastError) {
                console.warn('[RcdRmd] Local file download warning:', chrome.runtime.lastError.message);
                return resolve(null);
              }
              resolve(typeof id === 'number' ? id : null);
            }
          );
        } catch (err) {
          console.warn('[RcdRmd] Local file download failed:', err?.message || err);
          resolve(null);
        }
      });

      if (downloadId !== null) {
        storagePatch.lastLocalSaveDownloadId = downloadId;
        storagePatch.lastLocalSaveStatus = 'saved';

        // Erase only previous history entry (never removeFile) to avoid clutter in download history
        if (lastLocalSaveDownloadId && lastLocalSaveDownloadId !== downloadId && typeof chrome.downloads.erase === 'function') {
          try {
            chrome.downloads.erase({ id: lastLocalSaveDownloadId }, () => {});
          } catch (e) {}
        }

        // Resolve absolute path on disk if immediately available
        if (typeof chrome.downloads.search === 'function') {
          try {
            const found = await new Promise((resolve) => {
              chrome.downloads.search({ id: downloadId }, (items) => resolve(items || []));
            });
            if (found[0] && found[0].filename) {
              storagePatch.lastLocalFilePath = found[0].filename;
            }
          } catch (e) {}
        }
      }
    }

    await chrome.storage.local.set(storagePatch);
    console.log(`[RcdRmd] Saved local dataset file (${triggerReason}): ${Object.keys(allTrackedHistory).length} history records.`);
    return {
      success: true,
      savedAt,
      historyCount: Object.keys(allTrackedHistory).length,
      path: storagePatch.lastLocalFilePath || LOCAL_BACKUP_FILENAME
    };
  } catch (err) {
    console.error('[RcdRmd] Error saving local dataset file:', err);
    return { success: false, error: err?.message || String(err) };
  }
}

// Import an external local dataset JSON object (e.g. from user file picker) and repair deleted records
async function importLocalDatasetObject(rawDataset) {
  const {
    videoHistory = {},
    localDatasetHistory = {},
    deletedVideos = [],
    trackedTabs = {},
    lastSyncDataset = {},
    crossBrowserTabs = []
  } = await chrome.storage.local.get([
    'videoHistory',
    'localDatasetHistory',
    'deletedVideos',
    'trackedTabs',
    'lastSyncDataset',
    'crossBrowserTabs'
  ]);

  const records = extractRecordsFromDatasetObj(rawDataset);
  let importedCount = 0;
  for (const rec of records) {
    const addedToLocal = mergeHistoryRecord(localDatasetHistory, rec);
    const addedToHist = mergeHistoryRecord(videoHistory, rec);
    if (addedToLocal || addedToHist) {
      importedCount++;
    }
  }

  const localTabs = [];
  if (rawDataset && rawDataset.browsers && typeof rawDataset.browsers === 'object') {
    for (const bData of Object.values(rawDataset.browsers)) {
      if (bData && Array.isArray(bData.tabs)) {
        localTabs.push(...bData.tabs);
      }
    }
  } else if (rawDataset && Array.isArray(rawDataset.tabs)) {
    localTabs.push(...rawDataset.tabs);
  }

  const storageCtx = {
    videoHistory,
    trackedTabs,
    lastSyncDataset,
    crossBrowserTabs,
    localDatasetHistory,
    localDatasetTabs: localTabs,
    _remoteChecked: true
  };

  const repairedCount = await repairDeletedVideosList(deletedVideos, storageCtx, videoHistory);
  for (const v of deletedVideos) {
    mergeHistoryRecord(localDatasetHistory, v);
  }

  await chrome.storage.local.set({
    videoHistory,
    localDatasetHistory,
    deletedVideos
  });

  const snapshotResult = await buildLocalDatasetSnapshot({
    videoHistory,
    localDatasetHistory,
    deletedVideos,
    trackedTabs,
    crossBrowserTabs
  });
  await writeLocalDatasetToOpfs(snapshotResult.dataset);
  await updateBadgeAndIcon();

  return {
    success: true,
    importedCount,
    repairedCount,
    totalHistory: Object.keys(snapshotResult.allTrackedHistory).length
  };
}

// Record a deleted video into persistent storage
async function recordDeletedVideo(deletedItem) {
  const { deletedVideos = [], videoHistory = {}, trackedTabs = {}, lastSyncDataset = {}, crossBrowserTabs = [] } =
    await chrome.storage.local.get(['deletedVideos', 'videoHistory', 'trackedTabs', 'lastSyncDataset', 'crossBrowserTabs']);

  const localCtx = await loadLocalDatasetContext(false);
  const storageCtx = {
    videoHistory,
    trackedTabs,
    lastSyncDataset,
    crossBrowserTabs,
    localDatasetHistory: localCtx.localDatasetHistory,
    localDatasetTabs: localCtx.localDatasetTabs
  };

  // Resolve true title & channel across all data stores and saved local files
  const resolved = await resolveTitleAndChannel(deletedItem, storageCtx);
  deletedItem.title = resolved.title;
  deletedItem.channel = resolved.channel;

  // Cache genuine title/channel in videoHistory & localDatasetHistory
  mergeHistoryRecord(videoHistory, deletedItem);
  mergeHistoryRecord(localCtx.localDatasetHistory, deletedItem);

  const existingIdx = deletedVideos.findIndex(v =>
    (v.bvid && deletedItem.bvid && v.bvid === deletedItem.bvid) ||
    (v.id && deletedItem.id && v.id === deletedItem.id)
  );

  if (existingIdx >= 0) {
    if (isValidVideoTitle(deletedItem.title)) {
      deletedVideos[existingIdx].title = deletedItem.title;
    }
    if (isValidChannel(deletedItem.channel)) {
      deletedVideos[existingIdx].channel = deletedItem.channel;
    }
    deletedVideos[existingIdx].deletedAt = deletedItem.deletedAt;
    deletedVideos[existingIdx].reason = deletedItem.reason;
    deletedVideos[existingIdx].acknowledged = false;
  } else {
    deletedVideos.unshift(deletedItem);
  }

  // Retroactive repair for previously corrupted records
  await repairDeletedVideosList(deletedVideos, storageCtx, videoHistory);

  // Filter out any false HTTP 412 records
  const cleaned = deletedVideos.filter(v => {
    const r = (v.reason || '').toLowerCase();
    return !r.includes('http 412') && !r.includes('http 403') && !r.includes('http 429') && !r.includes('http 5');
  });

  await chrome.storage.local.set({
    deletedVideos: cleaned,
    videoHistory,
    localDatasetHistory: localCtx.localDatasetHistory
  });
  await updateBadgeAndIcon();
  await syncWithServer();
}


// Synchronize dataset with local Sync Server
async function syncWithServer() {
  const {
    syncServerUrl = SYNC_SERVER_DEFAULT_URL,
    trackedTabs = {},
    deletedVideos = [],
    windowNames = {},
    videoHistory = {},
    localDatasetHistory = {}
  } = await chrome.storage.local.get([
    'syncServerUrl',
    'trackedTabs',
    'deletedVideos',
    'windowNames',
    'videoHistory',
    'localDatasetHistory'
  ]);

  const browserName = await getBrowserName();

  // Convert trackedTabs map to array with window/workspace info
  const currentTabsList = Object.values(trackedTabs).map(t => ({
    tabId: t.tabId,
    windowId: t.windowId,
    workspace: t.workspace || windowNames[t.windowId] || `工作区 ${t.windowId}`,
    bvid: t.bvid || '',
    title: t.title || 'B站标签页',
    channel: t.channel || '',
    url: t.url || '',
    browser: browserName,
    openedAt: t.openedAt || new Date().toISOString(),
    lastUpdated: new Date().toISOString()
  }));

  // Build windows summary
  const windowsSummary = {};
  currentTabsList.forEach(t => {
    const ws = t.workspace || `工作区 ${t.windowId}`;
    windowsSummary[ws] = (windowsSummary[ws] || 0) + 1;
  });

  const payload = {
    browser: browserName,
    windows: windowsSummary,
    tabs: currentTabsList,
    deletedVideos: deletedVideos
  };

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 6000);

    const response = await fetch(`${syncServerUrl}/api/sync`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-RcdRmd-Token': SYNC_TOKEN
      },
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    clearTimeout(timeoutId);

    if (response.ok) {
      const result = await response.json();

      let hasNewDeleted = false;
      const localDeleted = [...deletedVideos];

      if (result.allTrackedHistory && typeof result.allTrackedHistory === 'object') {
        for (const rec of extractRecordsFromDatasetObj({ allTrackedHistory: result.allTrackedHistory })) {
          mergeHistoryRecord(localDatasetHistory, rec);
          mergeHistoryRecord(videoHistory, rec);
        }
      }

      if (Array.isArray(result.allOpeningTabs)) {
        for (const tabRec of result.allOpeningTabs) {
          mergeHistoryRecord(localDatasetHistory, tabRec);
          mergeHistoryRecord(videoHistory, tabRec);
        }
      }

      if (Array.isArray(result.deletedVideos)) {
        for (const serverItem of result.deletedVideos) {
          const matchIdx = localDeleted.findIndex(l =>
            (l.bvid && serverItem.bvid && l.bvid === serverItem.bvid) ||
            (l.id && serverItem.id && l.id === serverItem.id)
          );
          if (matchIdx === -1) {
            localDeleted.unshift({
              ...serverItem,
              acknowledged: false
            });
            hasNewDeleted = true;
          } else {
            if (!isValidVideoTitle(localDeleted[matchIdx].title) && isValidVideoTitle(serverItem.title)) {
              localDeleted[matchIdx].title = cleanTitle(serverItem.title);
            }
            if (!isValidChannel(localDeleted[matchIdx].channel) && isValidChannel(serverItem.channel)) {
              localDeleted[matchIdx].channel = serverItem.channel.trim();
            }
          }
        }
      }

      const otherBrowsersTabs = (result.allOpeningTabs || []).filter(t => t.browser !== browserName);

      await repairDeletedVideosList(localDeleted, {
        videoHistory,
        trackedTabs,
        lastSyncDataset: {},
        crossBrowserTabs: otherBrowsersTabs,
        localDatasetHistory,
        localDatasetTabs: result.allOpeningTabs || [],
        _remoteChecked: true
      }, videoHistory);

      await chrome.storage.local.set({
        syncServerStatus: 'connected',
        lastSyncTime: new Date().toISOString(),
        deletedVideos: localDeleted,
        crossBrowserTabs: otherBrowsersTabs,
        videoHistory,
        localDatasetHistory
      });

      const snapshotRes = await buildLocalDatasetSnapshot({
        trackedTabs,
        videoHistory,
        localDatasetHistory,
        deletedVideos: localDeleted,
        windowNames,
        crossBrowserTabs: otherBrowsersTabs,
        browserName
      });
      await writeLocalDatasetToOpfs(snapshotRes.dataset);

      if (hasNewDeleted) {
        await updateBadgeAndIcon();
      }

      return { success: true, connected: true };
    } else {
      await chrome.storage.local.set({
        syncServerStatus: 'offline',
        lastSyncTime: new Date().toISOString()
      });
      return { success: false, connected: false, error: `HTTP ${response.status}` };
    }
  } catch (err) {
    await chrome.storage.local.set({
      syncServerStatus: 'offline',
      lastSyncTime: new Date().toISOString()
    });
    return { success: false, connected: false, error: err.message };
  }
}

// Query live content script for metadata ONLY on loaded, non-discarded tabs (never wakes sleeping tabs)
async function queryLiveTabMetadata(tab) {
  if (!tab || tab.discarded || tab.status !== 'complete') return null;
  if (typeof chrome === 'undefined' || !chrome.tabs || typeof chrome.tabs.sendMessage !== 'function') return null;
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(null);
      }
    }, 350);
    try {
      chrome.tabs.sendMessage(tab.id, { type: 'GET_PAGE_METADATA' }, (resp) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (chrome.runtime && chrome.runtime.lastError) {
          return resolve(null);
        }
        resolve(resp || null);
      });
    } catch (e) {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(null);
      }
    }
  });
}

// Upsert a deleted video entry into deletedVideos list and merge its history
function upsertDeletedVideoEntry(deletedVideos, deletedItem, videoHistory, localDatasetHistory) {
  const bvid = deletedItem.bvid || extractBvid(deletedItem.originalUrl) || '';
  const existingIdx = deletedVideos.findIndex(v =>
    (v.bvid && bvid && v.bvid === bvid) ||
    (v.id && deletedItem.id && v.id === deletedItem.id)
  );

  if (existingIdx >= 0) {
    if (isValidVideoTitle(deletedItem.title)) {
      deletedVideos[existingIdx].title = cleanTitle(deletedItem.title);
    }
    if (isValidChannel(deletedItem.channel)) {
      deletedVideos[existingIdx].channel = deletedItem.channel.trim();
    }
    deletedVideos[existingIdx].deletedAt = deletedItem.deletedAt;
    deletedVideos[existingIdx].reason = deletedItem.reason;
    deletedVideos[existingIdx].acknowledged = false;
  } else {
    deletedVideos.unshift(deletedItem);
  }

  mergeHistoryRecord(videoHistory, deletedItem);
  if (localDatasetHistory) {
    mergeHistoryRecord(localDatasetHistory, deletedItem);
  }
}

// Ensure both 30-min health/sync alarm and 2-hour local dataset file backup alarm exist
async function ensureAlarms() {
  if (typeof chrome === 'undefined' || !chrome.alarms || typeof chrome.alarms.create !== 'function') return;
  try {
    const getAlarm = (name) => {
      if (typeof chrome.alarms.get === 'function') {
        return new Promise((resolve) => {
          try {
            const maybePromise = chrome.alarms.get(name, (a) => resolve(a));
            if (maybePromise && typeof maybePromise.then === 'function') {
              maybePromise.then(resolve).catch(() => resolve(null));
            }
          } catch (e) {
            resolve(null);
          }
        });
      }
      return Promise.resolve(null);
    };

    const existingSync = await getAlarm(SYNC_ALARM_NAME);
    if (!existingSync) {
      await chrome.alarms.create(SYNC_ALARM_NAME, { periodInMinutes: SYNC_INTERVAL_MINUTES });
    }
    const existingLocalSave = await getAlarm(LOCAL_SAVE_ALARM_NAME);
    if (!existingLocalSave) {
      await chrome.alarms.create(LOCAL_SAVE_ALARM_NAME, { periodInMinutes: LOCAL_SAVE_INTERVAL_MINUTES });
    }
  } catch (err) {
    console.warn('[RcdRmd] Error ensuring alarms:', err?.message || err);
  }
}

// Serialization queue so concurrent tab/window/alarm triggers never race on storage
let activeHealthCheckPromise = null;
function checkAllTabsHealth(triggerReason = 'periodic') {
  const run = async () => {
    await runCheckAllTabsHealth(triggerReason);
  };
  const next = activeHealthCheckPromise
    ? activeHealthCheckPromise.then(run, run)
    : run();
  activeHealthCheckPromise = next.finally(() => {
    if (activeHealthCheckPromise === next) {
      activeHealthCheckPromise = null;
    }
  });
  return next;
}

// Proactively inspect open tabs, synchronize dataset, and cross-check adjacent datasets
async function runCheckAllTabsHealth(triggerReason = 'periodic') {
  console.log(`[RcdRmd] Performing tab sync & adjacent dataset cross-check (trigger: ${triggerReason})`);

  const {
    lastSyncDataset = {},
    trackedTabs = {},
    videoHistory = {},
    deletedVideos = [],
    windowNames = {},
    crossBrowserTabs = [],
    lastLocalFileSaveTime = null
  } = await chrome.storage.local.get([
    'lastSyncDataset',
    'trackedTabs',
    'videoHistory',
    'deletedVideos',
    'windowNames',
    'crossBrowserTabs',
    'lastLocalFileSaveTime'
  ]);

  const localCtx = await loadLocalDatasetContext(false);
  const localDatasetHistory = localCtx.localDatasetHistory;
  const localDatasetTabs = localCtx.localDatasetTabs;

  // Ensure localDatasetHistory & videoHistory stay mutually enriched
  for (const rec of extractRecordsFromDatasetObj({ videoHistory })) {
    mergeHistoryRecord(localDatasetHistory, rec);
  }
  for (const rec of extractRecordsFromDatasetObj({ allTrackedHistory: localDatasetHistory })) {
    mergeHistoryRecord(videoHistory, rec);
  }

  const browserName = await getBrowserName();

  // Query ALL windows to correctly handle multiple Edge windows / Workspaces
  const allWindows = await chrome.windows.getAll({ populate: true });
  const actualTabMap = new Map();
  const currentBiliTabs = [];

  // First pass: collect actual tabs and ensure workspace name per window
  for (const win of allWindows) {
    if (!win.tabs) continue;
    for (const tab of win.tabs) {
      actualTabMap.set(tab.id, tab);
      if (isBilibiliUrl(tab.url)) {
        currentBiliTabs.push(tab);
      }
    }
    // Auto-detect or retrieve workspace name
    if (!windowNames[win.id]) {
      windowNames[win.id] = await getWorkspaceName(win.id);
    }
  }

  // 1. Construct current sync dataset (D_curr) for all opened Bilibili tabs
  const currentSyncDataset = {};
  const updatedTrackedTabs = {};

  for (const tab of currentBiliTabs) {
    const tabId = tab.id;
    const url = tab.url || '';
    const bvid = extractBvid(url);
    const videoKey = bvid || extractVideoKey(url);
    const normUrl = normalizeVideoUrl(url);
    const isVideo = isBilibiliVideoUrl(url);
    const isLanding = isLandingPageOrError(url);
    const wsName = windowNames[tab.windowId] || `工作区 ${tab.windowId}`;

    // Match by tabId first; only fall back across bvid/videoKey/video-URL for actual video pages (never generic landing pages)
    const directPrev = trackedTabs[tabId] || lastSyncDataset[tabId];
    const lookupKey = { tabId: null, bvid, videoKey, normUrl: isLanding ? '' : normUrl };
    const prevTracked = directPrev ||
      (isVideo ? (
        findMatchingRecord(trackedTabs, lookupKey) ||
        findMatchingRecord(lastSyncDataset, lookupKey) ||
        findMatchingRecord(localDatasetHistory, lookupKey) ||
        findMatchingRecord(localDatasetTabs, lookupKey)
      ) : null) ||
      {};

    const rawCleanTitle = cleanTitle(tab.title);
    let isDeletedState = isDeletedOrErrorText(rawCleanTitle);

    // Resolve title: ONLY accept rawCleanTitle if it is a VALID title (not error text, not placeholder)
    let title = '';
    if (isValidVideoTitle(rawCleanTitle)) {
      title = rawCleanTitle;
    } else if (isValidVideoTitle(prevTracked.title)) {
      title = cleanTitle(prevTracked.title);
    } else {
      const histTitleMatch = findMatchingRecord(videoHistory, { ...lookupKey, requireValidTitle: true }) ||
        findMatchingRecord(localDatasetHistory, { ...lookupKey, requireValidTitle: true }) ||
        findMatchingRecord(localDatasetTabs, { ...lookupKey, requireValidTitle: true });
      if (histTitleMatch) {
        title = cleanTitle(histTitleMatch.title);
      }
    }

    let channel = isValidChannel(prevTracked.channel) ? prevTracked.channel.trim() : '';
    if (!channel) {
      const histChMatch = findMatchingRecord(videoHistory, { ...lookupKey, requireValidChannel: true }) ||
        findMatchingRecord(localDatasetHistory, { ...lookupKey, requireValidChannel: true }) ||
        findMatchingRecord(localDatasetTabs, { ...lookupKey, requireValidChannel: true });
      if (histChMatch) {
        channel = histChMatch.channel.trim();
      }
    }

    // If tab is actively loaded (not sleeping/discarded) and still missing title or channel, ask content script
    let liveDeletionReason = '';
    if (isVideo && !isDeletedState && (!isValidVideoTitle(title) || !isValidChannel(channel))) {
      const liveMeta = await queryLiveTabMetadata(tab);
      if (liveMeta) {
        if (liveMeta.isDeleted) {
          isDeletedState = true;
          liveDeletionReason = liveMeta.reason || '';
        }
        if (!isValidVideoTitle(title) && isValidVideoTitle(liveMeta.title)) {
          title = cleanTitle(liveMeta.title);
        }
        if (!isValidChannel(channel) && isValidChannel(liveMeta.channel)) {
          channel = liveMeta.channel.trim();
        }
      }
    }

    if (!title) {
      title = isVideo ? 'B站视频' : (isLanding ? 'B站首页' : 'B站页面');
    }

    const entry = {
      tabId: tab.id,
      windowId: tab.windowId,
      workspace: wsName,
      url: url,
      bvid: bvid,
      title: title,
      channel: channel,
      browser: browserName,
      isBilibiliTab: true,
      isBilibiliVideo: isVideo && !isDeletedState,
      isLandingPage: isLanding,
      isDeleted: isDeletedState,
      openedAt: prevTracked.openedAt || new Date().toISOString(),
      lastUpdated: new Date().toISOString()
    };

    currentSyncDataset[tabId] = entry;
    updatedTrackedTabs[tabId] = entry;

    if (isVideo && (isValidVideoTitle(title) || isValidChannel(channel))) {
      mergeHistoryRecord(videoHistory, entry);
      mergeHistoryRecord(localDatasetHistory, entry);
    }

    // If a video URL tab is currently showing an error/deleted title (e.g. after browser restart with new tabId)
    // and was not previously recorded as an active video under this exact tabId in lastSyncDataset, capture it.
    if (isVideo && isDeletedState && !(lastSyncDataset[tabId] && lastSyncDataset[tabId].isBilibiliVideo)) {
      const resolved = await resolveTitleAndChannel({
        tabId: tabId,
        bvid: bvid,
        originalUrl: url,
        title: prevTracked.title,
        channel: prevTracked.channel || channel
      }, { videoHistory, trackedTabs, lastSyncDataset, crossBrowserTabs, localDatasetHistory, localDatasetTabs });

      const deletedItem = {
        id: bvid || videoKey || (`tab-${tabId}-${Date.now()}`),
        bvid: bvid,
        tabId: tabId,
        title: resolved.title,
        channel: resolved.channel,
        browser: `${browserName} (${wsName})`,
        originalUrl: url,
        deletedAt: new Date().toISOString(),
        reason: liveDeletionReason || '原视频已失效/被删除 (页面显示“视频去哪儿了？”)',
        acknowledged: false
      };

      upsertDeletedVideoEntry(deletedVideos, deletedItem, videoHistory, localDatasetHistory);
    }
  }

  // 2. CROSS-CHECK between two adjacent datasets (lastSyncDataset vs currentSyncDataset):
  // Detect if any tab was showing a video in lastSyncDataset, but is now a landing page
  // or is showing "视频去哪儿了？"
  // Carefully handling edge cases:
  // - If user manually closed the tab: it's not in actualTabMap -> do NOT flag
  // - If tab order/position changed: tracked by tabId (never index) -> do NOT flag
  // - If user deliberately opened https://www.bilibili.com/ in a tab:
  //   * New tab: was not in lastSyncDataset as video -> do NOT flag
  //   * Existing landing tab: isBilibiliVideo was false -> do NOT flag
  if (lastSyncDataset && Object.keys(lastSyncDataset).length > 0) {
    for (const [prevTabIdStr, prevRecord] of Object.entries(lastSyncDataset)) {
      const prevTabId = parseInt(prevTabIdStr, 10);

      // Only inspect tabs that were recorded as actual video tabs in previous dataset
      if (!prevRecord || !prevRecord.isBilibiliVideo) {
        continue;
      }

      // Check if tab is still open in the browser
      const currTab = actualTabMap.get(prevTabId);
      if (!currTab) {
        // Tab was manually closed by the user -> do NOT flag as deleted
        continue;
      }

      // Tab is still open! Check if it now shows the landing page or "视频去哪儿了？"
      const currUrl = currTab.url || '';
      const nowLanding = isLandingPageOrError(currUrl);
      const nowDeletedText = isDeletedOrErrorText(currTab.title);

      if (nowLanding || nowDeletedText) {
        console.warn(`[RcdRmd] Adjacent dataset cross-check: Tab ${prevTabId} was "${prevRecord.title}" and is now removed (landing: ${nowLanding}, deletedText: ${nowDeletedText})!`);

        const bvid = prevRecord.bvid || extractBvid(prevRecord.url) || extractBvid(currUrl) || '';
        const resolved = await resolveTitleAndChannel({
          tabId: prevTabId,
          bvid,
          originalUrl: prevRecord.url,
          title: prevRecord.title,
          channel: prevRecord.channel
        }, { videoHistory, trackedTabs, lastSyncDataset, crossBrowserTabs, localDatasetHistory, localDatasetTabs });

        const title = resolved.title;
        const channel = resolved.channel;
        const wsName = prevRecord.workspace || windowNames[prevRecord.windowId] || `工作区 ${prevRecord.windowId}`;

        const reason = nowLanding
          ? '原视频标签页已重定向至首页 (UP主删稿或被平台下架)'
          : '原视频已失效/被删除 (页面显示“视频去哪儿了？”)';

        const deletedItem = {
          id: bvid || extractVideoKey(prevRecord.url) || (`tab-${prevTabId}-${Date.now()}`),
          bvid: bvid,
          tabId: prevTabId,
          title: title,
          channel: channel,
          browser: `${browserName} (${wsName})`,
          originalUrl: prevRecord.url,
          deletedAt: new Date().toISOString(),
          reason: reason,
          acknowledged: false
        };

        upsertDeletedVideoEntry(deletedVideos, deletedItem, videoHistory, localDatasetHistory);

        if (updatedTrackedTabs[prevTabId]) {
          updatedTrackedTabs[prevTabId].isBilibiliVideo = false;
          updatedTrackedTabs[prevTabId].isLandingPage = nowLanding;
          updatedTrackedTabs[prevTabId].isDeleted = true;
        }
      }
    }
  }

  // 3. Retroactive repair across all stores & local dataset files
  await repairDeletedVideosList(deletedVideos, {
    videoHistory,
    trackedTabs: updatedTrackedTabs,
    lastSyncDataset,
    crossBrowserTabs,
    localDatasetHistory,
    localDatasetTabs
  }, videoHistory);

  // 4. Automated cleanup: purge legacy false "HTTP 412" or network errors from previous API check
  const cleanedDeletedVideos = deletedVideos.filter(v => {
    const r = (v.reason || '').toLowerCase();
    return !r.includes('http 412') && !r.includes('http 403') && !r.includes('http 429') && !r.includes('http 5');
  });

  // 5. Persist datasets: currentSyncDataset becomes lastSyncDataset for the next comparison
  await chrome.storage.local.set({
    lastSyncDataset: currentSyncDataset,
    trackedTabs: updatedTrackedTabs,
    videoHistory,
    localDatasetHistory,
    deletedVideos: cleanedDeletedVideos,
    windowNames,
    lastSyncTime: new Date().toISOString()
  });

  // Keep OPFS local dataset file current
  const snapshotResult = await buildLocalDatasetSnapshot({
    trackedTabs: updatedTrackedTabs,
    videoHistory,
    localDatasetHistory,
    deletedVideos: cleanedDeletedVideos,
    windowNames,
    crossBrowserTabs,
    browserName,
    opfsDataset: localCtx.opfsDataset
  });
  await writeLocalDatasetToOpfs(snapshotResult.dataset);

  // 6. Update badge and yellow icon
  await updateBadgeAndIcon();

  // 7. Push synchronized dataset to local hub
  await syncWithServer();

  // 8. Catch-up 2-hour local file save if >= 2 hours elapsed (or never saved) and tabs/history exist
  if (triggerReason !== '2hour-local-save' && triggerReason !== 'manual-save') {
    const lastSavedMs = lastLocalFileSaveTime ? Date.parse(lastLocalFileSaveTime) : NaN;
    const dueForBackup = Number.isNaN(lastSavedMs) || (Date.now() - lastSavedMs >= LOCAL_SAVE_INTERVAL_MS);
    if (dueForBackup && (currentBiliTabs.length > 0 || Object.keys(snapshotResult.allTrackedHistory).length > 0)) {
      await saveLocalDatasetFile('2hour-catchup', {
        trackedTabs: updatedTrackedTabs,
        videoHistory,
        localDatasetHistory: snapshotResult.allTrackedHistory,
        deletedVideos: cleanedDeletedVideos,
        windowNames,
        crossBrowserTabs,
        browserName
      });
    }
  }
}

// Track download completion for local dataset backups to record exact filesystem path
if (typeof chrome !== 'undefined' && chrome.downloads && chrome.downloads.onChanged) {
  chrome.downloads.onChanged.addListener(async (delta) => {
    if (!delta || !delta.state || delta.state.current !== 'complete') return;
    try {
      const { lastLocalSaveDownloadId = null } = await chrome.storage.local.get('lastLocalSaveDownloadId');
      if (delta.id === lastLocalSaveDownloadId && typeof chrome.downloads.search === 'function') {
        chrome.downloads.search({ id: delta.id }, async (items) => {
          if (items && items[0] && items[0].filename) {
            await chrome.storage.local.set({
              lastLocalFilePath: items[0].filename,
              lastLocalSaveStatus: 'saved'
            });
          }
        });
      }
    } catch (e) {}
  });
}

// Initialize extension on install / startup
ensureAlarms();

chrome.runtime.onInstalled.addListener(async () => {
  console.log('[RcdRmd] Extension initialized. Setting up 30-min sync & 2-hour local file backup.');
  await ensureAlarms();
  await checkAllTabsHealth('install');
  await updateBadgeAndIcon();
});

chrome.runtime.onStartup.addListener(async () => {
  console.log('[RcdRmd] Browser startup. Refreshing all workspace tabs.');
  await ensureAlarms();
  await checkAllTabsHealth('startup');
  await updateBadgeAndIcon();
});

// Alarm Listener (30-min sync & 2-hour local dataset file save)
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === SYNC_ALARM_NAME) {
    console.log('[RcdRmd] 30-minute sync alarm triggered.');
    await checkAllTabsHealth('alarm-30m');
  } else if (alarm.name === LOCAL_SAVE_ALARM_NAME) {
    console.log('[RcdRmd] 2-hour local dataset save alarm triggered.');
    await checkAllTabsHealth('2hour-local-save');
    await saveLocalDatasetFile('2hour-alarm');
  }
});

// Multi-window lifecycle listeners
chrome.windows.onCreated.addListener(async () => {
  await checkAllTabsHealth('window-created');
});

chrome.windows.onRemoved.addListener(async (winId) => {
  const { trackedTabs = {} } = await chrome.storage.local.get('trackedTabs');
  let changed = false;
  for (const [tabId, tab] of Object.entries(trackedTabs)) {
    if (tab.windowId === winId) {
      delete trackedTabs[tabId];
      changed = true;
    }
  }
  if (changed) {
    await chrome.storage.local.set({ trackedTabs });
    await updateBadgeAndIcon();
  }
});

// Keep workspace attribution accurate if a tab is moved to another window (never flag as deleted)
if (typeof chrome !== 'undefined' && chrome.tabs && chrome.tabs.onAttached) {
  chrome.tabs.onAttached.addListener(async (tabId, attachInfo) => {
    const { trackedTabs = {}, windowNames = {} } = await chrome.storage.local.get(['trackedTabs', 'windowNames']);
    if (trackedTabs[tabId]) {
      const newWinId = attachInfo.newWindowId;
      const wsName = windowNames[newWinId] || await getWorkspaceName(newWinId);
      trackedTabs[tabId].windowId = newWinId;
      trackedTabs[tabId].workspace = wsName;
      trackedTabs[tabId].lastUpdated = new Date().toISOString();
      await chrome.storage.local.set({ trackedTabs });
    }
  });
}

// Shared deletion capture helper for tab events and content script messages
async function handleTabDeletionDetected({ tabId, bvid, originalUrl, prevTitle, prevChannel, browserName, wsName, reason, isLanding, currentUrl }) {
  const {
    videoHistory = {},
    trackedTabs = {},
    lastSyncDataset = {},
    crossBrowserTabs = []
  } = await chrome.storage.local.get(['videoHistory', 'trackedTabs', 'lastSyncDataset', 'crossBrowserTabs']);

  const localCtx = await loadLocalDatasetContext(false);
  const resolved = await resolveTitleAndChannel({
    tabId,
    bvid,
    originalUrl,
    title: prevTitle,
    channel: prevChannel
  }, {
    videoHistory,
    trackedTabs,
    lastSyncDataset,
    crossBrowserTabs,
    localDatasetHistory: localCtx.localDatasetHistory,
    localDatasetTabs: localCtx.localDatasetTabs
  });

  const videoKey = bvid || extractVideoKey(originalUrl);
  await recordDeletedVideo({
    id: bvid || videoKey || ('tab-' + (tabId || '0') + '-' + Date.now()),
    bvid: bvid,
    tabId: tabId,
    title: resolved.title,
    channel: resolved.channel,
    browser: wsName ? `${browserName} (${wsName})` : browserName,
    originalUrl: originalUrl,
    deletedAt: new Date().toISOString(),
    reason: reason,
    acknowledged: false
  });

  if (tabId) {
    const { trackedTabs: latestTracked = {} } = await chrome.storage.local.get('trackedTabs');
    const base = latestTracked[tabId] || trackedTabs[tabId] || {};
    latestTracked[tabId] = {
      ...base,
      tabId: tabId,
      windowId: base.windowId || 0,
      workspace: wsName || base.workspace || '',
      url: currentUrl || originalUrl,
      bvid: bvid,
      title: isLanding ? 'B站首页' : '视频已失效',
      channel: resolved.channel,
      browser: browserName,
      isBilibiliTab: true,
      isBilibiliVideo: false,
      isLandingPage: Boolean(isLanding),
      isDeleted: true,
      openedAt: base.openedAt || new Date().toISOString(),
      lastUpdated: new Date().toISOString()
    };
    await chrome.storage.local.set({ trackedTabs: latestTracked });
    await updateBadgeAndIcon();
  }
}

// Tab Navigation Listener
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (!changeInfo.url && changeInfo.status !== 'complete' && !changeInfo.title) return;

  const currentUrl = tab.url || changeInfo.url || '';
  if (!currentUrl) return;

  const {
    trackedTabs = {},
    videoHistory = {},
    windowNames = {},
    lastSyncDataset = {},
    localDatasetHistory = {}
  } = await chrome.storage.local.get(['trackedTabs', 'videoHistory', 'windowNames', 'lastSyncDataset', 'localDatasetHistory']);
  const prevTab = trackedTabs[tabId] || lastSyncDataset[tabId];
  const browserName = await getBrowserName();
  const wsName = windowNames[tab.windowId] || (prevTab ? prevTab.workspace : `工作区 ${tab.windowId}`);
  const rawCleanTitle = cleanTitle(tab.title);

  // DELETION DETECTION: Video tab was redirected to landing page or error page, OR is now showing "视频去哪儿了？"
  const isNowLanding = isLandingPageOrError(currentUrl);
  const isNowErrorText = isDeletedOrErrorText(rawCleanTitle) || (changeInfo.title && isDeletedOrErrorText(cleanTitle(changeInfo.title)));

  if (prevTab && prevTab.isBilibiliVideo && (isNowLanding || isNowErrorText)) {
    console.warn(`[RcdRmd] DELETION DETECTED! Tab ${tabId} was "${prevTab.title}" (${prevTab.bvid}), landing=${isNowLanding}, errorText=${isNowErrorText}`);

    const bvid = prevTab.bvid || extractBvid(prevTab.url) || extractBvid(currentUrl) || '';
    const reason = isNowLanding
      ? '原视频标签页已重定向至首页 (UP主删稿或被平台下架)'
      : '原视频已失效/被删除 (页面显示“视频去哪儿了？”)';

    await handleTabDeletionDetected({
      tabId,
      bvid,
      originalUrl: prevTab.url || currentUrl,
      prevTitle: prevTab.title,
      prevChannel: prevTab.channel,
      browserName,
      wsName,
      reason,
      isLanding: isNowLanding,
      currentUrl
    });
    return;
  }

  // Active Bilibili Tab
  if (isBilibiliUrl(currentUrl)) {
    const bvid = extractBvid(currentUrl);
    const videoKey = bvid || extractVideoKey(currentUrl);
    const normUrl = normalizeVideoUrl(currentUrl);
    const isVideo = isBilibiliVideoUrl(currentUrl);
    const isLanding = isLandingPageOrError(currentUrl);

    // If it's a video URL, but page displays "视频去哪儿了？" / "视频去哪了呢？"
    if (isVideo && isDeletedOrErrorText(rawCleanTitle)) {
      await handleTabDeletionDetected({
        tabId,
        bvid,
        originalUrl: currentUrl,
        prevTitle: prevTab?.title,
        prevChannel: prevTab?.channel,
        browserName,
        wsName,
        reason: '原视频已失效/被删除 (页面显示“视频去哪儿了？”)',
        isLanding: false,
        currentUrl
      });
      return;
    }

    // Normal healthy tab: resolve title & channel across stores without clobbering valid values
    const lookupKey = { tabId: null, bvid, videoKey, normUrl };
    let resolvedTitle = '';
    if (isValidVideoTitle(rawCleanTitle)) {
      resolvedTitle = rawCleanTitle;
    } else if (prevTab && isValidVideoTitle(prevTab.title)) {
      resolvedTitle = cleanTitle(prevTab.title);
    } else {
      const histTitleMatch = findMatchingRecord(videoHistory, { ...lookupKey, requireValidTitle: true }) ||
        findMatchingRecord(localDatasetHistory, { ...lookupKey, requireValidTitle: true });
      resolvedTitle = histTitleMatch
        ? cleanTitle(histTitleMatch.title)
        : (isVideo ? 'B站视频' : (isLanding ? 'B站首页' : 'B站页面'));
    }

    let existingChannel = isValidChannel(prevTab?.channel) ? prevTab.channel.trim() : '';
    if (!existingChannel) {
      const histChMatch = findMatchingRecord(videoHistory, { ...lookupKey, requireValidChannel: true }) ||
        findMatchingRecord(localDatasetHistory, { ...lookupKey, requireValidChannel: true });
      if (histChMatch) {
        existingChannel = histChMatch.channel.trim();
      }
    }

    const entry = {
      tabId: tab.id,
      windowId: tab.windowId,
      workspace: wsName,
      url: currentUrl,
      bvid: bvid,
      title: resolvedTitle,
      channel: existingChannel,
      browser: browserName,
      isBilibiliTab: true,
      isBilibiliVideo: isVideo,
      isLandingPage: isLanding,
      openedAt: prevTab?.openedAt || new Date().toISOString(),
      lastUpdated: new Date().toISOString()
    };

    trackedTabs[tabId] = entry;

    if (isVideo && (isValidVideoTitle(resolvedTitle) || isValidChannel(existingChannel))) {
      mergeHistoryRecord(videoHistory, entry);
      mergeHistoryRecord(localDatasetHistory, entry);
    }

    await chrome.storage.local.set({ trackedTabs, videoHistory, localDatasetHistory });
  } else if (prevTab) {
    delete trackedTabs[tabId];
    await chrome.storage.local.set({ trackedTabs });
  }
});

// Tab Closed Listener (manually closed tabs must NOT be marked as removed videos)
chrome.tabs.onRemoved.addListener(async (tabId) => {
  const { trackedTabs = {} } = await chrome.storage.local.get('trackedTabs');
  if (trackedTabs[tabId]) {
    delete trackedTabs[tabId];
    await chrome.storage.local.set({ trackedTabs });
  }
});

// Message Passing Listener
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    const browserName = await getBrowserName();

    switch (message.type) {
      case 'RECORD_TAB_METADATA': {
        if (!sender.tab || !sender.tab.id) {
          sendResponse({ success: false });
          return;
        }
        const { trackedTabs = {}, videoHistory = {}, localDatasetHistory = {}, windowNames = {} } =
          await chrome.storage.local.get(['trackedTabs', 'videoHistory', 'localDatasetHistory', 'windowNames']);
        const tabId = sender.tab.id;
        const meta = message.data || {};
        const tabUrl = meta.url || sender.tab.url || '';
        const bvid = meta.bvid || extractBvid(tabUrl);
        const videoKey = bvid || extractVideoKey(tabUrl);
        const normUrl = normalizeVideoUrl(tabUrl);
        const wsName = windowNames[sender.tab.windowId] || `工作区 ${sender.tab.windowId}`;
        const lookupKey = { tabId: null, bvid, videoKey, normUrl };

        // Reject any error text or invalid title
        let cleanT = '';
        if (isValidVideoTitle(meta.title)) {
          cleanT = cleanTitle(meta.title);
        } else if (trackedTabs[tabId] && isValidVideoTitle(trackedTabs[tabId].title)) {
          cleanT = cleanTitle(trackedTabs[tabId].title);
        } else if (isValidVideoTitle(sender.tab.title)) {
          cleanT = cleanTitle(sender.tab.title);
        } else {
          const histMatch = findMatchingRecord(videoHistory, { ...lookupKey, requireValidTitle: true }) ||
            findMatchingRecord(localDatasetHistory, { ...lookupKey, requireValidTitle: true });
          if (histMatch) cleanT = cleanTitle(histMatch.title);
        }

        let channel = isValidChannel(meta.channel)
          ? meta.channel.trim()
          : (isValidChannel(trackedTabs[tabId]?.channel) ? trackedTabs[tabId].channel.trim() : '');
        if (!channel) {
          const histChMatch = findMatchingRecord(videoHistory, { ...lookupKey, requireValidChannel: true }) ||
            findMatchingRecord(localDatasetHistory, { ...lookupKey, requireValidChannel: true });
          if (histChMatch) channel = histChMatch.channel.trim();
        }

        const entry = {
          tabId: tabId,
          windowId: sender.tab.windowId,
          workspace: wsName,
          url: tabUrl,
          bvid: bvid,
          title: cleanT || (isBilibiliVideoUrl(tabUrl) ? 'B站视频' : 'B站页面'),
          channel: channel,
          browser: browserName,
          isBilibiliTab: true,
          isBilibiliVideo: isBilibiliVideoUrl(tabUrl),
          openedAt: trackedTabs[tabId]?.openedAt || new Date().toISOString(),
          lastUpdated: new Date().toISOString()
        };

        trackedTabs[tabId] = entry;

        if (isValidVideoTitle(cleanT) || isValidChannel(channel)) {
          mergeHistoryRecord(videoHistory, { ...entry, title: cleanT });
          mergeHistoryRecord(localDatasetHistory, { ...entry, title: cleanT });
        }

        await chrome.storage.local.set({ trackedTabs, videoHistory, localDatasetHistory });
        sendResponse({ success: true });
        break;
      }

      case 'VIDEO_DELETED_DETECTED': {
        const meta = message.data || {};
        const tab = sender.tab;
        const tabId = tab ? tab.id : null;
        const { trackedTabs = {}, windowNames = {}, lastSyncDataset = {} } =
          await chrome.storage.local.get(['trackedTabs', 'windowNames', 'lastSyncDataset']);
        const prevTab = tabId ? (trackedTabs[tabId] || lastSyncDataset[tabId]) : null;
        const winId = (tab && tab.windowId) || (prevTab ? prevTab.windowId : 0);
        const wsName = windowNames[winId] || (prevTab ? prevTab.workspace : (winId ? `工作区 ${winId}` : ''));
        const originalUrl = meta.url || (tab && tab.url) || (prevTab && prevTab.url) || '';
        const bvid = meta.bvid || extractBvid(originalUrl);

        await handleTabDeletionDetected({
          tabId,
          bvid,
          originalUrl,
          prevTitle: (prevTab && prevTab.title) || (tab && tab.title),
          prevChannel: prevTab && prevTab.channel,
          browserName,
          wsName,
          reason: meta.reason || '原视频已失效/被删除 (页面显示“视频去哪儿了？”)',
          isLanding: false,
          currentUrl: originalUrl
        });

        sendResponse({ success: true });
        break;
      }

      case 'LANDING_PAGE_ACTIVE': {
        if (sender.tab && sender.tab.id) {
          const tabId = sender.tab.id;
          const { trackedTabs = {}, windowNames = {}, lastSyncDataset = {} } =
            await chrome.storage.local.get(['trackedTabs', 'windowNames', 'lastSyncDataset']);
          const prevTab = trackedTabs[tabId] || lastSyncDataset[tabId];

          if (prevTab && prevTab.isBilibiliVideo) {
            const bvid = prevTab.bvid || extractBvid(prevTab.url) || '';
            const wsName = windowNames[sender.tab.windowId] || prevTab.workspace || `工作区 ${sender.tab.windowId}`;

            await handleTabDeletionDetected({
              tabId,
              bvid,
              originalUrl: prevTab.url,
              prevTitle: prevTab.title,
              prevChannel: prevTab.channel,
              browserName,
              wsName,
              reason: '原视频标签页已重定向至首页 (UP主删稿或被平台下架)',
              isLanding: true,
              currentUrl: message.url || 'https://www.bilibili.com/'
            });
          }
        }
        sendResponse({ success: true });
        break;
      }

      case 'GET_ALL_STATE': {
        const state = await chrome.storage.local.get([
          'trackedTabs',
          'deletedVideos',
          'crossBrowserTabs',
          'videoHistory',
          'localDatasetHistory',
          'lastSyncTime',
          'lastLocalFileSaveTime',
          'lastLocalFilePath',
          'lastLocalSaveStatus',
          'syncServerStatus',
          'customBrowserName',
          'syncServerUrl',
          'windowNames'
        ]);
        const currentBrowser = await getBrowserName();
        sendResponse({
          ...state,
          currentBrowser: currentBrowser
        });
        break;
      }

      case 'SET_WORKSPACE_NAME': {
        const { windowId, name } = message;
        if (windowId && name) {
          const { windowNames = {}, trackedTabs = {} } =
            await chrome.storage.local.get(['windowNames', 'trackedTabs']);
          windowNames[windowId] = name.trim();

          // Update tabs under this window
          for (const t of Object.values(trackedTabs)) {
            if (t.windowId === windowId) {
              t.workspace = name.trim();
            }
          }

          await chrome.storage.local.set({ windowNames, trackedTabs });
          await syncWithServer();
          sendResponse({ success: true, name: name.trim() });
        } else {
          sendResponse({ success: false });
        }
        break;
      }

      case 'TRIGGER_SYNC_NOW': {
        await checkAllTabsHealth('manual-sync');
        const syncResult = await syncWithServer();
        sendResponse({ success: true, syncResult });
        break;
      }

      case 'SAVE_LOCAL_DATASET_NOW': {
        await checkAllTabsHealth('manual-save');
        const saveResult = await saveLocalDatasetFile('manual');
        sendResponse(saveResult);
        break;
      }

      case 'IMPORT_LOCAL_DATASET': {
        try {
          const result = await importLocalDatasetObject(message.dataset);
          sendResponse(result);
        } catch (err) {
          sendResponse({ success: false, error: err?.message || String(err) });
        }
        break;
      }

      case 'ACKNOWLEDGE_DELETED': {
        const { deletedVideos = [] } = await chrome.storage.local.get('deletedVideos');
        const updated = deletedVideos.map(v => ({ ...v, acknowledged: true }));
        await chrome.storage.local.set({ deletedVideos: updated });
        await updateBadgeAndIcon();
        sendResponse({ success: true });
        break;
      }

      case 'CLEAR_DELETED_RECORDS': {
        await chrome.storage.local.set({ deletedVideos: [] });
        await updateBadgeAndIcon();
        await syncWithServer();
        sendResponse({ success: true });
        break;
      }

      case 'REMOVE_DELETED_ITEM': {
        const { deletedVideos = [] } = await chrome.storage.local.get('deletedVideos');
        const targetId = message.id;
        const filtered = deletedVideos.filter(v => v.id !== targetId && v.bvid !== targetId);
        await chrome.storage.local.set({ deletedVideos: filtered });
        await updateBadgeAndIcon();
        await syncWithServer();
        sendResponse({ success: true });
        break;
      }

      case 'SET_BROWSER_NAME': {
        const newName = message.name || '';
        await chrome.storage.local.set({ customBrowserName: newName });
        await syncWithServer();
        sendResponse({ success: true, browser: await getBrowserName() });
        break;
      }

      default:
        sendResponse({ error: 'Unknown message type' });
    }
  })();

  return true;
});
