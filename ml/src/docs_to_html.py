# Конвертация docs/*.md в тёмные HTML-страницы для сайта демо.
from pathlib import Path

import markdown

PROJECT = Path(__file__).resolve().parents[2]

DOCS = PROJECT / "docs"
OUT = PROJECT / "web/demo"

FAVICON = ("data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'>"
           "<rect width='64' height='64' rx='14' fill='%236366f1'/>"
           "<text x='32' y='45' font-size='38' font-weight='700' "
           "font-family='-apple-system,sans-serif' fill='white' text-anchor='middle'>P</text></svg>")

STYLE = """<style>
:root{color-scheme:dark}
body{font:15px/1.6 ui-sans-serif,-apple-system,"Segoe UI",Inter,Roboto,sans-serif;background:#0b0e14;color:#e8ecf3;margin:0;padding:0 20px 56px}
main{max-width:900px;margin:0 auto} a{color:#8ab4ff}
.nav{max-width:900px;margin:0 auto;padding:18px 0 26px;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.brand{display:flex;align-items:center;gap:10px;font-weight:700;color:#e8ecf3;text-decoration:none}
.brand .logo{width:34px;height:34px;border-radius:10px;display:grid;place-items:center;background:linear-gradient(120deg,#6366f1,#22d3ee);color:#fff;font-size:17px;font-weight:800}
.nav-links{display:flex;gap:4px;flex-wrap:wrap}
.nav-links a{color:#93a0b4;text-decoration:none;font-size:.88rem;padding:7px 12px;border-radius:999px}
.nav-links a:hover{color:#e8ecf3;background:rgba(255,255,255,.06)}
.nav-links a.on{color:#e8ecf3;background:rgba(255,255,255,.08)}
h1,h2,h3{line-height:1.3} h2{margin-top:34px;border-bottom:1px solid rgba(255,255,255,.09);padding-bottom:6px}
code{background:#12161f;padding:1px 6px;border-radius:6px;font-size:.9em}
pre{background:#0a0d12;border:1px solid rgba(255,255,255,.09);border-radius:10px;padding:12px;overflow-x:auto}
pre code{background:none;padding:0}
table{border-collapse:collapse;width:100%;font-size:.9rem;margin:12px 0}
th,td{padding:6px 10px;border:1px solid rgba(255,255,255,.09);text-align:left;vertical-align:top}
th{background:#12161f} blockquote{border-left:3px solid #6366f1;margin:0;padding:2px 14px;color:#93a0b4}
</style>"""

PAGES = [("TZ.md", "TZ.html"), ("API.md", "API.html")]


def nav_html(current: str) -> str:
    links = [("./", "Демо"), ("quality_report.html", "Отчёт о качестве"),
             ("TZ.html", "Техзадание"), ("API.html", "API")]
    items = "".join(
        f'<a href="{href}"{" class=\"on\"" if href == current else ""}>{label}</a>'
        for href, label in links
    )
    return (f'<nav class="nav"><a class="brand" href="./"><span class="logo">P</span> PixelBoost</a>'
            f'<div class="nav-links">{items}</div></nav>')


for src, out in PAGES:
    md = (DOCS / src).read_text()
    body = markdown.markdown(md, extensions=["tables", "fenced_code"])
    # python-markdown не разэкранирует \| внутри code-спанов в ячейках таблиц
    body = body.replace("\\|", "|")
    html = (f'<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8">'
            f'<meta name="viewport" content="width=device-width, initial-scale=1">'
            f'<title>PixelBoost</title>'
            f'<link rel="icon" href="{FAVICON}">{STYLE}</head><body>'
            f'{nav_html(out)}<main>{body}</main></body></html>')
    (OUT / out).write_text(html)
    print(f"{out}: {len(html)//1024} KB")
