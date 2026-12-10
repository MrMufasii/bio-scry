"""Put a brand's name in the app's page: brand-page.py <index.html>.

Used by build-site.sh for a build under another name (BRAND=...). Reads BRAND_NAME,
BRAND_DESCRIPTION and BRAND_ICON from the environment. What the scripts show (window
title, notifications, reports) comes from config.js instead.
"""
import html
import os
import re
import sys

path = sys.argv[1]
page = open(path, encoding="utf-8").read()
name = html.escape(os.environ["BRAND_NAME"])
desc = html.escape(os.environ["BRAND_DESCRIPTION"], quote=True)
icon = os.environ["BRAND_ICON"]


def sub(pattern, repl):
    global page
    page, n = re.subn(pattern, lambda m: repl, page, count=1)
    assert n == 1, pattern


sub(r"<title>Bio-Scry</title>", f"<title>{name}</title>")
sub(r'<meta name="description" content="[^"]*">', f'<meta name="description" content="{desc}">')
sub(r'<link rel="icon" href="[^"]*">', f'<link rel="icon" href="brand/{icon}">')
sub(r'<link rel="stylesheet" href="css/app.css">',
    '<link rel="stylesheet" href="css/app.css">\n  <link rel="stylesheet" href="brand/brand.css">')
sub(r'aria-label="Bio-Scry, all samples"', f'aria-label="{name}, all samples"')
sub(r'<span class="brand-name">.*?</span>', f'<span class="brand-name">{name}</span>')
assert "Bio-Scry" not in page and "bioscry" not in page.lower(), "the page still names Bio-Scry"
open(path, "w", encoding="utf-8").write(page)
