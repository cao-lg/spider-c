import json
import sqlite3
import time
import requests
from bs4 import BeautifulSoup

DB_PATH = "books.db"
LOG_PATH = "run.log"
BASE = SITE_BASE + "/practice/level2-pagination/page/"


def load_done_ids():
    con = sqlite3.connect(DB_PATH)
    ids = {r[0] for r in con.execute("select id from books")}
    con.close()
    return ids


def crawl_missing():
    started = time.strftime("%Y-%m-%d %H:%M:%S")
    done = load_done_ids()
    pages = []
    added = 0
    failed = []
    con = sqlite3.connect(DB_PATH)
    con.execute("create table if not exists books (id text primary key, title text, price integer)")
    for page in range(1, 11):
        url = BASE + str(page) + ".html"
        try:
            r = requests.get(url, timeout=10)
            r.encoding = "utf-8"
            soup = BeautifulSoup(r.text, "html.parser")
            rows = []
            for tr in soup.select("tbody tr"):
                td = tr.select("td")
                rows.append(
                    {
                        "id": td[0].get_text().strip(),
                        "title": td[1].get_text().strip(),
                        "price": int(td[5].get_text().strip().replace("¥", "")),
                    }
                )
        except Exception:
            failed.append(url)
            continue
        miss = [x for x in rows if x["id"] not in done]
        pages.append(page)
        if not miss:
            continue
        con.executemany(
            "insert or replace into books values (?,?,?)",
            [(x["id"], x["title"], x["price"]) for x in miss],
        )
        added += len(miss)
        done.update(x["id"] for x in miss)
    con.commit()
    con.close()
    record = {"started": started, "pages": pages, "added": added, "failed": failed}
    with open(LOG_PATH, "a", encoding="utf-8") as f:
        f.write(json.dumps(record, ensure_ascii=False) + "\n")
    return added


added = crawl_missing()
print("本次新增:", added)
