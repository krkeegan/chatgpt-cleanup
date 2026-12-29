#!/usr/bin/env python3
"""Build the bookmarklet and install page from chatgpt-cleanup.js.

Outputs (in dist/, which is git-ignored and published by GitHub Pages):
  dist/index.html       install page with a draggable bookmarklet link
  dist/bookmarklet.txt  the raw javascript: URL
"""
import datetime
import html
import os
import re
import sys
from pathlib import Path
from urllib.parse import quote

# Firefox truncates bookmark URLs longer than this.
MAX_BOOKMARKLET = 65536

here = Path(__file__).resolve().parent
dist = here / "dist"
dist.mkdir(exist_ok=True)

src = (here / "chatgpt-cleanup.js").read_text(encoding="utf-8")


def shrink(js: str) -> str:
    """Safe, dependency-free size reduction: drop the header comment, leading
    indentation and whole-line // comments. Newlines are kept, so trailing
    // comments and ASI still behave exactly as in the source."""
    js = re.sub(r"\A/\*.*?\*/\s*", "", js, flags=re.S)
    lines = (line.strip() for line in js.split("\n"))
    return "\n".join(line for line in lines if line and not line.startswith("//"))


# Percent-encode only what must be: %, '#', whitespace/control and non-ASCII
# characters. Everything else stays literal to keep the URL short.
SAFE = "!$&'()*+,-./:;=?@_~[]{}<>|^`\"\\ "
bookmarklet = "javascript:" + quote(shrink(src), safe=SAFE)
if len(bookmarklet) > MAX_BOOKMARKLET:
    print(f"WARNING: bookmarklet is {len(bookmarklet):,} chars; Firefox truncates "
          f"bookmarks over {MAX_BOOKMARKLET:,}.", file=sys.stderr)
(dist / "bookmarklet.txt").write_text(bookmarklet + "\n", encoding="utf-8")

sha = os.environ.get("GITHUB_SHA", "")[:7]
built = datetime.date.today().isoformat() + (f" · {sha}" if sha else "")
bm_attr = html.escape(bookmarklet, quote=True)

page = f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ChatGPT Cleanup – install</title>
<style>
 body {{ font: 16px/1.55 system-ui, sans-serif; max-width: 760px; margin: 40px auto; padding: 0 18px; color: #222; }}
 a.bm {{ display: inline-block; padding: 12px 20px; background: #10a37f; color: #fff;
        border-radius: 8px; text-decoration: none; font-weight: 600; cursor: grab; }}
 code {{ background: #f0f0f0; padding: 1px 5px; border-radius: 4px; }}
 textarea {{ width: 100%; height: 90px; font: 12px ui-monospace, monospace; }}
 .muted {{ color: #777; font-size: 14px; }}
 details {{ margin-top: 28px; }}
 button {{ font: inherit; padding: 4px 12px; }}
</style></head><body>
<h1>🧹 ChatGPT Cleanup</h1>
<p>Delete, archive or export ChatGPT conversations in bulk: by age, by title, or by picking them by hand.
Pinned chats and chosen projects can be protected. Export to Markdown, and clean up files in your
ChatGPT Library too.</p>

<h2>Install</h2>
<p><b>Drag this button to your bookmarks bar:</b></p>
<p><a class="bm" href="{bm_attr}" onclick="alert('Drag this button to your bookmarks bar, then click the bookmark while on chatgpt.com.'); return false;">ChatGPT Cleanup</a></p>
<p class="muted">Bookmarks bar hidden? Press Ctrl+Shift+B (⌘+Shift+B on Mac).</p>

<h2>Use</h2>
<ol>
 <li>Open <a href="https://chatgpt.com">chatgpt.com</a> and log in.</li>
 <li>Click the bookmark. A panel opens.</li>
 <li>Click <b>Load conversations</b>, filter and select, then <b>Delete</b> or <b>Archive</b>.</li>
 <li>Reload the page afterwards so ChatGPT's sidebar shows the changes.</li>
</ol>

<details>
 <summary>Can't drag? Install manually</summary>
 <p>Create a new bookmark (any name) and paste this into its URL / location field:</p>
 <p><button id="copy">Copy bookmarklet code</button> <span id="copied" class="muted"></span></p>
 <textarea readonly id="code">{html.escape(bookmarklet)}</textarea>
 <p>Or paste the contents of <code>chatgpt-cleanup.js</code> into the DevTools console on chatgpt.com.</p>
</details>

<p class="muted">Inspired by the awesome
<a href="https://github.com/j0be/PowerDeleteSuite">PowerDeleteSuite</a> for Reddit. MIT licensed.<br>
Built {html.escape(built)}. Uses ChatGPT's undocumented internal API, so it may break if ChatGPT changes.</p>
<script>
 document.getElementById('copy').onclick = async () => {{
   const t = document.getElementById('code');
   try {{ await navigator.clipboard.writeText(t.value); }} catch {{ t.select(); document.execCommand('copy'); }}
   document.getElementById('copied').textContent = 'Copied!';
 }};
</script>
</body></html>
"""
(dist / "index.html").write_text(page, encoding="utf-8")
print(f"dist/bookmarklet.txt: {len(bookmarklet):,} chars\ndist/index.html written")
