"""Offline tests: synthetic Pillow PNGs, mocked urlopen and blocked sockets."""

import contextlib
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

from arasaac import check_arasaac, db, index_arasaac, match_arasaac
from arasaac.fingerprint import dhash_hex, fingerprint, hamming, normalize, thumb_mae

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
                result = match_arasaac.describe(connection, self.images / "tie.png", *matched)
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


if __name__ == "__main__":
    unittest.main()
