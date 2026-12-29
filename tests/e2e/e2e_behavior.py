"""学习行为埋点 E2E:浏览/课程访问/概念题作答/代码运行 → 本地日志 → 学习中心时间线。"""
import sys
import os
import json

sys.path.insert(0, os.path.dirname(__file__))
from common import Server, open_browser, store_data, record, summary, BASE, run_runner, set_code, get_code

SERVER = Server()


def main():
    SERVER.start()
    p, browser, ctx, page = open_browser()
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    try:
        # 1. 访问教程页 → page_view + lesson_visit
        page.goto(BASE + "/tutorials/02-http-basics/", wait_until="networkidle")
        data = store_data(page)
        beh = (data or {}).get("behaviors") or []
        types = {b.get("type") for b in beh}
        record("T-201 page_view 已记录", "page_view" in types, f"types={sorted(types)}")
        record("T-202 lesson_visit 已记录", "lesson_visit" in types)

        # 2. 概念题作答 → concept_answer + attempt
        q1 = page.locator(".quiz-q").first
        answers = json.loads(q1.get_attribute("data-answers") or "[]")
        correct_idx = int(answers[0]) if answers else 0
        n_opts = q1.locator(".quiz-opt").count()
        wrong_idx = next(i for i in range(n_opts) if i != correct_idx)
        q1.locator(".quiz-opt").nth(wrong_idx).click()
        page.locator("[data-quiz-submit]").first.click()
        page.wait_for_timeout(300)
        data = store_data(page)
        beh = (data or {}).get("behaviors") or []
        types = {b.get("type") for b in beh}
        record("T-203 concept_answer 已记录", "concept_answer" in types)
        record("T-204 attempt 已记录", "attempt" in types)
        ca = [b for b in beh if b.get("type") == "concept_answer"]
        record("T-205 concept_answer 含对错统计", bool(ca) and "wrong" in ca[-1].get("payload", {}))
        record("T-206 attempt 携带课程归属", any(
            b.get("type") == "attempt" and b.get("payload", {}).get("lessonId")
            for b in beh
        ))

        # 3. 代码运行 → code_run
        page.goto(BASE + "/tutorials/01-environment/", wait_until="networkidle")
        ex = page.locator("py-code-exercise").first
        set_code(ex, "import requests\nfrom bs4 import BeautifulSoup\nprint('环境就绪', requests.__version__)\n")
        st = run_runner(ex, timeout=180)
        record("T-207 代码练习执行完成", "通过" in st and "未通过" not in st, st[:60])
        data = store_data(page)
        beh = (data or {}).get("behaviors") or []
        cr = [b for b in beh if b.get("type") == "code_run"]
        record("T-208 code_run 已记录", len(cr) >= 1, f"count={len(cr)}")
        record("T-209 code_run 含通过状态与耗时", bool(cr) and cr[-1].get("payload", {}).get("ok") is True
               and "durationMs" in cr[-1].get("payload", {}))

        # 4. 学习中心时间线渲染
        page.goto(BASE + "/report/", wait_until="networkidle")
        summary_txt = page.locator("#behavior-summary").inner_text()
        items = page.locator("#behavior-timeline li").count()
        record("T-210 行为汇总展示", "条行为" in summary_txt and "活跃日" in summary_txt, summary_txt[:60])
        record("T-211 行为时间线有条目", items >= 5, f"items={items}")
        record("T-212 全流程无 JS 异常", len(errors) == 0, " | ".join(errors[:2]))
    finally:
        browser.close()
        SERVER.stop()
    return summary()


if __name__ == "__main__":
    ok = main()
    sys.exit(0 if ok else 1)
