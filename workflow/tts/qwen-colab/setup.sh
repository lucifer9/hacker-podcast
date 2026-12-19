#!/usr/bin/env bash
# 在新开的 Colab GPU 虚机上准备 Qwen3-TTS 推理环境：uv 建 Python 3.12 venv，装固定版本的 qwen-tts（自带 transformers 4.57.3）和 torch。
# 版本与 2026-12 对比试听时一致；没装 flash-attn，job.py 用 PyTorch 自带的 sdpa。
# openai-whisper 与 pypinyin 用于合成后的吞字检查
# 用法：bash setup.sh /content/venv
set -euo pipefail

VENV=$1

started=$(date +%s)
pip install -q uv
uv venv -q -p 3.12 "$VENV"
uv pip install -q --python "$VENV/bin/python" qwen-tts==0.1.1 torch==2.16.0 soundfile openai-whisper==20250625 pypinyin==0.55.0 soxr==1.2.0
echo "setup: env $(($(date +%s) - started))s"
