from copy import deepcopy
import contextlib
import io
import json
import os
import signal
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

from openai import APIConnectionError, APIError, APIStatusError, APITimeoutError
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
        network = patch.object(extract, "urlopen", side_effect=AssertionError("Unexpected network access"))
        network.start()
        self.addCleanup(network.stop)

    def test_default_paths_are_anchored_to_script_directory(self):
        script_dir = Path(extract.__file__).resolve().parent
        self.assertEqual(extract.INPUT_DIR, str(script_dir / "input"))
        self.assertEqual(extract.LOCAL_IMG_DIR, str(script_dir / "input" / "extracted_images"))
        self.assertEqual(extract.ASSETS_DIR, str(script_dir.parent / "packages/admin/src/assets/images/courses"))
        self.assertEqual(extract.CONTENT_DIR, str(script_dir.parent / "packages/admin/src/content/en/courses"))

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
                    run.assert_called_once_with(
                        "manual", True, config, None, False, yes, context=None, refine=False,
                    )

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
            prompt = stdout.getvalue()
            self.assertIn("escape each inner quote", prompt)
            self.assertIn("preserve left-to-right visual order", prompt)
            self.assertIn("underscore blanks and drawn lines or boxes", prompt)
            self.assertIn("Combine each sequence as one logical quiz", prompt)
            self.assertIn("quiz option prefixes and supportive feedback in Rule 8", prompt)
            self.assertIn("splitting multi-blank sentences into separate prompt and input pairs", prompt)
            self.assertNotIn("Rules 9, 10, or 12", prompt)
            self.assertNotIn("contextForAI on textInput", prompt)
            self.assertNotIn("{% activity", prompt)
            self.assertNotIn("{% textInput", prompt)
            self.assertFalse((root / "content").exists())
            self.assertFalse((root / "assets").exists())

    def test_matching_filename_needs_no_inference(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            path = root / "1.2 - Example.pptx"
            presentation = Presentation()
            presentation.slides.add_slide(presentation.slide_layouts[6])
            presentation.save(path)
            with patch.object(extract, "LOCAL_IMG_DIR", str(root / "images")), \
                    patch.object(extract, "CONTENT_DIR", str(root / "content")), \
                    patch.object(extract, "ASSETS_DIR", str(root / "assets")), \
                    patch.object(extract, "get_llms_schema_context", return_value=("schema", True)), \
                    patch.object(extract, "infer_unit_and_title") as infer, \
                    patch.object(extract, "call_llm_api", return_value="Markdoc") as api, \
                    contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(extract.extract_pptx_data("api", False, {}, str(path), no_prompt=True), 0)
            infer.assert_not_called()
            self.assertEqual(api.call_count, 1)
            self.assertTrue((root / "content" / "1-2.mdoc").is_file())

    def test_infers_metadata_from_first_non_skipped_slide(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            path = root / "TA 10 Step 2.pptx"
            presentation = Presentation()
            for text in ("Consortium", "Topic 10 Step 2: People's choices", "Later slide"):
                slide = presentation.slides.add_slide(presentation.slide_layouts[6])
                slide.shapes.add_textbox(100000, 100000, 3000000, 500000).text = text
            presentation.save(path)
            client = Mock()
            client.chat.completions.create.side_effect = [
                SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(
                    content='<think>reasoning</think>\n```json\n'
                            '{"unit":"10.2","title":"  People\'s   choices  "}\n```'
                ))]),
                SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content="Markdoc"))]),
            ]
            config = {"api_key": "key", "base_url": None, "model": "model"}
            with patch.object(extract, "LOCAL_IMG_DIR", str(root / "images")), \
                    patch.object(extract, "CONTENT_DIR", str(root / "content")), \
                    patch.object(extract, "ASSETS_DIR", str(root / "assets")), \
                    patch.object(extract, "get_llms_schema_context", return_value=("schema", True)), \
                    patch.object(extract, "OpenAI", return_value=client), \
                    contextlib.redirect_stderr(io.StringIO()) as stderr:
                self.assertEqual(extract.extract_pptx_data("api", False, config, str(path), no_prompt=True), 0)
            self.assertEqual(client.chat.completions.create.call_count, 2)
            prompt = client.chat.completions.create.call_args_list[0].kwargs["messages"][0]["content"]
            self.assertIn("TA 10 Step 2.pptx", prompt)
            self.assertIn("Topic 10 Step 2: People's choices", prompt)
            self.assertNotIn("Consortium", prompt)
            self.assertNotIn("Later slide", prompt)
            self.assertIn('unit "10.2"', prompt)
            self.assertTrue(path.is_file())
            output = (root / "content" / "10-2.mdoc").read_text(encoding="utf-8")
            self.assertTrue(output.startswith("---\nunit: '10.2'\ntitle: 'People''s choices'\n---\n"))
            self.assertIn("unit 10.2, title People's choices", stderr.getvalue())

    def test_invalid_inference_skips_file_and_continues_batch(self):
        cases = [
            (json.dumps({"unit": unit, "title": "Title"}), "inferred unit is missing or invalid")
            for unit in (None, "10.2x", 10)
        ] + [
            ('{"unit":"1.2","title":null}', "inferred title is missing or invalid"),
            ('{"unit":"1.2","title":"  "}', "inferred title is missing or invalid"),
            ("not JSON", "invalid inference response"),
        ]
        for response, message in cases:
            with self.subTest(response=response), tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                files = [root / "unknown.pptx", root / "3 - Valid.pptx"]
                for path in files:
                    presentation = Presentation()
                    presentation.slides.add_slide(presentation.slide_layouts[6])
                    presentation.save(path)
                with patch.object(extract, "LOCAL_IMG_DIR", str(root / "images")), \
                        patch.object(extract, "CONTENT_DIR", str(root / "content")), \
                        patch.object(extract, "ASSETS_DIR", str(root / "assets")), \
                        patch.object(extract.glob, "glob", return_value=list(map(str, files))), \
                        patch.object(extract, "get_llms_schema_context", return_value=("schema", True)), \
                        patch.object(extract, "call_llm_api", side_effect=[
                            response, "Markdoc"
                        ]) as api, \
                        contextlib.redirect_stderr(io.StringIO()) as stderr:
                    self.assertEqual(extract.extract_pptx_data("api", False, {}, no_prompt=True), 0)
                self.assertEqual(api.call_count, 2)
                self.assertIn(message, stderr.getvalue())
                self.assertTrue((root / "content" / "3.mdoc").is_file())

    def test_conflicting_inferred_and_named_units_are_both_skipped(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            files = [root / "10.2 - Named.pptx", root / "TA 10 Step 2.pptx", root / "3 - Valid.pptx"]
            for path in files:
                presentation = Presentation()
                presentation.slides.add_slide(presentation.slide_layouts[6])
                presentation.save(path)
            (root / "content").mkdir()
            existing = root / "content" / "10-2.mdoc"
            existing.write_text("existing", encoding="utf-8")
            with patch.object(extract, "LOCAL_IMG_DIR", str(root / "images")), \
                    patch.object(extract, "CONTENT_DIR", str(root / "content")), \
                    patch.object(extract, "ASSETS_DIR", str(root / "assets")), \
                    patch.object(extract.glob, "glob", return_value=list(map(str, files))), \
                    patch.object(extract, "get_llms_schema_context", return_value=("schema", True)), \
                    patch.object(extract, "call_llm_api", side_effect=[
                        '{"unit":"10.2","title":"Inferred"}', "Markdoc"
                    ]) as api, \
                    contextlib.redirect_stderr(io.StringIO()) as stderr:
                self.assertEqual(extract.extract_pptx_data("api", False, {}, no_prompt=True), 0)
            self.assertEqual(api.call_count, 2)
            self.assertIn("Conflicting unit folder '10-2'", stderr.getvalue())
            self.assertIn(files[0].name, stderr.getvalue())
            self.assertIn(files[1].name, stderr.getvalue())
            self.assertFalse((root / "images" / "10-2").exists())
            self.assertEqual(existing.read_text(encoding="utf-8"), "existing")
            self.assertTrue((root / "content" / "3.mdoc").is_file())

    def test_nonmatching_filenames_never_infer_in_manual_or_dry_run(self):
        for mode, dry_run in (("manual", False), ("manual", True), ("api", True)):
            with self.subTest(mode=mode, dry_run=dry_run), tempfile.TemporaryDirectory() as temp:
                path = Path(temp) / "unknown.pptx"
                path.touch()
                with patch.object(extract, "call_llm_api") as api, \
                        patch.object(extract, "Presentation") as presentation, \
                        contextlib.redirect_stderr(io.StringIO()) as stderr:
                    self.assertEqual(extract.extract_pptx_data(mode, dry_run, {}, str(path)), 0)
                api.assert_not_called()
                presentation.assert_not_called()
                self.assertIn("inference requires --api without --dry-run", stderr.getvalue())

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
                factory.assert_called_once_with(
                    api_key="key", base_url="https://example.test/v1", max_retries=0, timeout=120.0,
                )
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

    def test_api_rejects_empty_response_after_stripping(self):
        config = {"api_key": "key", "base_url": None, "model": "model"}
        client = Mock()
        client.chat.completions.create.return_value = SimpleNamespace(
            choices=[SimpleNamespace(message=SimpleNamespace(content="```markdoc\n```"))]
        )
        with patch.object(extract, "OpenAI", return_value=client), \
                contextlib.redirect_stderr(io.StringIO()), \
                self.assertRaisesRegex(ValueError, "empty response"):
            extract.call_llm_api("prompt", config)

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

    def test_api_retries_transient_errors_and_exhaustion(self):
        config = {"api_key": "key", "base_url": None, "model": "model"}
        request = Mock(headers={})
        status = lambda code: APIStatusError(
            f"HTTP {code}", response=Mock(request=request, status_code=code, headers={}, history=[], next_request=None), body=None,
        )
        client = Mock()
        client.chat.completions.create.side_effect = [
            APIConnectionError(request=request), APITimeoutError(request=request),
            status(429), status(503),
            SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content="Success"))]),
        ]
        with patch.object(extract, "OpenAI", return_value=client), \
                patch.object(extract, "wait_for_retry") as wait, \
                contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(extract.call_llm_api("prompt", config), "Success")
        self.assertEqual([call.args[0] for call in wait.call_args_list], list(extract.RETRY_DELAYS[:4]))
        self.assertEqual(client.chat.completions.create.call_count, 5)

        client.chat.completions.create.reset_mock(side_effect=True)
        client.chat.completions.create.side_effect = status(503)
        with patch.object(extract, "OpenAI", return_value=client), \
                patch.object(extract, "wait_for_retry") as wait, \
                contextlib.redirect_stderr(io.StringIO()), \
                self.assertRaises(APIStatusError):
            extract.call_llm_api("prompt", config)
        self.assertEqual(client.chat.completions.create.call_count, len(extract.RETRY_DELAYS) + 1)
        self.assertEqual([call.args[0] for call in wait.call_args_list], list(extract.RETRY_DELAYS))
        self.assertLessEqual(sum(extract.RETRY_DELAYS), 2 * 60 * 60)
        self.assertGreaterEqual(extract.RETRY_DELAYS[-1], 60 * 60)

        client.chat.completions.create.reset_mock(side_effect=True)
        client.chat.completions.create.side_effect = status(400)
        with patch.object(extract, "OpenAI", return_value=client), \
                patch.object(extract, "wait_for_retry") as wait, \
                contextlib.redirect_stderr(io.StringIO()), \
                self.assertRaises(APIStatusError):
            extract.call_llm_api("prompt", config)
        wait.assert_not_called()
        self.assertEqual(client.chat.completions.create.call_count, 1)

    def test_schema_fetch_retries_transient_http_error(self):
        from urllib.error import HTTPError
        error = HTTPError(extract.LLMS_SCHEMA_URL, 503, "unavailable", {}, None)
        with patch.object(extract, "urlopen", side_effect=[error, io.BytesIO(b"Schema")]) as opener, \
                patch.object(extract, "wait_for_retry") as wait, \
                contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(extract.get_llms_schema_context(), ("Schema", True))
        self.assertEqual(opener.call_count, 2)
        wait.assert_called_once_with(extract.RETRY_DELAYS[0])

    def test_signal_handlers_stop_wait_and_escalate(self):
        previous = {sig: signal.getsignal(sig) for sig in (signal.SIGINT, signal.SIGTERM)}
        with contextlib.redirect_stderr(io.StringIO()), extract.interrupt_handlers():
            signal.raise_signal(signal.SIGINT)
            with self.assertRaises(extract.ConversionInterrupted):
                extract.wait_for_retry(3600)
            with patch.object(extract.os, "_exit", side_effect=SystemExit) as immediate:
                with self.assertRaises(SystemExit):
                    signal.raise_signal(signal.SIGTERM)
                immediate.assert_called_once_with(128 + signal.SIGTERM)
        self.assertFalse(extract._stop_event.is_set())
        self.assertEqual({sig: signal.getsignal(sig) for sig in previous}, previous)

        def terminate(*_args, **_kwargs):
            signal.raise_signal(signal.SIGTERM)
            extract.check_interrupted()

        with patch.object(sys, "argv", ["converter", "--api", "-y"]), \
                patch.object(extract, "resolve_config", return_value={"api_key": "key", "model": "model", "base_url": None}), \
                patch.object(extract, "extract_pptx_data", side_effect=terminate), \
                contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(extract.main(), 143)

    def test_signal_interrupts_in_flight_request(self):
        config = {"api_key": "key", "base_url": None, "model": "model"}
        started = threading.Event()
        release = threading.Event()
        finished = threading.Event()
        client = Mock()

        def blocked_request(**_kwargs):
            started.set()
            release.wait()
            finished.set()
            return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content="unused"))])

        def interrupt():
            if started.wait(2):
                signal.raise_signal(signal.SIGINT)

        client.chat.completions.create.side_effect = blocked_request
        sender = threading.Thread(target=interrupt)
        try:
            with patch.object(extract, "OpenAI", return_value=client), \
                    contextlib.redirect_stderr(io.StringIO()), extract.interrupt_handlers():
                sender.start()
                with self.assertRaises(extract.ConversionInterrupted):
                    extract.call_llm_api("prompt", config)
        finally:
            release.set()
            sender.join(timeout=2)
            self.assertTrue(finished.wait(2))
        self.assertEqual(client.chat.completions.create.call_count, 1)

    def test_interrupted_slide_extraction_and_result_resume(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            input_path = root / "1 - Example.pptx"
            presentation = Presentation()
            for index in range(3):
                slide = presentation.slides.add_slide(presentation.slide_layouts[6])
                slide.shapes.add_textbox(100000, 100000, 3000000, 500000).text = f"Slide {index + 1}"
            presentation.save(input_path)
            original_pptx = input_path.read_bytes()
            local = root / "local"
            content = root / "content" / "en" / "courses"
            assets = root / "assets"
            content.mkdir(parents=True)
            output = content / "1.mdoc"
            output.write_text("existing output", encoding="utf-8")
            checkpoint_path = local / "1" / ".pptx-conversion-checkpoint.json"
            config = {"api_key": "key", "base_url": "https://example.test/v1", "model": "model"}
            real_parse = extract.extract_rich_text

            def parse_then_interrupt(shape):
                result = real_parse(shape)
                extract._stop_event.set()
                return result

            with patch.object(extract, "LOCAL_IMG_DIR", str(local)), \
                    patch.object(extract, "CONTENT_DIR", str(content)), \
                    patch.object(extract, "ASSETS_DIR", str(assets)), \
                    patch.object(extract, "get_llms_schema_context", return_value=("schema", True)), \
                    contextlib.redirect_stderr(io.StringIO()):
                try:
                    with patch.object(extract, "extract_rich_text", side_effect=parse_then_interrupt), \
                            self.assertRaises(extract.ConversionInterrupted):
                        extract.extract_pptx_data("api", False, config, str(input_path), no_prompt=True)
                finally:
                    extract._stop_event.clear()
                self.assertEqual(len(json.loads(checkpoint_path.read_text(encoding="utf-8"))["slides"]), 1)
                self.assertEqual(output.read_text(encoding="utf-8"), "existing output")
                saved_first = checkpoint_path.read_bytes()
                with self.assertRaisesRegex(ValueError, "input or settings do not match"):
                    extract.extract_pptx_data("api", False, {**config, "model": "different"}, str(input_path), no_prompt=True)
                tampered = json.loads(saved_first)
                tampered["slides"][0]["elements"][0]["content"] = "altered"
                checkpoint_path.write_text(json.dumps(tampered), encoding="utf-8")
                with self.assertRaisesRegex(ValueError, "checksum mismatch"):
                    extract.extract_pptx_data("api", False, config, str(input_path), no_prompt=True)
                checkpoint_path.write_text("{invalid", encoding="utf-8")
                with self.assertRaisesRegex(ValueError, "Invalid or mismatched checkpoint"):
                    extract.extract_pptx_data("api", False, config, str(input_path), no_prompt=True)
                checkpoint_path.write_bytes(saved_first)

                real_replace = extract.os.replace

                def fail_publication(source, destination):
                    if Path(destination) == output:
                        raise OSError("publication failed")
                    real_replace(source, destination)

                with patch.object(extract, "extract_rich_text", wraps=extract.extract_rich_text) as parse_text, \
                        patch.object(extract, "call_llm_api", return_value="{% slideshow %}\n{% /slideshow %}") as api, \
                        patch.object(extract.os, "replace", side_effect=fail_publication):
                    with self.assertRaisesRegex(OSError, "publication failed"):
                        extract.extract_pptx_data("api", False, config, str(input_path), no_prompt=True)
                self.assertEqual(parse_text.call_count, 2)
                self.assertEqual(api.call_count, 1)
                saved = json.loads(checkpoint_path.read_text(encoding="utf-8"))
                self.assertEqual(len(saved["slides"]), 3)
                self.assertIn("response", saved["result"])
                self.assertEqual(output.read_text(encoding="utf-8"), "existing output")
                self.assertEqual(list(content.glob("*.conversion-tmp")), [])

                input_path.write_bytes(original_pptx + b"changed")
                with self.assertRaisesRegex(ValueError, "input or settings do not match"):
                    extract.extract_pptx_data("api", False, config, str(input_path), no_prompt=True)
                input_path.write_bytes(original_pptx)
                with patch.object(extract, "get_llms_schema_context", return_value=("different schema", True)), \
                        self.assertRaisesRegex(ValueError, "Prompt or schema changed"):
                    extract.extract_pptx_data("api", False, config, str(input_path), no_prompt=True)

                with patch.object(extract, "extract_rich_text") as parse_text, \
                        patch.object(extract, "call_llm_api") as api:
                    self.assertEqual(extract.extract_pptx_data("api", False, config, str(input_path), no_prompt=True), 0)
                parse_text.assert_not_called()
                api.assert_not_called()
                self.assertIn("unit: '1'", output.read_text(encoding="utf-8"))
                self.assertFalse(checkpoint_path.exists())

    def test_batch_resume_preserves_completed_units(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            files = []
            for unit in (1, 2):
                presentation = Presentation()
                slide = presentation.slides.add_slide(presentation.slide_layouts[6])
                slide.shapes.add_textbox(100000, 100000, 3000000, 500000).text = f"Slide {unit}"
                file = root / f"{unit} - Unit {unit}.pptx"
                presentation.save(file)
                files.append(str(file))
            local = root / "local"
            content = root / "content" / "en" / "courses"
            config = {"api_key": "key", "base_url": None, "model": "model"}
            error = APIError("failed", request=Mock(headers={}), body=None)
            response = "{% slideshow %}\n{% /slideshow %}"
            with patch.object(extract, "LOCAL_IMG_DIR", str(local)), \
                    patch.object(extract, "CONTENT_DIR", str(content)), \
                    patch.object(extract, "ASSETS_DIR", str(root / "assets")), \
                    patch.object(extract.glob, "glob", return_value=files), \
                    patch.object(extract, "get_llms_schema_context", return_value=("schema", True)), \
                    contextlib.redirect_stderr(io.StringIO()):
                with patch.object(extract, "call_llm_api", side_effect=[response, error]) as api, \
                        self.assertRaises(APIError):
                    extract.extract_pptx_data("api", False, config, no_prompt=True)
                self.assertEqual(api.call_count, 2)
                first_checkpoint = local / "1" / ".pptx-conversion-checkpoint.json"
                self.assertIn("completed", json.loads(first_checkpoint.read_text(encoding="utf-8"))["result"])
                first_output = content / "1.mdoc"
                original = first_output.read_bytes()
                first_output.write_text("edited", encoding="utf-8")
                with self.assertRaisesRegex(ValueError, "Published output changed"):
                    extract.extract_pptx_data("api", False, config, no_prompt=True)
                first_output.write_bytes(original)
                with patch.object(extract, "call_llm_api", return_value=response) as api:
                    self.assertEqual(extract.extract_pptx_data("api", False, config, no_prompt=True), 0)
                self.assertEqual(api.call_count, 1)
                self.assertFalse(first_checkpoint.exists())
                self.assertFalse((local / "2" / ".pptx-conversion-checkpoint.json").exists())
                self.assertTrue((content / "2.mdoc").is_file())

    def test_image_copy_failure_does_not_replace_existing_markdoc(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            images = root / "images"
            images.mkdir()
            (images / "slide_1_picture.png").write_bytes(b"image")
            content = root / "content" / "en" / "courses"
            content.mkdir(parents=True)
            output = content / "1.mdoc"
            output.write_text("existing output", encoding="utf-8")
            real_write = extract.atomic_write

            def failing_write(path, data):
                if Path(path).suffix == ".png":
                    raise OSError("asset write failed")
                real_write(path, data)

            with patch.object(extract, "CONTENT_DIR", str(content)), \
                    patch.object(extract, "ASSETS_DIR", str(root / "assets")), \
                    patch.object(extract, "atomic_write", side_effect=failing_write), \
                    contextlib.redirect_stderr(io.StringIO()), \
                    self.assertRaisesRegex(OSError, "asset write failed"):
                extract.postprocess_and_save(
                    "![](slide_1_picture.png)", "1", "Example", "1", str(images),
                    {"slide_1_picture.png"}, no_prompt=True,
                )
            self.assertEqual(output.read_text(encoding="utf-8"), "existing output")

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
                                patch.object(extract, "completed_output", return_value={"output_hash": "test", "images": {}, "arasaac": False}), \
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
            real_save = extract.save_checkpoint

            def save_then_interrupt(path, checkpoint):
                real_save(path, checkpoint)
                if len(checkpoint["slides"]) == 1:
                    extract._stop_event.set()

            with patch.object(extract, "LOCAL_IMG_DIR", str(root / "images")), \
                    patch.object(extract, "get_llms_schema_context", return_value=("schema", True)), \
                    patch.object(extract, "call_llm_api", return_value="result") as api, \
                    patch.object(extract, "postprocess_and_save", return_value=False) as save, \
                    patch.object(extract, "completed_output", return_value={"output_hash": "test", "images": {}, "arasaac": False}), \
                    contextlib.redirect_stderr(io.StringIO()):
                try:
                    with patch.object(extract, "save_checkpoint", side_effect=save_then_interrupt), \
                            self.assertRaises(extract.ConversionInterrupted):
                        extract.extract_pptx_data("api", False, {}, str(pptx_path))
                finally:
                    extract._stop_event.clear()
                self.assertEqual(extract.extract_pptx_data("api", False, {}, str(pptx_path)), 0)
            saved = set(p.name for p in (root / "images" / "1").iterdir())
            self.assertEqual(saved, {genuine, same_slide1, same_slide2})
            self.assertEqual(save.call_args.args[5], saved)
            prompt = api.call_args.args[0]
            for name in (logo1, logo2, logo_elsewhere, fallback):
                self.assertNotIn(name, prompt)
            self.assertIn(genuine, prompt)
            self.assertIn("sequential multiple-choice game or reflection slides", prompt)
            self.assertIn("Combine each sequence as one logical quiz", prompt)
            self.assertNotIn("{% quiz", prompt)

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

    def test_unicode_escape_decoding(self):
        cases = [
            (r"\u201CHello\u201d", "\u201cHello\u201d"),
            (r"One\u00a0two", "One\u00a0two"),
            (r"\uD83D\uDE00", "\U0001F600"),
            (r"Año café \u00f1 “quoted” 😀", "Año café ñ “quoted” 😀"),
            (r"\\u201C", r"\\u201C"),
            (r"\\\u201C", "\\\\\u201c"),
            (r"\\uD83D\uDE00", r"\\uD83D\uDE00"),
            (r"\uD83D alone \uDE00", r"\uD83D alone \uDE00"),
            (r"\u12 \uZZZZ \n", r"\u12 \uZZZZ \n"),
            (r"{% slide title=\u0022Title\u0022 %}", '{% slide title="Title" %}'),
        ]
        for source, expected in cases:
            with self.subTest(source=source):
                self.assertEqual(extract.decode_unicode_escapes(source), expected)

    def test_postprocessing_decodes_unicode_before_sanitizing_and_normalizing(self):
        response = (
            r'{% slide title="Say \u0022hi\u0022" %}' "\n"
            r"\u201CQuoted\u201D One\u00a0two \\u201C" "\n"
            r'{% orderGame items=[{text: "A \u0022yes\u0022"}] /%}' "\n"
            "{% /slide %}"
        )
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            images = root / "images"
            images.mkdir()
            with patch.object(extract, "CONTENT_DIR", str(root / "content")), \
                    patch.object(extract, "ASSETS_DIR", str(root / "assets")), \
                    patch.object(extract, "clean_unused_images", return_value=False), \
                    contextlib.redirect_stderr(io.StringIO()):
                extract.postprocess_and_save(response, "10.3", "Example", "10-3", str(images))
            result = (root / "content" / "10-3.mdoc").read_text(encoding="utf-8")
        self.assertIn(r'title="Say \"hi\""', result)
        self.assertIn("\u201cQuoted\u201d One two " r"\\u201C", result)
        self.assertIn(r'{text: "A \"yes\""}', result)

    def test_malformed_arasaac_descr_warns_without_converting(self):
        malformed = [
            "12345/house", "12345 - name", "12345: name", "12345 / casa\nlabel",
            "12345/" + "x" * 200,
        ]
        normal = [
            "2 people talking", "Step 1", "", "   ", "24/7 support", "16:9 screen",
            "100-year-old tree", "1990 - 2000", "12345", "12345\nhouse",
        ]
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            pptx_path = root / "1 - Example.pptx"
            presentation = Presentation()
            image = io.BytesIO()
            Image.new("RGB", (10, 10), "white").save(image, format="PNG")
            for index, descr in enumerate(malformed + normal):
                slide = presentation.slides.add_slide(presentation.slide_layouts[6])
                image.seek(0)
                picture = slide.shapes.add_picture(image, Inches(2), Inches(2), Inches(1), Inches(1))
                picture.name = f"Picture {index}"
                picture._element.xpath(".//p:cNvPr")[0].set("descr", descr)
            presentation.save(pptx_path)
            with patch.object(extract, "LOCAL_IMG_DIR", str(root / "images")), \
                    patch.object(extract, "CONTENT_DIR", str(root / "content")), \
                    patch.object(extract, "get_llms_schema_context", return_value=("schema", True)), \
                    contextlib.redirect_stdout(io.StringIO()) as stdout, \
                    contextlib.redirect_stderr(io.StringIO()) as stderr:
                self.assertEqual(extract.extract_pptx_data("manual", True, {}, str(pptx_path)), 0)

        warnings = [line for line in stderr.getvalue().splitlines() if "malformed ARASAAC" in line]
        self.assertEqual(len(warnings), len(malformed))
        for index, warning in enumerate(warnings):
            self.assertIn(f"Slide {index + 1}, shape 'Picture {index}'", warning)
        self.assertIn("'12345/house'", warnings[0])
        self.assertIn(r"'12345 / casa\nlabel'", warnings[3])
        self.assertIn("x" * 94 + "...'", warnings[4])
        self.assertNotIn("x" * 95, warnings[4])
        data = stdout.getvalue().split("<input>\n", 1)[1]
        self.assertEqual(data.count("] Arasaac: "), 2)
        self.assertEqual(data.count("] Image: "), len(malformed + normal) - 2)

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
            corner_pictogram = slide.shapes.add_picture(
                image, Inches(8.5), Inches(0.6), Inches(1), Inches(1)
            )
            corner_pictogram._element.xpath(".//p:cNvPr")[0].set(
                "descr", "13579\ncorner pictogram"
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
            self.assertRegex(
                data,
                r"\[X:[\d.]+, Y:[\d.]+, W:[\d.]+, H:[\d.]+\] "
                r'Arasaac: \[ID: 16885, Alt: "raise hand"\]',
            )
            self.assertIn(f'Arasaac: [ID: 24680, Alt: "{picture_name}"]', data)
            self.assertIn(
                'Arasaac: [ID: 13579, Alt: "corner pictogram"]',
                data,
            )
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
            '{% question %}\n'
            '![Choice](slide_3_Freeform_8.png)\n'
            '{% answer isCorrect=true explanation="Say "yes" or no" %}\n'
            '![](slide_3_icon.png)\n'
            '{% /answer %}\n'
            '{% /question %}\n'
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
            self.assertIn('explanation="Say \\"yes\\" or no"', result)
            self.assertIn(f'![Choice]({asset_path}slide_3_Freeform_8.png)', result)
            self.assertIn(f'![]({asset_path}slide_3_icon.png)', result)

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

    def test_api_error_stops_batch(self):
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
                with self.assertRaises(APIError):
                    extract.extract_pptx_data("api", False, {})
            self.assertEqual(api.call_count, 1)
            save.assert_not_called()
            self.assertIn("Processing: Unit 1", stderr.getvalue())
            self.assertNotIn("Processing: Unit 2", stderr.getvalue())
            self.assertEqual(stdout.getvalue(), "")

    def test_invalid_presentation_aborts_batch(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            first = root / "1 - Bad.pptx"
            second = root / "2 - Later.pptx"
            first.write_bytes(b"not a presentation")
            second.write_bytes(b"also not a presentation")
            with patch.object(extract, "LOCAL_IMG_DIR", str(root / "images")), \
                    patch.object(extract.glob, "glob", return_value=[str(first), str(second)]), \
                    patch.object(extract, "call_llm_api") as api, \
                    contextlib.redirect_stderr(io.StringIO()) as stderr:
                with self.assertRaisesRegex(RuntimeError, "Error processing 1 - Bad.pptx"):
                    extract.extract_pptx_data("api", False, {})
            api.assert_not_called()
            self.assertNotIn("Processing: Unit 2", stderr.getvalue())

    @contextlib.contextmanager
    def arasaac_workspace(self, text, images=("a.png",)):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            content = root / "content" / "en" / "courses"
            assets = root / "assets" / "8-2"
            content.mkdir(parents=True)
            assets.mkdir(parents=True)
            for name in images:
                (assets / name).write_bytes(b"image")
            mdoc = content / "8-2.mdoc"
            mdoc.write_bytes(text.encode("utf-8"))
            with patch.object(extract, "CONTENT_DIR", str(content)), \
                    patch.object(extract, "ASSETS_DIR", str(root / "assets")), \
                    patch.object(extract, "LOCAL_IMG_DIR", str(root / "local")):
                yield root, mdoc, assets

    def run_cli(self, *arguments):
        stderr = io.StringIO()
        with patch.object(sys, "argv", ["converter", *arguments]), \
                patch.object(sys.stdin, "isatty", return_value=False), \
                patch.object(extract, "resolve_config") as config, \
                patch.object(extract, "call_llm_api") as api, \
                contextlib.redirect_stderr(stderr):
            code = extract.main()
        config.assert_not_called()
        api.assert_not_called()
        return code, stderr.getvalue()

    def test_replace_arasaac_standalone_lines_preserve_formatting_and_escape_alt(self):
        path = "@admin-assets/images/courses/8-2/"
        source = (
            f"---\r\nunit: '8.2'\r\n---\r\n\r\n![old]({path}a.png)\r\n\r\n"
            f"{{% question %}}\r\n{{% answer isCorrect=true %}}\r\n  ![](<{path}b (1).png>)\r\n"
            "{% /answer %}\r\n{% /question %}\r\n"
        )
        with self.arasaac_workspace(source, ("a.png", "b (1).png")) as (_, mdoc, assets):
            mdoc.chmod(0o644)
            mode = mdoc.stat().st_mode
            code, output = self.run_cli(
                "--unit", "8.2", "--prune-images", "--replace-arasaac", r'a.png=123:Say "hi": a\b',
                "--replace-arasaac", "8-2/b (1).png=456:yes = no",
            )
            self.assertEqual(code, 0)
            expected = source.replace(f"![old]({path}a.png)", r'{% arasaac id="123" alt="Say \"hi\": a\\b" /%}')
            expected = expected.replace(f"![](<{path}b (1).png>)", '{% arasaac id="456" alt="yes = no" /%}')
            self.assertEqual(mdoc.read_bytes().decode("utf-8"), expected)
            self.assertEqual(mdoc.stat().st_mode, mode)
            self.assertEqual(list(assets.iterdir()), [])
            self.assertEqual(list(mdoc.parent.iterdir()), [mdoc])
            self.assertIn("npm run web:sync-arasaac", output)
            self.assertNotIn("did not match", output)

    def test_replace_arasaac_skips_unsafe_references_and_reports_unmatched(self):
        source = "\n".join([
            "Text ![](a.png) inline",
            "",
            "A paragraph",
            "![](a.png)",
            "",
            '{% flashcard image="a.png" %}',
            "{% /flashcard %}",
            "{% imageContainer",
            "    width=10 %}",
            "![](a.png)",
            "{% /imageContainer %}",
            "```",
            "![](a.png)",
            "```",
            "![](other-a.png)",
            "",
        ])
        with self.arasaac_workspace(source) as (_, mdoc, assets):
            code, output = self.run_cli(
                "--unit", "8-2", "--prune-images",
                "--replace-arasaac", "a.png=1:A", "--replace-arasaac", "missing.png=2:B",
            )
            self.assertEqual(code, 0)
            self.assertEqual(mdoc.read_text(encoding="utf-8"), source)
            self.assertTrue((assets / "a.png").is_file())
            for number, reason in (
                (1, "inline image"), (4, "text paragraph"), (6, "tag attribute"),
                (10, "imageContainer"), (13, "code block"),
            ):
                self.assertRegex(output, rf"Line {number}: skipped a\.png \([^)]*{reason}")
            self.assertEqual(output.count(": skipped "), 5)
            self.assertIn("did not match anything in 8-2.mdoc: missing.png", output)
            self.assertNotIn("did not match anything in 8-2.mdoc: a.png", output)
            self.assertNotIn("sync-arasaac", output)

    def test_replace_arasaac_dry_run_reports_future_unused_images_without_writing(self):
        source = "![](a.png)\n\n![](kept.png)\n"
        with self.arasaac_workspace(source, ("a.png", "kept.png")) as (_, mdoc, assets):
            with patch.object(extract, "atomic_write") as write:
                code, output = self.run_cli(
                    "-f", str(mdoc), "--dry-run", "--prune-images", "--replace-arasaac", "a.png=1:A",
                )
            self.assertEqual(code, 0)
            write.assert_not_called()
            self.assertEqual(mdoc.read_text(encoding="utf-8"), source)
            self.assertTrue((assets / "a.png").is_file())
            self.assertIn("Line 1: would replace a.png", output)
            self.assertIn(str(assets / "a.png"), output)
            self.assertNotIn(str(assets / "kept.png"), output)
            self.assertNotIn("sync-arasaac", output)

    def test_replace_arasaac_json_file_and_validation(self):
        with self.arasaac_workspace("![](a.png)\n") as (root, mdoc, assets):
            mapping = root / "mapping.json"
            mapping.write_text('{"a.png": {"id": 7, "alt": "House"}}', encoding="utf-8")
            for value in ("a.png", "a.png=abc:A", "a.png=1:  ", "=1:A"):
                with self.subTest(value=value):
                    self.assertEqual(self.run_cli("--unit", "8-2", "--replace-arasaac", value)[0], 1)
            self.assertEqual(self.run_cli(
                "--unit", "8-2", "--replace-arasaac-file", str(mapping), "--replace-arasaac", "a.png=1:A",
            )[0], 1)
            for arguments in (
                [], ["--unit", "8-2", "-f", str(mdoc)], ["--unit", "../8"],
                ["--unit", "8-2", "--api"], ["--unit", "8-2", "--manual"],
                ["--unit", "8-2", "--clean-images-only"],
            ):
                with self.subTest(arguments=arguments), self.assertRaises(SystemExit) as error:
                    self.run_cli("--replace-arasaac", "a.png=1:A", *arguments)
                self.assertEqual(error.exception.code, 2)
            self.assertEqual(mdoc.read_text(encoding="utf-8"), "![](a.png)\n")

            with patch.dict(os.environ, {"INIT_CWD": str(root)}):
                code, output = self.run_cli(
                    "-f", "content/en/courses/8-2.mdoc", "--replace-arasaac-file", "mapping.json",
                )
            self.assertEqual(code, 0)
            self.assertEqual(mdoc.read_text(encoding="utf-8"), '{% arasaac id="7" alt="House" /%}\n')
            self.assertTrue((assets / "a.png").is_file())  # No confirmation without a terminal.
            self.assertIn("Unused images were not deleted", output)

    @contextlib.contextmanager
    def llm_workspace(self, draft=None, response="Markdoc"):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            pptx = root / "10.5 - Reliability Game.pptx"
            presentation = Presentation()
            slide = presentation.slides.add_slide(presentation.slide_layouts[6])
            slide.shapes.add_textbox(100000, 100000, 3000000, 500000).text = "Source story card"
            presentation.save(pptx)
            content = root / "content" / "en" / "courses"
            content.mkdir(parents=True)
            mdoc = content / "10-5.mdoc"
            if draft is not None:
                mdoc.write_text(draft, encoding="utf-8")
            client = Mock()
            client.chat.completions.create.return_value = SimpleNamespace(
                choices=[SimpleNamespace(message=SimpleNamespace(content=response))]
            )
            config = {"api_key": "key", "base_url": None, "model": "model"}
            with patch.object(extract, "CONTENT_DIR", str(content)), \
                    patch.object(extract, "ASSETS_DIR", str(root / "assets")), \
                    patch.object(extract, "LOCAL_IMG_DIR", str(root / "local")), \
                    patch.object(extract, "get_llms_schema_context", return_value=("schema", True)), \
                    patch.object(extract, "resolve_config", return_value=config), \
                    patch.object(extract, "OpenAI", return_value=client):
                yield SimpleNamespace(
                    root=root, pptx=pptx, mdoc=mdoc, client=client,
                    checkpoint=root / "local" / "10-5" / ".pptx-conversion-checkpoint.json",
                )

    def run_conversion(self, pptx, *arguments):
        stdout, stderr = io.StringIO(), io.StringIO()
        with patch.object(sys, "argv", ["converter", "-f", str(pptx), "-y", *arguments]), \
                patch.object(sys.stdin, "isatty", return_value=False), \
                contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            code = extract.main()
        return code, stdout.getvalue(), stderr.getvalue()

    def sent_prompt(self, client):
        return client.chat.completions.create.call_args.kwargs["messages"][0]["content"]

    def test_context_is_appended_from_inline_text_and_files(self):
        with self.llm_workspace() as work:
            (work.root / "notes.txt").write_text("Guidance from file\n", encoding="utf-8")
            with patch.dict(os.environ, {"INIT_CWD": str(work.root)}):
                code, _, _ = self.run_conversion(
                    work.pptx, "--api", "--context", "Story cards are an OrderGame", "--context", "@notes.txt",
                )
            self.assertEqual(code, 0)
            self.assertIn(
                "<extra_context>\nStory cards are an OrderGame\n\nGuidance from file\n</extra_context>",
                self.sent_prompt(work.client),
            )
            self.assertNotIn("<existing_mdoc>", self.sent_prompt(work.client))

            self.assertEqual(self.run_conversion(work.pptx, "--api")[0], 0)
            self.assertNotIn("<extra_context>", self.sent_prompt(work.client))
            # Without the "@" prefix, a value naming an existing file stays literal.
            self.assertEqual(extract.load_context([str(work.root / "notes.txt")]), str(work.root / "notes.txt"))

    def test_context_and_refine_argument_validation(self):
        with self.llm_workspace() as work:
            for value in ("@missing.txt", "  "):
                with self.subTest(value=value):
                    self.assertEqual(self.run_conversion(work.pptx, "--api", "--context", value)[0], 1)
            code, _, stderr = self.run_conversion(work.pptx, "--api", "--refine")
            self.assertEqual(code, 1)
            self.assertIn("needs an existing Markdoc file", stderr)
            work.client.chat.completions.create.assert_not_called()
        for arguments in (
            ["--refine", "--api"], ["--clean-images-only", "--unit", "1", "--context", "x"],
            ["--unit", "1", "--replace-arasaac", "a.png=1:A", "--context", "x"],
        ):
            with self.subTest(arguments=arguments), self.assertRaises(SystemExit) as error:
                self.run_cli(*arguments)
            self.assertEqual(error.exception.code, 2)

    def test_changed_context_never_reuses_checkpoint(self):
        with self.llm_workspace() as work:
            arguments = (work.pptx, "1", "Title", "api", {}, False, True)
            self.assertEqual(len({
                extract.checkpoint_fingerprint(*arguments),
                extract.checkpoint_fingerprint(*arguments, context="first"),
                extract.checkpoint_fingerprint(*arguments, context="second"),
                extract.checkpoint_fingerprint(*arguments, context="first", draft="draft"),
            }), 4)

            with patch.object(extract, "postprocess_and_save", side_effect=OSError("publication failed")):
                self.assertEqual(self.run_conversion(work.pptx, "--api", "--context", "first")[0], 1)
            self.assertTrue(work.checkpoint.is_file())
            for changed in (["--context", "second"], []):
                code, _, stderr = self.run_conversion(work.pptx, "--api", *changed)
                self.assertEqual(code, 1)
                self.assertIn("input or settings do not match", stderr)
            self.assertEqual(self.run_conversion(work.pptx, "--api", "--context", "first")[0], 0)
            self.assertEqual(work.client.chat.completions.create.call_count, 1)
            self.assertFalse(work.checkpoint.exists())

    def test_refine_sends_source_and_draft_and_preserves_frontmatter(self):
        frontmatter = "---\nunit: '10.5'\ntitle: 'Hand-edited title'\n---\n\n"
        draft = frontmatter + "Good existing slide\n"
        response = (
            "<think>plan</think>\n```markdoc\n---\nunit: '10.5'\ntitle: 'Model title'\n---\n\n"
            "Good existing slide\\u0021\u00a0Done\n```"
        )
        with self.llm_workspace(draft, response) as work:
            code, _, _ = self.run_conversion(
                work.pptx, "--api", "--refine", "--context", "Use an OrderGame",
            )
            self.assertEqual(code, 0)
            prompt = self.sent_prompt(work.client)
            self.assertIn("Source story card", prompt)
            self.assertIn("<existing_mdoc>\nGood existing slide\n</existing_mdoc>", prompt)
            self.assertIn("<extra_context>\nUse an OrderGame\n</extra_context>", prompt)
            self.assertIn("<schema>\nschema\n</schema>", prompt)
            self.assertNotIn("Hand-edited title", prompt)
            self.assertEqual(work.mdoc.read_text(encoding="utf-8"), frontmatter + "Good existing slide! Done")
            self.assertFalse(work.checkpoint.exists())

    def test_refine_dry_run_prints_prompt_without_writing(self):
        with self.llm_workspace("Good existing slide\n") as work:
            with patch.object(extract, "atomic_write") as write:
                code, stdout, _ = self.run_conversion(
                    work.pptx, "--refine", "--dry-run", "--context", "Use an OrderGame",
                )
            self.assertEqual(code, 0)
            for expected in ("Source story card", "Good existing slide", "Use an OrderGame"):
                self.assertIn(expected, stdout)
            write.assert_not_called()
            work.client.chat.completions.create.assert_not_called()
            self.assertEqual(work.mdoc.read_text(encoding="utf-8"), "Good existing slide\n")
            self.assertFalse((work.root / "local").exists())

    def test_refine_does_not_overwrite_draft_edited_during_request(self):
        with self.llm_workspace("Draft\n") as work:
            response = work.client.chat.completions.create.return_value

            def edit_then_respond(**_):
                work.mdoc.write_text("Edited meanwhile\n", encoding="utf-8")
                return response

            work.client.chat.completions.create.side_effect = edit_then_respond
            code, _, stderr = self.run_conversion(work.pptx, "--api", "--refine")
            self.assertEqual(code, 1)
            self.assertIn("changed during refinement", stderr)
            self.assertEqual(work.mdoc.read_text(encoding="utf-8"), "Edited meanwhile\n")

    def test_refine_reports_draft_deleted_during_request(self):
        with self.llm_workspace("Draft\n") as work:
            response = work.client.chat.completions.create.return_value

            def delete_then_respond(**_):
                work.mdoc.unlink()
                return response

            work.client.chat.completions.create.side_effect = delete_then_respond
            code, _, stderr = self.run_conversion(work.pptx, "--api", "--refine")
            self.assertEqual(code, 1)
            self.assertIn("changed during refinement and was not overwritten", stderr)
            self.assertFalse(work.mdoc.exists())
            self.assertTrue(work.checkpoint.is_file())

    def test_refine_preserves_crlf_newlines(self):
        frontmatter = "---\r\nunit: '10.5'\r\ntitle: 'Kept'\r\n---\r\n\r\n"
        for draft_header in (frontmatter, ""):
            with self.subTest(has_frontmatter=bool(draft_header)), \
                    self.llm_workspace("placeholder", "First\n\nSecond") as work:
                work.mdoc.write_bytes((draft_header + "Old\r\n\r\nBody\r\n").encode("utf-8"))
                code, _, _ = self.run_conversion(work.pptx, "--api", "--refine")
                self.assertEqual(code, 0)
                self.assertIn("<existing_mdoc>\nOld\n\nBody\n</existing_mdoc>", self.sent_prompt(work.client))
                result = work.mdoc.read_bytes().decode("utf-8")
                self.assertTrue(result.endswith("First\r\n\r\nSecond"))
                self.assertNotIn("\n", result.replace("\r\n", ""))
                if draft_header:
                    self.assertEqual(result, frontmatter + "First\r\n\r\nSecond")

    @unittest.skipIf(os.name == "nt", "POSIX permission bits")
    def test_atomic_write_applies_umask_to_new_files_and_keeps_existing_mode(self):
        previous = os.umask(0o027)
        try:
            with tempfile.TemporaryDirectory() as temp:
                path = Path(temp) / "new.mdoc"
                extract.atomic_write(path, b"first")
                self.assertEqual(path.stat().st_mode & 0o777, 0o640)
                path.chmod(0o604)
                extract.atomic_write(path, b"second")
                self.assertEqual(path.stat().st_mode & 0o777, 0o604)
                self.assertEqual(path.read_bytes(), b"second")
        finally:
            restored = os.umask(previous)
        self.assertEqual(restored, 0o027)

    def test_replace_arasaac_stray_closing_tag_does_not_hide_container(self):
        source = "\n".join([
            "{% /imageContainer %}",
            "",
            "{% imageContainer %}",
            "",
            "![](a.png)",
            "",
            "{% /imageContainer %}",
        ])
        text, replaced, skipped, _ = extract.replace_arasaac_images(source, {"a.png": ("1", "A")})
        self.assertEqual(text, source)
        self.assertEqual(replaced, [])
        self.assertEqual(skipped, [(5, "a.png", "imageContainer requires a Markdown image")])

    def test_replace_arasaac_reports_plain_references_in_code_and_comments(self):
        source = "```\nsrc: a.png\n```\n\n<!--\na.png\n-->\n\nSee a.png"
        _, _, skipped, _ = extract.replace_arasaac_images(source, {"a.png": ("1", "A")})
        self.assertEqual(skipped, [
            (2, "a.png", "referenced in a code block or comment"),
            (6, "a.png", "referenced in a code block or comment"),
            (9, "a.png", "referenced outside a Markdown image"),
        ])


if __name__ == "__main__":
    unittest.main()
