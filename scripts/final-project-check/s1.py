import sqlite3
import requests
from bs4 import BeautifulSoup

DB_PATH = "books.db"
BASE = SITE_BASE + "/practice/level2-pagination/page/"


def fetch_page(page):
    r = requests.get(BASE + str(page) + ".html", timeout=10)
    r.encoding = "utf-8"
    return r.text


def parse_page(html):
    soup = BeautifulSoup(html, "html.parser")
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
    return rows


def save(rows):
    con = sqlite3.connect(DB_PATH)
    con.execute("create table if not exists books (id text primary key, title text, price integer)")
    con.executemany(
        "insert or replace into books values (?,?,?)",
        [(r["id"], r["title"], r["price"]) for r in rows],
    )
    con.commit()
    con.close()


_con = sqlite3.connect(DB_PATH)
_con.execute("drop table if exists books")
_con.commit()
_con.close()

for page in range(1, 11):
    save(parse_page(fetch_page(page)))

_con = sqlite3.connect(DB_PATH)
print("入库条数:", _con.execute("select count(*) from books").fetchone()[0])
_con.close()
