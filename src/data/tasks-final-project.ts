// 结课项目 · 三步交付(共 20 分,与拆分前总分一致)
// 目标:把「抓取 → 入库 → 续爬 → 对账 → 合规说明」串成一条可重跑的管道。
// 判分全部在浏览器 Pyodide 内完成:独立抓靶站算出期望值,再读学生真的落库文件比对。
// 说明:Pyodide 的文件系统是内存盘,刷新页面会清空 books.db —— 步骤 2/3 依赖步骤 1 的库,
//       这一点在题干里明说了,也是"进程内存态 vs 持久化"的真实一课。

import type { TaskDef } from './tasks.ts';

export const finalProjectTasks: TaskDef[] = [
  {
    id: 'ex-13-project-1',
    title: '步骤 1/3:分层抓取 + SQLite 幂等入库',
    question: `<h4>任务:100 条数据落进数据库</h4>
<p>抓取 Level 2 的 10 页(<code>/practice/level2-pagination/page/1.html</code> … <code>page/10.html</code>),共 100 条记录,写进 SQLite 的 <code>books</code> 表。</p>
<p><strong>交付契约(判分逐条检查):</strong></p>
<ul>
<li>代码分三层:<code>fetch_page(page)</code> 只取 HTML、<code>parse_page(html)</code> 只解析成字典列表、<code>save(rows)</code> 只负责入库 —— 这样某一层改规则时,其余两层不用动</li>
<li>表结构:<code>books(id TEXT PRIMARY KEY, title TEXT, price INTEGER)</code>。<code>id</code> 必须是主键或 UNIQUE,否则"重复运行不重复"只是运气</li>
<li><code>price</code> 存整数:页面写的是 <code>¥69</code>,入库前去掉货币符号</li>
<li>入库用 <code>INSERT OR REPLACE</code> 或 <code>ON CONFLICT</code>,不要用裸 <code>INSERT</code>(第二次跑就报重复键)</li>
<li>结束前 <code>con.commit()</code>,并打印库里 <code>select count(*)</code> 的结果</li>
</ul>
<p class="ce-q-spec">判定标准:库中 100 行、id 无重复且有唯一约束、每行 id/title/price 与靶站真实数据一致,三个函数各自可独立调用。</p>`,
    skills: ['请求', '解析', '分页', '存储'],
    maxScore: 8,
    starter: `import sqlite3
import requests
from bs4 import BeautifulSoup

DB_PATH = "books.db"
BASE = SITE_BASE + "/practice/level2-pagination/page/"


def fetch_page(page):
    """只做一件事:返回第 page 页的 HTML 文本"""
    # TODO 1: 请求 BASE + str(page) + ".html"
    # 记得 r.encoding = "utf-8"(否则中文书名乱码),返回 r.text
    ...


def parse_page(html):
    """只做一件事:把 HTML 解析成 [{"id":..., "title":..., "price":...}, ...]"""
    # TODO 2: soup.select("tbody tr") 逐行取 td
    # 编号 td[0]、书名 td[1]、价格 td[5](价格形如 "¥69",去掉 ¥ 再 int)
    ...


def save(rows):
    """只做一件事:把 rows 写进 books 表,可重复执行"""
    # TODO 3: connect(DB_PATH) → CREATE TABLE IF NOT EXISTS books(id TEXT PRIMARY KEY, title TEXT, price INTEGER)
    # 用 INSERT OR REPLACE INTO books VALUES (?, ?, ?) 批量写入,最后 commit()
    ...


# TODO 4: 串起来:for page in range(1, 11) 抓一页、解析、入库;最后打印库中条数
`,
    check: `import os as _os, sqlite3 as _sq, requests as _rq
from bs4 import BeautifulSoup as _bs
assert callable(globals().get('fetch_page')), "缺少 fetch_page(page) 函数:取数要拆成独立函数"
assert callable(globals().get('parse_page')), "缺少 parse_page(html) 函数:解析要拆成独立函数"
assert callable(globals().get('save')), "缺少 save(rows) 函数:入库要拆成独立函数"
_html = fetch_page(1)
assert isinstance(_html, str) and 'B0025' in _html, "fetch_page(1) 应返回第 1 页的 HTML 文本"
_rows = parse_page(_html)
assert isinstance(_rows, list) and len(_rows) == 10, "parse_page 应返回 10 条记录(字典列表),实际 " + str(len(_rows) if isinstance(_rows, list) else type(_rows).__name__)
_first = _rows[0]
assert set(['id', 'title', 'price']) <= set(_first.keys()), "每条记录要有 id / title / price 三个字段"
assert isinstance(_first['price'], int), "price 要存整数(去掉 ¥ 再转 int),当前是 " + type(_first['price']).__name__
_expect = []
_page_ids = {}
for _p in range(1, 11):
    _src = _rq.get(SITE_BASE + '/practice/level2-pagination/page/' + str(_p) + '.html', timeout=10)
    _src.encoding = 'utf-8'
    _page_ids[_p] = []
    for _tr in _bs(_src.text, 'html.parser').select('tbody tr'):
        _td = _tr.select('td')
        _rec = {'id': _td[0].get_text().strip(), 'title': _td[1].get_text().strip(), 'price': int(_td[5].get_text().strip().replace('¥', ''))}
        _expect.append(_rec)
        _page_ids[_p].append(_rec['id'])
_db = globals().get('DB_PATH', 'books.db')
assert _os.path.exists(_db), '没有找到数据库文件 ' + str(_db) + ':请把 connect 的路径设成 DB_PATH'
_con = _sq.connect(_db)
_names = [r[0] for r in _con.execute("select name from sqlite_master where type='table'")]
assert 'books' in _names, '库中没有 books 表'
_got = _con.execute('select id, title, price from books').fetchall()
assert len(_got) == 100, 'books 表应有 100 行,实际 ' + str(len(_got)) + ' 行'
_ids = [r[0] for r in _got]
assert len(set(_ids)) == 100, 'id 出现重复:重复运行会重复入库,请用主键/UNIQUE 配 INSERT OR REPLACE'
_uniq = False
for _ix in _con.execute("pragma index_list('books')"):
    if _ix[2] == 1:
        _cols = [c[2] for c in _con.execute('pragma index_info(' + repr(_ix[1]) + ')')]
        if _cols == ['id']:
            _uniq = True
assert _uniq, 'id 上缺少主键/唯一约束:请写成 id TEXT PRIMARY KEY,或给 id 加 UNIQUE'
_gmap = {}
for _r in _got:
    _gmap[str(_r[0])] = (str(_r[1]), int(str(_r[2]).strip().replace('¥', '')))
_emap = {}
for _r in _expect:
    _emap[_r['id']] = (_r['title'], _r['price'])
assert _gmap == _emap, '库中数据与靶站不一致:按 id 逐条比对 title / price'
_con.close()`,
    hintSteps: [
      '先让 fetch_page(1) 单独跑通,print 出前 200 个字符确认拿到 HTML,再做解析。',
      '价格那列是 "¥69" 这样的字符串,入库要的是数字:int(td[5].get_text().strip().replace("¥", ""))。',
      '建表时 id 就写成 PRIMARY KEY;写入用 INSERT OR REPLACE INTO books VALUES (?,?,?)。',
      '外层循环里别开新连接,一个 con 贯穿 10 页,循环结束再 commit —— 每页都 commit 会慢十倍。',
    ],
    explanation: '这一步练的是"分层":fetch 只碰网络、parse 只碰 HTML、save 只碰数据库。分层不是为了好看——第 2 步要"只补缺的页",第 3 步要"从库里统计",都得能单独调用其中一层。id 设主键则是幂等的物理保证:同一份数据跑十遍,库里还是 100 行。',
  },
  {
    id: 'ex-13-project-2',
    title: '步骤 2/3:断点续爬 + 运行日志',
    question: `<h4>任务:只补缺口,并把运行过程记下来</h4>
<p><strong>本步依赖步骤 1 落库的 <code>books.db</code>。</strong>Pyodide 的文件系统在内存里,刷新页面就会清空——如果提示找不到表,先重跑步骤 1。</p>
<p>写两个函数:</p>
<ul>
<li><code>load_done_ids()</code>:从库里读出已入库的编号,返回 <code>set</code></li>
<li><code>crawl_missing()</code>:先看库,<em>只请求还有缺口的页</em>,补齐后返回本次新增条数;数据已齐时应返回 0</li>
</ul>
<p><strong>运行日志</strong>:每次运行往 <code>run.log</code> 追加一行 JSON,字段固定为</p>
<ul>
<li><code>started</code>:开始时间字符串</li>
<li><code>pages</code>:本次<em>实际请求</em>的页码列表(没有缺口就是空列表)</li>
<li><code>added</code>:本次新增条数</li>
<li><code>failed</code>:失败 URL 列表(没有失败就是空列表)</li>
</ul>
<p class="ce-q-spec">判定标准:删掉两页共 20 条后调用 <code>crawl_missing()</code>,返回 20 且只请求那两页;再调用一次返回 0。</p>`,
    skills: ['分页', '存储'],
    maxScore: 8,
    starter: `import json
import sqlite3
import time
import requests
from bs4 import BeautifulSoup

DB_PATH = "books.db"
LOG_PATH = "run.log"
BASE = SITE_BASE + "/practice/level2-pagination/page/"


def load_done_ids():
    """从库里读出已入库的编号,返回 set"""
    # TODO 1: connect(DB_PATH),select id from books,用集合推导式返回
    ...


def crawl_missing():
    """只抓还有缺口的页,补齐后返回本次新增条数,并往 run.log 追加一行 JSON"""
    # TODO 2: done = load_done_ids()
    # 对 page in range(1, 11):先抓这一页,拿到 10 个编号;
    #   如果这页的编号全都已在 done 里 → 记进 skipped,不写库
    #   否则把缺的行 INSERT OR REPLACE 进去,page 计入 pages,新增数累加
    # TODO 3: 把 {"started":..., "pages":[...], "added":..., "failed":[...]} 存成一行 JSON
    # 以追加模式写进 LOG_PATH(每行一个 JSON,方便以后逐行解析)
    # TODO 4: 返回 added
    ...


added = crawl_missing()
print("本次新增:", added)
`,
    check: `import json as _json, os as _os, sqlite3 as _sq, requests as _rq
from bs4 import BeautifulSoup as _bs
assert callable(globals().get('load_done_ids')), "缺少 load_done_ids() 函数"
assert callable(globals().get('crawl_missing')), "缺少 crawl_missing() 函数:续爬逻辑要能单独调用"
_db = globals().get('DB_PATH', 'books.db')
_log = globals().get('LOG_PATH', 'run.log')
assert _os.path.exists(_db), '没有找到数据库 ' + str(_db) + ':请先完成步骤 1'
_expect = []
_page_ids = {}
for _p in range(1, 11):
    _src = _rq.get(SITE_BASE + '/practice/level2-pagination/page/' + str(_p) + '.html', timeout=10)
    _src.encoding = 'utf-8'
    _page_ids[_p] = []
    for _tr in _bs(_src.text, 'html.parser').select('tbody tr'):
        _td = _tr.select('td')
        _rec = {'id': _td[0].get_text().strip(), 'title': _td[1].get_text().strip(), 'price': int(_td[5].get_text().strip().replace('¥', ''))}
        _expect.append(_rec)
        _page_ids[_p].append(_rec['id'])
_done = load_done_ids()
assert isinstance(_done, (set, frozenset)), 'load_done_ids() 要返回 set,当前是 ' + type(_done).__name__
assert len(_done) == 100, 'load_done_ids() 应返回库中全部 100 个编号,实际 ' + str(len(_done))
_gap = _page_ids[3] + _page_ids[7]
_con = _sq.connect(_db)
_con.execute('delete from books where id in (' + ','.join(['?'] * len(_gap)) + ')', _gap)
_con.commit()
_con.close()
_added = crawl_missing()
assert _added == 20, '第 3、7 页共缺 20 条,本次应新增 20 条,实际 ' + str(_added) + '(数据已齐时应返回 0,不能把已存在的算作新增)'
_con = _sq.connect(_db)
_got = _con.execute('select id, title, price from books').fetchall()
assert len(_got) == 100, '补齐后 books 表应为 100 行,实际 ' + str(len(_got)) + ' 行'
_gmap = {}
for _r in _got:
    _gmap[str(_r[0])] = (str(_r[1]), int(str(_r[2]).strip().replace('¥', '')))
_emap = {}
for _r in _expect:
    _emap[_r['id']] = (_r['title'], _r['price'])
assert _gmap == _emap, '补齐后的数据与靶站不一致:续爬写入的内容有误'
_con.close()
assert _os.path.exists(_log), '没有找到日志文件 ' + str(_log)
_lines = [ln for ln in open(_log, encoding='utf-8').read().splitlines() if ln.strip()]
assert _lines, '日志文件是空的:每次运行都要追加一行'
_last = _json.loads(_lines[-1])
assert isinstance(_last, dict), '日志每行应是一个 JSON 对象'
for _k in ('started', 'pages', 'added', 'failed'):
    assert _k in _last, '日志缺少字段 ' + _k
_pages = sorted(int(x) for x in _last['pages'])
assert _pages == [3, 7], '本次只该请求有缺口的第 3、7 页,日志里 pages 是 ' + str(_pages) + '(整库重抓 10 页不算续爬)'
assert int(_last['added']) == 20, '日志里 added 应为 20,实际 ' + str(_last['added'])
assert list(_last['failed']) == [], '这次没有失败请求,failed 应为空列表'
_again = crawl_missing()
assert _again == 0, '数据已齐时再跑一次应新增 0 条(幂等),实际 ' + str(_again)`,
    hintSteps: [
      '先想清楚"这一页要不要抓"的判据:页内 10 个 id 全部在 done 里,就整页跳过 —— 要做到这点,得先拿到这一页的 id 才能判断,所以"抓"和"写库"是两件事。',
      '日志一行一个 JSON:json.dumps(record, ensure_ascii=False) + 换行,open 时用 "a" 模式。',
      '返回的 added 只统计真正新增的行,已存在的不算;否则第二次运行会返回 100。',
      'crawl_missing() 内部自己 connect、自己 commit,别依赖外面留着连接——判分器会先删数据再调用它。',
    ],
    explanation: '断点续爬 = 进度可查 + 入库幂等。进度靠 load_done_ids() 从数据库读(不是靠内存变量,进程一死就没了);幂等靠主键 + INSERT OR REPLACE。日志里的 pages 是最诚实的证据:它只该出现真正有缺口的那几页——整库重抓一遍虽然结果也对,但那是"重跑",不是"续跑"。',
  },
  {
    id: 'ex-13-project-3',
    title: '步骤 3/3:合规判定 + 交付核对',
    question: `<h4>任务:这个项目能不能交出去</h4>
<p>交付前要回答两个问题:<strong>允不允许抓</strong>、<strong>抓到的东西对不对得上</strong>。</p>
<p><strong>1. 合规判定</strong>(用 <code>RobotFileParser</code>)</p>
<ul>
<li>抓本站 <code>/robots.txt</code>,<code>rp.parse(text.splitlines())</code></li>
<li><code>allowed_practice</code>:UA=<code>Crawler</code> 能否抓 <code>/practice/level2-pagination/</code></li>
<li><code>allowed_private</code>:同一 UA 能否抓 <code>/private/</code></li>
</ul>
<p><strong>2. 交付核对</strong>(从库中统计,不要重新抓网页)</p>
<ul>
<li><code>total</code>:条数 · <code>price_sum</code>:价格合计 · <code>top_price</code>:最高价 · <code>avg_price</code>:均价,保留 1 位小数</li>
</ul>
<p><strong>3. 交付说明</strong>:拼一段不少于 120 字的 <code>readme</code>,必须写到数据来源路径、robots 结论、字段含义,以及一条已知缺陷或限制。</p>
<p class="ce-q-spec">判定标准:两个布尔判定正确;四项统计与靶站真实数据一致;readme 覆盖四要素。</p>`,
    skills: ['反爬', '存储'],
    maxScore: 4,
    starter: `import sqlite3
import requests
from urllib.robotparser import RobotFileParser

DB_PATH = "books.db"

# ── 1. 合规判定 ────────────────────────────────────────────
# TODO 1: 抓 SITE_BASE + "/robots.txt" 拿到文本
# rp = RobotFileParser(); rp.parse(text.splitlines())
# allowed_practice = rp.can_fetch("Crawler", SITE_BASE + "/practice/level2-pagination/")
# allowed_private  = rp.can_fetch("Crawler", SITE_BASE + "/private/")

# ── 2. 交付核对(从库里统计,别重抓网页)────────────────────
# TODO 2: 一个 SQL 查条数与合计,一个 SQL 查最高价,再算均价
# total = ...
# price_sum = ...
# top_price = ...
# avg_price = round(..., 1)

# ── 3. 交付说明 ───────────────────────────────────────────
# TODO 3: 用 f-string 拼出 readme:数据来源、robots 结论、字段含义、已知缺陷
# readme = f"..."
# print(readme)
`,
    check: `import sqlite3 as _sq, requests as _rq
from bs4 import BeautifulSoup as _bs
assert 'allowed_practice' in globals() and 'allowed_private' in globals(), '请定义 allowed_practice / allowed_private 两个判定结果'
assert allowed_practice, 'robots.txt 没有禁止 /practice/,allowed_practice 应为 True'
assert not allowed_private, 'robots.txt 的 Disallow: /private/ 应让 allowed_private 为 False'
_expect = []
for _p in range(1, 11):
    _src = _rq.get(SITE_BASE + '/practice/level2-pagination/page/' + str(_p) + '.html', timeout=10)
    _src.encoding = 'utf-8'
    for _tr in _bs(_src.text, 'html.parser').select('tbody tr'):
        _td = _tr.select('td')
        _expect.append(int(_td[5].get_text().strip().replace('¥', '')))
_n = len(_expect)
_s = sum(_expect)
_avg = round(_s / _n, 1)
_top = max(_expect)
for _v in ('total', 'price_sum', 'top_price', 'avg_price'):
    assert _v in globals(), '缺少统计变量 ' + _v
assert int(total) == _n, 'total 应为 ' + str(_n) + ',实际 ' + str(total) + '(要从库里统计,不是重新抓)'
assert abs(float(avg_price) - _avg) < 0.11, 'avg_price 应为 ' + str(_avg) + ' 左右,实际 ' + str(avg_price)
assert int(price_sum) == _s, 'price_sum 应为 ' + str(_s) + ',实际 ' + str(price_sum)
assert int(top_price) == _top, 'top_price 应为 ' + str(_top) + ',实际 ' + str(top_price)
assert isinstance(readme, str), 'readme 应是一段字符串说明'
assert len(readme.strip()) >= 120, '交付说明太短:至少 120 字,把四要素讲清楚(当前 ' + str(len(readme.strip())) + ' 字)'
_low = readme.lower()
assert '/practice/' in _low, '说明里要写清数据来源路径(/practice/level2-pagination/)'
assert 'robots' in _low, '说明里要写清 robots 的结论'
assert str(_n) in readme, '说明里要点明总条数 ' + str(_n)
assert any(k in readme for k in ('字段', '列', '含义')), '说明里要交代字段含义'
assert any(k in readme for k in ('缺陷', '限制', '不足', '风险')), '说明里要写一条已知缺陷或限制'`,
    hintSteps: [
      'robots.txt 是纯文本,requests 拿到的是 str;RobotFileParser 用 parse() 吃的是"行列表",不是整个字符串。',
      'can_fetch 传完整 URL 或只传路径都能判,关键是 UA 和 robots 里的 User-agent 对得上。',
      '统计用 SQL 一次算完:select count(*), sum(price), max(price) from books 能一次返回三个值。',
      '缺陷别编:"刷新页面后内存库会清空""未做失败重试"都是真的、也都算数。',
    ],
    explanation: '合规判定解决"能不能做",交付核对解决"做对没有"。真做项目时,这两件事写进 README 才叫交付:别人拿到你的代码,先看数据来源与 robots 结论,再看字段含义,最后看你自己承认的缺陷——一条都不写,接手的人只能重新猜一遍。',
  },
];
