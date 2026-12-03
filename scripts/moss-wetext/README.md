# Mandarin narration with MOSS and WeText

A self-hosted MOSS deployment can opt into WeTextProcessing for Chinese units, clock times and prices. OpenMAIC sends a copy of the line to this helper just before synthesis. The helper loads its Chinese normalizer once per process and returns the spoken text. Captions retain the original line. For example, `车速为60km/h。` reaches MOSS as `车速为每小时六十公里。` Explicit math, authored readings, code, scores and ambiguous times pass through to the existing MOSS frontend.

## Run the helper

Use Python 3.10 or newer with Pynini and OpenFst available. For example, from the repository root:

```sh
conda create -n moss-wetext -c conda-forge python=3.11 pynini=2.1.7 pip
conda activate moss-wetext
python -m pip install -r scripts/moss-wetext/requirements.txt
python -m unittest discover -s scripts/moss-wetext
python -m uvicorn service:create_app --factory --app-dir scripts/moss-wetext --host 127.0.0.1 --port 8765
```

The first start compiles the WeText rules into the service user's cache. Keep the helper on the same host or a private network accessible to the OpenMAIC server. The helper receives narration text and requires no model weights or speech API key.

## Configure OpenMAIC

For an existing Mandarin MOSS provider with the `openai-tts` preset, add the following to that provider in `openmaic.yml`, then restart OpenMAIC:

```yaml
options:
  backend: moss
  weTextUrl: http://127.0.0.1:8765/normalize
```

Use a service hostname reachable from OpenMAIC when the two processes run in separate containers. Select the configured provider in the TTS slot as usual. Removing `weTextUrl` disables the extra step. An unavailable or invalid configured helper fails the synthesis request so it can be retried.

The helper is intended for Mandarin MOSS narration. OpenMAIC skips lines without a digit or a Han character, and lines containing kana or Hangul. The helper looks at the words immediately around each time. For example, it reads the time in “会议1:10开始”, and preserves the original digits in “以1:10结束比赛” and “按1:10开始配制溶液”. A generic “开始” or “结束” in prose needs a scheduling cue before it can trigger a clock reading.
