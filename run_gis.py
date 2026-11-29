import http.server
import json
import os
import socketserver
import sys
import threading
import urllib.parse
import webbrowser

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DB_DIR = os.path.join(BASE_DIR, "database")
DB_SHP_DIR = os.path.join(DB_DIR, "shp")
CATALOG_PATH = os.path.join(DB_DIR, "catalog.json")


def scan_and_write_catalog():
    """掃描 database/shp 內所有 SHP 檔案，並同步輸出靜態索引 database/catalog.json"""
    files_data = []
    if os.path.isdir(DB_SHP_DIR):
        for root, _, filenames in os.walk(DB_SHP_DIR):
            lower_map = {fn.lower(): fn for fn in filenames}
            for fn in sorted(filenames):
                if fn.lower().endswith(".shp"):
                    base_lower = fn[:-4].lower()
                    rel_dir = os.path.relpath(root, BASE_DIR).replace("\\", "/")

                    def make_rel_url(ext):
                        real_fn = lower_map.get(base_lower + ext)
                        if not real_fn:
                            return None
                        # 使用純相對路徑（無開頭斜線），確保 GitHub Pages 子路徑正常載入
                        parts = (rel_dir + "/" + real_fn).split("/")
                        return "/".join(urllib.parse.quote(p) for p in parts)

                    files_data.append(
                        {
                            "name": fn,
                            "relPath": os.path.relpath(
                                os.path.join(root, fn), DB_SHP_DIR
                            ).replace("\\", "/"),
                            "shpUrl": make_rel_url(".shp"),
                            "dbfUrl": make_rel_url(".dbf"),
                            "prjUrl": make_rel_url(".prj"),
                            "cpgUrl": make_rel_url(".cpg"),
                            "hasPrj": (base_lower + ".prj") in lower_map,
                            "hasDbf": (base_lower + ".dbf") in lower_map,
                        }
                    )

    catalog = {
        "folder": "database/shp",
        "exists": os.path.isdir(DB_SHP_DIR),
        "files": files_data,
    }

    os.makedirs(DB_DIR, exist_ok=True)
    with open(CATALOG_PATH, "w", encoding="utf-8") as f:
        json.dump(catalog, f, ensure_ascii=False, indent=2)

    return catalog


class SurveyGisHandler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=BASE_DIR, **kwargs)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate")
        super().end_headers()

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)

        if parsed.path == "/api/database/shp":
            catalog = scan_and_write_catalog()
            payload = json.dumps(catalog, ensure_ascii=False).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            return

        super().do_GET()


def start_server(port=8080):
    catalog = scan_and_write_catalog()
    socketserver.TCPServer.allow_reuse_address = True
    for candidate_port in range(port, port + 20):
        try:
            httpd = socketserver.TCPServer(("127.0.0.1", candidate_port), SurveyGisHandler)
            url = f"http://127.0.0.1:{candidate_port}/index.html"
            print("======================================================")
            print("  SurveyGIS Planner 已啟動")
            print(f"  系統網址：{url}")
            print(f"  已更新索引：{CATALOG_PATH}（共 {len(catalog['files'])} 筆 SHP）")
            print("  關閉此視窗即可停止服務 (Ctrl+C)")
            print("======================================================")
            threading.Timer(0.6, lambda: webbrowser.open(url)).start()
            httpd.serve_forever()
            return
        except OSError:
            continue
    print("找不到可用連接埠，請檢查防火牆或已開啟的服務。")


if __name__ == "__main__":
    if "--build-only" in sys.argv:
        result = scan_and_write_catalog()
        print(f"已產出 {CATALOG_PATH}，共收錄 {len(result['files'])} 個 SHP 圖層。")
    else:
        start_server(8080)