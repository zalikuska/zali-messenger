#!/usr/bin/env python3
"""Стиль векторной карты → web/src/modules/geo_styles.js.

Своя схематичная монотонная карта (решение пользователя 2026-12-19): земля, дома и дороги —
оттенки одного нейтрального тона в цвет интерфейса, цветные только вода (реки, озёра, море)
и зелень (леса, газоны, парки). Без значков, без объёмных домов, без закраски кварталов по
назначению; подписи — города и районы, улицы на крупном масштабе, реки и озёра.

Данные — схема OpenMapTiles с OpenFreeMap (наш сервер проксирует `/api/geo/vt|glyphs`).
Адреса в стиле — `zali-geo://`, клиент (geo.js) подставляет прямые https-адреса или свой
протокол. Подписи — `name:ru`, где есть, иначе местное название.

Почему свой, а не liberty: 111 слоёв, объёмные дома и сотни значков стоили кадра при движении,
а подписи-значки всплывали и гасли на каждом сдвиге — карта казалась рваной.

Запуск: `python3 scripts/build_geo_styles.py`; `--check` — сверить файл без записи.
"""
import json
import os
import sys

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
OUT = os.path.join(ROOT, "web", "src", "modules", "geo_styles.js")

NAME = ["coalesce", ["get", "name:ru"], ["get", "name"]]
REGULAR = ["Noto Sans Regular"]
BOLD = ["Noto Sans Bold"]
ITALIC = ["Noto Sans Italic"]

# Светлая — «бумага» темы (фон интерфейса #e7e7e0), тёмная — как интерфейс (#090b0e).
PALETTES = {
    "light": {
        "land": "#ebebe5",
        "building": "#dcdcd4",
        "road_major": "#ffffff",
        "road_minor": "#f8f8f4",
        "road_path": "#d2d2c9",
        "rail": "#c2c2b9",
        "boundary": "#b4b4ab",
        "water": "#aed3ec",
        "waterway": "#93c3e4",
        "wood": "#dee5d4",
        "park": "#cde3ba",
        "label": "#6b6d64",
        "label_strong": "#2c2e27",
        "label_water": "#3f7fae",
        "halo": "#ebebe5",
    },
    "dark": {
        "land": "#111419",
        "building": "#171b21",
        "road_major": "#2b3038",
        "road_minor": "#20242b",
        "road_path": "#262a31",
        "rail": "#2a2e35",
        "boundary": "#3a3f48",
        "water": "#15324a",
        "waterway": "#1d4663",
        "wood": "#131b17",
        "park": "#15291c",
        "label": "#8a8f98",
        "label_strong": "#cfd2d8",
        "label_water": "#5f95c0",
        "halo": "#111419",
    },
}


def ramp(*stops, base=1.5):
    out = ["interpolate", ["exponential", base], ["zoom"]]
    for z, v in stops:
        out += [z, v]
    return out


def classes(*names):
    return ["match", ["get", "class"], list(names), True, False]


def not_tunnel():
    return ["!=", ["get", "brunnel"], "tunnel"]


def tunnel_opacity():
    return ["case", ["==", ["get", "brunnel"], "tunnel"], 0.45, 1]


def style(p):
    layers = [
        {"id": "background", "type": "background", "paint": {"background-color": p["land"]}},
        # Зелень — сдержанно (2026-12-19, «слишком много уходит в лес»): лес — лёгкий оттенок
        # земли, яркие только городские парки и сады. Без слоя `park` (заповедники и ООПТ —
        # многоугольники на целые районы, в Москве ими залит центр) и без газонов, лугов,
        # огородов (`landcover` grass с другими subclass).
        {
            "id": "wood", "type": "fill", "source": "openmaptiles", "source-layer": "landcover",
            "filter": classes("wood"),
            "paint": {"fill-color": p["wood"], "fill-antialias": False},
        },
        {
            "id": "park", "type": "fill", "source": "openmaptiles", "source-layer": "landcover",
            "minzoom": 10,
            "filter": ["all", classes("grass"),
                       ["match", ["get", "subclass"], ["park", "garden", "recreation_ground", "village_green"], True, False]],
            "paint": {"fill-color": p["park"], "fill-antialias": False},
        },
        {
            "id": "water", "type": "fill", "source": "openmaptiles", "source-layer": "water",
            "filter": not_tunnel(),
            "paint": {"fill-color": p["water"]},
        },
        {
            "id": "river", "type": "line", "source": "openmaptiles", "source-layer": "waterway",
            "filter": ["all", not_tunnel(), classes("river", "canal")],
            "layout": {"line-cap": "round", "line-join": "round"},
            "paint": {"line-color": p["waterway"], "line-width": ramp((8, 0.8), (12, 1.6), (16, 5), (19, 12))},
        },
        {
            "id": "stream", "type": "line", "source": "openmaptiles", "source-layer": "waterway",
            "minzoom": 12,
            "filter": ["all", not_tunnel(), classes("stream", "ditch", "drain")],
            "layout": {"line-cap": "round", "line-join": "round"},
            "paint": {"line-color": p["waterway"], "line-width": ramp((12, 0.5), (16, 1.6), (19, 3))},
        },
        {
            "id": "building", "type": "fill", "source": "openmaptiles", "source-layer": "building",
            "minzoom": 14,
            "paint": {
                "fill-color": p["building"],
                "fill-opacity": ramp((14, 0), (15, 1), base=1),
                "fill-antialias": False,
            },
        },
        {
            "id": "path", "type": "line", "source": "openmaptiles", "source-layer": "transportation",
            "minzoom": 15,
            "filter": classes("path"),
            "paint": {
                "line-color": p["road_path"],
                "line-width": ramp((15, 0.6), (19, 1.6)),
                "line-dasharray": [2, 1.5],
                "line-opacity": tunnel_opacity(),
            },
        },
        {
            "id": "rail", "type": "line", "source": "openmaptiles", "source-layer": "transportation",
            "minzoom": 11,
            "filter": classes("rail", "transit"),
            "paint": {
                "line-color": p["rail"],
                "line-width": ramp((11, 0.6), (16, 1.4), (19, 2.4)),
                "line-dasharray": [3, 2],
                "line-opacity": tunnel_opacity(),
            },
        },
        {
            "id": "road-minor", "type": "line", "source": "openmaptiles", "source-layer": "transportation",
            "minzoom": 12,
            "filter": classes("minor", "service", "track"),
            "layout": {"line-cap": "round", "line-join": "round"},
            "paint": {
                "line-color": p["road_minor"],
                "line-width": ramp((12, 0.5), (14, 1.4), (16, 4), (19, 14)),
                "line-opacity": tunnel_opacity(),
            },
        },
        {
            "id": "road-mid", "type": "line", "source": "openmaptiles", "source-layer": "transportation",
            "minzoom": 9,
            "filter": classes("secondary", "tertiary"),
            "layout": {"line-cap": "round", "line-join": "round"},
            "paint": {
                "line-color": p["road_major"],
                "line-width": ramp((9, 0.6), (12, 1.4), (15, 4.5), (19, 18)),
                "line-opacity": tunnel_opacity(),
            },
        },
        {
            "id": "road-major", "type": "line", "source": "openmaptiles", "source-layer": "transportation",
            "minzoom": 5,
            "filter": classes("motorway", "trunk", "primary"),
            "layout": {"line-cap": "round", "line-join": "round"},
            "paint": {
                "line-color": p["road_major"],
                "line-width": ramp((5, 0.6), (9, 1.4), (12, 2.4), (15, 6), (19, 22)),
                "line-opacity": tunnel_opacity(),
            },
        },
        {
            "id": "boundary", "type": "line", "source": "openmaptiles", "source-layer": "boundary",
            "filter": ["all", ["<=", ["get", "admin_level"], 4], ["!=", ["get", "maritime"], 1]],
            "paint": {
                "line-color": p["boundary"],
                "line-width": ["case", ["==", ["get", "admin_level"], 2], 1.2, 0.7],
                "line-dasharray": [4, 2],
            },
        },
        # ---- Подписи ----
        {
            "id": "label-river", "type": "symbol", "source": "openmaptiles", "source-layer": "waterway",
            "minzoom": 12,
            "filter": classes("river", "canal"),
            "layout": {
                "text-field": NAME, "text-font": ITALIC, "symbol-placement": "line",
                "text-size": ramp((12, 10), (17, 13), base=1), "symbol-spacing": 400,
                "text-letter-spacing": 0.08,
            },
            "paint": {"text-color": p["label_water"], "text-halo-color": p["water"], "text-halo-width": 1},
        },
        {
            "id": "label-water", "type": "symbol", "source": "openmaptiles", "source-layer": "water_name",
            "filter": ["==", ["geometry-type"], "Point"],
            "layout": {
                "text-field": NAME, "text-font": ITALIC,
                "text-size": ramp((6, 10), (14, 13), base=1), "text-max-width": 7,
                "text-letter-spacing": 0.06,
            },
            "paint": {"text-color": p["label_water"], "text-halo-color": p["water"], "text-halo-width": 1},
        },
        {
            "id": "label-road", "type": "symbol", "source": "openmaptiles", "source-layer": "transportation_name",
            "minzoom": 14,
            "filter": classes("motorway", "trunk", "primary", "secondary", "tertiary", "minor"),
            "layout": {
                "text-field": NAME, "text-font": REGULAR, "symbol-placement": "line",
                "text-size": ramp((14, 10), (18, 12.5), base=1), "symbol-spacing": 350,
            },
            "paint": {"text-color": p["label"], "text-halo-color": p["halo"], "text-halo-width": 1.4},
        },
        {
            "id": "label-district", "type": "symbol", "source": "openmaptiles", "source-layer": "place",
            "minzoom": 11, "maxzoom": 16,
            "filter": classes("suburb", "quarter", "neighbourhood"),
            "layout": {
                "text-field": NAME, "text-font": REGULAR, "text-transform": "uppercase",
                "text-size": ramp((11, 9.5), (15, 11.5), base=1), "text-letter-spacing": 0.12,
                "text-max-width": 8,
            },
            "paint": {"text-color": p["label"], "text-halo-color": p["halo"], "text-halo-width": 1.4},
        },
        {
            "id": "label-village", "type": "symbol", "source": "openmaptiles", "source-layer": "place",
            "minzoom": 10,
            "filter": classes("village", "hamlet"),
            "layout": {"text-field": NAME, "text-font": REGULAR, "text-size": ramp((10, 10.5), (15, 13), base=1), "text-max-width": 8},
            "paint": {"text-color": p["label"], "text-halo-color": p["halo"], "text-halo-width": 1.4},
        },
        {
            "id": "label-town", "type": "symbol", "source": "openmaptiles", "source-layer": "place",
            "minzoom": 7,
            "filter": classes("town"),
            "layout": {"text-field": NAME, "text-font": REGULAR, "text-size": ramp((7, 11), (14, 15), base=1), "text-max-width": 8},
            "paint": {"text-color": p["label_strong"], "text-halo-color": p["halo"], "text-halo-width": 1.4},
        },
        {
            "id": "label-city", "type": "symbol", "source": "openmaptiles", "source-layer": "place",
            "minzoom": 3, "maxzoom": 15,
            "filter": classes("city"),
            "layout": {
                "text-field": NAME, "text-font": BOLD,
                "text-size": ramp((4, 11), (8, 14), (13, 20), base=1), "text-max-width": 8,
            },
            "paint": {"text-color": p["label_strong"], "text-halo-color": p["halo"], "text-halo-width": 1.6},
        },
        {
            "id": "label-country", "type": "symbol", "source": "openmaptiles", "source-layer": "place",
            "maxzoom": 7,
            "filter": classes("country"),
            "layout": {
                "text-field": NAME, "text-font": BOLD, "text-transform": "uppercase",
                "text-size": ramp((2, 10), (6, 14), base=1), "text-letter-spacing": 0.1, "text-max-width": 8,
            },
            "paint": {"text-color": p["label"], "text-halo-color": p["halo"], "text-halo-width": 1.4},
        },
    ]
    return {
        "version": 8,
        "name": "zali-schematic",
        "sources": {
            "openmaptiles": {
                "type": "vector",
                "tiles": ["zali-geo://vt/{z}/{x}/{y}.pbf"],
                "minzoom": 0,
                "maxzoom": 14,
            }
        },
        "glyphs": "zali-geo://glyphs/{fontstack}/{range}.pbf",
        "layers": layers,
    }


def render():
    styles = {key: style(p) for key, p in PALETTES.items()}
    body = json.dumps(styles, ensure_ascii=False, separators=(",", ":"))
    return (
        "// Сгенерировано scripts/build_geo_styles.py — не править руками.\n"
        "// Своя схематичная карта; данные © участники OpenStreetMap, схема © OpenMapTiles, тайлы — OpenFreeMap.\n"
        f"window.ZaliGeoStyles = {body};\n"
    )


def main():
    text = render()
    if "--check" in sys.argv:
        with open(OUT, encoding="utf-8") as f:
            same = f.read() == text
        print("geo_styles.js: совпадает" if same else "geo_styles.js: отличается от генератора")
        sys.exit(0 if same else 1)
    with open(OUT, "w", encoding="utf-8") as f:
        f.write(text)
    print(f"geo_styles.js: {len(text)} байт")


if __name__ == "__main__":
    main()
