"""Optional Mandarin MOSS speech-input normalizer for OpenMAIC."""

from fastapi import FastAPI
from fastapi.responses import PlainTextResponse
from pydantic import BaseModel
from tn.chinese.normalizer import Normalizer

from spans import normalize_spans


class Narration(BaseModel):
    text: str


def create_app():
    normalizer = Normalizer(
        remove_interjections=False,
        remove_erhua=False,
        remove_puncts=False,
        traditional_to_simple=False,
    )
    app = FastAPI()

    @app.post("/normalize", response_class=PlainTextResponse)
    def normalize(line: Narration) -> str:
        return normalize_spans(line.text, normalizer.normalize)

    return app
