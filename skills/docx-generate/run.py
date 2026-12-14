# 生成 Word 技能
# 约定：def main(params) -> str，结果回填给模型。
# 依赖 python-docx（已装进 python-runtime）。
import json
import os

from docx import Document
from docx.shared import Pt, RGBColor, Cm
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml.ns import qn


ACCENT = RGBColor(0x0A, 0x84, 0xFF)
INK = RGBColor(0x1D, 0x1D, 0x1F)
SUB = RGBColor(0x6E, 0x6E, 0x73)


def _set_cn_font(run, name="微软雅黑"):
    run.font.name = name
    run._element.rPr.rFonts.set(qn('w:eastAsia'), name)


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
    filename = (params.get("filename") or "").strip() or _default_filename(title, ".docx")

    try:
        sections = json.loads(raw)
    except Exception:
        return "错误：sections 参数不是合法 JSON，请传 [{\"heading\":\"...\",\"paragraphs\":[...]}] 数组"
    if not isinstance(sections, list):
        return "错误：sections 必须是数组"

    if not filename.lower().endswith(".docx"):
        filename += ".docx"
    ws = os.environ.get("AGENT_WORKSPACE") or os.path.expanduser("~")
    out = os.path.join(ws, filename)

    doc = Document()
    # 页边距适度收紧，更接近正式文档排版
    for sec in doc.sections:
        sec.top_margin = Cm(2.2)
        sec.bottom_margin = Cm(2.2)
        sec.left_margin = Cm(2.4)
        sec.right_margin = Cm(2.4)

    # 主标题：居中、蓝、加大
    h = doc.add_paragraph()
    h.alignment = WD_ALIGN_PARAGRAPH.CENTER
    hr = h.add_run(title)
    hr.bold = True
    hr.font.size = Pt(22)
    hr.font.color.rgb = ACCENT
    _set_cn_font(hr)
    h.paragraph_format.space_after = Pt(18)

    for s in sections:
        if isinstance(s, str):
            p = doc.add_paragraph(str(s))
            p.paragraph_format.line_spacing = 1.5
            continue
        if not isinstance(s, dict):
            continue
        heading = (s.get("heading") or "").strip()
        paragraphs = s.get("paragraphs") or []
        bullets = s.get("bullets") or []

        if heading:
            hd = doc.add_paragraph()
            hdr = hd.add_run(heading)
            hdr.bold = True
            hdr.font.size = Pt(15)
            hdr.font.color.rgb = ACCENT
            _set_cn_font(hdr)
            hd.paragraph_format.space_before = Pt(14)
            hd.paragraph_format.space_after = Pt(8)

        if isinstance(paragraphs, str):
            paragraphs = [paragraphs]
        if isinstance(bullets, str):
            bullets = [bullets]

        for t in paragraphs:
            p = doc.add_paragraph()
            r = p.add_run(str(t))
            r.font.size = Pt(11)
            r.font.color.rgb = INK
            _set_cn_font(r)
            p.paragraph_format.line_spacing = 1.5
            p.paragraph_format.space_after = Pt(6)

        for b in bullets:
            p = doc.add_paragraph(style="List Bullet")
            r = p.add_run(str(b))
            r.font.size = Pt(11)
            r.font.color.rgb = INK
            _set_cn_font(r)
            p.paragraph_format.line_spacing = 1.4
            p.paragraph_format.space_after = Pt(4)

    doc.save(out)
    return "已生成 Word：%s（%d 个小节）" % (out, len(sections))
