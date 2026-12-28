#!/usr/bin/env python3
"""WattWindow v10.1 print verification driver (Python Playwright).

Called by scripts/print-verify.mjs. Launches headless Chromium, iterates all
4 presets x 2 themes, generates print-to-PDF for US Letter and A4, checks
console errors, horizontal overflow at 3 viewports, and offline reload under
wattwindow-v14-static. Outputs JSON to stdout.
"""
import json
import sys
from playwright.sync_api import sync_playwright

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8931"

PRESETS = ["winter_weekday", "summer_heatwave", "ev_road_trip", "cloudy_low_solar"]
THEMES = ["light", "dark"]
VIEWPORTS = [
    {"width": 320, "height": 700, "name": "320x700"},
    {"width": 390, "height": 844, "name": "390x844"},
    {"width": 1280, "height": 800, "name": "1280x800"},
]
PAPER_SIZES = [
    {"name": "Letter", "width": "8.5in", "height": "11in"},
    {"name": "A4", "width": "210mm", "height": "297mm"},
]

results = {"pdf": [], "console": [], "overflow": [], "offline": []}

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    context = browser.new_context()
    page = context.new_page()

    console_errors = []

    def on_console(msg):
        if msg.type == "error":
            console_errors.append(msg.text)

    page.on("console", on_console)
    page.on("pageerror", lambda err: console_errors.append(str(err)))

    # Part 1: Print-to-PDF page count for each preset x theme x paper size
    for preset in PRESETS:
        for theme in THEMES:
            page.goto(BASE + "/index.html", wait_until="networkidle")
            page.eval_on_selector(
                '.preset-btn[data-preset="' + preset + '"]',
                "el => el.click()",
            )
            page.wait_for_timeout(500)
            page.evaluate(
                "(t) => { document.documentElement.setAttribute('data-theme', t); }",
                theme,
            )
            page.wait_for_timeout(200)
            page.evaluate("() => { window.dispatchEvent(new Event('beforeprint')); }")
            page.wait_for_timeout(300)

            for paper in PAPER_SIZES:
                pdf_path = "/tmp/ww_" + preset + "_" + theme + "_" + paper["name"] + ".pdf"
                page.pdf(
                    path=pdf_path,
                    width=paper["width"],
                    height=paper["height"],
                    print_background=True,
                    prefer_css_page_size=False,
                )
                results["pdf"].append({
                    "preset": preset,
                    "theme": theme,
                    "paper": paper["name"],
                    "path": pdf_path,
                })

            results["console"].append({
                "preset": preset,
                "theme": theme,
                "errors": list(console_errors),
            })
            console_errors.clear()

    # Part 2: Horizontal overflow at 3 viewports
    for vp in VIEWPORTS:
        page.set_viewport_size({"width": vp["width"], "height": vp["height"]})
        page.goto(BASE + "/index.html", wait_until="networkidle")
        page.wait_for_timeout(500)
        overflow = page.evaluate(
            "() => document.documentElement.scrollWidth - document.documentElement.clientWidth"
        )
        results["overflow"].append({
            "viewport": vp["name"],
            "overflowPx": overflow,
        })

    # Part 3: Offline reload under wattwindow-v14-static
    page.set_viewport_size({"width": 1280, "height": 800})
    page.goto(BASE + "/index.html", wait_until="networkidle")
    page.wait_for_timeout(2000)
    cache_names = page.evaluate("async () => { return await caches.keys(); }")
    results["offline"].append({"cacheNames": cache_names})
    context.set_offline(True)
    try:
        page.reload(wait_until="domcontentloaded", timeout=10000)
        results["offline"].append({"offlineReloadOk": True, "title": page.title()})
    except Exception as e:
        results["offline"].append({"offlineReloadOk": False, "error": str(e)})
    context.set_offline(False)

    browser.close()

print(json.dumps(results))
