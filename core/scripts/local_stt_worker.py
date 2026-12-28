#!/usr/bin/env python3
"""Managed local STT worker for Softdive (pure stdlib HTTP server)."""

from __future__ import annotations

import argparse
import inspect
import json
import os
import re
import signal
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any


def emit(payload: dict[str, Any]) -> None:
    print(json.dumps(payload, ensure_ascii=False), flush=True)


def write_ready_marker(target_dir: str, engine: str, model_id: str, repo: str) -> None:
    marker_path = os.path.join(target_dir, ".softdive-ready.json")
    data = {
        "engine": engine,
        "modelId": model_id,
        "repo": repo,
        "downloadedAt": int(time.time() * 1000),
    }
    with open(marker_path, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)


def run_download(args: argparse.Namespace) -> int:
    target_dir = os.path.abspath(os.path.expanduser(args.dir))
    os.makedirs(target_dir, exist_ok=True)
    emit({"event": "progress", "stage": "모델 다운로드 중…"})

    try:
        if args.engine == "tinyasr":
            os.environ["XDG_CACHE_HOME"] = target_dir
            os.environ["TINYASR_CACHE_DIR"] = target_dir
            from tinyasr import Model  # type: ignore

            lang = args.repo or args.lang or "ko"
            _ = Model(lang)
            write_ready_marker(target_dir, args.engine, args.model_id, lang)
            emit({"event": "done", "dir": target_dir})
            return 0

        if args.engine == "mlx-audio":
            hf_cache = os.path.join(target_dir, ".hf-cache")
            os.makedirs(hf_cache, exist_ok=True)
            os.environ["HF_HOME"] = hf_cache
            from huggingface_hub import snapshot_download  # type: ignore

            snapshot_download(repo_id=args.repo, local_dir=target_dir)
            write_ready_marker(target_dir, args.engine, args.model_id, args.repo)
            emit({"event": "done", "dir": target_dir})
            return 0

        emit({"event": "error", "message": f"지원하지 않는 엔진: {args.engine}"})
        return 1
    except Exception as exc:
        emit({"event": "error", "message": str(exc)})
        return 1


def parse_multipart(content_type: str, body: bytes) -> dict[str, bytes]:
    """Minimal RFC 7578 multipart/form-data parser using stdlib only."""
    match = re.search(r'boundary=(?:"([^"]+)"|([^;\s]+))', content_type, re.IGNORECASE)
    if not match:
        return {}
    boundary = (match.group(1) or match.group(2)).encode("latin-1")
    delimiter = b"--" + boundary
    fields: dict[str, bytes] = {}

    for part in body.split(delimiter):
        if not part or part in (b"--", b"--\r\n", b"\r\n"):
            continue
        if part.startswith(b"\r\n"):
            part = part[2:]
        header_end = part.find(b"\r\n\r\n")
        if header_end < 0:
            continue
        raw_headers = part[:header_end].decode("latin-1", errors="ignore")
        content = part[header_end + 4 :]
        if content.endswith(b"\r\n"):
            content = content[:-2]

        name_match = re.search(r'name="([^"]+)"', raw_headers, re.IGNORECASE)
        if not name_match:
            continue
        fields[name_match.group(1)] = content

    return fields


def extract_text(result: Any) -> str:
    if result is None:
        return ""
    if isinstance(result, str):
        return result.strip()
    if isinstance(result, dict):
        return str(result.get("text", "")).strip()
    text_attr = getattr(result, "text", None)
    if isinstance(text_attr, str):
        return text_attr.strip()
    return str(result).strip()


def load_engine_model(engine: str, model_path: str, lang: str) -> Any:
    if engine == "tinyasr":
        os.environ["XDG_CACHE_HOME"] = model_path
        os.environ["TINYASR_CACHE_DIR"] = model_path
        from tinyasr import Model  # type: ignore

        return Model(lang or "ko")

    if engine == "mlx-audio":
        from mlx_audio.stt import load as mlx_stt_load  # type: ignore

        return mlx_stt_load(model_path)

    raise ValueError(f"Unsupported engine: {engine}")


def transcribe_wav(
    engine: str,
    model: Any,
    wav_path: str,
    language: str,
) -> str:
    if engine == "tinyasr":
        try:
            sig = inspect.signature(model.transcribe)
            if "language" in sig.parameters and language:
                return extract_text(model.transcribe(wav_path, language=language))
        except Exception:
            pass
        return extract_text(model.transcribe(wav_path))

    if engine == "mlx-audio":
        gen_fn = getattr(model, "generate", None)
        if callable(gen_fn):
            kwargs: dict[str, Any] = {}
            try:
                sig = inspect.signature(gen_fn)
                if "language" in sig.parameters and language:
                    kwargs["language"] = language
            except Exception:
                pass
            return extract_text(gen_fn(wav_path, **kwargs))
        from mlx_audio.stt.generate import generate_transcription  # type: ignore

        return extract_text(generate_transcription(model=model, audio_path=wav_path))

    raise ValueError(f"Unsupported engine: {engine}")


def run_serve(args: argparse.Namespace) -> int:
    model_path = os.path.abspath(os.path.expanduser(args.model_path))
    default_lang = "" if (args.lang or "").lower() == "auto" else (args.lang or "ko")
    engine = args.engine

    model = load_engine_model(engine, model_path, default_lang or "ko")
    infer_lock = threading.Lock()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *msg_args: Any) -> None:  # noqa: A002
            return

        def send_json(self, status: int, payload: dict[str, Any]) -> None:
            raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_HEAD(self) -> None:  # noqa: N802
            self.send_response(200)
            self.end_headers()

        def do_GET(self) -> None:  # noqa: N802
            if self.path.startswith("/health") or self.path == "/":
                self.send_json(
                    200,
                    {"ok": True, "engine": engine, "model": os.path.basename(model_path)},
                )
                return
            self.send_json(404, {"error": "not_found"})

        def do_POST(self) -> None:  # noqa: N802
            if not self.path.startswith("/v1/audio/transcriptions"):
                self.send_json(404, {"error": "not_found"})
                return

            try:
                length = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                length = 0
            if length <= 0:
                self.send_json(400, {"error": "empty_body"})
                return

            content_type = self.headers.get("Content-Type", "")
            body = self.rfile.read(length)
            fields = parse_multipart(content_type, body)
            audio_bytes = fields.get("file")
            if not audio_bytes:
                self.send_json(400, {"error": "missing_file"})
                return

            req_lang = fields.get("language", b"").decode("utf-8", errors="ignore").strip()
            lang = "" if req_lang.lower() == "auto" else (req_lang or default_lang)

            tmp_path = ""
            try:
                fd, tmp_path = tempfile.mkstemp(prefix="softdive-stt-", suffix=".wav")
                with os.fdopen(fd, "wb") as tmp_file:
                    tmp_file.write(audio_bytes)
                with infer_lock:
                    text = transcribe_wav(engine, model, tmp_path, lang)
                self.send_json(200, {"text": text})
            except Exception as exc:
                self.send_json(500, {"error": str(exc)})
            finally:
                if tmp_path and os.path.exists(tmp_path):
                    try:
                        os.unlink(tmp_path)
                    except OSError:
                        pass

    server = ThreadingHTTPServer((args.host, args.port), Handler)
    actual_port = server.server_address[1]

    def handle_stop(_signum: int, _frame: Any) -> None:
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, handle_stop)
    signal.signal(signal.SIGINT, handle_stop)

    print(f"SOFTDIVE_STT_READY:{actual_port}", flush=True)
    try:
        server.serve_forever()
    finally:
        server.server_close()
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Softdive managed local STT worker")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--download", action="store_true")
    mode.add_argument("--serve", action="store_true")

    parser.add_argument("--engine", required=True, choices=["tinyasr", "mlx-audio"])
    parser.add_argument("--model-id", default="")
    parser.add_argument("--repo", default="")
    parser.add_argument("--dir", default="")
    parser.add_argument("--model-path", default="")
    parser.add_argument("--lang", default="ko")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=0)
    return parser


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()
    if args.download:
        if not args.dir:
            parser.error("--dir is required for --download")
        return run_download(args)
    if not args.model_path:
        parser.error("--model-path is required for --serve")
    return run_serve(args)


if __name__ == "__main__":
    raise SystemExit(main())
