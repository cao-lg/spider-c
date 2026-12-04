// 综合测试的第 4 道实操题 —— 终结性评价的「技能轮换」
//
// 问题:原先 10 套综合测试完全同构(列表解析 → 字段提取 → JSON 直连),
// 练 1 套和练 10 套的信息量几乎一样;多级详情、静默漏抓、合规判断
// 这些单元里教过的核心技能,从未进入终结性评价。
//
// 做法:每套测试追加一道不同主题的题,按测试编号轮换三类能力:
//   detail —— 两级抓取:列表取编号 → 拼详情页地址 → 解析二级页面字段
//   audit  —— 数量核对:页面条数 vs 接口总数,发现"看起来成功"的漏抓
//   robots —— 合规边界:读 robots.txt,判断哪些路径不该抓
//
// 判分延续既有风格:check 里独立重新抓靶站、生成期望值再逐项比对,
// 学生无法靠伪造变量通过。

import type { TaskDef } from './tasks.ts';

interface SiteSpec {
  num: string;
  topic: string;
  noun: string;
  theme: 'detail' | 'audit' | 'robots';
}

const SITES: SiteSpec[] = [
  { num: '01', topic: '城市气候观测', noun: '城市', theme: 'detail' },
  { num: '02', topic: '数码配件行情', noun: '商品', theme: 'audit' },
  { num: '03', topic: '股票行情速览', noun: '股票', theme: 'robots' },
  { num: '04', topic: '经典影片榜单', noun: '电影', theme: 'detail' },
  { num: '05', topic: '人气餐厅推荐', noun: '餐厅', theme: 'audit' },
  { num: '06', topic: '健身器材精选', noun: '器材', theme: 'robots' },
  { num: '07', topic: '热门景点排行', noun: '景点', theme: 'detail' },
  { num: '08', topic: '宠物好物推荐', noun: '商品', theme: 'audit' },
  { num: '09', topic: '专辑热度榜', noun: '专辑', theme: 'robots' },
  { num: '10', topic: '家居好物甄选', noun: '商品', theme: 'detail' },
];

function detailTask(s: SiteSpec): TaskDef {
  const base = `SITE_BASE + "/practice/course-test-${s.num}/"`;
  return {
    id: `course-test-${s.num}-t4`,
    title: `实操题 4:进入「${s.topic}」详情页取二级字段`,
    skills: ['请求', '解析'],
    maxScore: 10,
    question:
      `<h4>任务:两级抓取 —— 从列表进详情页</h4>` +
      `<p>列表页只有摘要字段,完整描述在详情页。详情页地址规律是 <code>detail/{编号}.html</code>,` +
      `编号就是列表第一列的值(如 <code>01-0001</code>)。</p>` +
      `<p><strong>要求:</strong></p><ul>` +
      `<li>请求列表页,取<strong>第一行</strong>的编号;</li>` +
      `<li>按规律拼出该条的详情页地址并请求;</li>` +
      `<li>解析详情页,把「详情」标题下那段描述文本存入变量 <code>desc</code>。</li></ul>` +
      `<p class="ce-q-spec">判定标准:desc 必须与详情页真实描述<strong>完全一致</strong>(去首尾空白);判分器会独立走一遍两级抓取再比对。</p>`,
    starter: `import requests
from bs4 import BeautifulSoup

base = ${base}
r = requests.get(base, timeout=10)
r.encoding = "utf-8"
soup = BeautifulSoup(r.text, "html.parser")

first_row = soup.select("tbody tr")[0]
item_id = first_row.select("td")[0].get_text().strip()

# TODO: 1) 拼出详情页地址 f"{base}detail/{item_id}.html" 并请求
#       2) 解析详情页,把「详情」小标题下那段描述存入变量 desc
# desc = ...
print("编号:", item_id)`,
    check: `import requests as _rq
from bs4 import BeautifulSoup as _bs
_base = ${base}
_src = _rq.get(_base, timeout=10)
_src.encoding = "utf-8"
_soup = _bs(_src.text, "html.parser")
_id = _soup.select("tbody tr")[0].select("td")[0].get_text().strip()
_d = _rq.get(f"{_base}detail/{_id}.html", timeout=10)
_d.encoding = "utf-8"
_ds = _bs(_d.text, "html.parser")
_expect = _ds.find("h3").find_next("p").get_text().strip()
assert 'desc' in globals(), "未定义变量 desc,请把详情页的描述存入 desc"
assert isinstance(desc, str) and desc.strip(), "desc 应是非空字符串"
assert desc.strip() == _expect, "desc 与详情页真实描述不一致,请检查是否请求到了正确的详情页"`,
    hintSteps: [
      '列表第一行的编号在第 1 个 td 里:first_row.select("td")[0].get_text().strip()。',
      '详情页地址用字符串拼接:f"{base}detail/{item_id}.html"。',
      '详情页里「详情」是 h3 标题,它后面那个 p 才是描述:soup.find("h3").find_next("p").get_text()。',
    ],
    explanation:
      '两级抓取是列表页到详情页的标准流程:列表负责"发现有哪些条目",详情页负责"补齐单条信息"。' +
      '真实项目里详情页地址往往不直接给出链接,而是像本题这样由编号推导——先确认规律再批量请求,才不至于抓到一堆 404。',
  };
}

function auditTask(s: SiteSpec): TaskDef {
  const base = `SITE_BASE + "/practice/course-test-${s.num}/"`;
  return {
    id: `course-test-${s.num}-t4`,
    title: `实操题 4:核对「${s.topic}」列表条数与接口总数`,
    skills: ['请求', '解析'],
    maxScore: 10,
    question:
      `<h4>任务:数量核对 —— 抓到的和"应该有"的差多少?</h4>` +
      `<p>这个站的列表页只展示一部分${s.noun},完整数量在 JSON 接口的 <code>total</code> 字段里。` +
      `爬虫最常见的隐性失败是"脚本跑通了,但少抓了一半",只有做数量核对才能发现。</p>` +
      `<p><strong>要求:</strong>把三个值算出来并存入变量:</p><ul>` +
      `<li><code>page_count</code>:列表页表格的实际行数;</li>` +
      `<li><code>total</code>:JSON 接口里的总条数;</li>` +
      `<li><code>missing</code>:两者的差额(total − page_count)。</li></ul>` +
      `<p class="ce-q-spec">判定标准:三个值都必须与判分器独立计算结果一致;靠肉眼看页面填数字不会通过。</p>`,
    starter: `import requests
from bs4 import BeautifulSoup

base = ${base}
r = requests.get(base, timeout=10)
r.encoding = "utf-8"
soup = BeautifulSoup(r.text, "html.parser")

# TODO: 1) 数一数列表页表格有多少行,存入 page_count
#       2) 请求 api/items.json,把 total 字段存入 total
#       3) 算出差额并存入 missing
# page_count = ...
# total = ...
# missing = ...
print("列表页已请求,开始核对条数…")`,
    check: `import requests as _rq
from bs4 import BeautifulSoup as _bs
_base = ${base}
_src = _rq.get(_base, timeout=10)
_src.encoding = "utf-8"
_soup = _bs(_src.text, "html.parser")
_expect_page = len(_soup.select("tbody tr"))
_expect_total = _rq.get(_base + "api/items.json", timeout=10).json().get("total")
assert 'page_count' in globals(), "未定义变量 page_count"
assert 'total' in globals(), "未定义变量 total"
assert 'missing' in globals(), "未定义变量 missing"
assert page_count == _expect_page, f"page_count 应为 {_expect_page},实际 {page_count}"
assert total == _expect_total, f"total 应为 {_expect_total},实际 {total}"
assert missing == _expect_total - _expect_page, f"missing 应为 {_expect_total - _expect_page},实际 {missing}"`,
    hintSteps: [
      '列表行数:len(soup.select("tbody tr"))。',
      '接口总数:requests.get(base + "api/items.json").json()["total"]。',
      '差额直接减:missing = total - page_count。两者不一致说明列表只是全量的一个子集。',
    ],
    explanation:
      '数量核对是爬虫的"验收环节":页面显示 24 条、接口 total 却是 40,说明列表页只是抽样展示。' +
      '不做这一步,你会带着一份缺了 40% 的数据继续做分析,而且完全不会报错——' +
      '所以生产脚本里通常要把"抓取条数"和"声称总数"一起记进日志。',
  };
}

function robotsTask(s: SiteSpec): TaskDef {
  return {
    id: `course-test-${s.num}-t4`,
    title: `实操题 4:按 robots.txt 判断「${s.topic}」的抓取边界`,
    skills: ['请求', '解析'],
    maxScore: 10,
    question:
      `<h4>任务:合规判断 —— 哪些路径不该抓?</h4>` +
      `<p>动手之前先读规则文件。请求 <code>SITE_BASE + "/robots.txt"</code>,取出其中所有 <code>Disallow</code> 声明的路径,` +
      `再判断课程靶站目录 <code>/practice/</code> 是否被允许抓取。</p>` +
      `<p><strong>要求:</strong></p><ul>` +
      `<li><code>disallowed</code>:所有 Disallow 路径组成的列表(保留原始写法,如 <code>/private/</code>);</li>` +
      `<li><code>practice_allowed</code>:<code>/practice/</code> 未被任何 Disallow 覆盖时为 True,否则 False。</li></ul>` +
      `<p class="ce-q-spec">判定标准:列表内容与顺序必须与规则文件一致;practice_allowed 必须由规则推导得出,不能写死。</p>`,
    starter: `import requests

txt = requests.get(SITE_BASE + "/robots.txt", timeout=10).text

# TODO: 1) 逐行扫描,凡是以 Disallow: 开头的行,把冒号后的路径 strip 后收进列表 disallowed
#       2) 判断 "/practice/" 是否被其中任何一条规则覆盖,结果存入布尔变量 practice_allowed
# disallowed = [...]
# practice_allowed = ...
print(txt.splitlines()[-3:])`,
    check: `import requests as _rq
_txt = _rq.get(SITE_BASE + "/robots.txt", timeout=10).text
_expect = []
for _line in _txt.splitlines():
    _s = _line.strip()
    if _s.lower().startswith("disallow:"):
        _p = _s.split(":", 1)[1].strip()
        if _p:
            _expect.append(_p)
_blocked = any("/practice/".startswith(_p) for _p in _expect)
assert 'disallowed' in globals(), "未定义变量 disallowed"
assert isinstance(disallowed, list), "disallowed 应是列表"
assert [str(x).strip() for x in disallowed] == _expect, f"disallowed 应为 {_expect}"
assert 'practice_allowed' in globals(), "未定义变量 practice_allowed"
assert bool(practice_allowed) == (not _blocked), "practice_allowed 判断错误:/practice/ 是否被 Disallow 覆盖要按规则算"`,
    hintSteps: [
      '按行扫描:for line in txt.splitlines(): 判 line.strip().lower().startswith("disallow:")。',
      '取路径:line.split(":", 1)[1].strip()。注意注释行、空行都要跳过。',
      '判断覆盖:任一 Disallow 路径是 "/practice/" 的前缀即视为被禁;没有则为允许。',
    ],
    explanation:
      'robots.txt 是"约定"不是"授权":它说明站点希望你怎么抓,不说明你法律上可以抓什么。' +
      '工程上要把它当成第一道检查——先读规则,再看目标路径是否在允许范围内,最后才写请求循环。' +
      '这也是合规判断的起点:协议、个人信息、著作权、系统影响,四个维度都要过一遍。',
  };
}

const BUILDERS = { detail: detailTask, audit: auditTask, robots: robotsTask } as const;

/** 每套综合测试追加的第 4 题(键与 courseTestTasks 的测试编号一致) */
export const courseTestExtraTasks: Record<string, TaskDef[]> = Object.fromEntries(
  SITES.map((s) => [s.num, [BUILDERS[s.theme](s)]]),
);
