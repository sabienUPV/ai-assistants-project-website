from copy import deepcopy
import contextlib
import io
import os
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

from openai import APIError
from PIL import Image
from pptx import Presentation
from pptx.dml.color import RGBColor
from pptx.enum.shapes import MSO_SHAPE
from pptx.util import Inches

import convert_pptx_to_mdoc as extract


class ExtractTests(unittest.TestCase):
    def setUp(self):
        for name in ("_llms_schema_context", "_llms_schema_error"):
            cache = patch.object(extract, name, None)
            cache.start()
            self.addCleanup(cache.stop)

    def test_argument_parsing_and_exclusive_modes(self):
        parser = extract.build_parser()
        args = parser.parse_args([
            "--api", "--api-key", "key", "--base-url", "https://example.test/v1",
            "--model", "model", "-f", "1 - Example.pptx", "-y", "--dry-run", "--prune-images",
        ])
        self.assertTrue(args.api)
        self.assertFalse(args.manual)
        self.assertEqual(args.api_key, "key")
        self.assertEqual(args.base_url, "https://example.test/v1")
        self.assertEqual(args.model, "model")
        self.assertEqual(args.file, "1 - Example.pptx")
        self.assertTrue(args.no_prompt)
        self.assertTrue(args.prune_images)
        self.assertTrue(args.dry_run)
        self.assertTrue(parser.parse_args(["--manual"]).manual)
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as error:
            parser.parse_args(["--api", "--manual"])
        self.assertEqual(error.exception.code, 2)

    def test_config_precedence_and_parent_dotenv(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            script_dir = root / "python"
            script_dir.mkdir()
            (root / ".env").write_text(
                "LLM_API_KEY=file-key\nLLM_BASE_URL=https://file.test/v1\n"
                "LLM_MODEL=file-model\n",
                encoding="utf-8",
            )
            args = extract.build_parser().parse_args(["--api-key", "cli-key"])
            with patch.object(extract, "__file__", str(script_dir / "convert_pptx_to_mdoc.py")):
                with patch.dict(os.environ, {"LLM_MODEL": "env-model"}, clear=True):
                    config = extract.resolve_config(args)
            self.assertEqual(config, {
                "api_key": "cli-key",
                "base_url": "https://file.test/v1",
                "model": "env-model",
            })

            (script_dir / ".env").write_text("LLM_MODEL=local-model\n", encoding="utf-8")
            with patch.object(extract, "__file__", str(script_dir / "convert_pptx_to_mdoc.py")):
                with patch.dict(os.environ, {}, clear=True):
                    defaults = extract.resolve_config(extract.build_parser().parse_args([]))
            self.assertEqual(defaults, {
                "api_key": None,
                "base_url": None,
                "model": "local-model",
            })

    def test_api_key_masking(self):
        self.assertEqual(extract.mask_api_key("sk-example1234"), "sk-****1234")
        self.assertEqual(extract.mask_api_key("abc"), "***")

    def test_dry_run_without_mode_never_prompts(self):
        config = {"api_key": None, "base_url": None, "model": None}
        for is_tty in (True, False):
            for yes in (True, False):
                with self.subTest(is_tty=is_tty, yes=yes):
                    argv = ["convert_pptx_to_mdoc.py", "--dry-run"] + (["--no-prompt"] if yes else [])
                    with patch.object(sys, "argv", argv), \
                            patch.object(sys.stdin, "isatty", return_value=is_tty), \
                            patch.object(extract, "resolve_config", return_value=config), \
                            patch.object(extract, "interactive_menu") as menu, \
                            patch.object(extract, "configure_api") as configure, \
                            patch.object(extract, "extract_pptx_data", return_value=0) as run:
                        self.assertEqual(extract.main(), 0)
                    menu.assert_not_called()
                    configure.assert_not_called()
                    run.assert_called_once_with("manual", True, config, None, False, yes)

    def test_dry_run_generates_prompt_without_final_files(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            pptx_path = root / "1 - Example.pptx"
            presentation = Presentation()
            slide = presentation.slides.add_slide(presentation.slide_layouts[6])
            slide.shapes.add_textbox(100000, 100000, 3000000, 500000).text = "Example slide"
            presentation.save(pptx_path)
            with patch.object(sys, "argv", ["convert_pptx_to_mdoc.py", "--dry-run", "--file", str(pptx_path)]), \
                    patch.object(sys.stdin, "isatty", return_value=False), \
                    patch.object(extract, "resolve_config", return_value={}), \
                    patch.object(extract, "LOCAL_IMG_DIR", str(root / "images")), \
                    patch.object(extract, "CONTENT_DIR", str(root / "content")), \
                    patch.object(extract, "ASSETS_DIR", str(root / "assets")), \
                    patch.object(extract, "urlopen", side_effect=OSError("offline")), \
                    patch.object(extract, "call_llm_api") as api, \
                    contextlib.redirect_stdout(io.StringIO()) as stdout, \
                    contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(extract.main(), 0)
            api.assert_not_called()
            self.assertIn("System Role:", stdout.getvalue())
            self.assertIn("Example slide", stdout.getvalue())
            self.assertIn('title="GAME: \\"', stdout.getvalue())
            prompt = stdout.getvalue()
            self.assertIn('{% activity contextForAI=', prompt)
            self.assertIn('{% textInput label="Because" /%}', prompt)
            self.assertIn('strictly and exclusively', prompt)
            self.assertIn('left-hand element is in the first', prompt)
            self.assertIn('never put contextForAI on textInput', prompt)
            self.assertIn('omit `cover=true` when the slideshow already has an opening title slide', prompt)
            self.assertNotIn('{% textInput label="..." contextForAI=', prompt)
            self.assertFalse((root / "content").exists())
            self.assertFalse((root / "assets").exists())

    def test_api_response_fences(self):
        config = {"api_key": "key", "base_url": "https://example.test/v1", "model": "model"}
        client = Mock()
        for language in ("markdoc", "markdown", ""):
            with self.subTest(language=language):
                client.chat.completions.create.return_value = SimpleNamespace(
                    choices=[SimpleNamespace(message=SimpleNamespace(
                        content=f"```{language}\n{{% slide title=\"Title\" %}}\nBody\n{{% /slide %}}\n```"
                    ))]
                )
                with patch.object(extract, "OpenAI", return_value=client) as factory:
                    with contextlib.redirect_stderr(io.StringIO()):
                        result = extract.call_llm_api("prompt", config)
                self.assertEqual(result, '{% slide title="Title" %}\nBody\n{% /slide %}')
                factory.assert_called_once_with(api_key="key", base_url="https://example.test/v1")
                client.chat.completions.create.assert_called_with(
                    model="model",
                    messages=[{"role": "user", "content": "prompt"}],
                    temperature=0.1,
                )

    def test_api_response_strips_think_block_before_fences(self):
        config = {"api_key": "key", "base_url": None, "model": "model"}
        client = Mock()
        client.chat.completions.create.return_value = SimpleNamespace(
            choices=[SimpleNamespace(message=SimpleNamespace(
                content='<think>private reasoning</think>\n```markdoc\n{% slide title="Title" %}\nBody\n{% /slide %}\n```'
            ))]
        )
        with patch.object(extract, "OpenAI", return_value=client), \
                contextlib.redirect_stderr(io.StringIO()):
            result = extract.call_llm_api("prompt", config)
        self.assertEqual(result, '{% slide title="Title" %}\nBody\n{% /slide %}')

    def test_api_request_error_propagates_from_worker(self):
        config = {"api_key": "key", "base_url": None, "model": "model"}
        client = Mock()
        error = APIError("Request failed", request=Mock(headers={}), body=None)
        client.chat.completions.create.side_effect = error
        with patch.object(extract, "OpenAI", return_value=client), \
                contextlib.redirect_stderr(io.StringIO()), \
                self.assertRaises(APIError) as raised:
            extract.call_llm_api("prompt", config)
        self.assertIs(raised.exception, error)

    def test_api_wait_propagates_keyboard_interrupt(self):
        config = {"api_key": "key", "base_url": None, "model": "model"}
        worker = Mock()
        worker.is_alive.return_value = True
        worker.join.side_effect = KeyboardInterrupt
        with patch.object(extract, "OpenAI"), \
                patch.object(extract.threading, "Thread", return_value=worker) as thread, \
                contextlib.redirect_stderr(io.StringIO()), \
                self.assertRaises(KeyboardInterrupt):
            extract.call_llm_api("prompt", config)
        self.assertTrue(thread.call_args.kwargs["daemon"])
        worker.join.assert_called_once_with(timeout=0.2)

    def test_batch_fetches_schema_once_including_fallback(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            input_dir = root / "input"
            input_dir.mkdir()
            paths = []
            for unit in (1, 2):
                path = input_dir / f"{unit} - Unit {unit}.pptx"
                presentation = Presentation()
                presentation.slides.add_slide(presentation.slide_layouts[6])
                presentation.save(path)
                paths.append(str(path))

            for mode, dry_run in (("manual", False), ("manual", True), ("api", True)):
                for response in (b"Schema content", b"", OSError("offline")):
                    with self.subTest(mode=mode, dry_run=dry_run, response=response):
                        extract._llms_schema_context = None
                        extract._llms_schema_error = None
                        stdout = io.StringIO()
                        stderr = io.StringIO()
                        opener = Mock(side_effect=response) if isinstance(response, Exception) else Mock(
                            return_value=io.BytesIO(response)
                        )
                        with patch.object(extract, "INPUT_DIR", str(input_dir)), \
                                patch.object(extract, "LOCAL_IMG_DIR", str(root / "images")), \
                                patch.object(extract.glob, "glob", return_value=paths), \
                                patch.object(extract, "urlopen", opener), \
                                patch.object(extract, "postprocess_and_save", return_value=False), \
                                patch.object(sys, "stdin", Mock(read=Mock(return_value="Markdoc"))), \
                                contextlib.redirect_stdout(stdout), \
                                contextlib.redirect_stderr(stderr):
                            result = extract.extract_pptx_data(mode, dry_run, {})

                        self.assertEqual(result, 0)
                        opener.assert_called_once_with(extract.LLMS_SCHEMA_URL, timeout=10)
                        expected = "Schema content" if response == b"Schema content" else extract.LLMS_SCHEMA_FALLBACK
                        self.assertEqual(stdout.getvalue().count(f"<schema>\n{expected}\n</schema>"), 2)
                        if expected == extract.LLMS_SCHEMA_FALLBACK:
                            self.assertEqual(stderr.getvalue().count("Could not retrieve llms.txt"), 1)

    def test_api_aborts_when_schema_unavailable(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            pptx_path = root / "1 - Example.pptx"
            presentation = Presentation()
            presentation.slides.add_slide(presentation.slide_layouts[6])
            presentation.save(pptx_path)
            second_path = root / "2 - Example.pptx"
            presentation.save(second_path)
            config = {"api_key": "key", "base_url": None, "model": "model"}
            for response in (OSError("offline"), b""):
                for cached_fallback in (False, True):
                    with self.subTest(response=response, cached_fallback=cached_fallback):
                        extract._llms_schema_context = None
                        extract._llms_schema_error = None
                        opener = Mock(side_effect=response) if isinstance(response, Exception) else Mock(
                            return_value=io.BytesIO(response)
                        )
                        stderr = io.StringIO()
                        with patch.object(sys, "argv", ["convert_pptx_to_mdoc.py", "--api", "--no-prompt"]), \
                                patch.object(extract, "resolve_config", return_value=config), \
                                patch.object(extract, "LOCAL_IMG_DIR", str(root / "images")), \
                                patch.object(extract.glob, "glob", return_value=[str(pptx_path), str(second_path)]), \
                                patch.object(extract, "urlopen", opener), \
                                patch.object(extract, "OpenAI") as client, \
                                patch.object(extract, "postprocess_and_save") as save, \
                                contextlib.redirect_stderr(stderr):
                            if cached_fallback:
                                self.assertEqual(
                                    extract.get_llms_schema_context(allow_fallback=True),
                                    (extract.LLMS_SCHEMA_FALLBACK, False),
                                )
                                stderr.seek(0)
                                stderr.truncate()
                            self.assertEqual(extract.main(), 1)

                        opener.assert_called_once_with(extract.LLMS_SCHEMA_URL, timeout=10)
                        client.assert_not_called()
                        save.assert_not_called()
                        self.assertIn(f"Could not retrieve llms.txt from {extract.LLMS_SCHEMA_URL}", stderr.getvalue())
                        self.assertIn("Aborting --api run", stderr.getvalue())
                        self.assertNotIn("using the manual placeholder", stderr.getvalue())
                        self.assertNotIn("Processing: Unit 2", stderr.getvalue())
                        self.assertIn("offline" if isinstance(response, Exception) else "response was empty", stderr.getvalue())

    def test_interrupt_during_api_wait_aborts_batch(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            input_dir = root / "input"
            input_dir.mkdir()
            paths = []
            for unit in (1, 2):
                path = input_dir / f"{unit} - Unit {unit}.pptx"
                presentation = Presentation()
                presentation.slides.add_slide(presentation.slide_layouts[6])
                presentation.save(path)
                paths.append(str(path))

            started = threading.Event()
            release = threading.Event()
            workers = []
            original_join = threading.Thread.join
            client = Mock()

            def blocked_request(**kwargs):
                started.set()
                release.wait()
                return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content="Markdoc"))])

            def interrupt_join(worker, timeout=None):
                workers.append(worker)
                self.assertTrue(started.wait(timeout=2))
                self.assertTrue(worker.daemon)
                self.assertEqual(timeout, 0.2)
                raise KeyboardInterrupt

            client.chat.completions.create.side_effect = blocked_request
            stderr = io.StringIO()
            config = {"api_key": "key", "base_url": None, "model": "model"}
            try:
                with patch.object(sys, "argv", ["convert_pptx_to_mdoc.py", "--api", "--no-prompt"]), \
                        patch.object(extract, "resolve_config", return_value=config), \
                        patch.object(extract, "INPUT_DIR", str(input_dir)), \
                        patch.object(extract, "LOCAL_IMG_DIR", str(root / "images")), \
                        patch.object(extract.glob, "glob", return_value=paths), \
                        patch.object(extract, "urlopen", return_value=io.BytesIO(b"Schema")), \
                        patch.object(extract, "OpenAI", return_value=client), \
                        patch.object(extract.threading.Thread, "join", interrupt_join), \
                        patch.object(extract, "postprocess_and_save") as save, \
                        contextlib.redirect_stderr(stderr):
                    self.assertEqual(extract.main(), 130)
                self.assertEqual(client.chat.completions.create.call_count, 1)
                save.assert_not_called()
                self.assertIn("Extraction cancelled by user.", stderr.getvalue())
                self.assertNotIn("Processing: Unit 2", stderr.getvalue())
                self.assertNotIn("Traceback", stderr.getvalue())
            finally:
                release.set()
                for worker in workers:
                    original_join(worker, timeout=2)
                    self.assertFalse(worker.is_alive())

    def test_card_frame_is_included_in_spatial_prompt(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            pptx_path = root / "1 - Example.pptx"
            presentation = Presentation()
            slide = presentation.slides.add_slide(presentation.slide_layouts[6])
            frame = slide.shapes.add_shape(
                MSO_SHAPE.RECTANGLE,
                Inches(1),
                Inches(2),
                Inches(4),
                Inches(3),
            )
            frame.line.color.rgb = RGBColor(0, 0, 0)
            presentation.save(pptx_path)
            with patch.object(sys, "argv", ["convert_pptx_to_mdoc.py", "--dry-run", "--file", str(pptx_path)]), \
                    patch.object(sys.stdin, "isatty", return_value=False), \
                    patch.object(extract, "resolve_config", return_value={}), \
                    patch.object(extract, "LOCAL_IMG_DIR", str(root / "images")), \
                    patch.object(extract, "CONTENT_DIR", str(root / "content" / "en" / "courses")), \
                    patch.object(extract, "urlopen", side_effect=OSError("offline")), \
                    contextlib.redirect_stdout(io.StringIO()) as stdout, \
                    contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(extract.main(), 0)
            self.assertRegex(
                stdout.getvalue(),
                r"\[X:0\.30, Y:0\.47, W:0\.40, H:0\.40\] CardFrame: \[Rectangle_1\]",
            )

    def test_rich_text_normalizes_spaces_across_bold_runs_and_paragraphs(self):
        presentation = Presentation()
        slide = presentation.slides.add_slide(presentation.slide_layouts[6])
        shape = slide.shapes.add_textbox(Inches(1), Inches(1), Inches(5), Inches(2))
        paragraph = shape.text_frame.paragraphs[0]
        paragraph.add_run().text = "Hello\u00a0 "
        bold = paragraph.add_run()
        bold.text = "\u202fbrave\u2007  world "
        bold.font.bold = True
        paragraph.add_run().text = "  again"
        shape.text_frame.add_paragraph().text = "Next\u00a0 line"
        self.assertEqual(extract.extract_rich_text(shape), "Hello **brave world** again \\n Next line")

    def test_repeated_corner_images_are_filtered_before_saving(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            pptx_path = root / "1 - Example.pptx"
            presentation = Presentation()

            def picture(slide, color, x, y, described=True):
                image = io.BytesIO()
                Image.new("RGB", (10, 10), color).save(image, format="PNG")
                image.seek(0)
                shape = slide.shapes.add_picture(image, Inches(x), Inches(y), Inches(1), Inches(1))
                props = shape._element.xpath(".//p:cNvPr")[0]
                if described:
                    props.set("descr", "Illustration")
                else:
                    props.attrib.pop("descr", None)
                return f"slide_{len(presentation.slides)}_{shape.name.replace(' ', '_')}.png"

            first = presentation.slides.add_slide(presentation.slide_layouts[6])
            logo1 = picture(first, "red", 8.5, 1.2)
            genuine = picture(first, "blue", 2, 2)
            same_slide1 = picture(first, "green", 8.5, 1.2)
            same_slide2 = picture(first, "green", 8.5, 1.25)
            second = presentation.slides.add_slide(presentation.slide_layouts[6])
            logo2 = picture(second, "red", 8.5, 0.7)
            fallback = picture(second, "yellow", 8.5, 0.6, described=False)
            logo_elsewhere = picture(second, "red", 3, 3)
            presentation.save(pptx_path)
            with patch.object(extract, "LOCAL_IMG_DIR", str(root / "images")), \
                    patch.object(extract, "get_llms_schema_context", return_value=("schema", True)), \
                    patch.object(extract, "call_llm_api", return_value="result") as api, \
                    patch.object(extract, "postprocess_and_save", return_value=False) as save, \
                    contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(extract.extract_pptx_data("api", False, {}, str(pptx_path)), 0)
            saved = set(p.name for p in (root / "images" / "1").iterdir())
            self.assertEqual(saved, {genuine, same_slide1, same_slide2})
            self.assertEqual(save.call_args.args[5], saved)
            prompt = api.call_args.args[0]
            for name in (logo1, logo2, logo_elsewhere, fallback):
                self.assertNotIn(name, prompt)
            self.assertIn(genuine, prompt)
            self.assertIn("sequential multiple-choice game or reflection slides", prompt)
            self.assertIn("even without Answer slides", prompt)
            self.assertIn("set `isCorrect=true` on every option", prompt)
            self.assertIn("brief supportive `explanation` in the slide's language", prompt)
            self.assertIn("DO NOT wrap `{% quiz %}` inside a `{% slide %}`", prompt)

    def test_postprocessing_normalizes_nonbreaking_spaces_and_entities(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            images = root / "images"
            images.mkdir()
            with patch.object(extract, "CONTENT_DIR", str(root / "content")), \
                    patch.object(extract, "ASSETS_DIR", str(root / "assets")), \
                    patch.object(extract, "clean_unused_images", return_value=False), \
                    contextlib.redirect_stderr(io.StringIO()):
                extract.postprocess_and_save(
                    "One\u00a0two&nbsp;three&NBSP;four", "1", "Example", "1", str(images)
                )
            result = (root / "content" / "1.mdoc").read_text(encoding="utf-8")
            self.assertIn("One two three four", result)

    def test_spatial_prompt_flags_only_images_overlapping_underscore_answers(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            pptx_path = root / "1 - Example.pptx"
            presentation = Presentation()
            slide = presentation.slides.add_slide(presentation.slide_layouts[6])
            image = io.BytesIO()
            Image.new("RGB", (10, 10), "white").save(image, format="PNG")
            image.seek(0)
            slide.shapes.add_picture(image, Inches(1), Inches(3), Inches(5), Inches(2))
            image.seek(0)
            slide.shapes.add_picture(image, Inches(7), Inches(2), Inches(2), Inches(2))
            slide.shapes.add_textbox(Inches(2), Inches(3.5), Inches(3), Inches(1)).text = (
                "My answer: __________"
            )
            presentation.save(pptx_path)
            with patch.object(extract, "LOCAL_IMG_DIR", str(root / "images")), \
                    patch.object(extract, "CONTENT_DIR", str(root / "content" / "en" / "courses")), \
                    patch.object(extract, "urlopen", side_effect=OSError("offline")), \
                    contextlib.redirect_stdout(io.StringIO()) as stdout, \
                    contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(extract.extract_pptx_data("manual", True, {}, str(pptx_path)), 0)
            data = stdout.getvalue().split("<input>\n", 1)[1]
            image_lines = [line for line in data.splitlines() if "] Image:" in line]
            self.assertEqual(len(image_lines), 2)
            self.assertIn("Possible answer box", image_lines[1])
            self.assertNotIn("Possible answer box", image_lines[0])
            self.assertIn("My answer: __________", data)
            self.assertRegex(data, r"W:0\.30, H:0\.13\] Text: My answer:")

    def test_arasaac_descr_on_freeform_image_fill_is_not_saved_locally(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            pptx_path = root / "1 - Example.pptx"
            presentation = Presentation()
            slide = presentation.slides.add_slide(presentation.slide_layouts[6])
            image = io.BytesIO()
            Image.new("RGB", (10, 10), "white").save(image, format="PNG")

            image.seek(0)
            source_picture = slide.shapes.add_picture(
                image, Inches(4), Inches(2), Inches(1), Inches(1)
            )
            freeform_builder = slide.shapes.build_freeform(Inches(1), Inches(2))
            freeform_builder.add_line_segments([
                (Inches(3), Inches(2)),
                (Inches(3), Inches(4)),
                (Inches(1), Inches(4)),
            ], close=True)
            pictogram = freeform_builder.convert_to_shape()
            pictogram._element.spPr.append(deepcopy(source_picture._element.blipFill))
            source_picture._element.getparent().remove(source_picture._element)
            self.assertTrue(pictogram._element.xpath(".//a:blip"))
            pictogram._element.xpath(".//p:cNvPr")[0].set(
                "descr", "16885\nraise\n hand"
            )
            image.seek(0)
            picture = slide.shapes.add_picture(
                image, Inches(4), Inches(2), Inches(1), Inches(1)
            )
            picture_name = picture.name.replace(" ", "_")
            picture._element.xpath(".//p:cNvPr")[0].set("descr", "24680")
            presentation.save(pptx_path)

            image_dir = root / "images" / "1"
            with patch.object(extract, "LOCAL_IMG_DIR", str(root / "images")), \
                    patch.object(extract, "CONTENT_DIR", str(root / "content" / "en" / "courses")), \
                    patch.object(extract, "urlopen", side_effect=OSError("offline")), \
                    contextlib.redirect_stdout(io.StringIO()) as stdout, \
                    contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(
                    extract.extract_pptx_data("manual", True, {}, str(pptx_path)),
                    0,
                )

            prompt = stdout.getvalue()
            data = prompt.split("<input>\n", 1)[1]
            self.assertRegex(
                data,
                r"\[X:[\d.]+, Y:[\d.]+, W:[\d.]+, H:[\d.]+\] "
                r'Arasaac: \[ID: 16885, Alt: "raise hand"\]',
            )
            self.assertIn(f'Arasaac: [ID: 24680, Alt: "{picture_name}"]', data)
            self.assertIn("required `#<ID>` shortcut", prompt)
            self.assertIn("required `alt` attribute", prompt)
            self.assertFalse(image_dir.exists())

    def test_regular_image_descr_is_alt_text_and_missing_descr_is_empty(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            pptx_path = root / "1 - Example.pptx"
            presentation = Presentation()
            slide = presentation.slides.add_slide(presentation.slide_layouts[6])
            image = io.BytesIO()
            Image.new("RGB", (10, 10), "white").save(image, format="PNG")

            described_image = slide.shapes.add_picture(
                image, Inches(1), Inches(2), Inches(2), Inches(2)
            )
            described_image.name = "Picture (3)"
            described_image._element.xpath(".//p:cNvPr")[0].set(
                "descr", "A person [waving]\n hello"
            )
            described_image_name = f"slide_1_{described_image.name.replace(' ', '_')}.png"
            image.seek(0)
            fallback_image = slide.shapes.add_picture(
                image, Inches(4), Inches(2), Inches(2), Inches(2)
            )
            fallback_image._element.xpath(".//p:cNvPr")[0].attrib.pop("descr", None)
            fallback_image_name = (
                f"slide_1_{fallback_image.name.replace(' ', '_')}.png"
            )
            presentation.save(pptx_path)

            image_dir = root / "images" / "1"
            with patch.object(extract, "LOCAL_IMG_DIR", str(root / "images")), \
                    patch.object(extract, "CONTENT_DIR", str(root / "content" / "en" / "courses")), \
                    patch.object(extract, "urlopen", side_effect=OSError("offline")), \
                    contextlib.redirect_stdout(io.StringIO()) as stdout, \
                    contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(
                    extract.extract_pptx_data("manual", True, {}, str(pptx_path)),
                    0,
                )

            prompt = stdout.getvalue()
            data = prompt.split("<input>\n", 1)[1]
            self.assertIn(f"Image: ![A person \\[waving\\] hello](<{described_image_name}>)", data)
            self.assertIn(f"Image: ![]({fallback_image_name})", data)
            self.assertIn("when absent, leave alt text empty", prompt)
            self.assertIn("Never invent, guess, or infer image alt text from slide text or context", prompt)
            self.assertFalse(image_dir.exists())

    def test_postprocessing_saves_frontmatter_images_and_deduplicated_titles(self):
        response = (
            '{% slide title="First title" %}\n### First title\n'
            '![image.png]()\n{% /slide %}\n'
            '{% slide title="Second title" %}\n**Second title**\n'
            '![other.jpg](old-path)\n{% /slide %}'
        )
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            images = root / "extracted"
            images.mkdir()
            (images / "image.png").write_bytes(b"image")
            with patch.object(extract, "CONTENT_DIR", str(root / "content" / "en" / "courses")), \
                    patch.object(extract, "ASSETS_DIR", str(root / "assets")), \
                    patch.object(extract, "LOCAL_IMG_DIR", str(root / "local")), \
                    contextlib.redirect_stderr(io.StringIO()):
                extract.postprocess_and_save(response, "8.2", "Example", "8-2", str(images))
            result = (root / "content" / "en" / "courses" / "8-2.mdoc").read_text(encoding="utf-8")
            self.assertTrue(result.startswith("---\nunit: '8.2'\ntitle: 'Example'\n---\n\n"))
            self.assertNotIn("### First title", result)
            self.assertNotIn("**Second title**", result)
            self.assertIn("![image.png](@admin-assets/images/courses/8-2/image.png)", result)
            self.assertIn("![other.jpg](@admin-assets/images/courses/8-2/other.jpg)", result)
            self.assertEqual((root / "assets" / "8-2" / "image.png").read_bytes(), b"image")

    def test_postprocessing_repairs_attribute_quotes_and_resolves_tag_images(self):
        response = (
            "{% slide title=\"GAME: \"We're meeting for drinks at 7 pm\"\" %}\n"
            '{% question prompt="Choose "yes" or no" image="slide_3_Freeform_8.png" '
            'answers=[{text: "Yes", isCorrect: true, image: "slide_3_icon.png"}] %}\n'
            '{% /slide %}'
        )
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            images = root / "extracted"
            images.mkdir()
            with patch.object(extract, "CONTENT_DIR", str(root / "content" / "en" / "courses")), \
                    patch.object(extract, "ASSETS_DIR", str(root / "assets")), \
                    patch.object(extract, "LOCAL_IMG_DIR", str(root / "local")), \
                    contextlib.redirect_stderr(io.StringIO()):
                extract.postprocess_and_save(response, "8.2", "Example", "8-2", str(images))
            result = (root / "content" / "en" / "courses" / "8-2.mdoc").read_text(encoding="utf-8")
            asset_path = "@admin-assets/images/courses/8-2/"
            self.assertIn(
                "title=\"GAME: \\\"We're meeting for drinks at 7 pm\\\"\"",
                result,
            )
            self.assertIn('prompt="Choose \\"yes\\" or no"', result)
            self.assertIn(f'image="{asset_path}slide_3_Freeform_8.png"', result)
            self.assertIn(f'image: "{asset_path}slide_3_icon.png"', result)

    def test_postprocessing_preserves_image_alt_and_destination(self):
        response = (
            '![A person waving](slide_1_Picture_1.png)\n'
            '![](slide_1_Picture_2.png)\n'
            '![An image with \\[brackets\\]](<slide_1_Picture(3).png>)\n'
            '![External](https://example.test/image.png)'
        )
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            images = root / "extracted"
            images.mkdir()
            for name in ("slide_1_Picture_1.png", "slide_1_Picture_2.png", "slide_1_Picture(3).png"):
                (images / name).write_bytes(b"image")
            with patch.object(extract, "CONTENT_DIR", str(root / "content" / "en" / "courses")), \
                    patch.object(extract, "ASSETS_DIR", str(root / "assets")), \
                    patch.object(extract, "LOCAL_IMG_DIR", str(root / "local")), \
                    contextlib.redirect_stderr(io.StringIO()):
                extract.postprocess_and_save(response, "8.2", "Example", "8-2", str(images))
            result = (root / "content" / "en" / "courses" / "8-2.mdoc").read_text(encoding="utf-8")
            asset_path = "@admin-assets/images/courses/8-2/"
            self.assertIn(f'![A person waving]({asset_path}slide_1_Picture_1.png)', result)
            self.assertIn(f'![]({asset_path}slide_1_Picture_2.png)', result)
            self.assertIn(f'![An image with \\[brackets\\]](<{asset_path}slide_1_Picture(3).png>)', result)
            self.assertIn('![External](https://example.test/image.png)', result)

    def test_cleanup_only_confirmation_prune_and_dry_run(self):
        cases = [
            ([], True, "y", True),
            ([], True, "n", False),
            ([], False, "", False),
            (["--no-prompt"], True, "", False),
            (["--prune-images"], False, "", True),
            (["--prune-images", "--dry-run"], True, "", False),
        ]
        for flags, is_tty, answer, deleted in cases:
            with self.subTest(flags=flags, is_tty=is_tty, answer=answer), \
                    tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                content = root / "content" / "en" / "courses"
                content.mkdir(parents=True)
                (content / "8-2.mdoc").write_text(
                    '![keep](@admin-assets/images/courses/8-2/keep.png)\n'
                    '{% arasaac #123 alt="example" /%}\n',
                    encoding="utf-8",
                )
                other = root / "content" / "es" / "courses"
                other.mkdir(parents=True)
                (other / "8-2.mdoc").write_text(
                    'image="@admin-assets/images/courses/8-2/SHARED.jpg"\n'
                    '![image](some%20image.png)', encoding="utf-8"
                )
                for directory in (root / "assets" / "8-2", root / "local" / "8-2"):
                    directory.mkdir(parents=True)
                    for name in ("keep.png", "shared.jpg", "some image.png", "unused.png", "notes.txt"):
                        (directory / name).write_bytes(b"data")
                stderr = io.StringIO()
                argv = ["converter", "--clean-images-only", "--unit", "8.2", *flags]
                with patch.object(sys, "argv", argv), \
                        patch.object(sys.stdin, "isatty", return_value=is_tty), \
                        patch.object(extract, "read_stderr_input", return_value=answer) as prompt, \
                        patch.object(extract, "CONTENT_DIR", str(content)), \
                        patch.object(extract, "ASSETS_DIR", str(root / "assets")), \
                        patch.object(extract, "LOCAL_IMG_DIR", str(root / "local")), \
                        patch.object(extract, "resolve_config") as config, \
                        patch.object(extract, "extract_pptx_data") as conversion, \
                        patch.object(extract, "urlopen") as network, \
                        contextlib.redirect_stderr(stderr):
                    self.assertEqual(extract.main(), 0)
                config.assert_not_called()
                conversion.assert_not_called()
                network.assert_not_called()
                self.assertEqual(prompt.called, is_tty and not flags)
                for directory in (root / "assets" / "8-2", root / "local" / "8-2"):
                    self.assertEqual((directory / "unused.png").exists(), not deleted)
                    for name in ("keep.png", "shared.jpg", "some image.png", "notes.txt"):
                        self.assertTrue((directory / name).is_file())
                    self.assertIn(str(directory / "unused.png"), stderr.getvalue())
                if deleted:
                    self.assertLess(
                        stderr.getvalue().index(str(root / "local" / "8-2" / "unused.png")),
                        stderr.getvalue().index("Deleted:"),
                    )
                self.assertIn("npm run web:sync-arasaac", stderr.getvalue())
                self.assertTrue(stderr.getvalue().strip().endswith("(runs sync-arasaac.mjs)."))

    def test_cleanup_scopes_bare_filenames_and_preserves_explicit_cross_unit_references(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            content = root / "content" / "en" / "courses"
            localized = root / "content" / "es" / "courses"
            content.mkdir(parents=True)
            localized.mkdir(parents=True)
            (content / "8-2.mdoc").write_text("No images", encoding="utf-8")
            (localized / "8-2.mdoc").write_text(
                '![keep](localized.png)', encoding="utf-8"
            )
            (content / "8-3.mdoc").write_text(
                '![other](@admin-assets/images/courses/8-3/slide_1_Freeform_7.png)\n'
                '![other](@admin-assets/images/courses/108-2/suffix.png)\n'
                '![shared](@admin-assets/images/courses/%38%2D2/shared%20image.png)\n',
                encoding="utf-8",
            )
            for directory in (root / "assets" / "8-2", root / "local" / "8-2"):
                directory.mkdir(parents=True)
                for name in ("slide_1_Freeform_7.png", "suffix.png", "localized.png", "shared image.png"):
                    (directory / name).write_bytes(b"image")
            stderr = io.StringIO()
            with patch.object(extract, "CONTENT_DIR", str(content)), \
                    patch.object(extract, "ASSETS_DIR", str(root / "assets")), \
                    patch.object(extract, "LOCAL_IMG_DIR", str(root / "local")), \
                    contextlib.redirect_stderr(stderr):
                self.assertFalse(extract.clean_unused_images("8-2", prune_images=True))
            for directory in (root / "assets" / "8-2", root / "local" / "8-2"):
                for name in ("slide_1_Freeform_7.png", "suffix.png"):
                    self.assertFalse((directory / name).exists())
                    self.assertIn(str(directory / name), stderr.getvalue())
                for name in ("localized.png", "shared image.png"):
                    self.assertTrue((directory / name).is_file())
                    self.assertNotIn(str(directory / name), stderr.getvalue())

    def test_conversion_dry_run_reports_without_modifying_staging_or_assets(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            pptx_path = root / "8.2 - Example.pptx"
            presentation = Presentation()
            slide = presentation.slides.add_slide(presentation.slide_layouts[6])
            image = io.BytesIO()
            Image.new("RGB", (10, 10), "white").save(image, format="PNG")
            image.seek(0)
            picture = slide.shapes.add_picture(image, Inches(1), Inches(2), Inches(1), Inches(1))
            image_name = f"slide_1_{picture.name.replace(' ', '_')}.png"
            presentation.save(pptx_path)
            local = root / "local" / "8-2"
            assets = root / "assets" / "8-2"
            content = root / "content" / "en" / "courses"
            for directory in (local, assets, content):
                directory.mkdir(parents=True)
            (content / "8-2.mdoc").write_text("No images", encoding="utf-8")
            (local / image_name).write_bytes(b"existing")
            (assets / "unused.png").write_bytes(b"existing")
            stderr = io.StringIO()
            with patch.object(extract, "CONTENT_DIR", str(content)), \
                    patch.object(extract, "ASSETS_DIR", str(root / "assets")), \
                    patch.object(extract, "LOCAL_IMG_DIR", str(root / "local")), \
                    patch.object(extract, "urlopen", return_value=io.BytesIO(b"Schema")), \
                    patch.object(extract, "read_stderr_input") as prompt, \
                    contextlib.redirect_stdout(io.StringIO()), \
                    contextlib.redirect_stderr(stderr):
                self.assertEqual(extract.extract_pptx_data("api", True, {}, str(pptx_path), True), 0)
            prompt.assert_not_called()
            self.assertEqual((local / image_name).read_bytes(), b"existing")
            self.assertEqual((assets / "unused.png").read_bytes(), b"existing")
            self.assertIn(str(local / image_name), stderr.getvalue())
            self.assertIn(str(assets / "unused.png"), stderr.getvalue())
            self.assertNotIn("sync-arasaac", stderr.getvalue())

    def test_cleanup_only_requires_existing_safe_unit(self):
        with tempfile.TemporaryDirectory() as temp, \
                patch.object(extract, "CONTENT_DIR", str(Path(temp) / "content" / "en" / "courses")), \
                contextlib.redirect_stderr(io.StringIO()):
            for arguments in ([], ["--unit", "../8"], ["--unit", "8", "--file", "x.pptx"]):
                with self.subTest(arguments=arguments), \
                        patch.object(sys, "argv", ["converter", "--clean-images-only", *arguments]), \
                        self.assertRaises(SystemExit) as error:
                    extract.main()
                self.assertEqual(error.exception.code, 2)
            with patch.object(sys, "argv", ["converter", "--clean-images-only", "--unit", "8"]):
                self.assertEqual(extract.main(), 1)

    def test_conversion_copies_only_current_images_and_reminds_arasaac(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            pptx_path = root / "8.2 - Example.pptx"
            presentation = Presentation()
            slide = presentation.slides.add_slide(presentation.slide_layouts[6])
            image = io.BytesIO()
            Image.new("RGB", (10, 10), "white").save(image, format="PNG")
            image.seek(0)
            picture = slide.shapes.add_picture(image, Inches(1), Inches(2), Inches(1), Inches(1))
            image_name = f"slide_1_{picture.name.replace(' ', '_')}.png"
            presentation.save(pptx_path)
            local = root / "local" / "8-2"
            local.mkdir(parents=True)
            (local / "stale.png").write_bytes(b"stale")
            content = root / "content" / "en" / "courses"
            response = f'![]({image_name})\n{{% arasaac #123 alt="example" /%}}'
            stderr = io.StringIO()
            with patch.object(extract, "CONTENT_DIR", str(content)), \
                    patch.object(extract, "ASSETS_DIR", str(root / "assets")), \
                    patch.object(extract, "LOCAL_IMG_DIR", str(root / "local")), \
                    patch.object(extract, "urlopen", return_value=io.BytesIO(b"Schema")), \
                    patch.object(extract, "call_llm_api", return_value=response), \
                    contextlib.redirect_stderr(stderr):
                self.assertEqual(extract.extract_pptx_data("api", False, {}, str(pptx_path), True), 0)
            self.assertTrue((root / "assets" / "8-2" / image_name).is_file())
            self.assertIn(
                f'![](@admin-assets/images/courses/8-2/{image_name})',
                (content / "8-2.mdoc").read_text(encoding="utf-8"),
            )
            self.assertFalse((root / "assets" / "8-2" / "stale.png").exists())
            self.assertFalse((local / "stale.png").exists())
            self.assertIn("npm run web:sync-arasaac", stderr.getvalue())
            self.assertTrue(stderr.getvalue().strip().endswith("(runs sync-arasaac.mjs)."))

    def test_api_error_does_not_stop_batch(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            input_dir = root / "input"
            input_dir.mkdir()
            for unit in (1, 2):
                presentation = Presentation()
                slide = presentation.slides.add_slide(presentation.slide_layouts[6])
                slide.shapes.add_textbox(100000, 100000, 3000000, 500000).text = f"Slide {unit}"
                presentation.save(input_dir / f"{unit} - Unit {unit}.pptx")
            paths = [str(input_dir / f"{unit} - Unit {unit}.pptx") for unit in (1, 2)]
            error = APIError("Request timed out", request=Mock(headers={}), body=None)
            stderr = io.StringIO()
            with patch.object(extract, "INPUT_DIR", str(input_dir)), \
                    patch.object(extract, "LOCAL_IMG_DIR", str(root / "images")), \
                    patch.object(extract.glob, "glob", return_value=paths), \
                    patch.object(extract, "urlopen", return_value=io.BytesIO(b"Schema")), \
                    patch.object(extract, "call_llm_api", side_effect=[error, "Markdoc"]) as api, \
                    patch.object(extract, "postprocess_and_save", return_value=False) as save, \
                    contextlib.redirect_stdout(io.StringIO()) as stdout, \
                    contextlib.redirect_stderr(stderr):
                result = extract.extract_pptx_data("api", False, {})
            self.assertEqual(result, 0)
            self.assertEqual(api.call_count, 2)
            save.assert_called_once_with(
                "Markdoc", "2", "Unit 2", "2", str(root / "images" / "2"),
                set(), False, False,
            )
            self.assertIn("LLM API request failed for 1 - Unit 1.pptx", stderr.getvalue())
            self.assertEqual(stdout.getvalue(), "")


if __name__ == "__main__":
    unittest.main()
