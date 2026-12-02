# Chrome Web Store Listing — RcdRmd

## Metadata

- **Name**: RcdRmd - Bilibili Deleted Video Tracker
- **Summary**: Records open Bilibili video tabs, updates a local dataset file every 2h, detects deleted videos redirecting to homepage, and alerts with a yellow icon symbol.
- **Version**: 1.0.0
- **Category**: Productivity / Tools
- **Default Language**: zh-CN

## Permissions Justification

| Permission | Reason |
| :--- | :--- |
| `tabs` | Required to query currently open tabs, detect when a Bilibili video tab navigates or redirects to the homepage/error page, and read video page titles and URLs. |
| `storage` | Required to persist the dataset of tracked tabs, deleted video records, and user preferences locally in `chrome.storage.local`. |
| `alarms` | Required to trigger the 30-minute periodic adjacent dataset cross-check (`rcdrmd-30min-sync`) and the 2-hour local dataset file backup (`rcdrmd-2hour-local-save`). |
| `history` | Required as a fallback to recover the original video title from local browser history (`chrome.history.search`) if a sleeping or discarded Bilibili video tab had its title overwritten by an error message before removal. |
| `downloads` | Required to automatically save and overwrite the local JSON backup dataset (`Downloads/RcdRmd/rcdrmd-dataset.json`) every 2 hours with video titles and channel names without prompting. |
| `unlimitedStorage` | Required to retain long-term local title and channel history across many open tabs without hitting default extension storage quotas. |
| `*://*.bilibili.com/*` | Required to inject the content script on Bilibili video pages to extract video title/UP主 metadata from the DOM and detect video deletion/error states (`"视频去哪儿了？"`). |
| `http://127.0.0.1/*` & `http://localhost/*` | Required to communicate with the optional local synchronization hub at `http://127.0.0.1:32188` to synchronize open tabs across Edge, Chrome, and Canary. |

## Privacy & Data Use
- **Data Collection**: No personal user data or history is sent to any external server. All tab titles, channels, and deleted video records are stored strictly on the user's local machine (`chrome.storage.local`, Origin Private File System, `Downloads/RcdRmd/rcdrmd-dataset.json`, and optional `sync-server/rcdrmd-dataset.json`).
- **Data Transmission**: None outside `localhost:32188`.
