# Отчёт о качестве по прогону reports/runs/<run-id>/.
#
# Вход: quality.json каждого движка (создаёт compute_metrics.py) + reference/pool.
# Выход: HTML-отчёт в web/demo/quality_report.html и рядом с данными прогона.
import argparse
import base64
import io
import json
import math
import sys
from collections.abc import Mapping
from html import escape as _escape_html
from pathlib import Path

from PIL import Image

PROJECT = Path(__file__).resolve().parents[2]
POOL = PROJECT / "reference/pool"
REQUIRED_ENGINES = ("chromium", "firefox", "webkit")

# порядок витрины; первый пример раскрыт по умолчанию
SHOWCASE = ["kodim04__overexposed", "kodim01__dark", "kodim03__faded", "kodim02__flat",
            "kodim05__mixed", "kodim21__dark", "div2k_0891__flat", "kodim08__noop"]

# человеческие названия исходников витрины
NAMES = {
    "kodim01": "Дом с красными ставнями",
    "kodim02": "Красная дверь",
    "kodim03": "Разноцветные кепки",
    "kodim04": "Девушка в красной шляпе",
    "kodim05": "Мотогонщики",
    "kodim08": "Старинная улица",
    "kodim21": "Маяк на берегу",
    "div2k_0891": "Здание банка",
}

KIND_RU = {
    "dark": "затемнение",
    "flat": "низкий контраст",
    "faded": "выцветание",
    "overexposed": "пересвет",
    "mixed": "комбинированная деградация",
    "random": "случайная деградация",
    "random+noise": "случайная деградация + шум",
    "noop": "без искажений (контроль)",
    "edge-noop": "краевой случай (контроль)",
    "perf": "перф-тест 15 Мпк",
}

# css-класс цветовой метки типа (random и random+noise делят один цвет)
KIND_CSS = {
    "dark": "dark",
    "flat": "flat",
    "faded": "faded",
    "overexposed": "over",
    "mixed": "mixed",
    "random": "rand",
    "random+noise": "rand",
    "noop": "noop",
    "edge-noop": "edge",
    "perf": "perf",
}


def _expect_value(data: Mapping[str, object], field: str, expected: object, context: str) -> None:
    if field not in data:
        raise ValueError(f"{context}.{field} отсутствует")
    actual = data[field]
    if actual != expected:
        raise ValueError(f"{context}.{field}={actual!r}, ожидалось {expected!r}")


def _require_mapping(value: object, context: str) -> Mapping[str, object]:
    if not isinstance(value, Mapping):
        raise ValueError(f"{context} должен быть объектом")
    return value


def _validate_exact_engines(value: Mapping[str, object], context: str) -> None:
    actual = set(value)
    required = set(REQUIRED_ENGINES)
    missing = [name for name in REQUIRED_ENGINES if name not in actual]
    extra = sorted(str(name) for name in actual - required)
    if missing or extra:
        details = []
        if missing:
            details.append(f"нет обязательных движков: {', '.join(missing)}")
        if extra:
            details.append(f"лишние движки: {', '.join(extra)}")
        raise ValueError(f"{context}: {'; '.join(details)}")


def load_quality_data(run_root: Path) -> dict[str, dict]:
    if not run_root.is_dir():
        raise ValueError(f"каталог прогона не найден: {run_root}")

    source_paths = {
        quality_path.parent.name: quality_path
        for quality_path in run_root.glob("*/quality.json")
        if quality_path.is_file()
    }
    _validate_exact_engines(source_paths, f"источники quality.json в {run_root}")

    data: dict[str, dict] = {}
    for browser in REQUIRED_ENGINES:
        try:
            data[browser] = json.loads(source_paths[browser].read_text("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise ValueError(f"{browser}/quality.json не является корректным UTF-8 JSON") from exc
    return data


def _validate_rows(browser: str, item: Mapping[str, object], expected_cases: int) -> None:
    if "rows" not in item:
        raise ValueError(f"{browser}.rows обязателен")
    rows = item["rows"]
    if not isinstance(rows, list):
        raise ValueError(f"{browser}.rows должен быть массивом")
    if len(rows) != expected_cases:
        raise ValueError(
            f"{browser}.rows содержит {len(rows)} строк, ожидалось {expected_cases}"
        )

    seen: set[str] = set()
    for index, row in enumerate(rows):
        row_data = _require_mapping(row, f"{browser}.rows[{index}]")
        case_id = row_data.get("id")
        if not isinstance(case_id, str) or not case_id:
            raise ValueError(f"{browser}.rows[{index}].id должен быть непустой строкой")
        if case_id in seen:
            raise ValueError(f"{browser}.rows должны содержать уникальные id")
        kind = row_data.get("kind")
        if not isinstance(kind, str) or not kind:
            raise ValueError(f"{browser}.rows[{index}].kind должен быть непустой строкой")
        seen.add(case_id)


def _validate_quality_item(browser: str, item: object, run_id: str,
                           total_cases: int, target_cases: int) -> None:
    item_data = _require_mapping(item, browser)
    metadata = _require_mapping(item_data.get("metadata"), f"{browser}.metadata")
    summary = _require_mapping(item_data.get("summary"), f"{browser}.summary")

    _expect_value(metadata, "run_id", run_id, f"{browser}.metadata")
    _expect_value(metadata, "browser", browser, f"{browser}.metadata")
    _expect_value(summary, "browser", browser, f"{browser}.summary")
    browser_version = metadata.get("browser_version")
    if not isinstance(browser_version, str) or not browser_version.strip():
        raise ValueError(f"{browser}.metadata.browser_version должен быть непустой строкой")
    _expect_value(summary, "browser_version", browser_version, f"{browser}.summary")
    _expect_value(metadata, "case_count", total_cases, f"{browser}.metadata")
    _expect_value(summary, "n_cases", total_cases, f"{browser}.summary")
    _expect_value(summary, "n_degraded", target_cases, f"{browser}.summary")
    _validate_rows(browser, item_data, total_cases)


def build_release_evaluation(data: Mapping[str, dict], run_id: str) -> dict:
    # Сводная оценка прогона по требованиям задания (три движка обязательны)
    if not isinstance(data, Mapping):
        raise ValueError("данные движков должны быть объектом")
    _validate_exact_engines(data, "данные движков")

    primary = _require_mapping(data[REQUIRED_ENGINES[0]], REQUIRED_ENGINES[0])
    primary_summary = _require_mapping(
        primary.get("summary"), f"{REQUIRED_ENGINES[0]}.summary"
    )
    total_cases = primary_summary.get("n_cases")
    target_cases = primary_summary.get("n_degraded")
    if not isinstance(total_cases, int) or total_cases <= 0:
        raise ValueError("число кейсов должно быть положительным")
    if not isinstance(target_cases, int) or not 0 < target_cases <= total_cases:
        raise ValueError("число целевых кейсов должно быть положительным и не больше общего")

    for browser in REQUIRED_ENGINES:
        _validate_quality_item(browser, data[browser], run_id, total_cases, target_cases)

    summaries = [data[name]["summary"] for name in REQUIRED_ENGINES]
    requirements = {
        "referencePoolProcessed": {
            "confirmed": all(s["n_cases"] == total_cases for s in summaries),
            "observedCases": total_cases,
        },
        "targetCasesCompletedWithoutRegression": {
            "confirmed": all(s["not_worsened_frac"] == 1.0 for s in summaries),
            "observedCases": target_cases,
        },
        "averageTimeWithinFiveSeconds": {
            "confirmed": all(s["avg_time_s"] <= 5.0 for s in summaries),
            "limitSeconds": 5.0,
            "observedMaxAcrossEngines": max(s["avg_time_s"] for s in summaries),
        },
        "maximumTimeWithinThirtySeconds": {
            "confirmed": all(s["max_time_s"] <= 30.0 for s in summaries),
            "limitSeconds": 30.0,
            "observedMaxAcrossEngines": max(s["max_time_s"] for s in summaries),
        },
        "fifteenMegapixelCaseWithinThirtySeconds": {
            "confirmed": all(s["perf_15mpx_s"] <= 30.0 for s in summaries),
            "limitSeconds": 30.0,
            "observedMaxAcrossEngines": max(s["perf_15mpx_s"] for s in summaries),
        },
    }
    passed = all(item["confirmed"] for item in requirements.values())
    return {
        "runId": run_id,
        "status": "passed" if passed else "review-required",
        "evidence": {
            "testedEngines": list(REQUIRED_ENGINES),
            "totalCases": total_cases,
            "targetCases": target_cases,
        },
        "requirements": requirements,
        "metrics": {
            "meanPsnrGainDb": primary_summary["mean_psnr_gain"],
            "medianPsnrGainDb": primary_summary["median_psnr_gain"],
            "meanSsimGain": primary_summary["mean_ssim_gain"],
            "improvedFraction": primary_summary["improved_frac"],
            "notWorsenedFraction": primary_summary["not_worsened_frac"],
        },
    }


def escape_html(value: object) -> str:
    return _escape_html(str(value), quote=True)


def completed_case_count(total_cases: int, fraction: float) -> int:
    if total_cases < 0:
        raise ValueError("число кейсов не может быть отрицательным")
    if not 0.0 <= fraction <= 1.0:
        raise ValueError("доля обработанных кейсов должна быть в диапазоне [0, 1]")
    if fraction == 1.0:
        return total_cases
    return math.floor(total_cases * fraction)


def kind_ru(kind: str) -> str:
    return KIND_RU.get(kind.removeprefix("profile:"), kind)


def kind_chip(kind: str) -> str:
    slug = KIND_CSS.get(kind.removeprefix("profile:"), "rand")
    return f'<span class="tk tk-{slug}">{escape_html(kind_ru(kind))}</span>'


def thumb_b64(path: Path, max_side=360) -> str:
    img = Image.open(path).convert("RGB")
    img.thumbnail((max_side, max_side), Image.LANCZOS)
    buf = io.BytesIO()
    img.save(buf, "JPEG", quality=82)
    return "data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode()


def main():
    ap = argparse.ArgumentParser(description="HTML-отчёт о качестве по прогону reports/runs/<run-id>/")
    ap.add_argument("--run-id", required=True)
    ap.add_argument("--reports-root", default=str(PROJECT / "reports"))
    ap.add_argument(
        "--fail-on-requirements",
        action="store_true",
        help="выйти с ошибкой, если требования задания не подтверждены (отчёт всё равно создаётся)",
    )
    args = ap.parse_args()

    run_root = Path(args.reports_root) / "runs" / args.run_id
    try:
        data = load_quality_data(run_root)
        evaluation = build_release_evaluation(data, args.run_id)
    except (OSError, ValueError) as exc:
        raise SystemExit(str(exc)) from exc

    primary = REQUIRED_ENGINES[0]
    q = data[primary]
    s, rows = q["summary"], q["rows"]
    by_id = {r["id"]: r for r in rows}
    enh_dir = run_root / primary

    requirements = evaluation["requirements"]
    evidence = evaluation["evidence"]
    metrics = evaluation["metrics"]
    requirements_passed = evaluation["status"] == "passed"
    result_html = (
        '<p class="result-banner">Требования исходного задания подтверждены на эталонном прогоне</p>'
        if requirements_passed
        else '<p class="result-banner review">Часть требований исходного задания требует проверки</p>'
    )

    requirement_labels = {
        "referencePoolProcessed": "Эталонный пул обработан полностью",
        "targetCasesCompletedWithoutRegression": "Целевые кейсы обработаны без ухудшения",
        "averageTimeWithinFiveSeconds": "Среднее время не превышает 5 секунд",
        "maximumTimeWithinThirtySeconds": "Максимальное время не превышает 30 секунд",
        "fifteenMegapixelCaseWithinThirtySeconds": "Кадр 15 Мпк обработан не более чем за 30 секунд",
    }
    checks_html = "".join(
        f'<li class="{"confirmed" if fact["confirmed"] else "review"}">'
        f'{requirement_labels[name]}: {"Подтверждено" if fact["confirmed"] else "Требует проверки"}</li>'
        for name, fact in requirements.items()
    )

    browsers_rows = ""
    target_cases = evidence["targetCases"]
    confirmed_target_cases = min(
        completed_case_count(target_cases, data[b]["summary"]["not_worsened_frac"])
        for b in evidence["testedEngines"]
    )
    for b in evidence["testedEngines"]:
        bs = data[b]["summary"]
        completed_target_cases = completed_case_count(target_cases, bs["not_worsened_frac"])
        engine_confirmed = (
            bs["n_cases"] == evidence["totalCases"]
            and bs["n_degraded"] == target_cases
            and bs["not_worsened_frac"] == 1.0
            and bs["avg_time_s"] <= requirements["averageTimeWithinFiveSeconds"]["limitSeconds"]
            and bs["max_time_s"] <= requirements["maximumTimeWithinThirtySeconds"]["limitSeconds"]
            and bs["perf_15mpx_s"]
            <= requirements["fifteenMegapixelCaseWithinThirtySeconds"]["limitSeconds"]
        )
        browsers_rows += (
            f'<tr><td>{escape_html(b)} {escape_html(bs.get("browser_version", ""))}</td>'
            f'<td>{completed_target_cases}/{target_cases}</td>'
            f'<td>{bs["mean_psnr_gain"]:+.2f} дБ</td>'
            f'<td>{bs["mean_ssim_gain"]:+.4f}</td>'
            f'<td>{bs["improved_frac"] * 100:.0f}%</td>'
            f'<td>{bs["avg_time_s"]:.2f} / {bs["max_time_s"]:.2f}</td>'
            f'<td class="{"confirmed" if engine_confirmed else "review"}">'
            f'{"Подтверждено" if engine_confirmed else "Требует проверки"}</td></tr>'
        )

    showcase_html = ""
    for idx, cid in enumerate(SHOWCASE):
        r = by_id.get(cid)
        if not r:
            continue
        src_name = cid.split("__")[0]
        orig_p = POOL / f"originals/{src_name}.png"
        deg_p = POOL / f"degraded/{cid}.png"
        enh_p = enh_dir / r["enhanced"]
        if not (orig_p.exists() and deg_p.exists() and enh_p.exists()):
            continue
        pp = r["pred_params"]
        title = NAMES.get(src_name, src_name)
        safe_title = escape_html(title)
        safe_src_name = escape_html(src_name)
        # для контрольных кейсов прирост не имеет смысла — показываем PSNR выхода
        if "noop" in r["kind"]:
            badge = f'<span class="gain neutral">PSNR выхода {r["psnr_enh"]:.1f} дБ</span>'
        else:
            badge = (f'<span class="gain{"" if r["psnr_gain"] >= 0 else " neg"}">'
                     f'{r["psnr_gain"]:+.1f} дБ</span>')
        showcase_html += f"""
<details class="case"{" open" if idx == 0 else ""}>
  <summary>
    <span class="case-title">{safe_title} <span class="fname">({safe_src_name})</span></span>
    {kind_chip(r['kind'])}
    {badge}
  </summary>
  <div class="triple">
    <figure><img src="{thumb_b64(deg_p)}" loading="lazy" alt="Вход"><figcaption>Вход (деградированный)<br>PSNR {r['psnr_deg']:.1f} дБ · SSIM {r['ssim_deg']:.3f}</figcaption></figure>
    <figure><img src="{thumb_b64(enh_p)}" loading="lazy" alt="Результат"><figcaption><b>Результат PixelBoost</b><br>PSNR {r['psnr_enh']:.1f} дБ (<b>{r['psnr_gain']:+.1f}</b>) · SSIM {r['ssim_enh']:.3f}</figcaption></figure>
    <figure><img src="{thumb_b64(orig_p)}" loading="lazy" alt="Эталон"><figcaption>Эталон</figcaption></figure>
  </div>
  <div class="params">Коррекция: яркость ×{pp['brightness']:.2f} · контраст ×{pp['contrast']:.2f} · цветность ×{pp['saturation']:.2f} · {r['totalMs']/1000:.2f} с</div>
</details>"""

    table_rows = ""
    for r in sorted(rows, key=lambda x: x["id"]):
        is_ctrl = "noop" in r["kind"]
        cls = "noop" if is_ctrl else ("perf" if r["kind"] == "perf" else "")
        # у контрольных строк вход = эталон, поэтому Δ к потолку измерения не имеет смысла
        psnr_in = "эталон" if is_ctrl else f'{r["psnr_deg"]:.2f}'
        d_psnr = "—" if is_ctrl else f'<b>{r["psnr_gain"]:+.2f}</b>'
        d_ssim = "—" if is_ctrl else f'{r["ssim_gain"]:+.4f}'
        table_rows += (
            f'<tr class="{cls}"><td>{escape_html(r["id"])}</td><td>{kind_chip(r["kind"])}</td>'
            f'<td>{r["mpx"]:.1f}</td>'
            f'<td>{psnr_in}</td><td>{r["psnr_enh"]:.2f}</td>'
            f'<td>{d_psnr}</td>'
            f'<td>{d_ssim}</td>'
            f'<td>{r["totalMs"]/1000:.2f}</td></tr>'
        )

    html = f"""<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>PixelBoost</title>
<link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'><rect width='64' height='64' rx='14' fill='%236366f1'/><text x='32' y='45' font-size='38' font-weight='700' font-family='-apple-system,sans-serif' fill='white' text-anchor='middle'>P</text></svg>">
<style>
:root{{color-scheme:dark}}
body{{font:15px/1.55 ui-sans-serif,-apple-system,"Segoe UI",Inter,Roboto,sans-serif;background:#0b0e14;color:#e8ecf3;margin:0;padding:0 20px 56px}}
main{{max-width:1020px;margin:0 auto}}
.nav{{max-width:1020px;margin:0 auto;padding:18px 0 26px;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}}
.brand{{display:flex;align-items:center;gap:10px;font-weight:700;color:#e8ecf3;text-decoration:none}}
.brand .logo{{width:34px;height:34px;border-radius:10px;display:grid;place-items:center;background:linear-gradient(120deg,#6366f1,#22d3ee);color:#fff;font-size:17px;font-weight:800}}
.nav-links{{display:flex;gap:4px;flex-wrap:wrap}}
.nav-links a{{color:#93a0b4;text-decoration:none;font-size:.88rem;padding:7px 12px;border-radius:999px}}
.nav-links a:hover{{color:#e8ecf3;background:rgba(255,255,255,.06)}}
.nav-links a.on{{color:#e8ecf3;background:rgba(255,255,255,.08)}}
h1{{font-size:1.6rem;margin:6px 0 8px}}
h2{{margin-top:34px;border-bottom:1px solid rgba(255,255,255,.09);padding-bottom:6px;font-size:1.15rem}}
.note{{color:#93a0b4;font-size:.85rem}}
.mono{{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:.78rem;word-break:break-all;text-align:left}}
.result-banner{{border-radius:12px;padding:12px 16px;font-size:.9rem;background:rgba(52,211,153,.08);border:1px solid rgba(52,211,153,.35);color:#34d399}}
.result-banner.review{{background:rgba(251,191,36,.08);border-color:rgba(251,191,36,.35);color:#fbbf24}}
.summary{{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:10px;margin:18px 0}}
.metric{{background:#12161f;border:1px solid rgba(255,255,255,.09);border-radius:12px;padding:12px 16px;color:#93a0b4;font-size:.85rem}}
.metric b{{font-size:1.35rem;color:#a5b4fc;display:block;margin-bottom:2px}}
ul.checks{{list-style:none;padding:0}}
ul.checks li{{padding:3px 0}}
ul.checks li.confirmed::before{{content:"✓";color:#34d399;font-weight:700;margin-right:9px}}
ul.checks li.review::before{{content:"•";color:#fbbf24;font-weight:700;margin-right:9px}}
li.review,td.review{{color:#fbbf24}}
td.confirmed{{color:#34d399}}
details.case{{background:#12161f;border:1px solid rgba(255,255,255,.09);border-radius:12px;margin:10px 0;overflow:hidden}}
details.case summary{{display:flex;align-items:center;gap:12px;flex-wrap:wrap;padding:12px 16px;cursor:pointer;list-style:none}}
details.case summary::-webkit-details-marker{{display:none}}
details.case summary::before{{content:"";border:5px solid transparent;border-left-color:#5c6a80;margin-right:-2px;transition:transform .15s}}
details.case[open] summary::before{{transform:rotate(90deg) translateX(-2px)}}
details.case summary:hover{{background:rgba(255,255,255,.03)}}
.case-title{{font-weight:600}}
.fname{{color:#5c6a80;font-weight:400;font-size:.85rem}}
.tk{{display:inline-block;border-radius:999px;padding:2px 10px;font-size:.76rem;border:1px solid transparent;white-space:nowrap}}
.tk-dark{{color:#a5b4fc;background:rgba(99,102,241,.13);border-color:rgba(99,102,241,.30)}}
.tk-over{{color:#fbbf24;background:rgba(251,191,36,.10);border-color:rgba(251,191,36,.28)}}
.tk-flat{{color:#2dd4bf;background:rgba(45,212,191,.10);border-color:rgba(45,212,191,.28)}}
.tk-faded{{color:#f472b6;background:rgba(244,114,182,.10);border-color:rgba(244,114,182,.28)}}
.tk-mixed{{color:#c084fc;background:rgba(192,132,252,.10);border-color:rgba(192,132,252,.28)}}
.tk-rand{{color:#38bdf8;background:rgba(56,189,248,.10);border-color:rgba(56,189,248,.28)}}
.tk-noop{{color:#8b9bb4;background:rgba(139,155,180,.10);border-color:rgba(139,155,180,.26)}}
.tk-edge{{color:#fb923c;background:rgba(251,146,60,.10);border-color:rgba(251,146,60,.28)}}
.tk-perf{{color:#e3b341;background:rgba(227,179,65,.10);border-color:rgba(227,179,65,.28)}}
.gain{{margin-left:auto;color:#34d399;font-weight:700;font-variant-numeric:tabular-nums}}
.gain.neg{{color:#f87171}}
.gain.neutral{{color:#93a0b4;font-weight:600}}
.case-body,.triple{{padding:0 16px}}
.triple{{display:grid;grid-template-columns:1fr 1fr 1fr;gap:10px;padding-bottom:4px}}
figure{{margin:0}} figure img{{width:100%;border-radius:8px;display:block}}
figcaption{{font-size:.78rem;color:#93a0b4;margin-top:6px;text-align:center}}
.params{{padding:8px 16px 14px;color:#a5b4fc;font-size:.85rem}}
details.table-wrap{{background:#12161f;border:1px solid rgba(255,255,255,.09);border-radius:12px;margin:14px 0;overflow:hidden}}
details.table-wrap summary{{padding:12px 16px;cursor:pointer;color:#93a0b4;list-style:none;display:flex;align-items:center;gap:10px}}
details.table-wrap summary::-webkit-details-marker{{display:none}}
details.table-wrap summary::before{{content:"";border:5px solid transparent;border-left-color:#5c6a80;transition:transform .15s}}
details.table-wrap[open] summary::before{{transform:rotate(90deg) translateX(-2px)}}
details.table-wrap summary:hover{{color:#e8ecf3}}
.table-scroll{{overflow-x:auto;padding:0 16px 14px}}
table{{border-collapse:collapse;width:100%;font-size:.82rem}}
th,td{{padding:6px 9px;border-bottom:1px solid rgba(255,255,255,.07);text-align:right;font-variant-numeric:tabular-nums}}
th{{color:#93a0b4;font-weight:600;background:#171c26;position:sticky;top:0}}
th:first-child,td:first-child,th:nth-child(2),td:nth-child(2){{text-align:left}}
tbody tr:nth-child(even){{background:rgba(255,255,255,.02)}}
tbody tr:hover{{background:rgba(255,255,255,.045)}}
tr.noop{{color:#93a0b4}} tr.perf{{color:#e3b341}}
@media(max-width:700px){{.triple{{grid-template-columns:1fr}}.gain{{margin-left:0}}}}
</style></head><body>
<nav class="nav">
  <a class="brand" href="./"><span class="logo">P</span> PixelBoost</a>
  <div class="nav-links">
    <a href="./">Демо</a>
    <a href="quality_report.html" class="on">Отчёт о качестве</a>
    <a href="TZ.html">Техзадание</a>
    <a href="API.html">API</a>
  </div>
</nav>
<main>
<h1>Отчёт о качестве</h1>
<p class="note">Деградированные копии эталонов проходят полный конвейер библиотеки
в реальных браузерах (декодирование → анализ CNN → применение → PNG), PSNR/SSIM
считаются к эталону на полном разрешении. Пул — {s['n_cases']} кейсов
({s['n_degraded']} синтетически деградированных + контрольные + перф-тест 15 Мпк),
регрессионный; тайминги относятся к машине прогона.</p>

<h2>1. Синтетический benchmark — {escape_html(primary)}</h2>
{result_html}
<div class="summary">
<div class="metric"><b>{metrics['meanPsnrGainDb']:+.2f} дБ</b>Средний прирост PSNR</div>
<div class="metric"><b>{metrics['medianPsnrGainDb']:+.2f} дБ</b>Медианный прирост PSNR</div>
<div class="metric"><b>{metrics['meanSsimGain']:+.4f}</b>Средний прирост SSIM</div>
<div class="metric"><b>{metrics['improvedFraction'] * 100:.0f}%</b>Целевых кейсов улучшено</div>
<div class="metric"><b>{confirmed_target_cases}/{target_cases}</b>Целевых кейсов без ухудшения</div>
<div class="metric"><b>{requirements['averageTimeWithinFiveSeconds']['observedMaxAcrossEngines']:.2f} с</b>Среднее время, максимум по движкам</div>
<div class="metric"><b>{requirements['maximumTimeWithinThirtySeconds']['observedMaxAcrossEngines']:.2f} с</b>Максимальное время по движкам</div>
<div class="metric"><b>{requirements['fifteenMegapixelCaseWithinThirtySeconds']['observedMaxAcrossEngines']:.2f} с</b>Кадр 15 Мпк, максимум по движкам</div>
</div>

<h2>2. Требования исходного задания и движки</h2>
<ul class="checks">{checks_html}</ul>
<div class="table-scroll"><table>
<thead><tr><th>Движок</th><th>Целевые кейсы</th><th>Δ PSNR</th><th>Δ SSIM</th><th>Улучшено</th><th>Среднее / максимум</th><th>Статус</th></tr></thead>
<tbody>{browsers_rows}</tbody></table></div>

<h2>Примеры: вход → результат → эталон</h2>
{showcase_html}

<h2>Все кейсы ({escape_html(primary)})</h2>
<details class="table-wrap">
<summary>Полная таблица — {s['n_cases']} кейсов</summary>
<div class="table-scroll">
<table><thead><tr><th>Кейс</th><th>Тип</th><th>Мпк</th><th>PSNR вход</th>
<th>PSNR выход</th><th>Δ PSNR</th><th>Δ SSIM</th><th>Время, с</th></tr></thead>
<tbody>{table_rows}</tbody></table>
</div>
</details>
</main></body></html>"""

    out_paths = [
        PROJECT / "web/demo/quality_report.html",
        run_root / "report.html",
    ]
    for out in out_paths:
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(html, "utf-8")
    print(f"report: {out_paths[0]} и {out_paths[1]} ({len(html)/1024:.0f} KB text + images)")
    if not requirements_passed:
        unconfirmed = [name for name, fact in requirements.items() if not fact["confirmed"]]
        print(f"ТРЕБОВАНИЯ ТРЕБУЮТ ПРОВЕРКИ: {', '.join(unconfirmed)}", file=sys.stderr)
        if args.fail_on_requirements:
            raise SystemExit(2)


if __name__ == "__main__":
    main()
