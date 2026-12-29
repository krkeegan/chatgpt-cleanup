# 🧹 ChatGPT Cleanup

A bookmarklet for deleting or archiving ChatGPT conversations in bulk.

Inspired by the awesome [PowerDeleteSuite](https://github.com/j0be/PowerDeleteSuite) by
[j0be](https://github.com/j0be), the bookmarklet for cleaning up your Reddit history.

### ➡️ [Install it from the install page](https://krkeegan.github.io/chatgpt-cleanup/)

(GitHub strips `javascript:` links from READMEs, so the drag-to-install button lives on that page.)

## Features

- **Delete by age:** "older than N days", or a before/after date range, by created or last-updated date
- **Pick by hand:** click rows to select them, Shift-click to select a range, filter by title (regex optional), sort by any column
- **Protect what matters:** never touches pinned chats (on by default), all project chats, or the projects you choose
- **Optionally trash the chats' files:** when deleting, also move files ChatGPT created and/or files you
  uploaded to Trash in your Library (like ChatGPT's "Also delete files uploaded or created in this chat").
  Both are off by default.
- **Archive instead of delete** if you want to be able to undo it
- **Export** the selected conversations as Markdown (a .zip with one file per chat, or one combined
  file) or as raw JSON. Do this before deleting anything you might want later.
- **Library files tab:** scan your ChatGPT Library and move files to Trash in bulk, with storage usage
  shown. Filter by age, images vs. documents, made by ChatGPT vs. uploaded, and "chat was deleted"
  (files left behind by chats that no longer exist). Files made in protected chats are protected too.
- Rate-limit friendly: a delay you can set between requests, automatic retry, and a Stop button
- Your settings are remembered in your browser

## Usage

1. Open [chatgpt.com](https://chatgpt.com) and log in.
2. Click the **ChatGPT Cleanup** bookmark. A panel opens over the page.
3. Click **Load conversations**.
4. Filter and select, then click **Delete selected** or **Archive selected**.
5. Reload the page so ChatGPT's sidebar shows the changes.

For files, switch to the **Library files** tab and click **Scan library**. Load chats on the
**Chats** tab first (with "include archived") so files can be linked to their chats and protected.

Click the bookmark again to close the panel.

**No bookmarklet?** Paste the contents of [`chatgpt-cleanup.js`](chatgpt-cleanup.js) into the browser
DevTools console on chatgpt.com.

## How it works

The script runs inside your logged-in chatgpt.com tab and calls the same internal endpoints the
ChatGPT website uses:

| Purpose | Request |
|---|---|
| List conversations | `GET /backend-api/conversations?…&is_starred=…&is_archived=…&hide_snorlax=false` |
| List project names | `GET /backend-api/gizmos/snorlax/sidebar` |
| Delete | `DELETE /backend-api/conversation/id/{id}` (falls back to `PATCH /backend-api/conversation/{id}` with `{"is_visible": false}` if unavailable) |
| Delete and trash files | `DELETE /backend-api/conversation/id/{id}?delete_generated_artifacts=…&delete_uploaded_artifacts=…` |
| Archive | `PATCH /backend-api/conversation/{id}` with `{"is_archived": true}` |
| Export | `GET /backend-api/conversation/{id}` |
| List Library files | `GET /backend-api/files/library/nodes?cursor=…` |
| Library storage usage | `GET /backend-api/files/library/storage/usage` |
| Move a file to Trash | `POST /backend-api/files/library/files/{id}/delete_stream?…&soft_delete=true` |

The Library endpoints were documented by
[tiephoangdev/chatgpt-cleanup](https://github.com/tiephoangdev/chatgpt-cleanup), a Chrome extension
for cleaning up Library files.

Nothing is sent anywhere except chatgpt.com. There's no server and no tracking, and it loads no external scripts.

> ⚠️ These are **undocumented internal APIs** and can change at any time. Deleted conversations
> can't be recovered from the ChatGPT UI. Consider archiving or backing up first. Use at your own risk.

## Development

The bookmarklet is generated from `chatgpt-cleanup.js`:

```sh
python3 build.py        # writes dist/index.html and dist/bookmarklet.txt
```

Open `dist/index.html` locally to install your build. On every push to `main`, the
[GitHub Actions workflow](.github/workflows/pages.yml) runs `build.py` and publishes `dist/` to
GitHub Pages.

### One-time GitHub Pages setup

In the repo, go to **Settings → Pages → Build and deployment → Source** and choose **GitHub Actions**.

## Acknowledgements

Thanks to [j0be](https://github.com/j0be) for [PowerDeleteSuite](https://github.com/j0be/PowerDeleteSuite).
It showed how handy a "delete my old stuff" bookmarklet can be, and this project brings the same idea to ChatGPT.

## License

[MIT](LICENSE)
