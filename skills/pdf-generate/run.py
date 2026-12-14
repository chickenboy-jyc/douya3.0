# 生成 PDF 技能（支持中文）
import json
import os

from fpdf import FPDF


def _find_cjk_font():
    for fp in ["C:/Windows/Fonts/simhei.ttf", "C:/Windows/Fonts/msyh.ttf",
               "C:/Windows/Fonts/simsun.ttc", "C:/Windows/Fonts/msyh.ttc"]:
        if os.path.exists(fp):
            return fp
    return None


def _default_filename(title, ext):
    """
    默认文件名：《标题》_日期.扩展名（如 活动策划_20261214.xlsx）。

    为什么带日期（2026-12-14 运营反馈）：
      运营一个月要出好几版同名文件（活动策划 / 名单汇总 / 报名表），
      不带日期就只能靠“最后修改时间”分辨哪份是哪次的，而那个时间戳在发给别人之后就没了。
      同一天再生成会同名（覆盖）—— 这是刻意的：日期是为了区分“哪一次活动”，
      不是为了区分“今天改了几版”；一天内的反复修改应当是同一份文件。

    ★ 只在调用方**没传 filename** 时生效：用户或模型明确给了名字，就一字不改地用。
      默认值的职责是“不要给出一个让人猜的文件名”，不是替人家命名。
    """
    import datetime
    stamp = datetime.date.today().strftime("%Y%m%d")
    # 标题里的路径字符不能带进文件名（否则会写到子目录或越界）
    safe = "".join(c for c in str(title) if c not in '\\/:*?"<>|')
    # 前导点要去掉：Windows 上 .xlsx 会变成隐藏文件，运营在资源管理器里根本看不见
    #   （"." / ".." 本身也不是合法文件名，strip('.') 一并解决）
    safe = safe.strip().strip('.') or "未命名"
    return f"{safe}_{stamp}{ext}"


def main(params):
    title = (params.get("title") or "").strip() or "未命名文档"
    raw = params.get("sections") or "[]"
    filename = (params.get("filename") or "").strip() or _default_filename(title, ".pdf")

    try:
        sections = json.loads(raw)
    except Exception:
        return "错误：sections 参数不是合法 JSON"
    if not isinstance(sections, list):
        return "错误：sections 必须是数组"

    if not filename.lower().endswith(".pdf"):
        filename += ".pdf"
    ws = os.environ.get("AGENT_WORKSPACE") or os.path.expanduser("~")
    out = os.path.join(ws, filename)

    try:
        pdf = FPDF()
        pdf.set_auto_page_break(auto=True, margin=15)
        font_path = _find_cjk_font()
        if font_path:
            pdf.add_font("cjk", "", font_path, uni=True)
            pdf.set_font("cjk", size=12)
        else:
            pdf.set_font("Helvetica", size=12)

        pdf.add_page()
        pdf.set_font("cjk" if font_path else "Helvetica", size=20)
        pdf.multi_cell(0, 12, title)
        pdf.ln(4)

        for s in sections:
            if isinstance(s, str):
                pdf.set_font("cjk" if font_path else "Helvetica", size=12)
                pdf.multi_cell(0, 8, s)
                pdf.ln(2)
                continue
            if not isinstance(s, dict):
                continue
            heading = (s.get("heading") or "").strip()
            paragraphs = s.get("paragraphs") or []
            if isinstance(paragraphs, str):
                paragraphs = [paragraphs]
            if heading:
                pdf.set_font("cjk" if font_path else "Helvetica", size=14)
                pdf.multi_cell(0, 9, heading)
                pdf.ln(2)
            pdf.set_font("cjk" if font_path else "Helvetica", size=12)
            for p in paragraphs:
                pdf.multi_cell(0, 8, str(p))
                pdf.ln(1)
            pdf.ln(3)

        pdf.output(out)
        return "已生成 PDF：%s（%d 个小节）" % (out, len(sections))
    except Exception as e:
        return "生成失败：" + str(e)
