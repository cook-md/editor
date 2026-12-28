// *****************************************************************************
// Copyright (C) 2024-2026 cook.md and contributors
//
// SPDX-License-Identifier: AGPL-3.0-only WITH LicenseRef-cooklang-theia-linking-exception
//
// This program is free software: you can redistribute it and/or modify it
// under the terms of the GNU Affero General Public License version 3 as
// published by the Free Software Foundation, with the linking exception
// documented in NOTICE.md.
//
// See LICENSE-AGPL for the full license text.
// *****************************************************************************

/* eslint-disable max-len */

/**
 * Jinja body of the built-in nutrition report: everything after the `spec`
 * block that `buildNutritionReportTemplate` writes in front of it.
 *
 * It reads `spec` (standard, tolerance, meals per day, targets, limits, checks
 * and the `digest` switch) and produces either an HTML page for the Report tab
 * or, with `spec.digest`, a short plain-text summary. A meal plan is shown as
 * the average per person per day; a recipe as one serving against one meal.
 *
 * The nutrition service accepts a limited number of ingredient lines per
 * request, so a long list is sent in parts and summed in the template.
 */
export const NUTRITION_REPORT_BODY = `{%- set is_plan = plan is defined -%}
{%- set ings = plan.all_ingredients if is_plan else ingredients -%}
{#- The nutrition service takes at most 500 lines per request: a longer list is sent in parts and summed here. -#}
{%- set acc = namespace(totals=[], items=[], failures=[], conf=[]) -%}
{%- for part in (ings | batch(500)) -%}
{%- set agg = aggregate_nutrition(part) -%}
{%- set acc.totals = acc.totals + [agg.totals] -%}
{%- set acc.items = acc.items + (agg["items"] | list) -%}
{%- set acc.failures = acc.failures + (agg.failures | list) -%}
{%- if agg.totals.confidence_weighted is defined and agg.totals.confidence_weighted -%}{%- set acc.conf = acc.conf + [agg.totals.confidence_weighted] -%}{%- endif -%}
{%- endfor -%}
{%- set confidence = "estimated" if "estimated" in acc.conf else ("partial" if "partial" in acc.conf else (acc.conf[0] if acc.conf else "unknown")) -%}
{%- set overrides = spec.targets if spec.targets is defined else {} -%}
{%- set limits = spec.limits if spec.limits is defined else [] -%}
{%- if is_plan -%}
{#- A day is a section with a date or "day" in its header (Day 1, Monday). Snacks, Batch Prep etc. still count toward the totals. Falls back to every section when none look like days. -#}
{%- set dns = namespace(n=0) -%}{%- for d in plan.days -%}{%- if (d.date is defined and d.date) or (d.name is defined and d.name and "day" in (d.name | lower)) -%}{%- set dns.n = dns.n + 1 -%}{%- endif -%}{%- endfor -%}
{%- set days = dns.n if dns.n > 0 else ((plan.days | length) if (plan.days | length) > 0 else 1) -%}
{%- set people = plan.servings if (plan.servings is defined and plan.servings is not none and plan.servings is number and plan.servings >= 1) else 1 -%}
{%- set servings_known = true -%}
{#- Totals cover the whole plan for everyone: divide by people and days, compare with one day. -#}
{%- set divisor = people * days -%}
{%- set target_factor = 1 -%}
{%- else -%}
{%- set days = 1 -%}
{%- set sv = metadata.servings if (metadata is defined and metadata.servings is defined) else none -%}
{%- set servings_known = sv is number and sv >= 1 -%}
{%- set people = sv if servings_known else 1 -%}
{#- One serving, compared with one meal of the day. -#}
{%- set divisor = people -%}
{%- set target_factor = 1 / spec.mealsPerDay -%}
{%- endif -%}
{%- set em = namespace(p=0, c=0, f=0) -%}
{%- for t in acc.totals -%}{%- set em.p = em.p + t.macros.protein_g -%}{%- set em.c = em.c + t.macros.carb_g -%}{%- set em.f = em.f + t.macros.fat_g -%}{%- endfor -%}
{%- set energy_from_macros = em.p * 4 + em.c * 4 + em.f * 9 -%}
{%- set ns = namespace(rows=[], met=0, counted=0) -%}
{%- for check in spec.checks -%}
{%- set rv = namespace(v=0) -%}
{%- for t in acc.totals -%}
{%- if check.key in ["kcal", "protein_g", "carb_g", "fat_g", "fiber_g", "sugar_g", "sat_fat_g"] -%}
{%- set part_v = t.macros[check.key] -%}
{%- else -%}
{%- set part_v = t.micros[check.key] -%}
{%- if part_v is undefined and t.vitamins is defined -%}{%- set part_v = t.vitamins[check.key] -%}{%- endif -%}
{%- endif -%}
{%- if part_v is defined and part_v is not none -%}{%- set rv.v = rv.v + part_v -%}{%- endif -%}
{%- endfor -%}
{%- set raw = rv.v -%}
{%- if check.kind == "macroPercent" -%}
{%- set share = (raw * check.factor / energy_from_macros * 100) if energy_from_macros > 0 else 0 -%}
{%- set lo = check.band[0] -%}
{%- set hi = check.band[1] -%}
{%- set ok = share >= lo and share <= hi -%}
{%- set ns.rows = ns.rows + [{"key": check.key, "label": check.label, "kind": check.kind, "unit": check.unit, "actual": share, "target": 0, "lo": lo, "hi": hi, "percent": share, "ok": ok, "skipped": false}] -%}
{%- set ns.counted = ns.counted + 1 -%}
{%- if ok -%}{%- set ns.met = ns.met + 1 -%}{%- endif -%}
{%- else -%}
{%- set daily = overrides[check.key] if overrides[check.key] is defined else reference_intake(check.key, spec.standard) -%}
{%- set actual = raw / divisor -%}
{%- if daily is undefined or daily is none or daily <= 0 -%}
{%- set ns.rows = ns.rows + [{"key": check.key, "label": check.label, "kind": check.kind, "unit": check.unit, "actual": actual, "target": 0, "lo": 0, "hi": 0, "percent": 0, "ok": false, "skipped": true}] -%}
{%- else -%}
{%- set target = daily * target_factor -%}
{%- set percent = actual / target * 100 -%}
{#- Judge the figure the reader sees: 79.6 % is shown as 80 % and passes an 80 % floor. -#}
{%- set shown = percent | round -%}
{%- set kind = "cap" if check.key in limits else check.kind -%}
{%- if kind == "cap" -%}
{%- set ok = shown <= 100 -%}
{%- elif kind == "energy" -%}
{%- set ok = shown >= 100 - spec.tol and shown <= 100 + spec.tol -%}
{%- elif kind == "max" -%}
{%- set ok = shown <= 100 + spec.tol -%}
{%- else -%}
{%- set ok = shown >= 100 - spec.tol -%}
{%- endif -%}
{%- set ns.rows = ns.rows + [{"key": check.key, "label": check.label, "kind": ("max" if kind == "cap" else check.kind), "unit": check.unit, "actual": actual, "target": target, "lo": 0, "hi": 0, "percent": percent, "ok": ok, "skipped": false}] -%}
{%- set ns.counted = ns.counted + 1 -%}
{%- if ok -%}{%- set ns.met = ns.met + 1 -%}{%- endif -%}
{%- endif -%}
{%- endif -%}
{%- endfor -%}
{%- set ph = namespace(names=[]) -%}
{%- for item in acc.items -%}
{%- set hit = namespace(value=false) -%}
{%- if item.warnings is defined and item.warnings -%}
{%- for warning in item.warnings -%}
{%- if (warning is string and warning == "nutrition_placeholder") or (warning is mapping and warning.code == "nutrition_placeholder") -%}{%- set hit.value = true -%}{%- endif -%}
{%- endfor -%}
{%- endif -%}
{%- if hit.value -%}{%- set ph.names = ph.names + [item.ingredient] -%}{%- endif -%}
{%- endfor -%}
{%- set failed = namespace(unknown=[], unweighed=[]) -%}
{%- for failure in acc.failures -%}
{%- if failure.error is defined and failure.error and failure.error.code in ["unit_required", "unknown_unit", "density_unavailable"] -%}
{%- set failed.unweighed = failed.unweighed + [failure.ingredient] -%}
{%- else -%}
{%- set failed.unknown = failed.unknown + [failure.ingredient] -%}
{%- endif -%}
{%- endfor -%}
{%- set unmatched = (failed.unknown + ph.names) | unique | list -%}
{%- set unweighed = failed.unweighed | unique | list -%}
{%- set matched = (acc.items | length) - (ph.names | length) -%}
{%- set total = (acc.items | length) + (acc.failures | length) -%}
{%- set missing = (plan.missing_recipes | map(attribute="name") | list) if is_plan else [] -%}
{#- Asked for by servings, but with no servings number: the whole recipe is counted for each serving. -#}
{%- set no_servings = plan.recipes_without_servings if (is_plan and plan.recipes_without_servings is defined) else [] -%}
{%- set withheld = total == 0 or (matched / total) < 0.7 or (missing | length) > 0 or (no_servings | length) > 0 or ns.counted == 0 -%}
{%- set unit_label = "per day" if is_plan else ("per serving" if servings_known else "whole recipe") -%}
{%- set title = (metadata.title if (metadata is defined and metadata.title is defined and metadata.title) else ("Meal plan" if is_plan else "Recipe")) -%}
{%- if spec.digest is defined and spec.digest -%}
Nutrition report: {{ title }}
{% if is_plan -%}
Average per person per day over {{ days }} day{{ "s" if days != 1 else "" }} for {{ people }} {{ "person" if people == 1 else "people" }}{% if plan.start_date is defined and plan.start_date and plan.end_date is defined and plan.end_date and plan.start_date != plan.end_date %} ({{ plan.start_date }} to {{ plan.end_date }}){% endif %}.
{%- elif servings_known -%}
Per serving ({{ people }} serving{{ "s" if people != 1 else "" }}), compared with one meal (1/{{ spec.mealsPerDay }} of a day).
{%- else -%}
Whole recipe (no servings number in frontmatter), compared with one meal (1/{{ spec.mealsPerDay }} of a day).
{%- endif %} {{ spec.standard | upper }} daily values, tolerance ±{{ spec.tol }} %.
{% if withheld -%}
Verdict withheld: {% if (missing | length) > 0 %}{{ missing | length }} referenced recipe{{ "s" if (missing | length) != 1 else "" }} could not be found, so the figures undercount{% elif total == 0 %}no ingredients could be evaluated{% elif (no_servings | length) > 0 %}these recipes have no servings number, so each serving counts as the whole recipe and the figures are too high: {{ no_servings | join(", ") }}. Add servings to their frontmatter{% elif ns.counted == 0 %}no check has a daily value in this standard{% else %}only {{ matched }} of {{ total }} ingredients matched the nutrition database{% endif %}. The figures are for reference.
{%- else -%}
Targets met: {{ ns.met }} of {{ ns.counted }}.
{%- endif %}
Ingredients matched: {{ matched }} of {{ total }} ({{ confidence }}).
{% for row in ns.rows -%}
{%- if row.kind == "macroPercent" -%}
{{ row.label }} share of energy: {{ row.percent | round | int }} % (range {{ row.lo | round | int }}-{{ row.hi | round | int }}), {{ "ok" if row.ok else "outside range" }}
{% elif row.skipped -%}
{{ row.label }}: {{ (row.actual | round | int) if row.actual >= 100 else ((row.actual * 1.0) | round(1)) }} {{ row.unit }}, no daily value
{% else -%}
{{ row.label }}{% if row.kind == "max" %} (limit){% endif %}: {{ (row.actual | round | int) if row.actual >= 100 else ((row.actual * 1.0) | round(1)) }} {{ row.unit }}, {{ row.percent | round | int }} % of {{ (row.target | round | int) if row.target >= 100 else ((row.target * 1.0) | round(1)) }} {{ row.unit }}, {{ "ok" if row.ok else ("over limit" if row.kind == "max" else ("above target" if row.percent > 100 else "below target")) }}
{% endif -%}
{%- endfor -%}
{%- if (unmatched | length) > 0 %}Not matched: {{ unmatched | join(", ") }}
{% endif -%}
{%- if (unweighed | length) > 0 %}Found, but the amount has no weight (write it in grams): {{ unweighed | join(", ") }}
{% endif -%}
{%- if (missing | length) > 0 %}Recipes not found: {{ missing | join(", ") }}
{% endif -%}
{%- if is_plan %}Counted: every linked recipe at the servings written, plus ingredients written in the plan; a section without a date counts once for the whole plan. Not counted: plain-text lines and changes described in notes.
{% endif -%}
{%- else -%}
<section class="cooknutrition">
<style>
.cooknutrition{color:var(--theia-foreground,#1f2328);max-width:920px;line-height:1.45;font-family:var(--theia-ui-font-family,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif)}
.cooknutrition h1{font-size:1.5em;margin:0 0 .2em}
.cooknutrition h2{font-size:1.15em;margin:1.6em 0 .5em}
.cooknutrition .period,.cooknutrition .muted{color:var(--theia-descriptionForeground,#656d76)}
.cooknutrition .notice{border-left:4px solid var(--theia-charts-yellow,#bf8700);padding:6px 10px;margin:1em 0;background:var(--theia-editorWidget-background,#f6f8fa)}
.cooknutrition .tiles{display:flex;gap:12px;flex-wrap:wrap;margin:1em 0}
.cooknutrition .tile{border:1px solid var(--theia-editorWidget-border,#d0d7de);border-radius:8px;padding:10px 14px;flex:1 1 130px}
.cooknutrition .tile .big{font-size:1.6em;font-weight:600}
.cooknutrition .tile .big small{font-size:.55em;font-weight:400}
.cooknutrition .ok{color:var(--theia-charts-green,#1a7f37)}
.cooknutrition .bad{color:var(--theia-charts-red,#cf222e)}
.cooknutrition table{border-collapse:collapse;width:100%}
.cooknutrition th,.cooknutrition td{padding:4px 8px;text-align:left;border-bottom:1px solid var(--theia-editorWidget-border,#d0d7de);vertical-align:middle}
.cooknutrition th{font-size:.8em;text-transform:uppercase;letter-spacing:.04em;color:var(--theia-descriptionForeground,#656d76);font-weight:600}
.cooknutrition td.num,.cooknutrition th.num{text-align:right;white-space:nowrap}
.cooknutrition .legend span{display:inline-block;margin-right:14px}
.cooknutrition .swatch{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:4px;vertical-align:middle}
.cooknutrition ul{margin:.3em 0 0 1.2em}
.cooknutrition svg{max-width:100%;height:auto}
</style>
<h1>Nutrition · {{ title | escape }}</h1>
<p class="period">
{%- if is_plan -%}
Average per person per day · {{ days }} day{{ "s" if days != 1 else "" }} · {{ people }} {{ "person" if people == 1 else "people" }}{% if plan.start_date is defined and plan.start_date and plan.end_date is defined and plan.end_date and plan.start_date != plan.end_date %} · {{ plan.start_date | escape }} to {{ plan.end_date | escape }}{% endif %}
{%- else -%}
{%- if servings_known -%}Per serving ({{ people }} serving{{ "s" if people != 1 else "" }}){%- else -%}Whole recipe (no servings number in frontmatter){%- endif %} · one meal = 1/{{ spec.mealsPerDay }} of a day
{%- endif %}
 · {{ spec.standard | upper | escape }} daily values · tolerance ±{{ spec.tol }} %</p>
{%- if withheld %}
<div class="notice"><strong>Verdict withheld.</strong>
{%- if (missing | length) > 0 %} {{ missing | length }} referenced recipe{{ "s" if (missing | length) != 1 else "" }} could not be found, so the figures undercount.
{%- elif total == 0 %} No ingredients could be evaluated.
{%- elif (no_servings | length) > 0 %} These recipes have no <code>servings:</code>, so each serving counts as the whole recipe and the figures are too high: {% for name in no_servings %}{{ name | escape }}{{ ", " if not loop.last else "" }}{% endfor %}. Add <code>servings:</code> to them.
{%- elif ns.counted == 0 %} No check has a daily value in this standard.
{%- else %} Only {{ matched }} of {{ total }} ingredients matched the nutrition database.{% endif %}
 The figures below are shown for reference.</div>
{%- endif %}
<div class="tiles">
{%- if not withheld %}
<div class="tile"><div class="muted">Targets met</div><div class="big">{{ ns.met }} / {{ ns.counted }}</div></div>
{%- else %}
<div class="tile"><div class="muted">Verdict</div><div class="big">?</div></div>
{%- endif %}
{%- for row in ns.rows %}{% if row.key == "kcal" %}
<div class="tile"><div class="muted">Energy {{ unit_label }}</div><div class="big{% if not withheld and not row.skipped %} {{ "ok" if row.ok else "bad" }}{% endif %}">{{ row.actual | round | int }} <small>kcal</small></div>{% if not row.skipped %}<div class="muted">{{ row.percent | round | int }} % of {{ row.target | round | int }} kcal</div>{% endif %}</div>
{%- elif row.kind != "macroPercent" and row.key in ["protein_g", "fiber_g"] %}
<div class="tile"><div class="muted">{{ row.label | escape }} {{ unit_label }}</div><div class="big{% if not withheld and not row.skipped %} {{ "ok" if row.ok else "bad" }}{% endif %}">{{ row.actual | round | int }} <small>g</small></div>{% if not row.skipped %}<div class="muted">{{ row.percent | round | int }} % of {{ row.target | round | int }} g</div>{% endif %}</div>
{%- endif %}{% endfor %}
<div class="tile"><div class="muted">Data</div><div class="big">{{ matched }} / {{ total }}</div><div class="muted">ingredients matched · {{ confidence | escape }}</div></div>
</div>

<h2>Macro split</h2>
{%- set sb = namespace(x=0) %}
<svg width="600" height="18" viewBox="0 0 600 18" role="img" aria-label="Share of energy from protein, carbohydrate and fat">
{%- for row in ns.rows %}{% if row.kind == "macroPercent" %}
{%- set w = row.percent / 100 * 600 %}
<rect x="{{ sb.x | round(1) }}" y="0" width="{{ w | round(1) }}" height="18" fill="{{ "var(--theia-charts-blue,#0969da)" if row.key == "protein_g" else ("var(--theia-charts-orange,#e8a87c)" if row.key == "carb_g" else "var(--theia-charts-purple,#8250df)") }}"></rect>
{%- set sb.x = sb.x + w %}
{%- endif %}{% endfor %}
</svg>
<p class="legend">
{%- for row in ns.rows %}{% if row.kind == "macroPercent" %}
<span><i class="swatch" style="background:{{ "var(--theia-charts-blue,#0969da)" if row.key == "protein_g" else ("var(--theia-charts-orange,#e8a87c)" if row.key == "carb_g" else "var(--theia-charts-purple,#8250df)") }}"></i>{{ row.label | escape }} {{ row.percent | round | int }} % <span class="muted">({{ row.lo | round | int }}–{{ row.hi | round | int }})</span> <span class="{{ "ok" if row.ok else "bad" }}">{{ "✓" if row.ok else "✗" }}</span></span>
{%- endif %}{% endfor %}
</p>

<h2>Nutrients</h2>
<table>
<thead><tr><th>Nutrient</th><th class="num">{{ unit_label | capitalize }}</th><th class="num">Target</th><th>% of target</th><th class="num"></th></tr></thead>
<tbody>
{%- for row in ns.rows %}{% if row.kind != "macroPercent" %}
<tr>
<td>{{ row.label | escape }}{% if row.kind == "max" %} <span class="muted">(limit)</span>{% endif %}</td>
<td class="num">{{ (row.actual | round | int) if row.actual >= 100 else ((row.actual * 1.0) | round(1)) }} {{ row.unit | escape }}</td>
{%- if row.skipped %}
<td class="num muted">no daily value</td><td></td><td></td>
{%- else %}
<td class="num">{{ (row.target | round | int) if row.target >= 100 else ((row.target * 1.0) | round(1)) }} {{ row.unit | escape }}</td>
<td><svg width="220" height="12" viewBox="0 0 220 12"><rect width="220" height="12" rx="3" fill="var(--theia-editorWidget-border,#d0d7de)"></rect><rect width="{{ (([row.percent, 150] | min) / 150 * 220) | round(1) }}" height="12" rx="3" fill="{{ "var(--theia-charts-green,#1a7f37)" if row.ok else "var(--theia-charts-red,#cf222e)" }}"></rect><line x1="146.7" y1="0" x2="146.7" y2="12" stroke="var(--theia-foreground,#1f2328)" stroke-dasharray="2 2"></line></svg></td>
<td class="num {{ "ok" if row.ok else "bad" }}">{{ row.percent | round | int }} %</td>
{%- endif %}
</tr>
{%- endif %}{% endfor %}
</tbody>
</table>

<h2>Could not check</h2>
{%- if total == 0 and (missing | length) == 0 %}
<p class="muted">Nothing to check: no ingredients with @ were found.</p>
{%- elif (unmatched | length) == 0 and (unweighed | length) == 0 and (missing | length) == 0 %}
<p class="muted">Everything was matched.</p>
{%- else %}
{%- if (unmatched | length) > 0 %}
<p>Ingredients the nutrition service could not match:</p>
<ul>{% for name in unmatched %}<li>{{ name | escape }}</li>{% endfor %}</ul>
{%- endif %}
{%- if (unweighed | length) > 0 %}
<p>Found, but the amount has no weight. Write it in grams to count it:</p>
<ul>{% for name in unweighed %}<li>{{ name | escape }}</li>{% endfor %}</ul>
{%- endif %}
{%- if (missing | length) > 0 %}
<p>Recipes referenced by the plan but not found:</p>
<ul>{% for name in missing %}<li>{{ name | escape }}</li>{% endfor %}</ul>
{%- endif %}
{%- endif %}
{%- for row in ns.rows %}{% if row.skipped %}
<p class="muted">No daily value for {{ row.label | escape }} ({{ row.key | escape }}) in the {{ spec.standard | upper | escape }} table.</p>
{%- endif %}{% endfor %}

{%- if is_plan %}
<p class="muted">Counts every recipe the plan links to, at the servings written, and the ingredients written in the plan, then divides by {{ people }} {{ "person" if people == 1 else "people" }} and {{ days }} day{{ "s" if days != 1 else "" }}. A section without a date, such as Snacks, is counted once for the whole plan. Plain-text lines and changes described in notes add nothing.</p>
{%- endif %}
<p class="muted">Estimates from the cook.md nutrition service. Generic adult daily values, not personal medical advice.</p>
</section>
{%- endif -%}
`;
