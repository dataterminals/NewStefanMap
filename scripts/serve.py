#!/usr/bin/env python3
"""Dev server: python -m http.server, but with caching disabled.

Browsers heuristically cache resources that arrive with no Cache-Control
header, which turns local development into whack-a-mole with stale modules
(the service worker makes it worse). Sending `no-cache` makes every reload
revalidate, so what you see is always what's on disk.

Run:  python scripts/serve.py [port]     (default 8137)
"""
import http.server, os, sys

os.chdir(os.path.join(os.path.dirname(__file__), ".."))
PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8137


class NoCacheHandler(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()


http.server.ThreadingHTTPServer(("127.0.0.1", PORT), NoCacheHandler).serve_forever()
