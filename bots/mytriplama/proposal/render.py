#!/usr/bin/env python3
"""
Render a personalised MyTripLama Sri Lanka proposal PDF from the designed
template (sri-lanka-8n9d.template.html), with headless Chrome.

    python3 bots/mytriplama/proposal/render.py \
        --name "Yogesh" --dates "25 Dec 2026 to 2 Jan 2027" \
        --adults 2 --infants 1 --style comfort \
        --price-pp 90000 --out /tmp/proposal.pdf

--style all keeps the three hotel options (a generic brochure).
Prices are whole rupees; leave --price-pp out to omit the price section.
Stdlib only. Needs Google Chrome (or set CHROME=/path/to/chrome).
"""
import argparse
import html
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
TEMPLATE = HERE / "sri-lanka-8n9d.template.html"
STYLES = {"comfort": "Comfort", "classic": "Classic", "premium": "Premium"}
CHROME_CANDIDATES = [
    os.environ.get("CHROME", ""),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "google-chrome", "google-chrome-stable", "chromium", "chromium-browser",
]


def inr(n: int) -> str:
    """12345678 -> 1,23,45,678 (Indian grouping)."""
    s = str(int(n))
    if len(s) <= 3:
        return s
    head, tail = s[:-3], s[-3:]
    groups = []
    while len(head) > 2:
        groups.insert(0, head[-2:])
        head = head[:-2]
    if head:
        groups.insert(0, head)
    return ",".join(groups) + "," + tail


def must_sub(pattern: str, repl: str, text: str, flags=0, count=1) -> str:
    new, n = re.subn(pattern, repl, text, count=count, flags=flags)
    if n == 0:
        sys.exit(f"template changed: pattern not found: {pattern[:70]}")
    return new


def guests_line(adults: int, children: int, infants: int) -> str:
    parts = [f"{adults} Adult{'s' if adults != 1 else ''}"]
    if children:
        parts.append(f"{children} Child{'ren' if children != 1 else ''}")
    if infants:
        parts.append(f"{infants} Infant{'s' if infants != 1 else ''}")
    pax = adults + children + infants
    return f"{pax:02d} Pax &middot; " + " + ".join(parts)


PRINT_CSS = """
<style>
/* print layout for the PDF (added by render.py) */
@page{size:A4;margin:12mm 0}
@media print{
  html,body{background:#fff}
  .wrap{max-width:none;padding:0 13mm}
  .facts{grid-template-columns:repeat(5,1fr)}
  .rail{grid-template-columns:repeat(4,1fr)}
  .sec-options,.sec-itinerary{break-before:auto}
  .sec-itinerary .day{break-inside:avoid}
  .days{gap:.9rem}
  .day{grid-template-columns:minmax(0,1.15fr) minmax(0,.85fr)!important}
  .day .day-body{order:1!important;padding:1.1rem 1.3rem}
  .day .day-photo{order:2!important;min-height:0}
  .day.flip .day-body{order:2!important}
  .day.flip .day-photo{order:1!important}
  .day h3{font-size:1.2rem;margin:.4rem 0 .6rem}
  .day ul{gap:.35rem}
  .day li{font-size:.86rem}
  .meal-strip{grid-template-columns:minmax(0,1fr) minmax(0,.65fr)!important}
  .options.single{grid-template-columns:1fr}
  .options.single .opt ul{display:grid;grid-template-columns:1fr 1fr;column-gap:2rem}
  .transport{grid-template-columns:repeat(2,1fr)}
  .incex{grid-template-columns:1fr 1fr}
  section{break-inside:auto!important}
  .incex>*,.meal-strip,.price-card,.close,.opt,.stop{break-inside:avoid}
  .sec-price{break-inside:avoid!important}
  .incex li{font-size:.8rem;line-height:1.4}
  .incex ul{gap:.3rem!important}
  .incex>*{padding:1rem 1.2rem!important}
  .meal-strip{margin-bottom:.8rem}
  .meal-strip img{max-height:170px;object-fit:cover}
  .close .eyebrow{color:var(--ink-faint)!important}
}
.price-card{border:1px solid var(--teal);border-radius:3px;background:var(--teal-wash);padding:1.5rem 1.75rem;display:grid;grid-template-columns:1.2fr 1fr;gap:1.5rem;align-items:center}
.price-card .total{font-family:var(--font-display);font-size:2.3rem;line-height:1.1;color:var(--teal-deep);margin:.35rem 0 .25rem}
.price-card .pp{font-family:var(--font-mono);font-size:.78rem;letter-spacing:.08em;color:var(--ink-soft)}
.price-card ul{margin:0;padding-left:1.1rem;color:var(--ink-soft);font-size:.92rem;line-height:1.6}
.price-note{margin-top:.8rem;font-size:.8rem;color:var(--ink-faint)}
.for-name{font-family:var(--font-mono);font-size:.7rem;letter-spacing:.14em;text-transform:uppercase;color:var(--ink-faint);margin:1rem 0 0}
</style>
"""


def render_html(a) -> str:
    s = TEMPLATE.read_text(encoding="utf-8")
    dates = html.escape(a.dates)
    style = a.style.lower()

    # Header reference and facts strip.
    s = must_sub(r'(<p class="ref">Tailor-made proposal<b>)[^<]*(</b>)',
                 rf"\g<1>{html.escape(a.ref)}\g<2>", s)
    s = must_sub(r"(<dt>Travel dates</dt><dd>)[^<]*(</dd>)", rf"\g<1>{dates}\g<2>", s)
    s = must_sub(r"(<dt>Guests</dt><dd>).*?(</dd>)",
                 lambda m: m.group(1) + guests_line(a.adults, a.children, a.infants) + m.group(2), s)
    if a.name:
        s = must_sub(r"(</dl>)", lambda m: m.group(1) + f'\n  <p class="for-name">Prepared for {html.escape(a.name)}</p>', s)

    # Hotel options: keep only the chosen style.
    if style != "all":
        title = STYLES[style]
        blocks = list(re.finditer(r'\n      <div class="opt[^"]*">.*?<p class="opt-foot">.*?</p>\n      </div>\n', s, re.S))
        if len(blocks) != 3:
            sys.exit(f"template changed: expected 3 hotel options, found {len(blocks)}")
        for b in reversed(blocks):
            if f"<h3>{title}</h3>" not in b.group(0):
                s = s[: b.start()] + "\n" + s[b.end():]
        s = must_sub(r'<div class="options">', '<div class="options single">', s)
        s = must_sub(r"<h2>Three ways to stay</h2>", f"<h2>Your stay: {title}</h2>", s)
        s = must_sub(r'(<section class="sec-options">.*?<p class="lede">).*?(</p>)',
                     r"\g<1>The same private vehicle and half board meal plan throughout, with these hotels, on double sharing.\g<2>", s, re.S)
    else:
        s = must_sub(r'(<section class="sec-options">.*?<p class="lede">).*?(</p>)',
                     r"\g<1>The same itinerary, meal plan and private vehicle throughout; only the hotels change. All options on double sharing, half board.\g<2>", s, re.S)
    s = re.sub(r'(<p class="opt-foot">)[^<]*(</p>)', rf"\g<1>For {dates}\g<2>", s)

    # Price section, before the closing call to action.
    if a.price_pp:
        total = a.price_pp * a.adults + a.price_child * a.children
        style_name = STYLES.get(style, "Your chosen")
        extras = []
        if a.children:
            extras.append(f"Rs {inr(a.price_child)} per child")
        if a.infants:
            extras.append("baby: small cot charge only")
        extra_line = (" &middot; " + " &middot; ".join(extras)) if extras else ""
        price_html = f"""
  <section class="sec-price">
    <div class="sec-head">
      <span class="n">06</span>
      <div>
        <h2>Your price</h2>
        <p class="lede">{style_name} hotels, {a.nights} nights, for {dates}.</p>
      </div>
    </div>
    <div class="price-card">
      <div>
        <p class="eyebrow">Total for your trip</p>
        <p class="total">Rs {inr(total)}</p>
        <p class="pp">Rs {inr(a.price_pp)} per adult, twin sharing{extra_line}</p>
      </div>
      <ul>
        <li>Hotels with breakfast and dinner</li>
        <li>Private A/C car with chauffeur guide, fuel, tolls and parking</li>
        <li>Airport pickup and drop, local SIM, drinking water</li>
        <li>Not included: flights, visa (ETA), entrance and safari fees</li>
      </ul>
    </div>
    <p class="price-note">Based on current rates. The price is confirmed once we check live availability for your dates.</p>
  </section>
"""
        s = must_sub(r'\n  <section>\n    <div class="close">', price_html + r'\n  <section>\n    <div class="close">', s)

    # Closing call to action and footer.
    s = must_sub(r"<h2>Tell us which option feels right</h2>",
                 "<h2>Shall we hold these hotels for you?</h2>" if style != "all" else "<h2>Tell us which option feels right</h2>", s)
    s = must_sub(r'(<div class="close">.*?<h2>.*?</h2>\s*<p>).*?(</p>)',
                 rf"\g<1>Reply on WhatsApp and we will confirm live availability and the final costing for {dates}"
                 + (", with an infant-friendly room and cot" if a.infants else "")
                 + r". Dates, hotels and the pace of any day can still be changed.\g<2>", s, re.S)
    s = must_sub(r"(Proposal )MTL/LK/8N9D, prepared for travel [^.]*\.",
                 rf"\g<1>{html.escape(a.ref)}, prepared for travel {dates}.", s)
    s = re.sub(r'(<meta name="description" content=")[^"]*', r"\g<1>MyTripLama proposal: Sri Lanka", s)

    return s.replace("</head>", PRINT_CSS + "</head>", 1)


def find_chrome() -> str:
    for c in CHROME_CANDIDATES:
        if c and (os.path.exists(c) or shutil.which(c)):
            return c if os.path.exists(c) else shutil.which(c)
    sys.exit("Google Chrome not found; set CHROME=/path/to/chrome")


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--style", default="all", choices=["all", *STYLES])
    p.add_argument("--dates", required=True, help='e.g. "25 Dec 2026 to 2 Jan 2027"')
    p.add_argument("--adults", type=int, default=2)
    p.add_argument("--children", type=int, default=0)
    p.add_argument("--infants", type=int, default=0)
    p.add_argument("--name", default="")
    p.add_argument("--price-pp", type=int, default=0, help="per adult, rupees")
    p.add_argument("--price-child", type=int, default=0)
    p.add_argument("--nights", type=int, default=8)
    p.add_argument("--ref", default="MTL/LK/8N9D")
    p.add_argument("--out", required=True)
    p.add_argument("--html-only", action="store_true", help="write the filled HTML instead of a PDF")
    a = p.parse_args()

    doc = render_html(a)
    out = Path(a.out).resolve()
    if a.html_only:
        out.write_text(doc, encoding="utf-8")
        print(out)
        return
    with tempfile.TemporaryDirectory() as td:
        src = Path(td) / "proposal.html"
        src.write_text(doc, encoding="utf-8")
        subprocess.run([find_chrome(), "--headless=new", "--disable-gpu", "--no-pdf-header-footer",
                        f"--print-to-pdf={out}", src.as_uri()],
                       check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    print(out)


if __name__ == "__main__":
    main()
