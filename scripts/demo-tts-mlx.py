#!/usr/bin/env python3

import argparse
import json
from pathlib import Path
import platform
import re
import sys


ID_PATTERN = re.compile(r"^[a-z0-9-]+$")
PINNED_MODEL = "mlx-community/Qwen3-TTS-12Hz-1.7B-CustomVoice-6bit"


def require_text(value, label):
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{label} must be a non-empty string")
    return value.strip()


def require_number(value, label, minimum, maximum):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"{label} must be a number")
    if value < minimum or value > maximum:
        raise ValueError(f"{label} must be between {minimum} and {maximum}")
    return value


def load_request(path):
    request = json.loads(Path(path).read_text(encoding="utf-8"))
    if not isinstance(request, dict):
        raise ValueError("request must be a JSON object")
    if request.get("schemaVersion") != 1:
        raise ValueError("schemaVersion must be 1")
    if request.get("provider") != "mlx-qwen3":
        raise ValueError("provider must be mlx-qwen3")

    for field in (
        "packageSpec",
        "pythonVersion",
        "uvProject",
        "model",
        "modelRevision",
        "voice",
        "language",
        "instruction",
    ):
        request[field] = require_text(request.get(field), field)

    if request["packageSpec"] != "mlx-audio==0.4.5":
        raise ValueError("packageSpec must be mlx-audio==0.4.5")
    if not re.fullmatch(r"\d+\.\d+\.\d+", request["pythonVersion"]):
        raise ValueError("pythonVersion must be an exact major.minor.patch version")
    if request["uvProject"] != "ops/tts":
        raise ValueError("uvProject must be ops/tts")
    if request["model"] != PINNED_MODEL:
        raise ValueError(f"model must use the pinned repository {PINNED_MODEL}")
    if not re.fullmatch(r"[0-9a-f]{40}", request["modelRevision"]):
        raise ValueError("modelRevision must be a 40-character lowercase commit hash")

    request["temperature"] = require_number(
        request.get("temperature"), "temperature", 0.1, 1
    )
    request["topP"] = require_number(request.get("topP"), "topP", 0.1, 1)
    request["repetitionPenalty"] = require_number(
        request.get("repetitionPenalty"), "repetitionPenalty", 1, 2
    )
    max_tokens = request.get("maxTokens")
    if isinstance(max_tokens, bool) or not isinstance(max_tokens, int):
        raise ValueError("maxTokens must be an integer")
    if max_tokens < 80 or max_tokens > 512:
        raise ValueError("maxTokens must be between 80 and 512")

    seed = request.get("seed")
    if not isinstance(seed, int) or isinstance(seed, bool) or seed < 0:
        raise ValueError("seed must be a non-negative integer")

    output_directory = Path(require_text(request.get("outputDirectory"), "outputDirectory"))
    if not output_directory.is_absolute():
        raise ValueError("outputDirectory must be absolute")

    cues = request.get("cues")
    if not isinstance(cues, list) or not cues:
        raise ValueError("cues must be a non-empty array")

    seen_ids = set()
    seen_outputs = set()
    for index, cue in enumerate(cues, start=1):
        if not isinstance(cue, dict):
            raise ValueError(f"cue {index} must be an object")
        cue_id = require_text(cue.get("id"), f"cue {index} id")
        if not ID_PATTERN.fullmatch(cue_id) or cue_id in seen_ids:
            raise ValueError(f"cue {index} has an invalid or duplicate id")
        seen_ids.add(cue_id)
        require_text(cue.get("speech"), f"cue {index} speech")
        if cue.get("seed") != seed + index - 1:
            raise ValueError(f"cue {index} seed is not deterministic")

        output_file = require_text(cue.get("outputFile"), f"cue {index} output file")
        expected_output = f"{index:02d}-{cue_id}.raw.wav"
        if output_file != expected_output or Path(output_file).name != output_file:
            raise ValueError(f"cue {index} output file is invalid")
        if output_file in seen_outputs:
            raise ValueError(f"cue {index} output file is duplicated")
        seen_outputs.add(output_file)

    return request


def validate_generation_results(cue_id, results, max_tokens):
    if not results:
        raise RuntimeError(f"model produced no audio for cue {cue_id}")
    if len(results) != 1:
        raise RuntimeError(f"model produced multiple audio segments for cue {cue_id}")
    result = results[0]
    token_count = getattr(result, "token_count", None)
    if isinstance(token_count, bool) or not isinstance(token_count, int) or token_count <= 0:
        raise RuntimeError(f"model produced an invalid token count for cue {cue_id}")
    if token_count >= max_tokens:
        raise RuntimeError(f"cue {cue_id} reached the {max_tokens}-token safety ceiling")
    return result


def synthesize(request):
    import mlx.core as mx
    import numpy as np
    from mlx_audio.audio_io import write as audio_write
    from mlx_audio.tts.utils import load_model

    runtime_version = platform.python_version()
    if runtime_version != request["pythonVersion"]:
        raise RuntimeError(
            f"Python runtime {runtime_version} does not match pinned {request['pythonVersion']}"
        )

    output_directory = Path(request["outputDirectory"])
    output_directory.mkdir(parents=True, exist_ok=True)
    model = load_model(request["model"], revision=request["modelRevision"])
    generated = []

    for cue in request["cues"]:
        output_path = output_directory / cue["outputFile"]
        if output_path.exists():
            raise FileExistsError(f"refusing to overwrite {output_path}")

        mx.random.seed(cue["seed"])
        results = list(model.generate(
            text=cue["speech"],
            voice=request["voice"],
            lang_code=request["language"],
            instruct=request["instruction"],
            temperature=request["temperature"],
            top_p=request["topP"],
            repetition_penalty=request["repetitionPenalty"],
            max_tokens=request["maxTokens"],
            split_pattern="",
        ))
        result = validate_generation_results(cue["id"], results, request["maxTokens"])

        sample_rates = {result.sample_rate for result in results}
        if len(sample_rates) != 1:
            raise RuntimeError(f"model changed sample rate within cue {cue['id']}")
        sample_rate = sample_rates.pop()
        audio = np.concatenate([np.asarray(result.audio) for result in results])
        audio_write(str(output_path), audio, sample_rate, format="wav")
        generated.append({
            "id": cue["id"],
            "outputFile": cue["outputFile"],
            "tokenCount": result.token_count,
            "durationSeconds": round(len(audio) / sample_rate, 3),
        })

    return generated


def main():
    parser = argparse.ArgumentParser(description="Generate deterministic MatchSeal demo narration with MLX-Audio.")
    parser.add_argument("--request", required=True)
    parser.add_argument("--validate-only", action="store_true")
    args = parser.parse_args()

    request = load_request(args.request)
    summary = {
        "schemaVersion": request["schemaVersion"],
        "provider": request["provider"],
        "packageSpec": request["packageSpec"],
        "pythonVersion": request["pythonVersion"],
        "uvProject": request["uvProject"],
        "modelRevision": request["modelRevision"],
        "cueCount": len(request["cues"]),
        "outputDirectory": request["outputDirectory"],
    }
    if not args.validate_only:
        summary["generated"] = synthesize(request)
    print(json.dumps(summary, separators=(",", ":")))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(f"demo-tts-mlx: {error}", file=sys.stderr)
        raise SystemExit(1)
