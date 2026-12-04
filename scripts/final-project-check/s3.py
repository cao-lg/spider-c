import sqlite3
import requests
from urllib.robotparser import RobotFileParser

DB_PATH = "books.db"

text = requests.get(SITE_BASE + "/robots.txt", timeout=10).text
rp = RobotFileParser()
rp.parse(text.splitlines())
allowed_practice = rp.can_fetch("Crawler", SITE_BASE + "/practice/level2-pagination/")
allowed_private = rp.can_fetch("Crawler", SITE_BASE + "/private/")

con = sqlite3.connect(DB_PATH)
total, price_sum, top_price = con.execute("select count(*), sum(price), max(price) from books").fetchone()
avg_price = round(price_sum / total, 1)
con.close()

readme = (
    f"数据来源:{SITE_BASE}/practice/level2-pagination/ 的 10 个分页,共 {total} 条,"
    "按 robots 约定只抓 /practice/、不碰 /private/。"
    "字段:id 是图书编号(唯一键),title 是书名,price 是人民币整数价格。"
    "已知缺陷:Pyodide 的文件系统在内存里,刷新页面后数据库会被清空;"
    "另外本例未实现失败重试,单页异常只记日志,不会自动补抓。"
)
print(readme)
