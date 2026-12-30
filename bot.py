"""Telegram bot that transcribes voice and audio on its own host."""

import asyncio
import logging
import os
import tempfile
from dataclasses import dataclass
from pathlib import Path

from aiogram import Bot, Dispatcher, F
from aiogram.exceptions import TelegramAPIError, TelegramBadRequest, TelegramEntityTooLarge, TelegramUnauthorizedError
from aiogram.filters import CommandStart
from aiogram.types import Message
from dotenv import load_dotenv
from inference_process import (
    AudioTooLongError, InferenceSettings, InferenceTimeoutError, run_inference,
)

# "pyrogram" is imported from the "kurigram" package (see requirements.txt) — kurigram is an
# actively maintained drop-in replacement for the original, now-stale Pyrogram library, and it
# keeps the same "pyrogram" module name on purpose.
from pyrogram import Client as PyrogramClient

load_dotenv()

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("voice-transcriber-bot")

MAX_TELEGRAM_MESSAGE_LEN = 4000
SUPPORTED_AUDIO_EXTENSIONS = {
    ".aac", ".flac", ".m4a", ".mp3", ".mp4", ".mpeg", ".mpga",
    ".ogg", ".opus", ".wav", ".webm", ".wma",
}

# The regular Telegram Bot API refuses to hand bots files bigger than this.
BOT_API_DOWNLOAD_LIMIT = 20 * 1024 * 1024
# Telegram's current ceiling for bots downloading over MTProto (same as a local Bot API
# server would allow). Telegram, not this constant, has the final say — this is only used
# to reject obviously-too-large files early with a clear message.
MTPROTO_DOWNLOAD_LIMIT = 2000 * 1024 * 1024
# How long we're willing to wait for the MTProto client to connect at startup before
# giving up on large-file support for this run instead of blocking the whole bot forever.
MTPROTO_START_TIMEOUT = 30

LARGE_FILE_DISABLED_MESSAGE = (
    "Файл больше 20 МБ — обычный Telegram Bot API не позволяет ботам скачивать такие файлы.\n"
    "Чтобы бот мог их обрабатывать, администратору нужно получить API_ID и API_HASH на "
    "https://my.telegram.org и указать их в .env (см. README, раздел «Файлы больше 20 МБ»)."
)


class FileTooLargeError(Exception):
    """Raised when a file cannot be downloaded within Telegram's or our own limits."""


def env_int(name: str, default: int, minimum: int = 1) -> int:
    raw = os.getenv(name, str(default)).strip()
    try:
        value = int(raw)
    except ValueError as error:
        raise SystemExit(f"{name} должен быть целым числом, получено: {raw!r}") from error
    if value < minimum:
        raise SystemExit(f"{name} должен быть не меньше {minimum}")
    return value


def parse_user_ids(raw: str) -> frozenset[int]:
    try:
        return frozenset(int(item.strip()) for item in raw.split(",") if item.strip())
    except ValueError as error:
        raise SystemExit("ALLOWED_USER_IDS должен содержать Telegram ID через запятую") from error


BOT_TOKEN = os.getenv("BOT_TOKEN", "").strip()
if not BOT_TOKEN:
    raise SystemExit("BOT_TOKEN не задан. Скопируйте .env.example в .env и заполните токен.")

ALLOWED_USER_IDS = parse_user_ids(os.getenv("ALLOWED_USER_IDS", ""))
WHISPER_MODEL_SIZE = os.getenv("WHISPER_MODEL_SIZE", "small").strip()
WHISPER_DEVICE = os.getenv("WHISPER_DEVICE", "cpu").strip()
WHISPER_COMPUTE_TYPE = os.getenv("WHISPER_COMPUTE_TYPE", "int8").strip()
WHISPER_LANGUAGE = os.getenv("WHISPER_LANGUAGE", "ru").strip() or None
# Keep CPU usage bounded by default; 0 explicitly opts into the engine default.
WHISPER_CPU_THREADS = env_int("WHISPER_CPU_THREADS", 2, minimum=0)
WHISPER_BEAM_SIZE = env_int("WHISPER_BEAM_SIZE", 1, minimum=1)
MAX_AUDIO_DURATION = env_int("MAX_AUDIO_DURATION", 1800)
MAX_QUEUE_SIZE = env_int("MAX_QUEUE_SIZE", 20)
AUDIO_DOWNLOAD_TIMEOUT = env_int("AUDIO_DOWNLOAD_TIMEOUT", 120)
TRANSCRIPTION_TIMEOUT = env_int("TRANSCRIPTION_TIMEOUT", 600)

API_ID_RAW = os.getenv("API_ID", "").strip()
API_HASH = os.getenv("API_HASH", "").strip()
if bool(API_ID_RAW) != bool(API_HASH):
    raise SystemExit(
        "Укажите либо оба API_ID и API_HASH (для файлов больше 20 МБ), либо оставьте оба пустыми."
    )
LARGE_FILE_SUPPORT = bool(API_ID_RAW and API_HASH)
if LARGE_FILE_SUPPORT:
    try:
        API_ID = int(API_ID_RAW)
    except ValueError as error:
        raise SystemExit("API_ID должен быть числом. Получите его на https://my.telegram.org.") from error
    log.info("Поддержка файлов больше 20 МБ включена (заданы API_ID и API_HASH)")
else:
    API_ID = None
    log.info(
        "Поддержка файлов больше 20 МБ выключена — заполните API_ID и API_HASH в .env, чтобы включить"
    )

bot = Bot(token=BOT_TOKEN)
dp = Dispatcher()
transcription_queue: asyncio.Queue["TranscriptionJob"] = asyncio.Queue(maxsize=MAX_QUEUE_SIZE)
worker_busy = False
# Downloads, queued jobs and the active job; reserved before the first await.
admitted_jobs = 0

pyro_client: PyrogramClient | None = None
if LARGE_FILE_SUPPORT:
    pyro_client = PyrogramClient(
        name="large_file_helper",
        api_id=API_ID,
        api_hash=API_HASH,
        bot_token=BOT_TOKEN,
        in_memory=True,
    )

@dataclass(slots=True)
class TranscriptionJob:
    message: Message
    status: Message
    audio_path: Path
    position: int


def is_allowed(message: Message) -> bool:
    return bool(message.from_user and message.chat.type == "private"
                and message.chat.id == message.from_user.id
                and message.from_user.id in ALLOWED_USER_IDS)


def large_file_support_active() -> bool:
    """Whether the MTProto fallback is actually usable right now.

    LARGE_FILE_SUPPORT only reflects whether API_ID/API_HASH were configured; pyro_client
    is additionally set back to None if the MTProto client failed to connect at startup
    (see main()). Both need to hold for the fallback to actually work.
    """
    return LARGE_FILE_SUPPORT and pyro_client is not None


def check_file_size(file_size: int | None) -> None:
    """Reject obviously too-large files up front, when Telegram reports a size for them."""
    if file_size is None:
        return
    if file_size > MTPROTO_DOWNLOAD_LIMIT:
        raise FileTooLargeError(
            f"Файл больше {MTPROTO_DOWNLOAD_LIMIT // (1024 * 1024)} МБ — "
            "Telegram не позволяет ботам скачивать такие файлы."
        )
    if file_size > BOT_API_DOWNLOAD_LIMIT and not large_file_support_active():
        raise FileTooLargeError(LARGE_FILE_DISABLED_MESSAGE)


async def download_audio(media, tmp_path: Path) -> None:
    """Download media into tmp_path, falling back to MTProto for files over 20 MB.

    The regular Bot API (bot.get_file/download_file) refuses files bigger than 20 MB with
    TelegramEntityTooLarge. When the MTProto fallback is available, we retry the same file
    through a Pyrogram/MTProto client instead, which Telegram allows up to ~2 GB for bots.
    """
    try:
        telegram_file = await bot.get_file(media.file_id)
        await bot.download_file(telegram_file.file_path, destination=tmp_path)
        return
    except TelegramEntityTooLarge as error:
        if not large_file_support_active():
            raise FileTooLargeError(LARGE_FILE_DISABLED_MESSAGE) from error

    log.info("Файл больше 20 МБ, скачиваю через MTProto (API_ID/API_HASH)")
    downloaded = await pyro_client.download_media(media.file_id, file_name=str(tmp_path))
    if downloaded is None:
        raise RuntimeError("MTProto-загрузка не вернула файл (download_media() -> None)")


def split_text(text: str, limit: int = MAX_TELEGRAM_MESSAGE_LEN) -> list[str]:
    """Split on whitespace when possible, while respecting Telegram's limit."""
    chunks: list[str] = []
    remaining = text.strip()
    while remaining:
        if len(remaining) <= limit:
            chunks.append(remaining)
            break
        split_at = remaining.rfind(" ", 0, limit + 1)
        if split_at <= 0:
            split_at = limit
        chunks.append(remaining[:split_at].rstrip())
        remaining = remaining[split_at:].lstrip()
    return chunks


async def edit_progress(status: Message, text: str) -> None:
    """Progress is optional: a deleted status must not discard an audio job."""
    try:
        await status.edit_text(text)
    except TelegramAPIError as error:
        log.warning("Не удалось обновить статус: %s", type(error).__name__)


async def send_long_text(message: Message, status: Message, text: str) -> None:
    chunks = split_text(text or "Не удалось распознать речь в этом сообщении 🤔")
    try:
        await status.edit_text(chunks[0])
    except TelegramBadRequest as error:
        if "message is not modified" not in error.message.lower():
            await message.reply(chunks[0])
    for chunk in chunks[1:]:
        await message.reply(chunk)


def cleanup_audio(path: Path | None) -> None:
    if path is not None:
        try:
            path.unlink(missing_ok=True)
        except OSError as error:
            log.error("Не удалось удалить временное аудио: %s", type(error).__name__)


async def worker() -> None:
    global worker_busy, admitted_jobs
    while True:
        job = await transcription_queue.get()
        worker_busy = True
        try:
            await edit_progress(job.status, "Загружаю модель и распознаю аудио… ⏳")
            settings = InferenceSettings(
                model_size=WHISPER_MODEL_SIZE, device=WHISPER_DEVICE,
                compute_type=WHISPER_COMPUTE_TYPE, cpu_threads=WHISPER_CPU_THREADS,
                beam_size=WHISPER_BEAM_SIZE, language=WHISPER_LANGUAGE,
                max_audio_duration=MAX_AUDIO_DURATION,
            )
            text = await run_inference(job.audio_path, settings, TRANSCRIPTION_TIMEOUT)
            await send_long_text(job.message, job.status, text)
        except asyncio.CancelledError:
            raise
        except AudioTooLongError:
            await report_job_error(job, f"Аудио слишком длинное. Максимум: {MAX_AUDIO_DURATION // 60} мин.")
        except InferenceTimeoutError:
            await report_job_error(job, "Время распознавания истекло. Обработка остановлена. Попробуйте отправить запись короче.")
        except Exception as error:
            log.error("Ошибка при обработке аудио: %s", type(error).__name__)
            await report_job_error(job, "Не удалось обработать аудио 😕 Попробуйте другую запись или повторите позже.")
        finally:
            cleanup_audio(job.audio_path)
            worker_busy = False
            admitted_jobs -= 1
            transcription_queue.task_done()


async def report_job_error(job: TranscriptionJob, text: str) -> None:
    try:
        await send_long_text(job.message, job.status, text)
    except Exception as error:
        log.error("Не удалось доставить сообщение об ошибке: %s", type(error).__name__)


@dp.message(CommandStart())
async def on_start(message: Message) -> None:
    if not is_allowed(message):
        return
    await message.reply(
        "Привет! Пришлите или перешлите мне голосовое или аудиосообщение — "
        "я расшифрую его на сервере и пришлю текст."
    )


@dp.message(F.voice | F.audio | F.document)
async def on_voice(message: Message) -> None:
    global admitted_jobs
    if not is_allowed(message):
        return

    media = message.voice or message.audio or message.document
    if media is None:
        return
    file_name = getattr(media, "file_name", None) or "audio.ogg"
    if message.document and Path(file_name).suffix.lower() not in SUPPORTED_AUDIO_EXTENSIONS:
        await message.reply(
            "Этот файл не похож на поддерживаемое аудио. Подойдут WAV, MP3, M4A, "
            "OGG/OPUS, FLAC, AAC, WMA, WEBM и MP4."
        )
        return
    duration = getattr(media, "duration", 0) or 0
    if duration > MAX_AUDIO_DURATION:
        await message.reply(f"Аудио слишком длинное. Максимум: {MAX_AUDIO_DURATION // 60} мин.")
        return
    try:
        check_file_size(getattr(media, "file_size", None))
    except FileTooLargeError as error:
        await message.reply(str(error))
        return
    # Reserve before replying/downloading: concurrent handlers must not all pass
    # full() and then wait forever while holding files outside the queue.
    if admitted_jobs >= MAX_QUEUE_SIZE + int(worker_busy):
        await message.reply("Очередь переполнена. Попробуйте отправить аудио немного позже.")
        return
    admitted_jobs += 1
    position = admitted_jobs
    status = None
    tmp_path = None
    queued = False
    try:
        status_text = (
            "Принято. Скачиваю аудио, затем начну распознавание… ⏳"
            if position == 1 else f"Принято. В обработке перед вами: {position - 1} ⏳"
        )
        status = await message.reply(status_text)
        suffix = Path(file_name).suffix or ".ogg"
        fd, tmp_path_str = tempfile.mkstemp(suffix=suffix)
        os.close(fd)
        tmp_path = Path(tmp_path_str)
        await asyncio.wait_for(download_audio(media, tmp_path), timeout=AUDIO_DOWNLOAD_TIMEOUT)
        transcription_queue.put_nowait(TranscriptionJob(message, status, tmp_path, position))
        queued = True
        log.info("Аудио принято: duration=%ss queue=%d", duration or "unknown", transcription_queue.qsize())
    except asyncio.CancelledError:
        raise
    except Exception as error:
        log.error("Ошибка при получении аудио: %s", type(error).__name__)
        if isinstance(error, FileTooLargeError):
            text = str(error)
        elif isinstance(error, TimeoutError):
            text = "Скачивание заняло слишком много времени. Попробуйте отправить запись ещё раз."
        else:
            text = "Не удалось скачать аудио 😕 Попробуйте ещё раз."
        if status is not None:
            try:
                await send_long_text(message, status, text)
            except Exception as delivery_error:
                log.error("Не удалось доставить ошибку скачивания: %s", type(delivery_error).__name__)
    finally:
        if not queued:
            cleanup_audio(tmp_path)
            admitted_jobs -= 1


async def main() -> None:
    global pyro_client, admitted_jobs
    try:
        if not ALLOWED_USER_IDS or any(uid <= 0 for uid in ALLOWED_USER_IDS):
            raise RuntimeError("Укажите разрешённые Telegram ID в ALLOWED_USER_IDS")
        if (await bot.get_webhook_info()).url:
            raise RuntimeError("У бота активен webhook. Для локального запуска используйте отдельного бота.")
    except BaseException:
        await bot.session.close()
        raise

    worker_task = asyncio.create_task(worker(), name="transcription-worker")

    if pyro_client is not None:
        try:
            await asyncio.wait_for(pyro_client.start(), timeout=MTPROTO_START_TIMEOUT)
        except Exception:
            log.exception(
                "Не удалось подключиться через MTProto — поддержка файлов больше 20 МБ "
                "отключена для этого запуска. Проверьте API_ID/API_HASH в .env."
            )
            pyro_client = None

    try:
        await dp.start_polling(bot)
    finally:
        worker_task.cancel()
        await asyncio.gather(worker_task, return_exceptions=True)
        while not transcription_queue.empty():
            job = transcription_queue.get_nowait()
            cleanup_audio(job.audio_path)
            admitted_jobs -= 1
            transcription_queue.task_done()
        if pyro_client is not None:
            await pyro_client.stop()
        await bot.session.close()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except TelegramUnauthorizedError:
        log.error("Telegram отклонил BOT_TOKEN. Получите актуальный токен у @BotFather и обновите .env.")
    except (KeyboardInterrupt, SystemExit):
        log.info("Бот остановлен")
