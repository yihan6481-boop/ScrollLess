from pathlib import Path
import sys

from faster_whisper import WhisperModel, download_model


def main():
    target = Path(sys.argv[1])
    files = ("config.json", "model.bin", "tokenizer.json", "vocabulary.txt")
    if not all((target / name).is_file() for name in files):
        download_model("small", output_dir=str(target),
                       revision="536b0662742c02347bc0e980a01041f333bce120")
    WhisperModel(str(target), device="cpu", compute_type="int8", local_files_only=True)


if __name__ == "__main__":
    main()
