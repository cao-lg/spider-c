// 概念题库 —— 每课 2~3 道「低风险快速检索题」,用于课内即时检测与单元概念卷
//
// 设计约束(教学视角,勿随意破坏):
// 1. 一题只考一个点,题干不超过两行,避免阅读理解成本盖过知识本身。
// 2. choice 题的 optionFeedback 必须**逐项**写:错误选项要解释"错在哪、为什么有人会这么想",
//    这是诊断性反馈的核心资产,直接决定学生能否自我修正。
// 3. misconception 是错误归因标签,错题本按它聚合,教师看到的是"班级共性误区"而不是题号。
// 4. anchor 指向课内小节,学生答错后知道回去看哪一段,而不是重看整课。
// 5. objectiveId 对齐 data/design.ts 中的目标,构建期会校验(scripts/check-catalog.mjs)。

import type { Question } from '../lib/types';
import { extraConceptQuestions } from './questions-extra.ts';
import { multiFillQuestions } from './questions-multi.ts';

export interface ConceptQuestion extends Question {
  lessonId: string;
  unitId: string;
  /** 题干所属技能的简短标签,用于错题本筛选 */
  skills: string[];
}

export const conceptQuestions: ConceptQuestion[] = [
  // ── 单元一 · 爬虫基础 ─────────────────────────────────────────────
  {
    id: 'q-01-1',
    lessonId: '01-environment',
    unitId: 'unit-1',
    objectiveId: '01-environment-1',
    type: 'choice',
    level: 'understand',
    points: 5,
    skills: [],
    anchor: '一、为什么一定要虚拟环境',
    prompt: '在一个新项目里执行了 <code>python -m venv .venv</code>,接下来安装 requests 的正确做法是?',
    options: [
      '直接 <code>pip install requests</code>,venv 会自动接管',
      '先激活虚拟环境(<code>.venv\\Scripts\\activate</code> 或 <code>source .venv/bin/activate</code>),再 <code>pip install requests</code>',
      '把 requests 目录手动复制进项目文件夹',
      '必须重装一次 Python 才能生效',
    ],
    answer: ['1'],
    optionFeedback: [
      '创建虚拟环境只是"造了一个房间",没进门就 pip install 仍然装到全局 Python 里——这是新手最常见的隐性坑。',
      '',
      '手动复制包目录会丢掉依赖元数据和已编译扩展,换台机器就崩;而且 site-packages 里的包不是都能直接拷。',
      '不需要。虚拟环境不改变解释器版本,只隔离"包"的安装位置。',
    ],
    explanation:
      '虚拟环境改变的是 pip 与 python 的指向:激活后,pip 装的包只落在 .venv 里,项目之间互不污染。判断是否激活成功,看命令行提示符前是否出现 (.venv)。',
    misconception: 'env-not-activated',
  },
  {
    id: 'q-01-2',
    lessonId: '01-environment',
    unitId: 'unit-1',
    objectiveId: '01-environment-1',
    type: 'truefalse',
    level: 'understand',
    points: 5,
    skills: [],
    anchor: '三、验证安装',
    prompt: '在命令行执行 <code>python -c "import bs4"</code>,如果没有任何输出,说明 bs4 尚未安装。',
    answer: ['F'],
    explanation:
      'Python 的 import 成功时是静默的。没有输出恰恰说明导入成功;如果失败,会抛出 ModuleNotFoundError 并带红色回溯信息。',
    misconception: 'import-noise-confusion',
  },
  {
    id: 'q-02-1',
    lessonId: '02-http-basics',
    unitId: 'unit-1',
    objectiveId: '02-http-basics-2',
    type: 'choice',
    level: 'apply',
    points: 5,
    skills: ['请求'],
    anchor: '三、状态码',
    prompt: '你的脚本对某个商品页返回 <code>403</code>,用浏览器却能正常打开。最可能的原因是?',
    options: [
      '这个页面已经不存在了',
      '服务器识别出请求不是普通浏览器(缺 User-Agent 等特征),主动拒绝',
      '你的网络断了',
      '服务器内部代码报错',
    ],
    answer: ['1'],
    optionFeedback: [
      '"不存在"对应 404。403 是"Forbidden":资源存在,但你被拒绝访问。',
      '',
      '网络断掉通常表现为连接超时/连接被拒(ConnectionError),拿不到任何 HTTP 状态码。',
      '服务器内部错误对应 5xx(如 500),那是服务端自己的问题,与你的请求特征无关。',
    ],
    explanation:
      '403 是反爬最常见的反馈信号。排查顺序:① 请求头是否像浏览器(UA、Accept、Referer);② 是否缺少 Cookie/登录态;③ 请求频率是否过高。',
    misconception: 'status-code-confusion',
  },
  {
    id: 'q-02-2',
    lessonId: '02-http-basics',
    unitId: 'unit-1',
    objectiveId: '02-http-basics-1',
    type: 'choice',
    level: 'understand',
    points: 5,
    skills: ['请求'],
    anchor: '一、请求与响应',
    prompt: '关于 GET 与 POST,下面哪种说法是准确的?',
    options: [
      'GET 的参数放在 URL 查询串里,POST 的参数通常放在请求体里',
      'GET 只能取 HTML,POST 只能提交表单',
      'POST 比 GET 更安全,所以登录一定要用 POST 加密传输',
      'GET 请求不能携带任何自定义请求头',
    ],
    answer: ['0'],
    optionFeedback: [
      '',
      '两者都能传任意内容,区别在语义与参数位置,不在"能取什么格式"。',
      'POST 不等于加密。没有 HTTPS 时,POST 的请求体同样是明文可截获的。安全性来自 TLS,不是方法名。',
      'GET 完全可以带自定义头(如 User-Agent、Referer),爬虫里天天这么做。',
    ],
    explanation:
      '语义上 GET 用于"读取",应当幂等、可缓存;POST 用于"提交/改变状态"。爬虫里大量接口用 GET + 查询参数,这正是 params 参数的用武之地。',
    misconception: 'http-method-semantics',
  },
  {
    id: 'q-02-3',
    lessonId: '02-http-basics',
    unitId: 'unit-1',
    objectiveId: '02-http-basics-4',
    type: 'truefalse',
    level: 'apply',
    points: 5,
    skills: ['请求'],
    anchor: '四、编码',
    prompt: '响应头是 <code>Content-Type: text/html; charset=gbk</code>,此时 <code>resp.text</code> 默认一定会按 GBK 正确解码。',
    answer: ['F'],
    explanation:
      'requests 在响应头缺 charset 时会按 ISO-8859-1 猜,或依赖内容嗅探,经常猜错并产生乱码。稳妥做法是显式设置 <code>resp.encoding = "gbk"</code>(或 utf-8)后再取 .text。',
    misconception: 'encoding-guess',
  },
  {
    id: 'q-03-1',
    lessonId: '03-requests-basics',
    unitId: 'unit-1',
    objectiveId: '03-requests-basics-2',
    type: 'choice',
    level: 'apply',
    points: 5,
    skills: ['请求'],
    anchor: '二、查询参数',
    prompt: '用 <code>params={&#34;q&#34;: &#34;python 爬虫&#34;, &#34;page&#34;: 2}</code> 而不是手拼 URL,最主要的收益是?',
    options: [
      '请求速度更快',
      '自动做 URL 编码(中文、空格、& 等特殊字符),避免拼出非法或语义错误的地址',
      '可以绕过网站的反爬检测',
      '让服务器认为请求来自浏览器',
    ],
    answer: ['1'],
    optionFeedback: [
      '性能差别可忽略;params 的价值在正确性,不在速度。',
      '',
      '编码不是反爬绕过手段。反爬看的是请求特征与频率,不看你怎么拼字符串。',
      'UA 由请求头决定,与参数拼接方式毫无关系——这是一处典型的概念混淆。',
    ],
    explanation:
      '手拼 "?q=python 爬虫&page=2" 时,空格会变成非法字符或提前截断查询串。params 会编码为 q=python%20%E7%88%AC%E8%99%AB,服务器才解析得对。',
    misconception: 'url-encoding',
  },
  {
    id: 'q-03-2',
    lessonId: '03-requests-basics',
    unitId: 'unit-1',
    objectiveId: '03-requests-basics-3',
    type: 'choice',
    level: 'apply',
    points: 5,
    skills: ['请求'],
    anchor: '五、Session',
    prompt: '先用 <code>requests.post(login_url, data=payload)</code> 登录成功,紧接着用 <code>requests.get(profile_url)</code> 访问个人页却返回未登录。原因是?',
    options: [
      '服务器把你的 IP 封了',
      '两次调用是两个独立会话,第二次没有携带登录拿到的 Cookie',
      'requests 不支持登录',
      '登录接口一定需要验证码',
    ],
    answer: ['1'],
    optionFeedback: [
      '第一次请求还能成功,说明网络与 IP 都正常,问题在会话连续性。',
      '',
      'requests 完全支持登录,只是"模块级函数"每次都是新会话。',
      '验证码是登录接口的一种保护,与这里"登录后立刻失效"的现象无关。',
    ],
    explanation:
      '模块级 requests.get/post 每次新建连接、不带历史 Cookie。要维持登录态,用 <code>s = requests.Session()</code>,之后统一走 s.post / s.get。',
    misconception: 'session-vs-stateless',
  },
  {
    id: 'q-03-3',
    lessonId: '03-requests-basics',
    unitId: 'unit-1',
    objectiveId: '03-requests-basics-4',
    type: 'truefalse',
    level: 'apply',
    points: 5,
    skills: ['请求'],
    anchor: '六、超时与异常',
    prompt: '不写 <code>timeout</code> 时,requests 会使用一个较长的默认超时,所以偶尔可以省略。',
    answer: ['F'],
    explanation:
      'requests 默认没有超时:目标若一直不返回,脚本会无限挂起,在批量任务里就是"卡死"。养成 <code>timeout=(3, 10)</code> 的习惯(连接超时, 读取超时)。',
    misconception: 'no-timeout',
  },

  // ── 单元二 · 数据解析 ─────────────────────────────────────────────
  {
    id: 'q-04-1',
    lessonId: '04-beautifulsoup',
    unitId: 'unit-2',
    objectiveId: '04-beautifulsoup-2',
    type: 'choice',
    level: 'apply',
    points: 5,
    skills: ['解析'],
    anchor: '三、CSS 选择器',
    prompt: '<code>soup.select(&#34;div.book &gt; span.price&#34;)</code> 里的 <code>&gt;</code> 表示?',
    options: [
      '任意层级的后代 span.price',
      '只取 div.book 的<strong>直接子元素</strong> span.price',
      '取 div.book 之后的兄弟节点',
      '取 div.book 内部第一个 span.price',
    ],
    answer: ['1'],
    optionFeedback: [
      '这是空格选择器(后代选择器)的含义,不是 >。',
      '',
      '兄弟节点用 + 或 ~。',
      '"第一个"要用 :first-child 或 .select_one(),与 > 无关。',
    ],
    explanation:
      '空格 = 后代(不限层级);> = 直接子元素。嵌套结构复杂时混用会多抓到子列表里的同类元素,这是解析结果"行数对不上"的高频原因。',
    misconception: 'css-combinator',
  },
  {
    id: 'q-04-2',
    lessonId: '04-beautifulsoup',
    unitId: 'unit-2',
    objectiveId: '04-beautifulsoup-2',
    type: 'choice',
    level: 'apply',
    points: 5,
    skills: ['解析'],
    anchor: '二、find / find_all',
    prompt: '要按 CSS 类名查找 <code>&lt;div class=&#34;item&#34;&gt;</code>,下面哪种写法是对的?',
    options: [
      '<code>soup.find_all(&#34;div&#34;, class=&#34;item&#34;)</code>',
      '<code>soup.find_all(&#34;div&#34;, class_=&#34;item&#34;)</code>',
      '<code>soup.find_all(&#34;div.item&#34;)</code>',
      '<code>soup.find_all(&#34;div&#34;, className=&#34;item&#34;)</code>',
    ],
    answer: ['1'],
    optionFeedback: [
      'class 是 Python 保留字,作为关键字参数会直接语法错误——这是初学者第一个撞的墙。',
      '',
      'find_all 的参数是标签名,不解析 CSS 语法;要写 <code>div.item</code> 得用 select。',
      'className 是 JavaScript 的写法,BeautifulSoup 不认。',
    ],
    explanation:
      'BeautifulSoup 对与 Python 保留字冲突的属性加下划线:class→class_,for→for_。也可以用 <code>attrs={&#34;class&#34;: &#34;item&#34;}</code> 绕开。',
    misconception: 'bs4-class-keyword',
  },
  {
    id: 'q-04-3',
    lessonId: '04-beautifulsoup',
    unitId: 'unit-2',
    objectiveId: '04-beautifulsoup-4',
    type: 'truefalse',
    level: 'apply',
    points: 5,
    skills: ['解析'],
    anchor: '四、提取文本',
    prompt: '<code>td.get_text()</code> 与 <code>td.get_text(strip=True)</code> 的区别是后者会去掉每个文本片段首尾的空白与换行。',
    answer: ['T'],
    explanation:
      'HTML 源码里的缩进会变成大量换行和空格,直接入库会带着一堆 \\n 和空格。strip=True 是最省事的清洗,但对 "1200 元" 这类含空格的字符串要谨慎,必要时用正则再收一次。',
  },
  {
    id: 'q-05-1',
    lessonId: '05-xpath',
    unitId: 'unit-2',
    objectiveId: '05-xpath-1',
    type: 'choice',
    level: 'apply',
    points: 5,
    skills: ['解析'],
    anchor: '二、常用表达式',
    prompt: '<code>//div[@class=&#34;item&#34;]/a/@href</code> 返回的是?',
    options: [
      '第一个 a 标签的 href 字符串',
      '所有匹配 a 标签的 href 属性值组成的列表',
      '一个 BeautifulSoup 对象',
      '整个 a 标签的 HTML 文本',
    ],
    answer: ['1'],
    optionFeedback: [
      '"第一个"要用 <code>(//div[@class=&#34;item&#34;]/a/@href)[1]</code>,默认是全部。',
      '',
      '@href 取的是字符串属性值,不是节点对象。',
      '要标签本身的 HTML 文本应取节点后用 etree.tostring(),@href 只取值。',
    ],
    explanation:
      'xpath 返回永远是列表(即使只有一个元素),这也是新手常犯的 "list 没有 get_text" 报错来源。取单个值用 [0],或写 <code>.xpath(...)[0]</code> 并配合判空。',
    misconception: 'xpath-return-list',
  },
  {
    id: 'q-05-2',
    lessonId: '05-xpath',
    unitId: 'unit-2',
    objectiveId: '05-xpath-1',
    type: 'choice',
    level: 'understand',
    points: 5,
    skills: ['解析'],
    anchor: '二、常用表达式',
    prompt: '<code>//div</code> 与 <code>/div</code> 的区别是?',
    options: [
      '两者完全等价',
      '// 从文档任意位置匹配 div,/ 只从根节点取直接子元素 div',
      '// 表示取第一个,/ 表示取全部',
      '/ 用于 HTML,// 用于 XML',
    ],
    answer: ['1'],
    optionFeedback: [
      '写法差一个斜杠,语义差一个量级——这是 XPath 最经典的混点。',
      '',
      '"取第几个"由位置谓词 [1]、[last()] 决定,与斜杠数量无关。',
      'XPath 同时适用于 HTML 与 XML,lxml 解析 HTML 后同样用 //。',
    ],
    explanation:
      '以 // 开头是"任意深度的后代",这也是为什么多数抓取用 // 更方便;绝对路径 /html/body/div 一旦页面加一层 wrapper 就全崩,可维护性差。',
    misconception: 'xpath-axis',
  },
  {
    id: 'q-05-3',
    lessonId: '05-xpath',
    unitId: 'unit-2',
    objectiveId: '05-xpath-3',
    type: 'truefalse',
    level: 'analyze',
    points: 5,
    skills: ['解析'],
    anchor: '四、取舍',
    prompt: '结构稳定、需要按属性精确定位时,XPath 往往比 CSS 选择器表达力更强;而写法简洁、前端同学更熟悉时,CSS 更合适。',
    answer: ['T'],
    explanation:
      'XPath 能表达"父节点、兄弟节点、按文本内容筛选、位置关系"等 CSS 做不到的语义;CSS 更短、更易读。真实项目里按"选择器稳定性"取舍,而不是站队。',
  },
  {
    id: 'q-06-1',
    lessonId: '06-single-page',
    unitId: 'unit-2',
    objectiveId: '06-single-page-2',
    type: 'choice',
    level: 'apply',
    points: 5,
    skills: ['解析'],
    anchor: '二、落表',
    prompt: '用 <code>csv.writer</code> 写出含中文的 CSV,用 Excel 打开出现乱码。最直接的修法是?',
    options: [
      '改用 pandas 写就不会乱码',
      '打开文件时指定 <code>encoding=&#34;utf-8-sig&#34;</code>',
      '把中文全部转成拼音',
      '把扩展名从 .csv 改成 .txt',
    ],
    answer: ['1'],
    optionFeedback: [
      'pandas 的 to_csv 默认同样是 utf-8,不指定编码照样乱码——问题在 BOM,不在库。',
      '',
      '转拼音是丢数据的做法,不解决编码问题。',
      '改扩展名不会改变字节内容,Excel 依旧按本地编码解析。',
    ],
    explanation:
      'Excel 在 Windows 上默认按 GBK 解析无 BOM 的 UTF-8 文件。utf-8-sig 会在文件头写入 BOM,Excel 才认得出这是 UTF-8。程序间交换数据时用纯 utf-8,给 Excel 看时用 utf-8-sig。',
    misconception: 'csv-encoding',
  },
  {
    id: 'q-06-2',
    lessonId: '06-single-page',
    unitId: 'unit-2',
    objectiveId: '06-single-page-1',
    type: 'choice',
    level: 'analyze',
    points: 5,
    skills: ['解析'],
    anchor: '一、抓取流程',
    prompt: '抓一个 24 行的表格,下面哪种流程最稳健?',
    options: [
      '每一行都重新 requests.get 一次,确保数据最新',
      '请求一次拿到整页 HTML → 解析出 24 个行节点 → 逐行提取字段',
      '先把 24 行用正则全部切出来,再转成表格',
      '直接复制浏览器里看到的内容粘贴进 CSV',
    ],
    answer: ['1'],
    optionFeedback: [
      '同一页面请求 24 次,既慢又是明显的异常流量,容易触发限流——这是"技术上能跑通、工程上不合格"的做法。',
      '',
      '正则切 HTML 对嵌套结构极其脆弱,标签换行或属性顺序变化就失效;能用解析器就别用正则啃 HTML。',
      '手工复制不可复现、不可扩展,也无法在数据更新后重跑。',
    ],
    explanation:
      '标准三段式:取(Fetch)→ 解(Parse)→ 存(Store)。一次请求、多次解析,是最小可行且可扩展的结构,后面加分页、多级、存储都是在这个骨架上长出分支。',
    misconception: 'fetch-parse-store',
  },

  // ── 单元三 · 进阶爬取 ─────────────────────────────────────────────
  {
    id: 'q-07-1',
    lessonId: '07-pagination',
    unitId: 'unit-3',
    objectiveId: '07-pagination-1',
    type: 'choice',
    level: 'apply',
    points: 5,
    skills: ['分页'],
    anchor: '二、循环翻页',
    prompt: '分页地址是 <code>page/1.html</code> 到 <code>page/10.html</code>,要抓满 10 页,循环应该写成?',
    options: [
      '<code>for p in range(1, 10):</code>',
      '<code>for p in range(1, 11):</code>',
      '<code>for p in range(0, 10):</code>',
      '<code>for p in range(10):</code>',
    ],
    answer: ['1'],
    optionFeedback: [
      'range 右端不包含,这里只跑了 1~9 页,静默少抓一页——最难发现的 bug 类型。',
      '',
      '第 0 页在多数站点不存在,会拿到 404 或首页重复数据。',
      'range(10) 等价于 0~9,同样错位。',
    ],
    explanation:
      'range(start, stop) 左闭右开。抓 n 页写 range(1, n + 1)。防错习惯:抓完打印总数并与页面标的"共 N 页/共 M 条"核对。',
    misconception: 'range-off-by-one',
  },
  {
    id: 'q-07-2',
    lessonId: '07-pagination',
    unitId: 'unit-3',
    objectiveId: '07-pagination-3',
    type: 'truefalse',
    level: 'understand',
    points: 5,
    skills: ['分页'],
    anchor: '三、频率控制',
    prompt: '翻页之间加 <code>time.sleep(1)</code> 只是为了"让脚本看起来不那么像机器人",对服务器没有实际影响。',
    answer: ['F'],
    explanation:
      'sleep 的实质是降低对目标站的压力,避免挤占真实用户的带宽与数据库连接,是工程礼貌也是稳定性手段(降低被限流概率)。"伪装"只是副产品,不是目的。',
    misconception: 'sleep-purpose',
  },
  {
    id: 'q-08-1',
    lessonId: '08-multi-level',
    unitId: 'unit-3',
    objectiveId: '08-multi-level-2',
    type: 'choice',
    level: 'apply',
    points: 5,
    skills: ['分页', '请求'],
    anchor: '二、去重',
    prompt: '列表页 20 条链接里,有 3 条重复指向同一个详情页。爬之前应该?',
    options: [
      '照抓不误,重复入库后再用 SQL 去重',
      '用 set 收集链接、去重后再发起请求',
      '随机抽 17 条抓',
      '先不处理,等接口报错再说',
    ],
    answer: ['1'],
    optionFeedback: [
      '能让数据库去重,但你已经多打了 3 次请求——对目标站是无意义的额外负载,对自己是白等。',
      '',
      '抽样会丢数据,把"去重"和"少抓"混为一谈。',
      '重复请求不会报错,只会悄悄污染数据或浪费时间;等报错是被动策略。',
    ],
    explanation:
      '去重要发生在"发请求之前",成本最低。列表页层面用 <code>seen = set()</code> 过滤 URL;跨运行层面则把已抓 URL 落库/落文件(断点续爬的基础)。',
    misconception: 'dedupe-placement',
  },
  {
    id: 'q-08-2',
    lessonId: '08-multi-level',
    unitId: 'unit-3',
    objectiveId: '08-multi-level-3',
    type: 'choice',
    level: 'analyze',
    points: 5,
    skills: ['分页'],
    anchor: '三、容错',
    prompt: '详情页共 20 个,第 7 个请求超时。整体脚本最合理的处理是?',
    options: [
      '抛出异常,整个任务终止',
      '捕获该条异常、记录失败 URL、继续抓剩下的,最后统一重试失败项',
      '无限重试第 7 个,直到成功',
      '跳过所有详情页,只保存列表页数据',
    ],
    answer: ['1'],
    optionFeedback: [
      '一条超时毁掉 19 条已抓数据,是最昂贵的失败方式——爬虫要"部分成功"而不是"全有或全无"。',
      '',
      '无限重试会把单点故障放大成对目标站的持续冲击,也会卡住整个队列;应设上限(如 3 次)并退避。',
      '数据完整度直接砍半,而且没有记录下来"缺了什么",后续无法补救。',
    ],
    explanation:
      '批量任务的健壮性 = 每条独立 try/except + 失败清单 + 有限重试。这也是单元四"反爬"要处理的前提:你得先知道自己哪一条失败了。',
    misconception: 'fault-isolation',
  },
  {
    id: 'q-09-1',
    lessonId: '09-json-and-storage',
    unitId: 'unit-3',
    objectiveId: '09-json-and-storage-1',
    type: 'choice',
    level: 'apply',
    points: 5,
    skills: ['存储', '请求'],
    anchor: '一、JSON 接口',
    prompt: '接口返回 JSON,想拿到 Python 字典,应该用?',
    options: [
      '<code>resp.text</code> 直接当字典用',
      '<code>resp.json()</code>(或 <code>json.loads(resp.text)</code>)',
      '<code>用 eval 执行响应文本</code>',
      '<code>resp.content.decode(&#34;ascii&#34;)</code>',
    ],
    answer: ['1'],
    optionFeedback: [
      'resp.text 是字符串,对它取 [&#34;items&#34;] 会报 TypeError:string indices must be integers。',
      '',
      'eval 会执行任意代码,遇到恶意响应就是安全漏洞;JSON 解析用 json 模块。',
      'ASCII 解码中文会直接抛 UnicodeDecodeError,而且解出来仍是字符串。',
    ],
    explanation:
      'resp.json() 内部就是 json.loads(resp.text),额外帮你处理了编码。判断一个地址是不是接口:响应体以 { 或 [ 开头,而不是 <!doctype html>。',
    misconception: 'json-vs-text',
  },
  {
    id: 'q-09-2',
    lessonId: '09-json-and-storage',
    unitId: 'unit-3',
    objectiveId: '09-json-and-storage-3',
    type: 'choice',
    level: 'analyze',
    points: 5,
    skills: ['存储'],
    anchor: '三、SQLite',
    prompt: '同一个商品被重复抓到,希望库里只保留最新一条,主键是 item_id。最合适的写法是?',
    options: [
      '<code>INSERT</code>,冲突时报错就忽略',
      '<code>INSERT ... ON CONFLICT(item_id) DO UPDATE</code>(或 <code>INSERT OR REPLACE</code>)',
      '每次先 <code>清空整张表</code> 再重建',
      '把 item_id 改成随机数避免冲突',
    ],
    answer: ['1'],
    optionFeedback: [
      '报错忽略能让脚本跑下去,但旧数据不会更新,你会拿着一堆过期价格。',
      '',
      'DROP TABLE 会把无关数据一起清空,且中途失败就是数据全丢;这是"解决冲突"里最危险的做法。',
      '随机主键等于放弃去重能力,同一商品会在库里躺成多条。',
    ],
    explanation:
      '爬虫入库的常态是"重复抓取",主键冲突是做增量更新的入口,不是错误。UPSERT 让"重跑脚本"变成幂等操作,这是可反复执行的关键。',
    misconception: 'upsert-missing',
  },

  // ── 单元四 · 反爬与动态页面 ───────────────────────────────────────
  {
    id: 'q-10-1',
    lessonId: '10-dynamic-pages',
    unitId: 'unit-4',
    objectiveId: '10-dynamic-pages-1',
    type: 'choice',
    level: 'analyze',
    points: 5,
    skills: ['反爬'],
    anchor: '一、判断是否动态',
    prompt: 'requests 拿到的 HTML 里没有商品列表,但浏览器里能看到。最快确认"是不是 JS 渲染"的方法是?',
    options: [
      '把代码改成 POST 再试一次',
      '在浏览器 Network 面板筛 XHR/Fetch,看是否有返回数据的接口;同时对比"查看网页源代码"与 Elements',
      '换一个 User-Agent 重试',
      '加大 timeout 等待更久',
    ],
    answer: ['1'],
    optionFeedback: [
      '方法与渲染方式无关,改 POST 只会得到另一个错误的响应。',
      '',
      'UA 影响是否被拒(403),不改变"HTML 里本就没有数据"这一事实。',
      '超时解决的是"慢",不是"没有";数据不在初始 HTML 里,等再久也不会出现。',
    ],
    explanation:
      '判断标准很硬:右键"查看网页源代码"(服务端原始 HTML)里没有、Elements(渲染后 DOM)里有,就是前端渲染。此时首选找 XHR 接口(更轻),其次才是无头浏览器。',
    misconception: 'dynamic-diagnosis',
  },
  {
    id: 'q-10-2',
    lessonId: '10-dynamic-pages',
    unitId: 'unit-4',
    objectiveId: '10-dynamic-pages-3',
    type: 'choice',
    level: 'apply',
    points: 5,
    skills: ['反爬'],
    anchor: '三、等待元素',
    prompt: 'Playwright 里 <code>page.goto(url)</code> 之后立刻取列表,常常拿到空数组。正确做法是?',
    options: [
      '<code>time.sleep(5)</code> 硬等',
      '<code>page.wait_for_selector(&#34;.item&#34;)</code> 等目标元素出现后再取',
      '多调用几次 <code>page.goto</code>',
      '把浏览器改成有头模式',
    ],
    answer: ['1'],
    optionFeedback: [
      'sleep 是"赌网速":赌慢了还失败,赌快了白等 5 秒。固定等待在批量任务里会累积成几分钟的浪费。',
      '',
      '重复 goto 会不断刷新页面,元素可能永远等不到,还增加服务器压力。',
      '有头/无头影响的是渲染环境与部分检测,不解决"时机"问题。',
    ],
    explanation:
      '动态页面的数据到达时间不确定,应"等条件"而非"等时间"。wait_for_selector / wait_for_response 都是在等一个可验证的状态,超时即报错,失败也更容易定位。',
    misconception: 'fixed-sleep',
  },
  {
    id: 'q-11-1',
    lessonId: '11-anti-crawling',
    unitId: 'unit-4',
    objectiveId: '11-anti-crawling-2',
    type: 'choice',
    level: 'analyze',
    points: 5,
    skills: ['反爬'],
    anchor: '二、请求头与频率',
    prompt: '目标站开始返回 429。最合理的第一步是?',
    options: [
      '立刻上代理 IP 池,继续同频率请求',
      '先降频率(加延时/减少并发),并检查是否缺必要请求头,再观察是否恢复',
      '直接改用无头浏览器绕过去',
      '写死循环重试直到成功',
    ],
    answer: ['1'],
    optionFeedback: [
      '429 明确说的是"你太快了"。换 IP 继续快,是在把问题扩散到更多 IP,也可能让整段 IP 段被封。',
      '',
      '无头浏览器更重、请求特征更明显,而且没解决"频率"这个根因。',
      '死循环重试会持续加压,通常换来更长封禁;应指数退避 + 上限。',
    ],
    explanation:
      '429 = Too Many Requests,是唯一"告诉你原因"的反爬信号。正确响应是尊重它:降低速率、遵守 Retry-After、减少并发。技术手段应服务于"合规访问",而不是绕过规则。',
    misconception: '429-response',
  },
  {
    id: 'q-11-2',
    lessonId: '11-anti-crawling',
    unitId: 'unit-4',
    objectiveId: '11-anti-crawling-4',
    type: 'choice',
    level: 'analyze',
    points: 5,
    skills: ['反爬'],
    anchor: '四、边界',
    prompt: '某网站用图形验证码保护数据。作为课程练习,下面哪种做法是可接受的?',
    options: [
      '接入打码平台批量破解验证码',
      '放弃对该站的数据抓取,改用课程靶站或公开 API 练习同样的技术',
      '用 OCR 模型识别,并高频重试',
      '通过社工手段拿到内部接口地址',
    ],
    answer: ['1'],
    optionFeedback: [
      '打码平台属于"绕过访问控制",在多数场景下违反网站条款,也可能触及法律边界;教学场景尤其不该示范。',
      '',
      'OCR + 高频重试仍是绕过访问控制,且高频会放大影响。技术难度不构成正当性。',
      '社工获取内部接口是明确的不当获取,不是技术问题而是行为问题。',
    ],
    explanation:
      '验证码是网站明确的"人类验证"意愿表达。绕过它,技术上可行 ≠ 行为上正当。学习爬虫的目标是掌握取数能力,靶站与公开 API 足以覆盖全部技术点。',
    misconception: 'captcha-bypass',
  },
  {
    id: 'q-12-1',
    lessonId: '12-ethics',
    unitId: 'unit-5',
    objectiveId: '12-ethics-1',
    type: 'choice',
    level: 'understand',
    points: 5,
    skills: [],
    anchor: '一、robots.txt',
    prompt: '关于 robots.txt,下面哪种理解是准确的?',
    options: [
      '它是法律条文,违反会被判刑',
      '它是网站对爬虫的访问约定;遵守它是行业规范与善意基础,但不等于"允许的部分就可以任意抓"',
      '只要 robots.txt 没写 Disallow,任何数据都可以随便抓、随便用',
      '它只能限制 Google 这类搜索引擎,对个人脚本无效',
    ],
    answer: ['1'],
    optionFeedback: [
      'robots.txt 是约定而非法律,但违反用户协议、抓取个人信息、破坏系统仍可能承担法律责任——法律依据在别处。',
      '',
      'robots 只表达"能不能来",不表达"数据能不能用"。著作权、个人信息保护、商业秘密是另外几道关。',
      '它对所有爬虫都是同一个约定,是否有约束力取决于你是否选择遵守——而合规评估正建立在这个选择上。',
    ],
    explanation:
      '把 robots.txt 当作"最低礼貌线",不是"合规上限"。真正的合规要看:数据是否含个人信息、是否违反用户协议、是否影响网站正常运行、使用目的是否合法。',
    misconception: 'robots-legal-status',
  },
  {
    id: 'q-12-2',
    lessonId: '12-ethics',
    unitId: 'unit-5',
    objectiveId: '12-ethics-3',
    type: 'truefalse',
    level: 'analyze',
    points: 5,
    skills: [],
    anchor: '三、个人信息',
    prompt: '抓取公开页面上的手机号、姓名并汇总成名单,因为页面"是公开的",所以不涉及个人信息保护问题。',
    answer: ['F'],
    explanation:
      '"公开可见"与"可批量收集"是两件事。批量收集、汇聚、存储个人信息,在《个人信息保护法》下通常需要合法性基础与告知同意;公开渠道不构成豁免。教学项目应避免以真实个人信息为对象。',
    misconception: 'public-equals-free',
  },

  // ── 单元五 · 综合 ─────────────────────────────────────────────────
  {
    id: 'q-13-1',
    lessonId: '13-final-project',
    unitId: 'unit-5',
    objectiveId: '13-final-project-1',
    type: 'choice',
    level: 'analyze',
    points: 5,
    skills: ['请求', '解析', '存储'],
    anchor: '二、代码结构',
    prompt: '一个要跑两小时的爬虫项目,代码组织上最该优先保证的是?',
    options: [
      '全部写在一个 main() 里,方便从上往下读',
      '把"取数 / 解析 / 入库"拆成独立函数,失败可单独重跑,数据可单独校验',
      '尽量多用全局变量,减少参数传递',
      '先追求并发数拉满,速度最重要',
    ],
    answer: ['1'],
    optionFeedback: [
      '单函数在 50 行内没问题,但两小时任务里任何一步失败都得从头再来,排查也无从下手。',
      '',
      '全局变量让函数互相隐式依赖,改一处崩一片,也难以单独测试解析规则。',
      '并发拉满先撞的是限流与封禁,不是速度瓶颈;而且并发会放大结构缺陷。',
    ],
    explanation:
      '长任务的三个必需品:分层(可单步重跑)、幂等(重复执行不出脏数据)、留痕(日志 + 失败清单)。这三条比"跑得快"重要一个数量级。',
    misconception: 'monolith-script',
  },
  {
    id: 'q-13-2',
    lessonId: '13-final-project',
    unitId: 'unit-5',
    objectiveId: '13-final-project-2',
    type: 'choice',
    level: 'apply',
    points: 5,
    skills: ['存储', '分页'],
    anchor: '三、断点续爬',
    prompt: '脚本跑到第 1200 条时被中断,重跑时希望不重复抓取。最直接的做法是?',
    options: [
      '重跑时从第 1200 条开始硬编码',
      '把已完成的 URL/ID 落库,启动时读出来跳过',
      '每次重跑前清空数据库,保证一致',
      '给每条请求加随机延时,减少中断概率',
    ],
    answer: ['1'],
    optionFeedback: [
      '硬编码只能救这一次,数据一变就失效,下次中断还得手改。',
      '',
      '清库重来让"重跑"变成"重新开始",长任务永远跑不完。',
      '延时降低中断概率,但不解决"中断之后怎么办"——这是两件事。',
    ],
    explanation:
      '断点续爬 = 进度持久化 + 启动时读取。配合 UPSERT,即使重复抓到同一条也不会产生脏数据,两者合起来才叫"可恢复"。',
    misconception: 'no-resume',
  },

  // ══════════ 扩充练习题 · 每课追加,强化覆盖 ══════════
  // ── 课 01 · 环境搭建 ──
  {
    id: 'q-01-4',
    lessonId: '01-environment',
    unitId: 'unit-1',
    objectiveId: '01-environment-2',
    type: 'choice',
    level: 'apply',
    points: 5,
    skills: [],
    anchor: '五、安装第三方库',
    prompt: '要为项目固定依赖版本、便于他人复原环境,下列做法最恰当的是?',
    options: [
      '把已安装的包用一个 <code>pip freeze &gt; requirements.txt</code> 导出,新环境用 <code>pip install -r requirements.txt</code> 复原',
      '口头告诉同学"装一下 requests 和 bs4"即可',
      '把 site-packages 目录打包发给同学',
      '每个人自己随便装,版本不同不影响结果',
    ],
    answer: ['0'],
    optionFeedback: [
      '',
      '口头说明无法锁定版本,不同人装到不同版本,代码行为可能不一致。',
      '直接拷贝 site-packages 会丢失平台相关的编译扩展,且路径、Python 版本不同就无法用。',
      '版本差异常导致 API 行为变化(如 bs4 解析器差异),是"在我电脑上能跑"的根源之一。',
    ],
    explanation:
      '<code>pip freeze</code> 输出"包名==版本"清单,<code>-r</code> 按清单安装,这才是可复现的环境。生产环境通常还会区分开发依赖与运行依赖。',
    misconception: 'version-pin',
  },
  {
    id: 'q-01-5',
    lessonId: '01-environment',
    unitId: 'unit-1',
    objectiveId: '01-environment-3',
    type: 'truefalse',
    level: 'apply',
    points: 5,
    skills: [],
    anchor: '四、requirements.txt',
    prompt: '在虚拟环境里执行 <code>pip install requests</code> 后,<code>pip list</code> 能看到 requests,说明它装进了当前虚拟环境而不是全局 Python。',
    answer: ['T'],
    explanation: '虚拟环境激活后 pip 指向 .venv 内的解释器,包只装进该环境。<code>pip list</code> 与 <code>pip show</code> 可用于确认安装位置与版本。',
    misconception: 'env-not-activated',
  },

  // ── 课 02 · HTTP 基础 ──
  {
    id: 'q-02-4',
    lessonId: '02-http-basics',
    unitId: 'unit-1',
    objectiveId: '02-http-basics-3',
    type: 'choice',
    level: 'understand',
    points: 5,
    skills: ['请求'],
    anchor: '二、请求头',
    prompt: '关于请求头(User-Agent、Referer 等),下列说法正确的是?',
    options: [
      '请求头大小写敏感,<code>user-agent</code> 与 <code>User-Agent</code> 是两个不同的头',
      '请求头是 HTTP 请求的一部分,用来告诉服务器客户端信息;爬虫常补齐它来更接近真实浏览器',
      '请求头只在 POST 请求里才有,GET 请求没有请求头',
      '设置请求头能百分百绕过所有反爬',
    ],
    answer: ['1'],
    optionFeedback: [
      'HTTP 头字段名大小写不敏感,<code>user-agent</code> 与 <code>User-Agent</code> 等价。',
      '',
      'GET 请求同样携带请求头,浏览器每次 GET 都会带 UA、Accept、Referer 等一长串。',
      '请求头只是"像不像浏览器"的一环,还受频率、Cookie、行为轨迹等影响,没有万能头。',
    ],
    explanation:
      '请求头承担身份声明、内容协商、缓存控制等职责。爬虫补 UA/Referer 是降低被识别概率,不是绕过访问控制的手段。',
    misconception: 'header-case',
  },
  {
    id: 'q-02-5',
    lessonId: '02-http-basics',
    unitId: 'unit-1',
    objectiveId: '02-http-basics-2',
    type: 'truefalse',
    level: 'understand',
    points: 5,
    skills: ['请求'],
    anchor: '三、状态码',
    prompt: '状态码 <code>301 Moved Permanently</code> 表示请求成功并正常返回了目标资源内容。',
    answer: ['F'],
    explanation:
      '301 是重定向:资源被永久移动到新地址,响应体通常只是提示,真正内容在新 URL。requests 默认会跟随重定向(<code>allow_redirects=True</code>),最终拿到 200。',
    misconception: 'status-2xx-vs-3xx',
  },

  // ── 课 03 · requests 入门 ──
  {
    id: 'q-03-4',
    lessonId: '03-requests-basics',
    unitId: 'unit-1',
    objectiveId: '03-requests-basics-3',
    type: 'choice',
    level: 'apply',
    points: 5,
    skills: ['请求'],
    anchor: '五、响应内容与编码',
    prompt: 'Requests 的 <code>resp.content</code> 与 <code>resp.text</code> 最主要的区别是?',
    options: [
      'content 返回 bytes(原始字节),text 返回按编码解码后的 str',
      '两者完全一样,只是命名习惯不同',
      'content 只用于 GET,text 只用于 POST',
      'text 返回的是 JSON 对象,content 返回字符串',
    ],
    answer: ['0'],
    optionFeedback: [
      '',
      '二者类型不同:content 是二进制,text 是文本;下载图片用 content,解析网页用 text。',
      '与请求方法无关,任何响应都有这两个属性。',
      '返回 JSON 对象的是 <code>resp.json()</code>,不是 text;text 始终是字符串。',
    ],
    explanation:
      '<code>resp.text</code> 依据 <code>resp.encoding</code> 把 content 解码为字符串。中文乱码多半是编码判断错误,可用 <code>resp.encoding = resp.apparent_encoding</code> 修正。',
    misconception: 'resp-content-vs-text',
  },
  {
    id: 'q-03-5',
    lessonId: '03-requests-basics',
    unitId: 'unit-1',
    objectiveId: '03-requests-basics-4',
    type: 'truefalse',
    level: 'apply',
    points: 5,
    skills: ['请求'],
    anchor: '六、超时与异常',
    prompt: '设置 <code>timeout=(3, 10)</code> 时,3 表示连接超时、10 表示读取超时;两者单位都是秒。',
    answer: ['T'],
    explanation: '元组形式分别指定连接超时与读取超时。连接超时是"建立 TCP 连接"的上限,读取超时是"等待服务器发来数据"的上限。',
    misconception: 'no-timeout',
  },

  // ── 课 04 · BeautifulSoup ──
  {
    id: 'q-04-4',
    lessonId: '04-beautifulsoup',
    unitId: 'unit-2',
    objectiveId: '04-beautifulsoup-2',
    type: 'choice',
    level: 'apply',
    points: 5,
    skills: ['解析'],
    anchor: '三、CSS 选择器',
    prompt: '想取所有 <code>class="book"</code> 的元素,正确的 BeautifulSoup 写法是?',
    options: [
      '<code>soup.select(".book")</code>',
      '<code>soup.select("book")</code>',
      '<code>soup.select("#book")</code>',
      '<code>soup.select("class=book")</code>',
    ],
    answer: ['0'],
    optionFeedback: [
      '',
      '<code>"book"</code> 是标签选择器,匹配 &lt;book&gt; 标签,不匹配 class。',
      '<code>#</code> 是 id 选择器,匹配 <code>id="book"</code> 而非 class。',
      'CSS 选择器里 class 用点号,<code>class=book</code> 不是合法写法。',
    ],
    explanation: 'CSS 选择器:<code>.</code> 选 class,<code>#</code> 选 id,裸名称选标签,<code>&gt;</code> 选直接子元素,空格选后代。',
    misconception: 'css-combinator',
  },
  {
    id: 'q-04-5',
    lessonId: '04-beautifulsoup',
    unitId: 'unit-2',
    objectiveId: '04-beautifulsoup-3',
    type: 'truefalse',
    level: 'apply',
    points: 5,
    skills: ['解析'],
    anchor: '四、提取文本与属性',
    prompt: '对元素 <code>tag</code>,<code>tag.get_text()</code> 与 <code>str(tag)</code> 返回的内容完全相同。',
    answer: ['F'],
    explanation: '<code>get_text()</code> 只取纯文本内容;<code>str(tag)</code> 返回包含标签本身及其属性的完整 HTML 字符串。取书名、价格等文本应使用 get_text() 或 <code>.string</code>。',
    misconception: 'get-text-vs-str',
  },

  // ── 课 05 · XPath ──
  {
    id: 'q-05-4',
    lessonId: '05-xpath',
    unitId: 'unit-2',
    objectiveId: '05-xpath-1',
    type: 'truefalse',
    level: 'apply',
    points: 5,
    skills: ['解析'],
    anchor: '三、常用 XPath 表达式',
    prompt: 'XPath 表达式 <code>//li[1]</code> 选中的是每个父节点下的第一个 li 元素(下标从 1 开始)。',
    answer: ['T'],
    explanation: '与 Python 列表从 0 开始不同,XPath 的位置谓词从 1 计数。<code>[last()]</code> 表示最后一个,<code>[position()&gt;2]</code> 可按位置筛选。',
    misconception: 'xpath-index-base',
  },
  {
    id: 'q-05-5',
    lessonId: '05-xpath',
    unitId: 'unit-2',
    objectiveId: '05-xpath-2',
    type: 'choice',
    level: 'apply',
    points: 5,
    skills: ['解析'],
    anchor: '二、lxml 与 XPath',
    prompt: '用 lxml 执行 <code>html.xpath("//div")</code>,返回值的类型是?',
    options: [
      '一个字符串',
      '一个元素列表(List),即使只匹配到一个也是列表',
      '一个 BeautifulSoup 对象',
      '一个字典',
    ],
    answer: ['1'],
    optionFeedback: [
      '取文本要再对元素调用 <code>text()</code> 或 <code>@属性</code>,xpath 本身返回的是元素集合。',
      '',
      'lxml 与 BeautifulSoup 是两套不同的解析库,返回值不互通。',
      'xpath 不返回字典;要结构化可自行组装。',
    ],
    explanation: 'xpath 始终返回列表,这是"忽略返回列表"类 bug 的根源——取第一个要写 <code>result[0]</code>,再取文本。',
    misconception: 'xpath-return-list',
  },

  // ── 课 06 · 单页数据实战 ──
  {
    id: 'q-06-3',
    lessonId: '06-single-page',
    unitId: 'unit-2',
    objectiveId: '06-single-page-2',
    type: 'truefalse',
    level: 'apply',
    points: 5,
    skills: ['解析'],
    anchor: '四、保存为 CSV',
    prompt: '用 <code>csv.writer</code> 写文件时,<code>open(path, "w", newline="")</code> 中的 <code>newline=""</code> 可避免 Windows 下出现空行。',
    answer: ['T'],
    explanation: 'csv 模块自行处理行结束符。若不加 <code>newline=""</code>,Windows 会把 <code>\\r\\n</code> 再转换一次,导致记录之间多出空行。另需 <code>encoding="utf-8-sig"</code> 让 Excel 正确识别中文。',
    misconception: 'csv-newline',
  },
  {
    id: 'q-06-4',
    lessonId: '06-single-page',
    unitId: 'unit-2',
    objectiveId: '06-single-page-1',
    type: 'choice',
    level: 'understand',
    points: 5,
    skills: ['解析'],
    anchor: '二、定位列表容器',
    prompt: '单页爬取要稳定提取图书条目,最关键的一步是?',
    options: [
      '先把"所有条目共有的父容器"定位准,再在容器内逐条提取字段',
      '直接用正则全文搜价格,数量对得上就行',
      '把整页 HTML 存下来人工数',
      '只要页面看起来整齐,随便选个标签即可',
    ],
    answer: ['0'],
    optionFeedback: [
      '',
      '正则容易把导航、广告里的数字也算进来,且页面结构一变就失效。',
      '人工数不可扩展,也无法自动化。',
      '视觉整齐不等于结构稳定,应以 DOM 结构与 class/id 为依据。',
    ],
    explanation: '"先定位容器、再逐条提取"能把噪音隔离在外,页面局部改版时也只需调整容器选择器,是单页爬取的核心套路。',
    misconception: 'fetch-parse-store',
  },

  // ── 课 07 · 分页与翻页 ──
  {
    id: 'q-07-3',
    lessonId: '07-pagination',
    unitId: 'unit-3',
    objectiveId: '07-pagination-1',
    type: 'choice',
    level: 'apply',
    points: 5,
    skills: ['分页'],
    anchor: '二、识别分页规律',
    prompt: '第 1 页 URL 为 <code>/list?page=1</code>,第 2 页为 <code>/list?page=2</code>。最稳妥的翻页方式是?',
    options: [
      '构造参数循环:<code>for p in range(1, n+1)</code>,并配合终止条件判断是否还有下一页',
      '把 URL 里的 1 全部字符串替换成 2,再替换成 3',
      '固定抓 100 页,不够就补',
      '只抓第一页,因为规律已经看出来了',
    ],
    answer: ['0'],
    optionFeedback: [
      '',
      '全局字符串替换会误伤路径里的其他数字,不是可靠的参数化方式。',
      '硬编码页数要么浪费请求,要么漏数据,应答"到底了"就停。',
      '看出规律只是第一步,必须真正循环抓完所有页。',
    ],
    explanation: '用 <code>params={"page": p}</code> 传参比拼字符串更稳;循环终止优先看 has_next/下一页链接,其次看是否返回空数据。',
    misconception: 'page-param',
  },
  {
    id: 'q-07-4',
    lessonId: '07-pagination',
    unitId: 'unit-3',
    objectiveId: '07-pagination-3',
    type: 'truefalse',
    level: 'understand',
    points: 5,
    skills: ['分页'],
    anchor: '四、请求频率',
    prompt: '翻页抓取时加上 <code>time.sleep(1)</code> 主要目的是让服务器"感觉"这是正常用户在浏览,降低被限流或封禁的概率。',
    answer: ['T'],
    explanation: '延时属于请求频率控制:把 QPS 降到合理范围,既减轻服务器压力,也避免触发速率限制。批量抓取还应根据响应(429/503)动态调整间隔。',
    misconception: 'sleep-purpose',
  },

  // ── 课 08 · 多级页面爬取 ──
  {
    id: 'q-08-3',
    lessonId: '08-multi-level',
    unitId: 'unit-3',
    objectiveId: '08-multi-level-1',
    type: 'truefalse',
    level: 'apply',
    points: 5,
    skills: ['分页', '请求'],
    anchor: '二、两级抓取',
    prompt: '列表页里拿到的详情页链接常常是相对路径(如 <code>/book/123</code>),需要用 <code>urljoin(base_url, href)</code> 补全成绝对 URL 再请求。',
    answer: ['T'],
    explanation: '直接请求相对路径会报错或指向错误主机。<code>urllib.parse.urljoin</code> 能以站点根 URL 为基准正确拼接,协议与域名都保留。',
    misconception: 'detail-url-relative',
  },
  {
    id: 'q-08-4',
    lessonId: '08-multi-level',
    unitId: 'unit-3',
    objectiveId: '08-multi-level-3',
    type: 'choice',
    level: 'understand',
    points: 5,
    skills: ['分页', '请求'],
    anchor: '四、容错',
    prompt: '多级抓取中某一条详情页请求失败,较合理的处理是?',
    options: [
      '记录失败的 URL 与原因,跳过它继续抓其余条目,最后统一重试',
      '立刻中止整个程序,前面抓的也丢弃',
      '什么都不记录,假装成功',
      '无限重试这一条,直到成功为止',
    ],
    answer: ['0'],
    optionFeedback: [
      '',
      '一条失败就全盘中止,稳定性太差;应做故障隔离。',
      '不记录就无法补抓,数据会静默缺失,是最危险的做法。',
      '无限重试可能卡死(如该页永远 404),应设置重试上限与退避。',
    ],
    explanation: '"记录 + 跳过 + 批量重试"是生产爬虫的容错范式:单条失败不影响整体,失败清单可补抓,配合断点续爬更稳。',
    misconception: 'fault-isolation',
  },

  // ── 课 09 · JSON 接口与存储 ──
  {
    id: 'q-09-4',
    lessonId: '09-json-and-storage',
    unitId: 'unit-3',
    objectiveId: '09-json-and-storage-2',
    type: 'truefalse',
    level: 'apply',
    points: 5,
    skills: ['存储', '请求'],
    anchor: '二、解析嵌套 JSON',
    prompt: '接口返回 <code>{"data": {"list": [{"id": 1}]}}</code>,要取第一条的 id,应写 <code>obj["data"]["list"][0]["id"]</code>。',
    answer: ['T'],
    explanation: '嵌套结构按层级逐级用键名索引,列表用数字下标。取值前可用 <code>.get()</code> 或判断键是否存在,避免字段缺失时 KeyError。',
    misconception: 'json-nested-path',
  },
  {
    id: 'q-09-5',
    lessonId: '09-json-and-storage',
    unitId: 'unit-3',
    objectiveId: '09-json-and-storage-3',
    type: 'truefalse',
    level: 'apply',
    points: 5,
    skills: ['存储'],
    anchor: '四、SQLite 存储',
    prompt: '用 sqlite3 执行 <code>INSERT</code> 后,需要调用连接的 <code>commit()</code>,否则数据不会真正写入数据库文件。',
    answer: ['T'],
    explanation: 'sqlite3 默认开启事务,INSERT/UPDATE 后必须 <code>conn.commit()</code> 提交;<code>with conn:</code> 上下文会自动提交。程序结束前记得 <code>conn.close()</code>。',
    misconception: 'sqlite-commit',
  },

  // ── 课 10 · 动态页面 ──
  {
    id: 'q-10-3',
    lessonId: '10-dynamic-pages',
    unitId: 'unit-4',
    objectiveId: '10-dynamic-pages-1',
    type: 'truefalse',
    level: 'understand',
    points: 5,
    skills: ['反爬', '请求'],
    anchor: '一、判断是否动态渲染',
    prompt: '对页面"查看源代码"搜不到目标数据,但在浏览器元素面板里能看到,这通常说明数据由 JavaScript 动态渲染,源码里只有占位结构。',
    answer: ['T'],
    explanation: '源代码是服务器返回的初始 HTML,元素面板是 JS 执行后的最终 DOM。两者不一致正是动态渲染的典型特征,此时需 Playwright 等浏览器自动化工具。',
    misconception: 'js-render-source',
  },
  {
    id: 'q-10-4',
    lessonId: '10-dynamic-pages',
    unitId: 'unit-4',
    objectiveId: '10-dynamic-pages-2',
    type: 'choice',
    level: 'apply',
    points: 5,
    skills: ['反爬', '请求'],
    anchor: '三、等待策略',
    prompt: '用 Playwright 抓取"打开页面几百毫秒后才由接口填入"的列表,最稳的等待方式是?',
    options: [
      '固定 <code>page.wait_for_timeout(3000)</code>,等 3 秒准没错',
      '用 <code>page.wait_for_selector(".item")</code> 等目标元素真正出现,或 <code>wait_for_response</code> 等接口返回',
      '打开页面后立刻 <code>page.content()</code>,越快越好',
      '把超时时间调到最大,然后不管它',
    ],
    answer: ['1'],
    optionFeedback: [
      '固定等待要么浪费时间,要么网络慢时仍不够;不可靠。',
      '',
      '立刻取 content 拿到的是尚未渲染的空壳,数据还没填进来。',
      '调大超时只是"等得更久",不等于"等到正确时机",仍应基于条件等待。',
    ],
    explanation: '条件等待(等元素/等请求)以实际状态为准,既稳又快,是动态页面抓取的核心技巧。',
    misconception: 'wait-condition',
  },

  // ── 课 11 · 反爬对抗 ──
  {
    id: 'q-11-3',
    lessonId: '11-anti-crawling',
    unitId: 'unit-4',
    objectiveId: '11-anti-crawling-2',
    type: 'truefalse',
    level: 'understand',
    points: 5,
    skills: ['反爬'],
    anchor: '二、请求头伪装',
    prompt: '只要把 User-Agent 改成浏览器的值,就一定能绕过网站的所有反爬检测。',
    answer: ['F'],
    explanation: '反爬是多维度的:还看 Referer、Accept-Language、Cookie、TLS 指纹、请求频率与行为序列等。只改 UA 是最基础的一步,远不足以"一定绕过"。',
    misconception: 'ua-only',
  },
  {
    id: 'q-11-4',
    lessonId: '11-anti-crawling',
    unitId: 'unit-4',
    objectiveId: '11-anti-crawling-3',
    type: 'choice',
    level: 'apply',
    points: 5,
    skills: ['反爬'],
    anchor: '三、频率控制',
    prompt: '批量抓取时收到 <code>429 Too Many Requests</code>,恰当的做法是?',
    options: [
      '立刻换个 IP 继续高频请求,假装没事',
      '降低请求频率,按响应里的 Retry-After 退避,必要时采用指数退避重试',
      '把请求发得更快,抢在限流生效前抓完',
      '忽略状态码,继续解析返回内容',
    ],
    answer: ['1'],
    optionFeedback: [
      '换 IP 高频请求是对抗行为,既不礼貌也更易触发封禁。',
      '',
      '加快请求只会更快触达限流阈值,适得其反。',
      '429 的响应体通常不是目标数据,继续解析毫无意义。',
    ],
    explanation: '429 是明确的"太快了"信号。标准应对是降频 + 遵循 Retry-After + 指数退避,体现对站点规则的尊重。',
    misconception: 'crawl-delay',
  },

  // ── 课 12 · 爬虫伦理与合规 ──
  {
    id: 'q-12-3',
    lessonId: '12-ethics',
    unitId: 'unit-5',
    objectiveId: '12-ethics-2',
    type: 'truefalse',
    level: 'understand',
    points: 5,
    skills: [],
    anchor: '二、robots.txt',
    prompt: '某站点 robots.txt 允许抓取 <code>/public/</code>,就可以据此断定这些页面上出现的用户手机号、身份证号也能随意收集和使用。',
    answer: ['F'],
    explanation: 'robots.txt 只说明"允许抓取哪些路径",不涉及数据内容能否收集。个人信息受专门法规约束,即使页面可访问,收集与使用仍须遵循合法、正当、必要与最小范围原则。',
    misconception: 'personal-info',
  },
  {
    id: 'q-12-4',
    lessonId: '12-ethics',
    unitId: 'unit-5',
    objectiveId: '12-ethics-1',
    type: 'choice',
    level: 'understand',
    points: 5,
    skills: [],
    anchor: '二、robots.txt',
    prompt: '关于 robots.txt 的效力与范围,下面说法正确的是?',
    options: [
      '它是有法律强制力的合同,违反即构成犯罪',
      '它是站点对爬虫的路径声明,不同 User-agent 段可有不同的 Allow/Disallow 规则',
      '只要写了 Disallow,任何情况下都绝对不能访问该路径',
      '它会自动加密被禁止路径下的数据',
    ],
    answer: ['1'],
    optionFeedback: [
      'robots.txt 是行业约定,本身不是法律;但尊重它是合规与礼貌的基本要求。',
      '',
      '它是声明而非技术强制,是否访问取决于抓取方;是否合规要结合法律与站点条款综合判断。',
      'robots.txt 只是文本文件,没有任何技术加密能力。',
    ],
    explanation: 'robots.txt 用 <code>User-agent</code> 分段,对不同爬虫给出不同的 <code>Allow</code>/<code>Disallow</code> 路径规则。读懂分段是正确遵守的前提。',
    misconception: 'robots-scope',
  },

  // ── 课 13 · 综合项目实战 ──
  {
    id: 'q-13-3',
    lessonId: '13-final-project',
    unitId: 'unit-5',
    objectiveId: '13-final-project-3',
    type: 'truefalse',
    level: 'understand',
    points: 5,
    skills: ['请求', '解析', '分页', '反爬', '存储'],
    anchor: '五、工程规范',
    prompt: '在正式项目里用 <code>print()</code> 输出进度够用了,没有必要引入 logging 模块。',
    answer: ['F'],
    explanation: 'logging 支持分级(DEBUG/INFO/WARNING/ERROR)、时间戳、写入文件与按模块过滤,便于排错与线上监控。print 无级别、难关闭、不便留存。',
    misconception: 'log-vs-print',
  },
  {
    id: 'q-13-4',
    lessonId: '13-final-project',
    unitId: 'unit-5',
    objectiveId: '13-final-project-2',
    type: 'choice',
    level: 'analyze',
    points: 5,
    skills: ['请求', '解析', '分页', '反爬', '存储'],
    anchor: '三、模块化拆分',
    prompt: '一个稳定的爬虫项目,合理的模块划分通常是?',
    options: [
      '把所有逻辑塞进一个 main.py 的一个函数里,便于"一眼看完"',
      '拆成请求/解析/存储/调度等模块,配置与代码分离,失败可重试可续跑',
      '每个网页单独写一个脚本,互不相关',
      '只写抓取,存储交给人工复制粘贴',
    ],
    answer: ['1'],
    optionFeedback: [
      '单文件巨型脚本难维护、难测试,一处改动容易牵连全局。',
      '',
      '脚本林立会让公共逻辑(如请求头、重试)大量重复,难以统一维护。',
      '人工复制粘贴不可靠也不可扩展,违背自动化初衷。',
    ],
    explanation: '模块化 + 配置分离 + 可重试可续跑,是爬虫从"能跑"走向"能用"的关键,也便于团队协作与长期维护。',
    misconception: 'monolith-script',
  },

  // ── 补齐此前未覆盖的 6 个课程目标 ──
  {
    id: 'q-03-6',
    lessonId: '03-requests-basics', unitId: 'unit-1', objectiveId: '03-requests-basics-1',
    type: 'choice', level: 'understand', points: 5, skills: ['请求'],
    anchor: '一、发起第一个请求',
    prompt: '用 <code>r = requests.get(url)</code> 拿到响应后,想确认请求是否成功并查看响应体文本,应使用哪组属性?',
    options: [
      '<code>r.status_code</code> 看状态码,<code>r.text</code> 看正文文本',
      '<code>r.code</code> 与 <code>r.body</code>',
      '<code>r.state</code> 与 <code>r.content_text</code>',
      '直接 print(r) 就够了,没有这些属性',
    ],
    answer: ['0'],
    optionFeedback: [
      '',
      'requests 的响应对象没有 code/body 属性,这是把其他库命名习惯套用过来了。',
      'state/content_text 都不存在,正确属性是 status_code 与 text/content。',
      'print(r) 只显示 <code>&lt;Response [200]&gt;</code> 这样的摘要,看不到正文内容。',
    ],
    explanation: '响应对象常用属性:<code>status_code</code>(状态码)、<code>text</code>(解码文本)、<code>content</code>(原始字节)、<code>headers</code>(响应头)。',
    misconception: 'status-code-confusion',
  },
  {
    id: 'q-04-6',
    lessonId: '04-beautifulsoup', unitId: 'unit-2', objectiveId: '04-beautifulsoup-1',
    type: 'truefalse', level: 'understand', points: 5, skills: ['解析'],
    anchor: '二、HTML 树形结构',
    prompt: '在 HTML 树里,同一个 &lt;ul&gt; 下的多个 &lt;li&gt; 互为兄弟节点,而 &lt;li&gt; 是 &lt;ul&gt; 的子节点。',
    answer: ['T'],
    explanation: 'HTML 是树结构:被直接包裹的是子节点,同一父节点下的多个节点互为兄弟。CSS 的 &gt;(子元素)与空格(后代)、XPath 的 / 与 // 正是基于此。',
    misconception: 'css-combinator',
  },
  {
    id: 'q-06-5',
    lessonId: '06-single-page', unitId: 'unit-2', objectiveId: '06-single-page-3',
    type: 'choice', level: 'apply', points: 5, skills: ['解析'],
    anchor: '五、核对抓取结果',
    prompt: '页面显示"共 24 条",但程序只存下 21 条。最能帮助发现"静默漏抓"的做法是?',
    options: [
      '把抓取结果与页面标示总数对比,并对条数不符发出告警',
      '只要程序没报错就认为抓全了',
      '把少的 3 条随便补几条数据凑数',
      '把结果打印出来人工数一遍就完事',
    ],
    answer: ['0'],
    optionFeedback: [
      '',
      '很多漏抓是"静默"的——选择器没匹配到某类元素,程序不会报错,必须主动核对数量。',
      '凑数会引入假数据,比漏抓更糟。',
      '人工数不可扩展,应把"条数核对"做成自动化校验。',
    ],
    explanation: '抓取完成后应把实际条数与页面标示数对比,不一致就记录并告警,这是发现静默漏抓的关键防线。',
    misconception: 'fetch-parse-store',
  },
  {
    id: 'q-07-5',
    lessonId: '07-pagination', unitId: 'unit-3', objectiveId: '07-pagination-2',
    type: 'truefalse', level: 'apply', points: 5, skills: ['分页'],
    anchor: '五、容错',
    prompt: '翻页抓取时对每页用 try/except 包裹并去重,可以保证某页请求失败时跳过它、继续抓其余页,不影响整体。',
    answer: ['T'],
    explanation: '逐页 try/except 实现故障隔离,失败页记入清单稍后重试;配合 URL 去重避免重复抓取,单页失败不至于让整个任务崩溃。',
    misconception: 'fault-isolation',
  },
  {
    id: 'q-11-5',
    lessonId: '11-anti-crawling', unitId: 'unit-4', objectiveId: '11-anti-crawling-1',
    type: 'choice', level: 'understand', points: 5, skills: ['反爬'],
    anchor: '一、常见反爬手段',
    prompt: '网站通过"检查请求头里的 User-Agent 是否为常见浏览器"来拦截脚本,这属于哪类反爬?',
    options: [
      '基于请求特征的身份识别(UA/请求头检测)',
      '基于 IP 的速率限制',
      '基于验证码的人机验证',
      '基于 JavaScript 加密接口的签名校验',
    ],
    answer: ['0'],
    optionFeedback: [
      '',
      '速率限制看的是单位时间请求数,不是 UA 字段。',
      '验证码要求用户交互答题,与请求头检测是不同机制。',
      '接口签名校验会校验参数签名,和 UA 这种身份头无关。',
    ],
    explanation: '常见反爬分四类:请求特征检测(UA/Referer/Cookie)、IP 速率限制、验证码人机验证、动态签名。诊断时先看返回的状态码与页面提示。',
    misconception: '429-response',
  },
  {
    id: 'q-13-5',
    lessonId: '13-final-project', unitId: 'unit-5', objectiveId: '13-final-project-4',
    type: 'truefalse', level: 'understand', points: 5,
    skills: ['请求', '解析', '分页', '反爬', '存储'],
    anchor: '六、项目交付说明',
    prompt: '一份负责任的项目交付说明,应当写清数据来源、合规判断、字段含义以及已知缺陷,而不只是贴上能运行的代码。',
    answer: ['T'],
    explanation: '数据来源与合规判断说明"能不能抓、能不能用",字段含义方便他人理解数据,已知缺陷让使用者了解局限——这些是项目可交付、可维护的一部分。',
    misconception: 'public-equals-free',
  },
  // 第三批扩充题(独立文件,便于维护)
  ...extraConceptQuestions,
  // 第四批:多选与填空,补足分析层目标的题型匹配
  ...multiFillQuestions,
];

/** 按课程取题(课内检查点) */
export function questionsOfLesson(lessonId: string): ConceptQuestion[] {
  return conceptQuestions.filter((q) => q.lessonId === lessonId);
}

/** 按单元取题(该单元全部概念题,用于统计与题库浏览) */
export function questionsOfUnit(unitId: string): ConceptQuestion[] {
  return conceptQuestions.filter((q) => q.unitId === unitId);
}

/** FNV-1a 32 位哈希:只用于给抽题一个稳定次序,不参与安全用途 */
function stableHash(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * 单元概念卷抽题 —— 按教学目标分层抽样,而不是把整单元题目全出。
 *
 * 规则(教学视角,勿随意破坏):
 * 1. 目标覆盖优先:单元内每个教学目标至少 1 题;目标数超过 limit 时,以覆盖为准向上取整。
 * 2. 课时分散:同一目标下优先选"本卷还没出现过的课时"的题,避免卷面挤在某一课。
 * 3. 补位均衡:剩余名额优先给"题量少的目标",再优先给未覆盖的课时。
 * 4. 稳定可复现:排序用题号哈希而非随机数,同一份题库每次构建抽到的卷子完全一致;
 *    新题入库会自然进入抽样池,不会让旧卷面无故变化。
 */
export function pickUnitConceptQuestions(unitId: string, limit = 10): ConceptQuestion[] {
  const pool = questionsOfUnit(unitId);
  if (pool.length === 0) return [];

  const ordered = [...pool].sort(
    (a, b) => stableHash(`${unitId}:${a.id}`) - stableHash(`${unitId}:${b.id}`) || a.id.localeCompare(b.id),
  );

  const byObjective = new Map<string, ConceptQuestion[]>();
  for (const q of ordered) {
    const key = q.objectiveId ?? q.id;
    const group = byObjective.get(key) ?? [];
    group.push(q);
    byObjective.set(key, group);
  }

  const picked: ConceptQuestion[] = [];
  const chosen = new Set<string>();
  const usedLessons = new Set<string>();
  const usedTypes = new Set<string>();
  const countByObjective = new Map<string, number>();

  // 第一轮:每个目标 1 题(覆盖兜底)。
  // 同一目标有多个题型时,优先选"本卷还没出现过的题型"——
  // 否则目标数接近题量上限时,卷面会退化成清一色单选,多选/填空永远抽不到。
  for (const [key, group] of byObjective) {
    const fresh = [...group].sort((a, b) => {
      const ta = usedTypes.has(a.type) ? 1 : 0;
      const tb = usedTypes.has(b.type) ? 1 : 0;
      if (ta !== tb) return ta - tb;
      const fa = usedLessons.has(a.lessonId) ? 1 : 0;
      const fb = usedLessons.has(b.lessonId) ? 1 : 0;
      if (fa !== fb) return fa - fb;
      return stableHash(`${unitId}:${a.id}`) - stableHash(`${unitId}:${b.id}`);
    })[0];
    picked.push(fresh);
    chosen.add(fresh.id);
    usedLessons.add(fresh.lessonId);
    usedTypes.add(fresh.type);
    countByObjective.set(key, 1);
  }

  // 第二轮:补齐到 limit(目标多时以覆盖数为下限)
  const target = Math.max(limit, picked.length);
  const rest = ordered
    .filter((q) => !chosen.has(q.id))
    .sort((a, b) => {
      const ka = a.objectiveId ?? a.id;
      const kb = b.objectiveId ?? b.id;
      const ca = countByObjective.get(ka) ?? 0;
      const cb = countByObjective.get(kb) ?? 0;
      if (ca !== cb) return ca - cb;
      const ta = usedTypes.has(a.type) ? 1 : 0;
      const tb = usedTypes.has(b.type) ? 1 : 0;
      if (ta !== tb) return ta - tb;
      const fa = usedLessons.has(a.lessonId) ? 1 : 0;
      const fb = usedLessons.has(b.lessonId) ? 1 : 0;
      if (fa !== fb) return fa - fb;
      return stableHash(`${unitId}:${a.id}`) - stableHash(`${unitId}:${b.id}`);
    });

  for (const q of rest) {
    if (picked.length >= target) break;
    picked.push(q);
    chosen.add(q.id);
    usedLessons.add(q.lessonId);
    const key = q.objectiveId ?? q.id;
    countByObjective.set(key, (countByObjective.get(key) ?? 0) + 1);
  }

  // 卷面顺序按课时先后 + 题号,答题节奏与学习顺序一致
  return picked.sort(
    (a, b) => a.lessonId.localeCompare(b.lessonId) || a.id.localeCompare(b.id),
  );
}

export function getQuestion(id: string): ConceptQuestion | undefined {
  return conceptQuestions.find((q) => q.id === id);
}

/** 题组 id:课内检查点与单元概念卷分开记分 */
export function lessonQuizId(lessonId: string): string {
  return `quiz-${lessonId}`;
}

export function unitQuizId(unitId: string): string {
  return `quiz-${unitId}`;
}

/**
 * 误区标签 → 人话。错题本与教师端展示的是这个,而不是内部 key。
 * 新增题目时若写了 misconception,必须在此登记,否则构建期校验会失败。
 */
export const misconceptionLabels: Record<string, string> = {
  'env-not-activated': '虚拟环境未生效',
  'import-noise-confusion': '把 import 静默当失败',
  'status-code-confusion': '状态码归因错误',
  'http-method-semantics': 'GET/POST 语义混淆',
  'encoding-guess': '依赖自动编码猜测',
  'url-encoding': '手拼 URL 未编码',
  'session-vs-stateless': '会话与无状态混淆',
  'no-timeout': '忽略请求超时',
  'css-combinator': '后代/子元素选择器混淆',
  'bs4-class-keyword': 'class 关键字冲突',
  'xpath-return-list': '忽略 XPath 返回列表',
  'xpath-axis': '// 与 / 混淆',
  'csv-encoding': 'CSV 编码与 BOM',
  'fetch-parse-store': '抓取流程结构混乱',
  'range-off-by-one': '循环边界差一',
  'sleep-purpose': '误解延时的目的',
  'dedupe-placement': '去重时机过晚',
  'fault-isolation': '单点失败未隔离',
  'json-vs-text': '字符串与对象混淆',
  'upsert-missing': '缺少幂等入库',
  'dynamic-diagnosis': '动态渲染误判',
  'fixed-sleep': '用固定等待替代条件等待',
  '429-response': '限流响应策略错误',
  'captcha-bypass': '绕过访问控制',
  'robots-legal-status': '误解 robots.txt 效力',
  'public-equals-free': '把"公开"当"可收集"',
  'monolith-script': '单文件脚本结构',
  'no-resume': '缺少断点续爬',
  // 扩充题新增误区标签
  'pip-global-vs-venv': '混淆全局安装与虚拟环境安装',
  'version-pin': '忽略依赖版本锁定',
  'resp-content-vs-text': 'content 与 text 字节/字符串混淆',
  'status-2xx-vs-3xx': '2xx 与 3xx 语义混淆',
  'header-case': '误认为请求头大小写敏感',
  'select-vs-find': 'select 与 find 参数混淆',
  'get-text-vs-str': 'get_text 与 str 提取差异',
  'xpath-index-base': 'XPath 下标从 1 起',
  'csv-newline': 'CSV 写入换行处理',
  'page-param': '分页参数定位错误',
  'detail-url-relative': '详情页相对链接未补全',
  'json-nested-path': '嵌套 JSON 取值路径错误',
  'sqlite-commit': '忘记提交事务',
  'js-render-source': '源码与渲染后 DOM 混淆',
  'wait-condition': '条件等待与固定等待混淆',
  'ua-only': '伪装只改 UA 忽略其他特征',
  'crawl-delay': '请求频率控制缺失',
  'robots-scope': 'robots.txt 适用范围误解',
  'personal-info': '个人信息过度收集',
  'log-vs-print': '以 print 替代结构化日志',
};

export function misconceptionLabel(key: string | undefined): string {
  if (!key) return '未标注误区';
  return misconceptionLabels[key] ?? key;
}
