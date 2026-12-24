"""Offline tests: synthetic Pillow PNGs, mocked urlopen and blocked sockets."""

import contextlib
import http.client
import io
import json
import re
import signal
import socket
import sqlite3
import tempfile
import threading
import unittest
from email.message import Message
from pathlib import Path
from unittest import mock
from urllib.error import HTTPError, URLError

from PIL import Image, ImageDraw

from arasaac import check_arasaac, db, demo_review, index_arasaac, match_arasaac, review_arasaac
from arasaac.fingerprint import dhash_hex, fingerprint, hamming, normalize, thumb_mae

_real_connect = socket.socket.connect
_network_block = mock.patch.object(socket.socket, "connect", side_effect=AssertionError("network access"))


def setUpModule():
    _network_block.start()


def tearDownModule():
    _network_block.stop()


def png(shape, size=300, pad=0, mode="RGBA"):
    """Draw a shape on a transparent canvas, scaled to `size` with `pad` extra margin."""
    image = Image.new("RGBA", (300, 300), (0, 0, 0, 0))
    draw = ImageDraw.Draw(image)
    black = (0, 0, 0, 255)
    if shape == "circle":
        draw.ellipse((40, 40, 260, 260), outline=black, width=24)
    elif shape == "bars":
        for left in (30, 130, 230):
            draw.rectangle((left, 30, left + 40, 270), fill=black)
    elif shape == "triangle":
        draw.polygon(((150, 30), (270, 270), (30, 270)), fill=black)
    elif shape == "corner":
        draw.rectangle((30, 30, 270, 90), fill=black)
        draw.rectangle((30, 30, 90, 270), fill=black)
    elif shape == "steps":
        for step in range(5):
            draw.rectangle((30 + step * 48, 222 - step * 48, 78 + step * 48, 270), fill=black)
    image = image.resize((size, size), Image.Resampling.LANCZOS)
    canvas = Image.new("RGBA", (size + 2 * pad, size + 2 * pad), (0, 0, 0, 0))
    canvas.paste(image, (pad, pad))
    if mode == "RGB":
        flat = Image.new("RGBA", canvas.size, "white")
        flat.alpha_composite(canvas)
        canvas = flat.convert("RGB")
    buffer = io.BytesIO()
    canvas.save(buffer, "PNG")
    return buffer.getvalue()


class FakeResponse(io.BytesIO):
    def __init__(self, body, headers=None, status=200):
        super().__init__(body)
        self.status = status
        self.headers = headers or {}


class FakeArasaac:
    """Replacement for urlopen that serves an in-memory catalog."""

    def __init__(self, shapes):
        self.images = {pictogram_id: png(shape) for pictogram_id, shape in shapes.items()}
        self.updated = {pictogram_id: "2024-01-01" for pictogram_id in shapes}
        self.etag = '"v1"'
        self.requests = []
        self.failures = {}
        self._lock = threading.Lock()

    def catalog(self, locale):
        return [{
            "_id": pictogram_id, "lastUpdated": updated, "skin": pictogram_id == 1, "hair": False,
            "schematic": False,
            "keywords": [
                {"keyword": f"{locale}-{pictogram_id}", "plural": "many", "type": 2, "meaning": "first"},
                {"keyword": f"{locale}-{pictogram_id}-synonym", "type": 2},
            ],
        } for pictogram_id, updated in self.updated.items()]

    def __call__(self, request, timeout):
        url = request.full_url
        with self._lock:
            self.requests.append(request)
            if self.failures.get(url):
                raise self.failures[url].pop(0)
        if url.startswith("https://api.arasaac.org/api/pictograms/all/"):
            if request.get_header("If-none-match") == self.etag:
                raise HTTPError(url, 304, "Not Modified", Message(), None)
            body = json.dumps(self.catalog(url.rsplit("/", 1)[1])).encode()
            return FakeResponse(body, {"ETag": self.etag, "Last-Modified": "Mon, 01 Jan 2024 00:00:00 GMT"})
        found = re.fullmatch(r"https://static\.arasaac\.org/pictograms/(\d+)/\1_300\.png", url)
        if not found:
            raise AssertionError(f"Unexpected URL: {url}")
        return FakeResponse(self.images[int(found.group(1))])

    def image_requests(self):
        return [r.full_url for r in self.requests if "static.arasaac.org" in r.full_url]


class TempDirTestCase(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name).resolve()
        self.db_path = self.root / "index.sqlite"
        quiet = contextlib.redirect_stderr(io.StringIO())
        quiet.__enter__()
        self.addCleanup(quiet.__exit__, None, None, None)

    def index(self, server, *extra, langs="en,es"):
        with mock.patch.object(index_arasaac, "urlopen", server):
            return index_arasaac.main(["--db", str(self.db_path), "--langs", langs, "--delay", "0", *extra])

    def query(self, sql):
        with contextlib.closing(sqlite3.connect(self.db_path)) as connection:
            return connection.execute(sql).fetchall()


class FingerprintTests(unittest.TestCase):
    def test_normalization_crops_and_pads_on_white(self):
        image = Image.new("RGBA", (100, 80), (0, 0, 0, 0))
        ImageDraw.Draw(image).rectangle((10, 20, 49, 39), fill=(0, 0, 0, 255))
        normalized, blank = normalize(image)
        self.assertFalse(blank)
        self.assertEqual((normalized.mode, normalized.size), ("L", (40, 40)))
        self.assertEqual([normalized.getpixel((0, y)) for y in (0, 10, 29, 30)], [255, 0, 0, 255])

    def test_near_white_and_transparent_images_are_blank(self):
        for color in ((250, 250, 250, 255), (0, 0, 0, 0)):
            self.assertTrue(normalize(Image.new("RGBA", (20, 20), color))[1])

    def test_dhash_hex_keeps_bit_63(self):
        gradient = Image.new("L", (9, 8))
        gradient.putdata([255 - column * 20 for _ in range(8) for column in range(9)])
        value = dhash_hex(gradient)
        self.assertEqual(value, "f" * 16)
        self.assertEqual(hamming(value, "0" * 16), 64)
        self.assertEqual(hamming("8000000000000000", "0000000000000000"), 1)

    def test_fingerprint_is_stable_across_size_padding_and_mode(self):
        original = fingerprint(png("triangle"))
        self.assertEqual(len(original.thumb), 256)
        self.assertRegex(original.dhash, r"^[0-9a-f]{16}$")
        for variant in (png("triangle", size=180), png("triangle", pad=70), png("triangle", mode="RGB")):
            other = fingerprint(variant)
            self.assertLessEqual(hamming(original.dhash, other.dhash), 6)
            self.assertLessEqual(thumb_mae(original.thumb, other.thumb), 6)


class IndexerTests(TempDirTestCase):
    def test_indexes_metadata_and_images_without_saving_them(self):
        server = FakeArasaac({1: "circle", 2: "bars"})
        self.assertEqual(self.index(server), 0)
        self.assertEqual(self.query("SELECT id, has_skin, length(thumb) FROM pictograms ORDER BY id"),
                         [(1, 1, 256), (2, 0, 256)])
        self.assertEqual(
            self.query("SELECT keyword, plural, position, meaning FROM pictogram_keywords "
                       "WHERE pictogram_id = 1 AND locale = 'es' ORDER BY position"),
            [("es-1", "many", 0, "first"), ("es-1-synonym", None, 1, None)],
        )
        self.assertEqual(self.query("SELECT locale, etag, license, schema_version FROM meta ORDER BY locale"),
                         [("en", '"v1"', "CC BY-NC-SA", 2), ("es", '"v1"', "CC BY-NC-SA", 2)])
        self.assertEqual(list(self.root.rglob("*.png")), [])
        self.assertTrue(all("non-commercial" in r.get_header("User-agent") for r in server.requests))

    def test_not_modified_skips_downloads_and_force_refetches(self):
        server = FakeArasaac({1: "circle", 2: "bars"})
        self.index(server)
        server.requests.clear()
        self.assertEqual(self.index(server), 0)
        self.assertEqual(server.image_requests(), [])
        self.assertEqual(server.requests[0].get_header("If-none-match"), '"v1"')
        self.assertEqual(server.requests[0].get_header("If-modified-since"), "Mon, 01 Jan 2024 00:00:00 GMT")

        server.requests.clear()
        self.assertEqual(self.index(server, "--force"), 0)
        self.assertEqual(len(server.image_requests()), 2)
        self.assertIsNone(server.requests[0].get_header("If-none-match"))

    def test_incremental_update_fetches_changes_and_drops_removed_ids(self):
        server = FakeArasaac({1: "circle", 2: "bars", 3: "corner"})
        self.index(server)
        server.etag = '"v2"'
        server.updated[2] = "2025-01-01"
        del server.updated[3]
        server.requests.clear()
        self.assertEqual(self.index(server), 0)
        self.assertEqual(server.image_requests(), [index_arasaac.IMAGE_URL.format(id=2)])
        self.assertEqual(self.query("SELECT id FROM pictograms ORDER BY id"), [(1,), (2,)])

    def test_limit_is_resumable_after_not_modified(self):
        server = FakeArasaac({1: "circle", 2: "bars", 3: "corner"})
        self.assertEqual(self.index(server, "--limit", "2"), 0)
        self.assertEqual(self.query("SELECT id FROM pictograms ORDER BY id"), [(1,), (2,)])
        server.requests.clear()
        self.assertEqual(self.index(server), 0)
        self.assertEqual(server.image_requests(), [index_arasaac.IMAGE_URL.format(id=3)])

    def test_retries_transient_errors_and_tolerates_missing_images(self):
        server = FakeArasaac({1: "circle", 2: "bars"})
        first, second = (index_arasaac.IMAGE_URL.format(id=i) for i in (1, 2))
        server.failures[first] = [HTTPError(first, 429, "Slow down", Message(), None), URLError("reset")]
        server.failures[second] = [HTTPError(second, 404, "Not Found", Message(), None)]
        with mock.patch.object(index_arasaac, "RETRY_DELAYS", (0, 0)):
            self.assertEqual(self.index(server), 0)
        self.assertEqual(server.image_requests().count(first), 3)
        self.assertEqual(server.image_requests().count(second), 1)
        self.assertEqual(self.query("SELECT id FROM pictograms ORDER BY id"), [(1,)])
        self.assertEqual(self.query("SELECT id, last_updated FROM missing_pictograms"), [(2, "2024-01-01")])
        self.assertTrue(self.query("SELECT checked_at FROM missing_pictograms")[0][0])

    def test_missing_images_are_cached_until_changed_forced_or_removed(self):
        server = FakeArasaac({1: "circle", 2: "bars"})
        url = index_arasaac.IMAGE_URL.format(id=2)
        cached = "SELECT id, last_updated FROM missing_pictograms"

        def not_found():
            server.failures[url] = [HTTPError(url, 404, "Not Found", Message(), None)]

        def run(*extra):
            server.requests.clear()
            self.assertEqual(self.index(server, *extra), 0)
            return server.image_requests()

        not_found()
        run()
        self.assertEqual(run(), [])
        self.assertEqual(self.query(cached), [(2, "2024-01-01")])

        server.etag, server.updated[2] = '"v2"', "2025-01-01"
        not_found()
        self.assertEqual(run(), [url])
        self.assertEqual(self.query(cached), [(2, "2025-01-01")])
        self.assertEqual(run(), [])

        not_found()
        self.assertIn(url, run("--force"))
        self.assertEqual(self.query(cached), [(2, "2025-01-01")])

        self.assertIn(url, run("--force"))  # Succeeds this time.
        self.assertEqual(self.query(cached), [])
        self.assertEqual(self.query("SELECT id FROM pictograms ORDER BY id"), [(1,), (2,)])

        not_found()
        run("--force")
        self.assertEqual(self.query(cached), [(2, "2025-01-01")])
        server.etag = '"v3"'
        del server.updated[2]
        self.assertEqual(run(), [])
        self.assertEqual(self.query(cached), [])

    def test_batch_progress_reports_counts_rate_and_eta(self):
        server = FakeArasaac({1: "circle", 2: "bars"})
        url = index_arasaac.IMAGE_URL.format(id=1)
        server.failures[url] = [HTTPError(url, 404, "Not Found", Message(), None)]
        with contextlib.redirect_stderr(io.StringIO()) as stderr:
            self.assertEqual(self.index(server, "--batch-size", "1", "--concurrency", "1"), 0)
        progress = [line for line in stderr.getvalue().splitlines() if "img/s" in line]
        self.assertEqual(len(progress), 2)
        self.assertRegex(progress[0], r"^Indexed 0/2 \(missing 1, failed 0\); \d+\.\d img/s, ETA \d")
        self.assertRegex(progress[1], r"^Indexed 1/2 \(missing 1, failed 0\); \d+\.\d img/s, ETA 0s$")

    def test_format_duration(self):
        self.assertEqual(
            [index_arasaac.format_duration(value) for value in (34, 754, 3720)],
            ["34s", "12m 34s", "1h 02m"],
        )

    def test_signal_stops_cleanly_and_keeps_progress(self):
        server = FakeArasaac({1: "circle", 2: "bars", 3: "corner"})

        def interrupting(request, timeout):
            if request.full_url.endswith("2_300.png"):
                signal.raise_signal(signal.SIGTERM)
                threading.Event().wait(0.1)
            return server(request, timeout)

        previous = signal.getsignal(signal.SIGTERM)
        self.assertEqual(self.index(interrupting, "--concurrency", "1"), 128 + signal.SIGTERM)
        self.assertEqual(signal.getsignal(signal.SIGTERM), previous)
        self.assertEqual(self.query("SELECT id FROM pictograms ORDER BY id"), [(1,), (2,)])
        self.assertNotIn(index_arasaac.IMAGE_URL.format(id=3), server.image_requests())

    def test_empty_catalog_keeps_existing_data(self):
        server = FakeArasaac({1: "circle"})
        self.index(server)
        server.etag = '"v2"'
        server.updated.clear()
        self.assertEqual(self.index(server), 1)
        self.assertEqual(self.query("SELECT id FROM pictograms ORDER BY id"), [(1,)])

    def test_default_langs_match_project_locales(self):
        source = (db.PYTHON_DIR.parent / "packages/core/src/languages.ts").read_text(encoding="utf-8")
        declared = re.search(r"locales = \[([^\]]*)\]", source).group(1)
        self.assertEqual(set(re.findall(r"'(\w+)'", declared)), set(index_arasaac.DEFAULT_LANGS))


class MatcherTests(TempDirTestCase):
    def setUp(self):
        super().setUp()
        # IDs 4 and 5 are visually identical but have different bytes.
        self.server = FakeArasaac({1: "circle", 2: "bars", 3: "triangle", 4: "corner", 5: "corner"})
        self.server.images[5] = png("corner", mode="RGB")
        self.assertEqual(self.index(self.server), 0)
        self.images = self.root / "images"
        self.images.mkdir()

    def run_match(self, files, *extra):
        for name, data in files.items():
            (self.images / name).write_bytes(data)
        report = self.root / "report.json"
        mapping = self.root / "mapping.json"
        code = match_arasaac.main([
            str(self.images), "--db", str(self.db_path), "--output", str(report),
            "--mapping-output", str(mapping), *extra,
        ])
        data = json.loads(report.read_text(encoding="utf-8"))
        results = {Path(item["image"]).name: item for item in data["results"]}
        return code, data, results, json.loads(mapping.read_text(encoding="utf-8"))

    def test_statuses_report_and_mapping(self):
        before = self.db_path.read_bytes()
        code, data, results, mapping = self.run_match({
            "exact.png": self.server.images[1],
            "resized.png": png("triangle", size=170),
            "padded.png": png("bars", pad=90),
            "tie.png": png("corner", size=240),
            "other.png": png("steps"),
            "blank.png": png("none"),
        })
        self.assertEqual(code, 0)
        self.assertEqual(
            {name: (item["status"], item["id"]) for name, item in results.items()},
            {
                "exact.png": ("exact", "1"), "resized.png": ("confident", "3"),
                "padded.png": ("confident", "2"), "tie.png": ("ambiguous", "4"),
                "other.png": ("no_match", None), "blank.png": ("no_match", None),
            },
        )
        exact = results["exact.png"]
        self.assertEqual((exact["alt"], exact["hamming"], exact["thumb_mae"]), ("en-1", 0, 0))
        self.assertTrue(exact["has_skin"])
        self.assertFalse(exact["has_hair"])
        self.assertEqual(sorted(exact["keywords"]), ["en", "es"])
        self.assertEqual(results["tie.png"]["margin"], 0)
        self.assertEqual(data["summary"],
                         {"exact": 1, "confident": 2, "ambiguous": 1, "no_match": 2, "errors": 0})
        self.assertEqual(mapping, {
            "exact.png": {"id": "1", "alt": "en-1"},
            "padded.png": {"id": "2", "alt": "en-2"},
            "resized.png": {"id": "3", "alt": "en-3"},
        })
        self.assertEqual(self.db_path.read_bytes(), before)
        self.assertEqual(len(list(self.images.iterdir())), 6)

    def test_signals_and_explanations(self):
        _, data, results, _ = self.run_match({
            "exact.png": self.server.images[1],
            "confident.png": png("triangle", size=170),
            "tie.png": png("corner", size=240),
            "far.png": png("steps"),
            "blank.png": png("none"),
        })
        signals = {name: item["signals"] for name, item in results.items()}
        text = {name: item["explanation"] for name, item in results.items()}
        self.assertEqual(signals["exact.png"], {
            "sha256_match": True, "exact_match_count": 1, "blank": False,
            "hamming_pass": True, "confident_hamming_pass": True,
            "mae_pass": True, "confident_mae_pass": True,
            "margin_pass": None, "variant_warning": True,
        })
        self.assertIn("same SHA-256 as exactly one indexed pictogram (ID 1)", text["exact.png"])
        self.assertIn("skin/hair", text["exact.png"])
        self.assertTrue(signals["confident.png"]["confident_mae_pass"])
        self.assertFalse(signals["confident.png"]["sha256_match"])
        self.assertFalse(signals["confident.png"]["variant_warning"])
        self.assertIn(f"thumb_mae {results['confident.png']['thumb_mae']:.3f} <= 6.0", text["confident.png"])
        self.assertFalse(signals["tie.png"]["margin_pass"])
        self.assertIn("margin 0.000 < min_margin 4.0", text["tie.png"])
        self.assertTrue(signals["blank.png"]["blank"])
        self.assertIsNone(signals["blank.png"]["hamming_pass"])
        self.assertIn("blank", text["blank.png"])
        self.assertIsNone(signals["far.png"]["mae_pass"])
        self.assertIn("within candidate_hamming", text["far.png"])
        self.assertNotIn("thumb", json.dumps(data["results"]).replace("thumb_mae", ""))

        _, _, results, _ = self.run_match({}, "--candidate-hamming", "64")
        far = results["far.png"]
        self.assertEqual((far["status"], far["signals"]["mae_pass"]), ("no_match", False))
        self.assertIn(f"thumb_mae {far['thumb_mae']:.3f} > no_match_mae 20.0", far["explanation"])

        _, _, results, _ = self.run_match({}, "--confident-mae", "0", "--confident-hamming", "0")
        gap = results["confident.png"]
        self.assertEqual((gap["status"], gap["signals"]["confident_mae_pass"]), ("ambiguous", False))
        self.assertIn("> confident_mae 0.0", gap["explanation"])

    def test_explanations_never_round_a_value_onto_its_threshold(self):
        limits = match_arasaac.Thresholds()

        def explain(status, mae, margin, *, raw=True):
            result = {
                "status": status, "id": "1", "alt": "x", "hamming": 0, "thumb_mae": round(mae, 3),
                "margin": None if margin is None else round(margin, 3),
            }
            signals = match_arasaac.build_signals(
                status, limits, exact_match_count=0, blank=False, hamming=0, thumb_mae=mae, margin=margin,
                has_skin=False, has_hair=False,
            )
            values = {"raw_mae": mae, "raw_margin": margin} if raw else {}
            return match_arasaac.explain(result, signals, limits, **values)

        for args, expected in (
            (("ambiguous", 6.0004, None), "thumb_mae 6.0004 > confident_mae 6.0"),
            (("ambiguous", 6.0000000001, None), "thumb_mae 6.0000000001 > confident_mae 6.0"),
            (("no_match", 20.0004, None), "thumb_mae 20.0004 > no_match_mae 20.0"),
            (("ambiguous", 1.0, 3.9996), "margin 3.9996 < min_margin 4.0"),
            (("confident", 5.9996, 4.0004), "thumb_mae 5.9996 <= 6.0 and margin 4.0004 >= 4.0"),
            (("confident", 6.0, 4.0), "thumb_mae 6.000 <= 6.0 and margin 4.000 >= 4.0"),
            (("ambiguous", 7.12345, 1.5), "thumb_mae 7.123 > confident_mae 6.0; margin 1.500 < min_margin 4.0"),
        ):
            with self.subTest(args=args):
                self.assertIn(expected, explain(*args))

        # Without raw values (older reports), the rounded ones in the result are used.
        self.assertIn("thumb_mae 5.000 <= 6.0 and margin 4.500 >= 4.0",
                      explain("confident", 5.0, 4.5, raw=False))
        self.assertIn("thumb_mae 7.123 > confident_mae 6.0", explain("ambiguous", 7.12345, None, raw=False))

    def test_report_explanations_use_unrounded_values(self):
        with mock.patch.object(match_arasaac, "thumb_mae", return_value=6.0004):
            _, _, results, _ = self.run_match({"near.png": png("triangle", size=170)})
        near = results["near.png"]
        self.assertEqual((near["thumb_mae"], near["signals"]["confident_mae_pass"]), (6.0, False))
        self.assertIn("thumb_mae 6.0004 > confident_mae 6.0", near["explanation"])

    def test_duplicate_sha256_hair_warning_and_missing_alt(self):
        self.server.images[5] = self.server.images[4]
        self.server.etag, self.server.updated[5] = '"v2"', "2025-01-01"
        self.assertEqual(self.index(self.server), 0)
        with contextlib.closing(sqlite3.connect(self.db_path)) as connection, connection:
            connection.execute("UPDATE pictograms SET has_hair = 1 WHERE id = 4")
            connection.execute("DELETE FROM pictogram_keywords WHERE pictogram_id = 4 AND locale = 'en'")
        _, _, results, mapping = self.run_match({"twin.png": self.server.images[4]})
        twin = results["twin.png"]
        self.assertEqual((twin["status"], twin["signals"]["exact_match_count"]), ("ambiguous", 2))
        self.assertTrue(twin["signals"]["variant_warning"])
        self.assertIn("2 pictogram IDs share the exact same SHA-256", twin["explanation"])
        self.assertIn("no English alt", twin["explanation"])
        self.assertIn("skin/hair", twin["explanation"])
        self.assertEqual(mapping, {})

    def test_unreadable_image_and_strict_thresholds(self):
        code, data, results, mapping = self.run_match(
            {"broken.png": b"not a png", "resized.png": png("triangle", size=170)},
            "--confident-mae", "0", "--confident-hamming", "0",
        )
        self.assertEqual(code, 1)
        self.assertEqual(data["summary"]["errors"], 1)
        self.assertEqual(results["resized.png"]["status"], "ambiguous")
        self.assertEqual(mapping, {})

    def test_unit_uses_course_relative_mapping_keys(self):
        for folder in ("extracted", "assets"):
            (self.root / folder / "8-2").mkdir(parents=True)
            (self.root / folder / "8-2" / "slide.png").write_bytes(self.server.images[1])
        output = self.root / "mapping.json"
        with (mock.patch.object(match_arasaac, "EXTRACTED_DIR", self.root / "extracted"),
              mock.patch.object(match_arasaac, "ASSETS_DIR", self.root / "assets"),
              contextlib.redirect_stdout(io.StringIO()) as stdout):
            code = match_arasaac.main(
                ["--unit", "8.2", "--db", str(self.db_path), "--mapping-output", str(output)]
            )
        self.assertEqual(code, 0)
        self.assertEqual(len(json.loads(stdout.getvalue())["results"]), 2)
        self.assertEqual(json.loads(output.read_text()), {"8-2/slide.png": {"id": "1", "alt": "en-1"}})

    def test_cached_missing_ids_do_not_trigger_partial_index_warning(self):
        def stderr_of_match():
            with contextlib.redirect_stderr(io.StringIO()) as stderr:
                self.run_match({"other.png": png("steps")})
            return stderr.getvalue()

        self.assertNotIn("partial index", stderr_of_match())

        self.server.etag, self.server.updated[6] = '"v2"', "2024-01-01"
        url = index_arasaac.IMAGE_URL.format(id=6)
        self.server.failures[url] = [HTTPError(url, 404, "Not Found", Message(), None)]
        self.assertEqual(self.index(self.server, "--limit", "0"), 0)
        self.assertIn("partial index (5/6 pictograms)", stderr_of_match())

        self.assertEqual(self.index(self.server), 0)
        output = stderr_of_match()
        self.assertNotIn("partial index", output)
        self.assertIn("No ARASAAC mappings were provided.", output)
        self.assertEqual((self.root / "mapping.json").read_text(encoding="utf-8"), "{}\n")

    def test_integer_dhash_matching_equals_hex_hamming(self):
        hashes = dict(self.query("SELECT id, dhash FROM pictograms"))
        thresholds = match_arasaac.Thresholds()
        with contextlib.closing(db.open_read_only(self.db_path)) as connection:
            entries = match_arasaac.load_entries(connection)
        for data in (png("circle"), png("triangle", size=170), png("corner", size=240), png("steps")):
            query = fingerprint(data)
            expected = {
                entry.id: hamming(query.dhash, hashes[entry.id]) for entry in entries
                if entry.sha256 == query.sha256
                or hamming(query.dhash, hashes[entry.id]) <= thresholds.candidate_hamming
            }
            _, scored, _ = match_arasaac.match(query, entries, thresholds)
            self.assertEqual({entry.id: distance for _, distance, entry in scored}, expected)

    def test_describe_fetches_keywords_once_per_candidate(self):
        with contextlib.closing(db.open_read_only(self.db_path)) as connection:
            entries = match_arasaac.load_entries(connection)
            query = fingerprint(png("corner", size=240))
            matched = match_arasaac.match(query, entries, match_arasaac.Thresholds())
            with mock.patch.object(match_arasaac, "keywords_for", wraps=match_arasaac.keywords_for) as spy:
                result = match_arasaac.describe(
                    connection, self.images / "tie.png", *matched,
                    query=query, thresholds=match_arasaac.Thresholds(),
                )
        requested = [call.args[1] for call in spy.call_args_list]
        self.assertEqual(requested, [int(item["id"]) for item in result["candidates"]])
        self.assertEqual(len(requested), len(set(requested)))
        self.assertEqual((result["alt"], sorted(result["keywords"])), ("en-4", ["en", "es"]))

    def test_missing_index_is_not_created(self):
        missing = self.root / "missing.sqlite"
        (self.images / "a.png").write_bytes(self.server.images[1])
        self.assertEqual(match_arasaac.main([str(self.images), "--db", str(missing)]), 1)
        self.assertFalse(missing.exists())


class CheckTests(TempDirTestCase):
    def setUp(self):
        super().setUp()
        self.server = FakeArasaac({1: "circle", 2: "bars", 2239: "triangle"})
        self.images = self.root / "images"
        self.images.mkdir()
        self.report = self.root / "report.json"

    def image(self, name, data):
        path = self.images / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        return path

    def check(self, *argv, server=None):
        """Run the checker and return (exit code, stdout, JSON report or None)."""
        self.report.unlink(missing_ok=True)
        with (mock.patch.object(index_arasaac, "urlopen", server or self.server),
              contextlib.redirect_stdout(io.StringIO()) as stdout):
            code = check_arasaac.main([
                *map(str, argv), "--db", str(self.db_path), "--delay", "0", "--output", str(self.report),
            ])
        data = json.loads(self.report.read_text(encoding="utf-8")) if self.report.exists() else None
        return code, stdout.getvalue(), data

    def build_index(self):
        self.assertEqual(self.index(self.server), 0)
        self.server.requests.clear()

    def test_explicit_id_without_index_reports_every_verdict(self):
        strict = ("--confident-mae", "0", "--confident-hamming", "0")
        cases = (
            ("exact", self.server.images[2239], ()),
            ("confident", png("triangle", size=170), ()),
            ("ambiguous", png("triangle", size=170), strict),
            ("no_match", png("steps"), ()),
            ("no_match", png("none"), ()),
        )
        for verdict, data, extra in cases:
            with self.subTest(verdict=verdict, extra=extra):
                self.server.requests.clear()
                path = self.image("query.png", data)
                code, stdout, report = self.check(path, "--id", "2239", *extra)
                self.assertEqual(code, 0)
                self.assertEqual([r.full_url for r in self.server.requests],
                                 [index_arasaac.IMAGE_URL.format(id=2239)])
                self.assertEqual(self.server.requests[0].get_header("User-agent"), index_arasaac.USER_AGENT)
                result = report["results"][0]
                self.assertEqual((result["verdict"], result["source"], result["expected_id"]),
                                 (verdict, "cdn", "2239"))
                self.assertEqual(report["summary"][verdict], 1)
                self.assertRegex(stdout, rf"Verdict:\s+{verdict}\n")
                self.assertFalse(self.db_path.exists())
        self.assertEqual([path.name for path in self.root.rglob("*.png")], ["query.png"])

    def test_threshold_and_blank_failures_are_reported_per_signal(self):
        path = self.image("query.png", png("steps"))
        _, stdout, report = self.check(path, "--id", "2239")
        result = report["results"][0]
        self.assertGreater(result["hamming"]["distance"], 10)
        self.assertGreater(result["thumb_mae"]["value"], 20)
        self.assertFalse(result["hamming"]["candidate_pass"])
        self.assertFalse(result["thumb_mae"]["no_match_pass"])
        self.assertIn("SHA-256:     FAIL", stdout)

        loose_hamming = ("--candidate-hamming", "64", "--confident-hamming", "64")
        loose_mae = ("--no-match-mae", "255", "--confident-mae", "255")
        # Each limit rejects on its own.
        for extra in (loose_hamming, loose_mae):
            _, _, report = self.check(path, "--id", "2239", *extra)
            self.assertEqual(report["results"][0]["verdict"], "no_match")

        # A blank image is rejected even when both limits accept it.
        self.image("query.png", png("none"))
        _, stdout, report = self.check(path, "--id", "2239", *loose_hamming, *loose_mae)
        self.assertEqual(report["results"][0]["verdict"], "no_match")
        self.assertEqual(report["results"][0]["blank"], {"local": True, "reference": False})
        self.assertIn("local: yes, ref: no", stdout)

    def test_directory_infers_ids_and_fetches_each_once(self):
        data = self.server.images[2239]
        for name in ("2239.png", "2239_bee.png", "2239-bee.png", "nested/2239 bee.png", "bee.png"):
            self.image(name, data)
        self.image("notes.txt", b"ignored")
        code, stdout, report = self.check(self.images)
        self.assertEqual(code, 1)
        self.assertEqual(self.server.image_requests(), [index_arasaac.IMAGE_URL.format(id=2239)])
        self.assertEqual([(r["expected_id"], r["verdict"]) for r in report["results"]],
                         [("2239", "exact")] * 4)
        self.assertEqual(report["summary"],
                         {"exact": 4, "confident": 0, "ambiguous": 0, "no_match": 0, "errors": 1})
        self.assertTrue(report["errors"][0]["image"].endswith("bee.png"))
        self.assertIsNone(report["errors"][0]["expected_id"])
        self.assertIn("--id", report["errors"][0]["error"])
        self.assertIn("--id", stdout)

    def test_failed_fetch_and_unreadable_image_do_not_stop_the_run(self):
        url = index_arasaac.IMAGE_URL.format(id=7)
        self.server.failures[url] = [HTTPError(url, 404, "Not Found", Message(), None)]
        data = self.server.images[1]
        for name in ("1.png", "7_a.png", "7_b.png"):
            self.image(name, data)
        self.image("2.png", b"not a png")
        code, _, report = self.check(self.images)
        self.assertEqual(code, 1)
        self.assertEqual(self.server.image_requests(), [index_arasaac.IMAGE_URL.format(id=1), url])
        self.assertEqual(report["summary"]["exact"], 1)
        self.assertEqual(report["summary"]["errors"], 3)

    def test_index_is_used_first_and_never_modified(self):
        self.build_index()
        before = self.db_path.read_bytes()
        path = self.image("1.png", self.server.images[1])

        code, stdout, report = self.check(path)
        self.assertEqual((code, self.server.requests), (0, []))
        result = report["results"][0]
        keys = ("verdict", "source", "url", "alt", "last_updated", "has_skin", "has_hair", "schematic")
        self.assertEqual([result[key] for key in keys],
                         ["exact", "db", None, "en-1", "2024-01-01", True, False, False])
        self.assertIn("db (alt: en-1", stdout)

        unused = mock.Mock(side_effect=AssertionError("urlopen called"))
        code, _, report = self.check(path, "--id", "999", "--offline", server=unused)
        self.assertEqual(code, 1)
        self.assertIn("--offline", report["errors"][0]["error"])
        unused.assert_not_called()

        code, _, report = self.check(path, "--fetch")
        self.assertEqual(code, 0)
        self.assertEqual(self.server.image_requests(), [index_arasaac.IMAGE_URL.format(id=1)])
        self.assertEqual(report["results"][0]["source"], "cdn")
        self.assertEqual(self.db_path.read_bytes(), before)

    def test_cached_missing_id_is_only_rechecked_with_fetch(self):
        url = index_arasaac.IMAGE_URL.format(id=2)
        self.server.failures[url] = [HTTPError(url, 404, "Not Found", Message(), None)]
        self.build_index()
        path = self.image("2.png", self.server.images[2])

        code, _, report = self.check(path)
        self.assertEqual((code, self.server.requests), (1, []))
        self.assertIn("HTTP 404", report["errors"][0]["error"])

        code, _, report = self.check(path, "--fetch")
        self.assertEqual(code, 0)
        self.assertEqual(self.server.image_requests(), [url])
        self.assertEqual(report["results"][0]["verdict"], "exact")

    def test_invalid_index_is_reported_and_left_untouched(self):
        path = self.image("1.png", self.server.images[1])
        for content in (b"", b"not a database" * 100):
            self.db_path.write_bytes(content)
            with contextlib.redirect_stderr(io.StringIO()) as stderr:
                code, _, report = self.check(path)
            self.assertEqual((code, report, self.server.requests), (1, None, []))
            self.assertIn("Check failed:", stderr.getvalue())
            self.assertEqual(self.db_path.read_bytes(), content)

    def test_argument_validation(self):
        path = self.image("1.png", self.server.images[1])
        for argv in (
            [str(self.images), "--id", "1"],
            [str(path), str(path), "--id", "1"],
            [str(path), "--id", "-1"],
            [str(path), "--output", str(self.root / "report.mdoc")],
            [str(path), "--db", str(self.report), "--output", str(self.report)],
            [str(path), "--fetch", "--offline"],
            [str(path), "--delay", "61"],
            [str(path), "--confident-hamming", "11"],
            [str(path), "--confident-mae", "21"],
        ):
            with self.subTest(argv=argv), self.assertRaises(SystemExit) as raised:
                check_arasaac.main(argv)
            self.assertEqual(raised.exception.code, 2)
        self.assertEqual(self.server.requests, [])

    def test_thumb_mae_is_printed_with_the_json_precision(self):
        path = self.image("query.png", png("triangle", size=170))
        # 6.0004 rounds to the limit; 1537/256 is the first real thumbnail value above it.
        for mae, shown in ((6.0004, "6.000"), (1537 / 256, "6.004")):
            with mock.patch.object(check_arasaac, "thumb_mae", return_value=mae):
                _, stdout, report = self.check(path, "--id", "2239")
            self.assertEqual(report["results"][0]["thumb_mae"]["value"], round(mae, 3))
            self.assertIn(f"Thumb MAE:   {shown}/255; confident (<= 6.0) FAIL", stdout)

    def test_fetch_relies_on_the_client_default_headers(self):
        client = mock.Mock()
        client.get.return_value = (200, {}, png("circle"))
        check_arasaac.References(None, client, False).get(1)
        client.get.assert_called_once_with(index_arasaac.IMAGE_URL.format(id=1))

    def test_report_contains_license_thresholds_and_caveat(self):
        path = self.image("1.png", self.server.images[1])
        with contextlib.redirect_stderr(io.StringIO()) as stderr:
            code, stdout, report = self.check(path)
        self.assertEqual(code, 0)
        self.assertEqual(sorted(report), ["errors", "license", "note", "results", "summary", "thresholds"])
        self.assertEqual(report["license"], match_arasaac.LICENSE_NOTICE)
        self.assertEqual(report["thresholds"], {
            "candidate_hamming": 10, "confident_hamming": 6, "confident_mae": 6.0, "no_match_mae": 20.0,
        })
        self.assertIn("min_margin", report["note"])
        self.assertIn(report["note"], stdout)
        result = report["results"][0]
        self.assertTrue(result["sha256"]["match"])
        self.assertEqual(result["hamming"], {"distance": 0, "candidate_pass": True, "confident_pass": True})
        self.assertEqual(result["thumb_mae"], {"value": 0, "confident_pass": True, "no_match_pass": True})
        self.assertEqual((result["verdict"], result["source"], report["errors"]), ("exact", "cdn", []))
        self.assertIn("exact: 1, confident: 0, ambiguous: 0, no_match: 0, errors: 0", stderr.getvalue())

    def test_signal_stops_the_run_without_writing_a_report(self):
        for name in ("1.png", "2.png"):
            self.image(name, self.server.images[1])

        def interrupting(request, timeout):
            signal.raise_signal(signal.SIGTERM)
            return self.server(request, timeout)

        previous = signal.getsignal(signal.SIGTERM)
        code, _, report = self.check(self.images, server=interrupting)
        self.assertEqual((code, report), (128 + signal.SIGTERM, None))
        self.assertEqual(signal.getsignal(signal.SIGTERM), previous)
        self.assertEqual(self.server.image_requests(), [index_arasaac.IMAGE_URL.format(id=1)])


def _loopback_only(sock, address):
    if address[0] != "127.0.0.1":
        raise AssertionError("network access")
    return _real_connect(sock, address)


class ReviewTests(TempDirTestCase):
    def setUp(self):
        super().setUp()
        server = FakeArasaac({1: "circle", 2: "bars", 3: "triangle"})
        self.assertEqual(self.index(server), 0)
        self.courses = self.root / "courses"
        self.synced = self.root / "synced"
        (self.courses / "8-2").mkdir(parents=True)
        self.synced.mkdir()
        (self.synced / "3.png").write_bytes(server.images[3])
        (self.root / "secret.png").write_bytes(b"secret")
        for patcher in (
            mock.patch.object(socket.socket, "connect", _loopback_only),
            # Report paths become repository-relative, as display_path() writes them.
            mock.patch.object(match_arasaac, "REPO_DIR", self.root),
            mock.patch.object(match_arasaac, "ASSETS_DIR", self.courses),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)

        self.files = {
            "a.png": server.images[1], "b.png": png("triangle", size=170),
            "c.png": png("steps"), "d.png": server.images[2],
        }
        for name, data in self.files.items():
            (self.courses / "8-2" / name).write_bytes(data)
        self.report = self.root / "report.json"
        self.decisions = self.root / "report-decisions.json"
        self.mapping = self.root / "report-reviewed-mapping.json"
        self.assertEqual(match_arasaac.main(
            [str(self.courses), "--db", str(self.db_path), "--output", str(self.report)]
        ), 0)
        self.before = self.db_path.read_bytes()
        self.start()

    def start(self, offline=False):
        app = review_arasaac.ReviewApp(
            self.report, self.db_path, self.decisions, self.mapping, self.synced, offline=offline
        )
        self.server = review_arasaac.create_server(app, 0)
        thread = threading.Thread(target=self.server.serve_forever, args=(0.05,), daemon=True)
        thread.start()

        def stop(server=self.server):
            server.shutdown()
            server.server_close()
            thread.join()

        self.addCleanup(stop)

    def request(self, path, body=None, headers=None):
        connection = http.client.HTTPConnection("127.0.0.1", self.server.server_address[1], timeout=10)
        with contextlib.closing(connection):
            connection.request(
                "GET" if body is None else "POST", path,
                None if body is None else json.dumps(body), headers or {},
            )
            response = connection.getresponse()
            data = response.read()
        kind = response.getheader("Content-Type")
        return response.status, kind, json.loads(data) if (kind or "").startswith("application/json") else data

    def post(self, path, body):
        return self.request(path, body, {"X-Review-Token": self.server.token})

    def decide(self, index, status, selected_id=None, alt="", note=""):
        return self.post("/api/decision", {
            "index": index, "status": status, "selected_id": selected_id, "alt": alt, "note": note,
        })

    def test_page_and_state(self):
        self.assertEqual(self.server.server_address[0], "127.0.0.1")
        status, kind, page = self.request("/")
        self.assertEqual((status, kind), (200, "text/html; charset=utf-8"))
        self.assertIn(self.server.token.encode(), page)
        self.assertNotIn(review_arasaac.TOKEN_PLACEHOLDER.encode(), page)
        status, _, state = self.request("/api/state")
        self.assertEqual(status, 200)
        self.assertEqual([item["image"] for item in state["items"]],
                         [f"courses/8-2/{name}" for name in sorted(self.files)])
        self.assertEqual(state["mapping_path"], str(self.mapping))
        self.assertEqual(state["items"][1]["local_arasaac"], {"3": True})
        self.assertTrue(state["items"][0]["explanation"].startswith("Exact:"))
        self.assertEqual(self.request("/", headers={"Host": "evil.example"})[0], 403)

    def test_favicon_is_empty_and_checks_the_host(self):
        self.assertEqual(self.request("/favicon.ico"), (204, None, b""))
        self.assertEqual(self.request("/favicon.ico", headers={"Host": "evil.example"})[0], 403)

    def test_ui_labels_the_mae_limit_and_handles_an_empty_filter(self):
        page = review_arasaac.UI_PATH.read_text(encoding="utf-8")
        self.assertIn("(<= ${limits.no_match_mae})", page)
        self.assertIn("'No images match this filter.'", page)

    def test_ui_offers_a_persisted_theme_selector(self):
        page = review_arasaac.UI_PATH.read_text(encoding="utf-8")
        self.assertIn('<select id="theme" aria-label="Color theme">', page)
        for value, label in (("system", "System"), ("light", "Light"), ("dark", "Dark")):
            self.assertIn(f'<option value="{value}">{label}</option>', page)
        self.assertIn(':root[data-theme="dark"]', page)
        self.assertIn(':root:not([data-theme="light"])', page)
        self.assertIn("'arasaac-review-theme'", page)
        # The stored theme is applied before the body is painted.
        self.assertLess(page.index("localStorage.getItem('arasaac-review-theme')"), page.index("<body>"))

    def test_ui_previews_pictograms_without_flashing(self):
        page = review_arasaac.UI_PATH.read_text(encoding="utf-8")
        for text in (
            "const failedCdnUrls = new Set()", "failedCdnUrls.add(url)", "failedCdnUrls.has(url)",
            "failedCdnUrls.clear()", "++previewToken", "token === previewToken", "badge.hidden = !source",
            "'Loading CDN…'", "'CDN unavailable'", 'class="preview-frame"',
            '<img class="preview" id="pictogram" alt="ARASAAC pictogram" hidden>',
        ):
            with self.subTest(text=text):
                self.assertIn(text, page)

    def test_offline_mode_removes_cdn_urls_and_blocks_the_cdn(self):
        def policy(path):
            connection = http.client.HTTPConnection("127.0.0.1", self.server.server_address[1], timeout=10)
            with contextlib.closing(connection):
                connection.request("GET", path)
                response = connection.getresponse()
                response.read()
            return response.getheader("Content-Security-Policy")

        for offline in (False, True):
            self.start(offline=offline)
            state = self.request("/api/state")[2]
            candidate = self.request("/api/compare/2/3")[2]["candidate"]
            self.assertIs(state["offline"], offline)
            self.assertEqual(candidate["cdn_url"], None if offline else index_arasaac.IMAGE_URL.format(id=3))
            for path in ("/", "/api/state"):
                with self.subTest(offline=offline, path=path):
                    header = policy(path)
                    if offline:
                        self.assertIn("img-src 'self';", header)
                        self.assertNotIn("static.arasaac.org", header)
                    else:
                        self.assertIn("img-src 'self' https://static.arasaac.org;", header)

        args = review_arasaac.parse_args(["--report", str(self.report), "--offline"])
        self.assertTrue(args.offline)
        self.assertFalse(review_arasaac.parse_args(["--report", str(self.report)]).offline)

    def test_ui_handles_offline_mode(self):
        page = review_arasaac.UI_PATH.read_text(encoding="utf-8")
        for text in ("data.offline", "state?.offline", "!candidate.cdn_url"):
            with self.subTest(text=text):
                self.assertIn(text, page)

    def test_state_rebuilds_explanations_for_older_reports(self):
        report = json.loads(self.report.read_text(encoding="utf-8"))
        expected = [(item.pop("signals"), item.pop("explanation")) for item in report["results"]]
        self.report.write_text(json.dumps(report), encoding="utf-8")
        self.start()
        items = self.request("/api/state")[2]["items"]
        self.assertEqual([(item["signals"], item["explanation"]) for item in items], expected)

    def test_images_are_served_only_by_index_or_id(self):
        status, kind, body = self.request("/api/input-image/0")
        self.assertEqual((status, kind, body), (200, "image/png", self.files["a.png"]))
        self.assertEqual(self.request("/api/arasaac-local/3")[:2], (200, "image/png"))
        for path in (
            "/api/input-image/4", "/api/input-image/-1", "/api/input-image/x",
            "/api/input-image/../secret.png", "/api/input-image/%2e%2e%2fsecret.png",
            "/api/arasaac-local/1", "/api/arasaac-local/-3", "/api/arasaac-local/../secret",
            "/api/arasaac-local/..%2Fsecret", "/secret.png", "/api/compare/9/1",
        ):
            with self.subTest(path=path):
                self.assertEqual(self.request(path)[0], 404)

        # Symlinks must not escape the synced directory or redirect a report image.
        (self.synced / "5.png").symlink_to(self.root / "secret.png")
        self.assertEqual(self.request("/api/arasaac-local/5")[0], 404)
        image = self.courses / "8-2" / "a.png"
        image.unlink()
        image.symlink_to(self.root / "secret.png")
        self.assertEqual(self.request("/api/input-image/0")[0], 404)

    def test_relative_report_paths_cannot_leave_the_repository(self):
        for value in ("../outside.png", "courses/notes.txt", "", None):
            with self.subTest(value=value), self.assertRaises(ValueError):
                review_arasaac.resolve_report_image(value)
        absolute = self.courses / "8-2" / "a.png"
        self.assertEqual(review_arasaac.resolve_report_image(str(absolute)), absolute)

    def test_compare_matches_the_fingerprint_algorithm(self):
        local = fingerprint(self.files["c.png"])
        status, _, data = self.request("/api/compare/2/3")
        self.assertEqual(status, 200)
        candidate, comparison = data["candidate"], data["comparison"]
        self.assertEqual((len(data["local"]["thumb_pixels"]), len(candidate["thumb_pixels"])), (256, 256))
        self.assertEqual(data["local"]["thumb_pixels"], list(local.thumb))
        bits = comparison["dhash_diff_bits"]
        self.assertEqual(len(bits), 64)
        self.assertEqual(sum(bits), hamming(local.dhash, candidate["dhash"]))
        self.assertEqual(sum(bits), comparison["hamming"])
        first = f"{int(local.dhash, 16):064b}"
        second = f"{int(candidate['dhash'], 16):064b}"
        self.assertEqual(bits, [a != b for a, b in zip(first, second)])
        self.assertEqual(candidate["local_arasaac_url"], "/api/arasaac-local/3")
        self.assertEqual(candidate["cdn_url"], index_arasaac.IMAGE_URL.format(id=3))
        self.assertEqual((candidate["alt"], candidate["exists_in_db"]), ("en-3", True))

        unknown = self.request("/api/compare/2/999")[2]
        self.assertEqual((unknown["candidate"]["exists_in_db"], unknown["comparison"]), (False, None))
        self.assertIsNone(unknown["candidate"]["local_arasaac_url"])

    def test_posts_require_the_token_and_same_origin(self):
        token = {"X-Review-Token": self.server.token}
        body = {"index": 0, "status": "rejected", "selected_id": None}
        for path in ("/api/decision", "/api/export-mapping"):
            for headers in (
                {}, {"X-Review-Token": "wrong"}, token | {"Origin": "http://evil.example"},
                token | {"Sec-Fetch-Site": "cross-site"}, token | {"Host": "evil.example"},
            ):
                with self.subTest(path=path, headers=headers):
                    self.assertEqual(self.request(path, body, headers)[0], 403)
        self.assertFalse(self.decisions.exists())
        self.assertFalse(self.mapping.exists())
        origin = f"http://127.0.0.1:{self.server.server_address[1]}"
        self.assertEqual(self.request("/api/decision", body, token | {"Origin": origin})[0], 200)

    def test_invalid_decisions_are_not_saved(self):
        for args in (
            (9, "approved", "1", "x"), (0, "maybe"), (0, "approved"), (0, "approved", "999", "x"),
            (0, "approved", "../1", "x"), (0, "approved", 1, "x"), (0, "rejected", None, 5),
        ):
            with self.subTest(args=args):
                self.assertEqual(self.decide(*args)[0], 400)
        self.assertFalse(self.decisions.exists())

    def test_decisions_persist_and_only_approved_entries_are_exported(self):
        status, _, data = self.post("/api/export-mapping", {})
        self.assertEqual((status, data["count"]), (200, 0))
        self.assertIn("empty", data["note"])
        self.assertEqual(self.mapping.read_text(encoding="utf-8"), "{}\n")

        self.assertEqual(self.decide(0, "approved", "1", "  A   circle ", "ok")[0], 200)
        self.assertEqual(self.decide(1, "rejected", "3", "Triangle")[0], 200)
        # A manually promoted candidate for an image the matcher rejected.
        self.assertEqual(self.decide(2, "approved", "2", "Bars")[0], 200)
        self.assertEqual(self.decide(3, "approved", "2", "   ")[0], 200)
        saved = json.loads(self.decisions.read_text(encoding="utf-8"))["decisions"]
        promoted = saved["courses/8-2/c.png"]
        self.assertEqual((promoted["matcher"]["status"], promoted["selected_id"]), ("no_match", "2"))
        self.assertGreater(promoted["selected_metrics"]["hamming"], 0)
        self.assertRegex(promoted["updated_at"], r"\+00:00$")
        self.assertEqual(list(self.root.glob("*.tmp")) + list(self.root.glob(".*.tmp")), [])

        self.start()  # Restart.
        items = self.request("/api/state")[2]["items"]
        self.assertEqual([item["decision"]["status"] for item in items],
                         ["approved", "rejected", "approved", "approved"])
        self.assertEqual(items[0]["decision"]["note"], "ok")
        status, _, data = self.post("/api/export-mapping", {})
        self.assertEqual((status, data["count"], data["path"]), (200, 2, str(self.mapping)))
        self.assertEqual(json.loads(self.mapping.read_text(encoding="utf-8")), {
            "8-2/a.png": {"id": "1", "alt": "A circle"}, "8-2/c.png": {"id": "2", "alt": "Bars"},
        })
        self.assertEqual(self.db_path.read_bytes(), self.before)

        # A replaced image invalidates its approval.
        (self.courses / "8-2" / "a.png").write_bytes(self.files["c.png"])
        data = self.post("/api/export-mapping", {})[2]
        self.assertEqual(data["count"], 1)
        self.assertIn("changed after approval", data["warnings"][0])

    def test_failed_save_keeps_the_previous_file(self):
        self.assertEqual(self.decide(0, "rejected")[0], 200)
        before = self.decisions.read_bytes()
        with mock.patch.object(review_arasaac.os, "replace", side_effect=OSError("disk full")):
            self.assertEqual(self.decide(1, "rejected")[0], 500)
        self.assertEqual(self.decisions.read_bytes(), before)
        self.assertEqual(list(self.root.glob(".*.tmp")), [])

    def test_copies_of_one_mapping_key_must_agree(self):
        extracted = self.root / "extracted"
        (extracted / "8-2").mkdir(parents=True)
        (extracted / "8-2" / "a.png").write_bytes(self.files["c.png"])
        with mock.patch.object(match_arasaac, "EXTRACTED_DIR", extracted):
            self.assertEqual(match_arasaac.main([
                str(self.courses / "8-2" / "a.png"), str(extracted), "--db", str(self.db_path),
                "--output", str(self.report),
            ]), 0)
            self.start()
            self.decide(0, "approved", "1", "Circle")
            data = self.post("/api/export-mapping", {})[2]
            self.assertEqual(data["count"], 0)
            self.assertIn("different content", data["warnings"][0])
            self.decide(1, "approved", "1", "Circle")
            self.assertEqual(self.post("/api/export-mapping", {})[2]["count"], 1)
            self.decide(1, "rejected")
            self.assertEqual(self.post("/api/export-mapping", {})[2]["count"], 0)

    def test_cli_prints_the_url_and_stops_on_a_signal(self):
        class Output(io.StringIO):
            def flush(self):  # The URL is flushed once the signal handlers are installed.
                signal.raise_signal(signal.SIGTERM)

        previous = signal.getsignal(signal.SIGTERM)
        with contextlib.redirect_stdout(Output()) as stdout:
            code = review_arasaac.main(
                ["--report", str(self.report), "--db", str(self.db_path), "--port", "0"]
            )
            self.assertRegex(stdout.getvalue(), r"http://127\.0\.0\.1:\d+/\n")
        self.assertEqual(code, 0)
        self.assertEqual(signal.getsignal(signal.SIGTERM), previous)

    def test_cli_defaults_validation_and_missing_index(self):
        args = review_arasaac.parse_args(["--report", str(self.report)])
        self.assertEqual((args.decisions, args.mapping_output, args.port), (self.decisions, self.mapping, 8765))
        self.assertEqual(args.local_arasaac_dir, review_arasaac.DEFAULT_LOCAL_DIR)
        for extra in (
            ["--mapping-output", str(self.db_path)],
            ["--mapping-output", str(self.report), "--db", str(self.db_path)],
            ["--db", str(self.mapping)],
            ["--decisions", str(self.root / "unit.mdoc")],
            ["--port", "70000"],
        ):
            with self.subTest(extra=extra), self.assertRaises(SystemExit):
                review_arasaac.parse_args(["--report", str(self.report), *extra])
        missing = self.root / "missing.sqlite"
        self.assertEqual(review_arasaac.main(["--report", str(self.report), "--db", str(missing)]), 1)
        self.assertFalse(missing.exists())


class DemoReviewTests(TempDirTestCase):
    def setUp(self):
        super().setUp()
        self.demo = self.root / "demo"
        self.report = self.demo / "report.json"

    def run_demo(self, *extra):
        with contextlib.redirect_stdout(io.StringIO()) as stdout:
            code = demo_review.main(["--dir", str(self.demo), *extra])
        return code, stdout.getvalue()

    def test_generates_every_review_state(self):
        code, stdout = self.run_demo("--no-serve")
        self.assertEqual(code, 0)
        self.assertIn("npm run arasaac:review -- --report", stdout)
        command = next(line for line in stdout.splitlines() if "npm run arasaac:review --" in line)
        self.assertIn("--offline", command.split())
        for name in (".arasaac-demo", "index.sqlite", "report.json"):
            self.assertTrue((self.demo / name).is_file(), name)
        self.assertEqual(sorted(path.name for path in (self.demo / "images").iterdir()),
                         list(demo_review.IMAGE_NAMES))
        self.assertEqual([path.name for path in (self.demo / "synced").iterdir()],
                         [f"{demo_review.SYNCED_ID}.png"])

        results = {
            Path(item["image"]).name: item
            for item in json.loads(self.report.read_text(encoding="utf-8"))["results"]
        }
        self.assertEqual({name: item["status"] for name, item in results.items()}, {
            "exact-skin.png": "exact", "confident.png": "confident", "ambiguous-dup.png": "ambiguous",
            "ambiguous-visual.png": "ambiguous", "no-match.png": "no_match", "blank.png": "no_match",
        })
        self.assertTrue(results["exact-skin.png"]["signals"]["variant_warning"])
        self.assertEqual(results["confident.png"]["id"], str(demo_review.SYNCED_ID))
        self.assertEqual(results["ambiguous-dup.png"]["signals"]["exact_match_count"], 2)
        self.assertFalse(results["ambiguous-visual.png"]["signals"]["margin_pass"])
        self.assertTrue(results["blank.png"]["signals"]["blank"])
        self.assertFalse(results["no-match.png"]["signals"]["blank"])

    def test_reuses_the_demo_until_reset(self):
        self.assertEqual(self.run_demo("--no-serve")[0], 0)
        outputs = [self.demo / name for name in ("report-decisions.json", "report-reviewed-mapping.json")]
        for path in outputs:
            path.write_text("saved", encoding="utf-8")
        before = (self.report.read_bytes(), self.report.stat().st_mtime_ns)

        self.assertEqual(self.run_demo("--no-serve")[0], 0)
        self.assertEqual((self.report.read_bytes(), self.report.stat().st_mtime_ns), before)
        self.assertEqual([path.read_text(encoding="utf-8") for path in outputs], ["saved", "saved"])

        # Regenerating a missing report without --reset keeps the review outputs.
        self.report.unlink()
        self.assertEqual(self.run_demo("--no-serve")[0], 0)
        self.assertTrue(self.report.is_file())
        self.assertTrue(all(path.is_file() for path in outputs))

        self.report.write_text("outdated", encoding="utf-8")
        unrelated = self.demo / "notes.txt"
        unrelated.write_text("mine", encoding="utf-8")
        self.assertEqual(self.run_demo("--reset", "--no-serve")[0], 0)
        self.assertEqual(len(json.loads(self.report.read_text(encoding="utf-8"))["results"]), 6)
        self.assertFalse(any(path.exists() for path in outputs))
        self.assertEqual(unrelated.read_text(encoding="utf-8"), "mine")

    def test_never_touches_a_directory_without_the_marker(self):
        self.demo.mkdir()
        for name in ("index.sqlite", "report.json"):
            path = self.demo / name
            path.write_bytes(b"real data")
            for extra in (("--reset",), ()):
                with self.subTest(name=name, extra=extra):
                    self.assertEqual(self.run_demo("--no-serve", *extra)[0], 1)
                    self.assertEqual(path.read_bytes(), b"real data")
                    self.assertEqual(list(self.demo.iterdir()), [path])
            path.unlink()

    def test_serving_delegates_to_the_review_server(self):
        with mock.patch.object(review_arasaac, "main", return_value=0) as review:
            code, stdout = self.run_demo("--port", "0")
        self.assertEqual(code, 0)
        self.assertIn("synthetic", stdout)
        review.assert_called_once_with([
            "--report", str(self.report), "--db", str(self.demo / "index.sqlite"),
            "--local-arasaac-dir", str(self.demo / "synced"), "--port", "0", "--offline",
        ])


if __name__ == "__main__":
    unittest.main()
