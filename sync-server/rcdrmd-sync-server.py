"""
RcdRmd - Local Cross-Browser Sync Server (Python)
Coordinates Bilibili tabs, workspaces & deleted video records across Edge, Chrome, and Canary.
Zero external dependencies: uses Python standard library http.server.
"""

import json
import os
import sys
import re
from datetime import datetime
from http.server import HTTPServer, BaseHTTPRequestHandler
from urllib.parse import urlparse

sys.dont_write_bytecode = True
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

PORT = int(os.environ.get('RCDRMD_PORT', '32188'))
DATASET_FILE = os.environ.get(
    'RCDRMD_DATASET_FILE',
    os.path.join(os.path.dirname(os.path.abspath(__file__)), 'rcdrmd-dataset.json')
)

# Shared token that must accompany every data request.
# The real hardening is localhost-only binding; this token blocks casual
# drive-by requests from arbitrary web pages that don't know it.
SYNC_TOKEN = 'rcdrmd-local-sync-token'


def load_dataset():
    if os.path.exists(DATASET_FILE):
        try:
            with open(DATASET_FILE, 'r', encoding='utf-8') as f:
                return json.load(f)
        except Exception as e:
            print(f"[Sync Server] Error loading dataset: {e}")
    return {
        "version": "1.0.0",
        "updatedAt": datetime.utcnow().isoformat() + "Z",
        "browsers": {},
        "deletedVideos": [],
        "allTrackedHistory": {}
    }


def save_dataset(data):
    try:
        data["updatedAt"] = datetime.utcnow().isoformat() + "Z"
        temp_file = DATASET_FILE + ".tmp"
        with open(temp_file, 'w', encoding='utf-8') as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
        os.replace(temp_file, DATASET_FILE)
    except Exception as e:
        print(f"[Sync Server] Error saving dataset: {e}")


dataset = load_dataset()

ERROR_TITLE_PATTERNS = [
    re.compile(r"^视频去哪[了儿呢\?？\s]*$", re.IGNORECASE),
    re.compile(r"^啊叻[？\?]?\s*视频不见了.*", re.IGNORECASE),
    re.compile(r"^(404(\s*not\s*found)?|404|bilibili-404|404-bilibili|出错了(\s*-\s*bilibili\.com)?)$", re.IGNORECASE),
    re.compile(r"^(稿件不可见|该稿件已被下架|稿件已被UP主删除|抱歉[，,].*已被删除|非常抱歉.*|该内容已不存在)$", re.IGNORECASE),
    re.compile(r"^(原视频已失效|视频已失效|该视频已失效|已失效|视频不存在|原视频不存在|视频不见了)$", re.IGNORECASE),
    re.compile(r"^(已删除的B站视频|Unknown Video Title|（原视频标题未获取）|原视频标题未获取|（未获取到标题）|未获取到标题)$", re.IGNORECASE),
    re.compile(r"^(B站视频|B站页面|B站标签页|B站首页)$", re.IGNORECASE),
]


def clean_title(text):
    if not text:
        return ""
    t = re.sub(r"_哔哩哔哩_bilibili.*", "", text, flags=re.IGNORECASE)
    t = re.sub(r"_哔哩哔哩.*", "", t, flags=re.IGNORECASE)
    t = re.sub(r" - 哔哩哔哩.*", "", t, flags=re.IGNORECASE)
    t = re.sub(r" - bilibili.*", "", t, flags=re.IGNORECASE)
    return t.strip()


def is_homepage_or_url_title(text):
    if not text:
        return False
    t = text.strip()
    lower = t.lower()
    return (
        t == '哔哩哔哩'
        or lower == 'bilibili'
        or t == '哔哩哔哩-bilibili'
        or bool(re.match(r'^哔哩哔哩\s*[（(].*干杯', t, re.IGNORECASE))
        or bool(re.match(r'^(https?://)?(www\.)?bilibili\.com(/|$)', t, re.IGNORECASE))
    )


def is_deleted_or_error_text(text):
    if not text:
        return False
    raw = text.strip()
    cleaned = clean_title(raw)
    for pat in ERROR_TITLE_PATTERNS:
        if pat.match(raw) or (cleaned and pat.match(cleaned)):
            return True
    return False


def is_valid_video_title(text):
    if not text:
        return False
    t = clean_title(text)
    if not t or t in ['B站视频', 'B站页面', 'B站标签页', 'B站首页'] or is_homepage_or_url_title(t):
        return False
    return not is_deleted_or_error_text(t)


def is_valid_channel(channel):
    return bool(channel and isinstance(channel, str) and channel.strip() and channel.strip() != '未知UP主')


def extract_bvid(url):
    if not url:
        return ''
    m = re.search(r'/video/(BV[0-9a-zA-Z]+)', url, re.IGNORECASE)
    if m:
        return m.group(1)
    q = re.search(r'[?&]bvid=(BV[0-9a-zA-Z]+)', url, re.IGNORECASE)
    return q.group(1) if q else ''


def extract_video_key(url):
    if not url:
        return ''
    bvid = extract_bvid(url)
    if bvid:
        return bvid
    av = re.search(r'/video/(av\d+)', url, re.IGNORECASE)
    if av:
        return av.group(1).lower()
    bangumi = re.search(r'/bangumi/play/((?:ep|ss)\d+)', url, re.IGNORECASE)
    if bangumi:
        return f"bangumi:{bangumi.group(1).lower()}"
    cheese = re.search(r'/cheese/play/((?:ep|ss)\d+)', url, re.IGNORECASE)
    if cheese:
        return f"cheese:{cheese.group(1).lower()}"
    return ''


def lookup_from_dataset_history(data_obj, item):
    url = item.get("originalUrl") or item.get("url") or ""
    bvid = item.get("bvid") or extract_bvid(url)
    video_key = bvid or item.get("videoKey") or extract_video_key(url)
    history = data_obj.get("allTrackedHistory", {})
    candidates = []
    if bvid and bvid in history:
        candidates.append(history[bvid])
    if video_key and video_key in history:
        candidates.append(history[video_key])
    for b_data in data_obj.get("browsers", {}).values():
        for t in b_data.get("tabs", []):
            t_url = t.get("url") or ""
            t_bvid = t.get("bvid") or extract_bvid(t_url)
            t_key = t_bvid or extract_video_key(t_url)
            if (bvid and t_bvid == bvid) or (video_key and t_key == video_key):
                candidates.append(t)
    title = ""
    channel = ""
    for c in candidates:
        if not title and is_valid_video_title(c.get("title")):
            title = clean_title(c.get("title"))
        if not channel and is_valid_channel(c.get("channel")):
            channel = c.get("channel").strip()
        if title and channel:
            break
    return title, channel


def merge_history_entry(video_key, item, fallback_browser=""):
    if not video_key or not isinstance(item, dict):
        return
    t_url = item.get("url") or ""
    bvid = item.get("bvid") or extract_bvid(t_url)
    valid_title = clean_title(item.get("title")) if is_valid_video_title(item.get("title")) else ""
    valid_channel = item.get("channel").strip() if is_valid_channel(item.get("channel")) else ""
    if not valid_title and not valid_channel:
        return

    if "allTrackedHistory" not in dataset:
        dataset["allTrackedHistory"] = {}
    existing = dataset["allTrackedHistory"].get(video_key, {})
    dataset["allTrackedHistory"][video_key] = {
        "bvid": bvid or existing.get("bvid", ""),
        "videoKey": video_key,
        "title": valid_title or (clean_title(existing.get("title")) if is_valid_video_title(existing.get("title")) else ""),
        "channel": valid_channel or (existing.get("channel").strip() if is_valid_channel(existing.get("channel")) else ""),
        "url": t_url or existing.get("url", ""),
        "browser": item.get("browser") or fallback_browser or existing.get("browser", ""),
        "workspace": item.get("workspace") or existing.get("workspace", ""),
        "lastSeen": item.get("lastSeen") or (datetime.utcnow().isoformat() + "Z")
    }


def merge_deleted_videos(incoming_deleted, fallback_browser=""):
    if "deletedVideos" not in dataset:
        dataset["deletedVideos"] = []
    for del_item in (incoming_deleted or []):
        r = (del_item.get("reason") or "").lower()
        if "http 412" in r or "http 403" in r or "http 429" in r or "http 5" in r:
            continue
        bvid = del_item.get("bvid")
        item_id = del_item.get("id")
        hist_title, hist_channel = lookup_from_dataset_history(dataset, del_item)

        if not is_valid_video_title(del_item.get("title")) and hist_title:
            del_item["title"] = hist_title

        if not is_valid_channel(del_item.get("channel")) and hist_channel:
            del_item["channel"] = hist_channel

        match_idx = -1
        for idx, v in enumerate(dataset["deletedVideos"]):
            if (bvid and v.get("bvid") == bvid) or (item_id and v.get("id") == item_id):
                match_idx = idx
                break

        if match_idx == -1:
            del_item_copy = dict(del_item)
            del_item_copy["recordedByServerAt"] = del_item_copy.get("recordedByServerAt") or (datetime.utcnow().isoformat() + "Z")
            dataset["deletedVideos"].insert(0, del_item_copy)
            print(f"[Sync Server] [!] Registered DELETED video from {fallback_browser or del_item.get('browser', 'Unknown')}: {del_item.get('title')}")
        else:
            target = dataset["deletedVideos"][match_idx]
            if is_valid_video_title(del_item.get("title")):
                target["title"] = clean_title(del_item["title"])
            elif not is_valid_video_title(target.get("title")) and hist_title:
                target["title"] = hist_title
            if is_valid_channel(del_item.get("channel")):
                target["channel"] = del_item["channel"].strip()
            elif not is_valid_channel(target.get("channel")) and hist_channel:
                target["channel"] = hist_channel

    cleaned_deleted = []
    for v in dataset["deletedVideos"]:
        r = (v.get("reason") or "").lower()
        if "http 412" in r or "http 403" in r or "http 429" in r or "http 5" in r:
            continue
        if not is_valid_video_title(v.get("title")) or not is_valid_channel(v.get("channel")):
            ht, hc = lookup_from_dataset_history(dataset, v)
            if not is_valid_video_title(v.get("title")) and ht:
                v["title"] = ht
            if not is_valid_channel(v.get("channel")) and hc:
                v["channel"] = hc
        cleaned_deleted.append(v)
    dataset["deletedVideos"] = cleaned_deleted


class SyncHandler(BaseHTTPRequestHandler):
    def _is_valid_token(self):
        return self.headers.get('X-RcdRmd-Token') == SYNC_TOKEN

    def _set_cors(self):
        if self._is_valid_token():
            self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
        self.send_header('Access-Control-Allow-Headers', 'Content-Type, Accept, X-RcdRmd-Token')

    def do_OPTIONS(self):
        self.send_response(204)
        self._set_cors()
        self.end_headers()

    def do_GET(self):
        parsed = urlparse(self.path)
        if not self._is_valid_token():
            self.send_response(401)
            self._set_cors()
            self.send_header('Content-Type', 'application/json')
            self.end_headers()
            self.wfile.write(b'{"error":"Unauthorized: missing or invalid X-RcdRmd-Token"}')
            return

        if parsed.path == '/api/status':
            self.send_response(200)
            self._set_cors()
            self.send_header('Content-Type', 'application/json')
            self.end_headers()
            active_browsers = list(dataset.get("browsers", {}).keys())
            total_tabs = sum(len(b.get("tabs", [])) for b in dataset.get("browsers", {}).values())
            res = {
                "status": "online",
                "version": "1.0.0",
                "port": PORT,
                "activeBrowsers": active_browsers,
                "totalTabsAcrossBrowsers": total_tabs,
                "totalDeletedVideos": len(dataset.get("deletedVideos", [])),
                "datasetFile": os.path.basename(DATASET_FILE),
                "updatedAt": dataset.get("updatedAt")
            }
            self.wfile.write(json.dumps(res, ensure_ascii=False).encode('utf-8'))
            return

        if parsed.path == '/api/dataset':
            self.send_response(200)
            self._set_cors()
            self.send_header('Content-Type', 'application/json')
            self.end_headers()
            self.wfile.write(json.dumps(dataset, ensure_ascii=False, indent=2).encode('utf-8'))
            return

        self.send_response(404)
        self._set_cors()
        self.send_header('Content-Type', 'application/json')
        self.end_headers()
        self.wfile.write(b'{"error":"Not Found"}')

    def do_POST(self):
        parsed = urlparse(self.path)
        if not self._is_valid_token():
            self.send_response(401)
            self._set_cors()
            self.send_header('Content-Type', 'application/json')
            self.end_headers()
            self.wfile.write(b'{"error":"Unauthorized: missing or invalid X-RcdRmd-Token"}')
            return

        if parsed.path == '/api/sync':
            length = int(self.headers.get('Content-Length', 0))
            body_bytes = self.rfile.read(length)
            try:
                payload = json.loads(body_bytes.decode('utf-8'))
                browser_name = payload.get("browser", "Unknown Browser")
                incoming_tabs = payload.get("tabs", [])
                incoming_deleted = payload.get("deletedVideos", [])
                incoming_windows = payload.get("windows", {})

                if "browsers" not in dataset:
                    dataset["browsers"] = {}
                dataset["browsers"][browser_name] = {
                    "name": browser_name,
                    "lastHeartbeat": datetime.utcnow().isoformat() + "Z",
                    "windows": incoming_windows,
                    "tabs": incoming_tabs
                }

                for t in incoming_tabs:
                    t_url = t.get("url") or ""
                    bvid = t.get("bvid") or extract_bvid(t_url)
                    video_key = bvid or extract_video_key(t_url)
                    merge_history_entry(video_key, t, browser_name)

                merge_deleted_videos(incoming_deleted, browser_name)
                save_dataset(dataset)

                all_tabs = []
                for b_data in dataset.get("browsers", {}).values():
                    all_tabs.extend(b_data.get("tabs", []))

                print(f"[Sync Server] Synced with '{browser_name}' ({len(incoming_tabs)} tabs). Total: {len(all_tabs)} tabs.")

                self.send_response(200)
                self._set_cors()
                self.send_header('Content-Type', 'application/json')
                self.end_headers()
                res = {
                    "success": True,
                    "serverTime": datetime.utcnow().isoformat() + "Z",
                    "activeBrowsers": list(dataset.get("browsers", {}).keys()),
                    "allOpeningTabs": all_tabs,
                    "deletedVideos": dataset.get("deletedVideos", []),
                    "allTrackedHistory": dataset.get("allTrackedHistory", {})
                }
                self.wfile.write(json.dumps(res, ensure_ascii=False).encode('utf-8'))
                return
            except Exception as e:
                print(f"[Sync Server] Sync error: {e}")
                self.send_response(400)
                self._set_cors()
                self.send_header('Content-Type', 'application/json')
                self.end_headers()
                self.wfile.write(json.dumps({"error": str(e)}).encode('utf-8'))
                return

        if parsed.path == '/api/dataset':
            length = int(self.headers.get('Content-Length', 0))
            body_bytes = self.rfile.read(length)
            try:
                payload = json.loads(body_bytes.decode('utf-8'))
                if isinstance(payload.get("browsers"), dict):
                    if "browsers" not in dataset:
                        dataset["browsers"] = {}
                    for b_name, b_data in payload["browsers"].items():
                        if not isinstance(b_data, dict):
                            continue
                        dataset["browsers"][b_name] = {
                            "name": b_data.get("name") or b_name,
                            "lastHeartbeat": b_data.get("lastHeartbeat") or (datetime.utcnow().isoformat() + "Z"),
                            "windows": b_data.get("windows") or {},
                            "tabs": b_data.get("tabs") if isinstance(b_data.get("tabs"), list) else []
                        }

                if isinstance(payload.get("allTrackedHistory"), dict):
                    for k, rec in payload["allTrackedHistory"].items():
                        if not isinstance(rec, dict):
                            continue
                        bvid = rec.get("bvid") or extract_bvid(rec.get("url") or "")
                        video_key = bvid or rec.get("videoKey") or extract_video_key(rec.get("url") or "") or k
                        merge_history_entry(video_key, rec, rec.get("browser", ""))

                if isinstance(payload.get("deletedVideos"), list):
                    merge_deleted_videos(payload["deletedVideos"], "")

                save_dataset(dataset)

                dataset_file_name = os.path.basename(DATASET_FILE)
                self.send_response(200)
                self._set_cors()
                self.send_header('Content-Type', 'application/json')
                self.end_headers()
                res = {
                    "success": True,
                    "datasetFile": dataset_file_name,
                    "datasetPath": f"sync-server/{dataset_file_name}",
                    "updatedAt": dataset.get("updatedAt"),
                    "totalTrackedHistory": len(dataset.get("allTrackedHistory", {}))
                }
                self.wfile.write(json.dumps(res, ensure_ascii=False).encode('utf-8'))
                return
            except Exception as e:
                print(f"[Sync Server] Dataset save error: {e}")
                self.send_response(400)
                self._set_cors()
                self.send_header('Content-Type', 'application/json')
                self.end_headers()
                self.wfile.write(json.dumps({"error": str(e)}).encode('utf-8'))
                return

        self.send_response(404)
        self._set_cors()
        self.end_headers()


def run():
    server_address = ('127.0.0.1', PORT)
    httpd = HTTPServer(server_address, SyncHandler)
    print("=" * 52)
    print("  RcdRmd Local Cross-Browser Sync Hub (Python)")
    print(f"  Running on: http://127.0.0.1:{PORT}")
    print(f"  Dataset storage: {os.path.basename(DATASET_FILE)}")
    print("  Ready for Microsoft Edge, Chrome & Chrome Canary")
    print("=" * 52)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n[Sync Server] Shutting down.")
        httpd.server_close()


if __name__ == '__main__':
    run()
