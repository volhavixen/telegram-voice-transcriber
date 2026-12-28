"""Bounded transcription in a disposable process."""

import asyncio
import logging
import math
import multiprocessing
from dataclasses import dataclass
from pathlib import Path

log = logging.getLogger(__name__)
SAMPLE_RATE = 16000
POLL_INTERVAL = 0.05
TERMINATE_GRACE = 0.25


@dataclass(frozen=True, slots=True)
class InferenceSettings:
    model_size: str
    device: str
    compute_type: str
    cpu_threads: int
    beam_size: int
    language: str | None
    max_audio_duration: int


class InferenceTimeoutError(TimeoutError):
    """The complete decode/model-load/transcription deadline expired."""


class AudioTooLongError(ValueError):
    """Decoded audio exceeds the configured duration."""


def _decode_audio(path: Path, max_duration: float):
    # Keep media/ML libraries out of the parent process and spawn's import path.
    import av
    import numpy as np

    if not math.isfinite(max_duration) or max_duration <= 0:
        raise ValueError("Audio duration limit must be positive and finite")
    max_samples = int(max_duration * SAMPLE_RATE)
    resampler = av.AudioResampler(format="fltp", layout="mono", rate=SAMPLE_RATE)
    chunks = []
    sample_count = 0

    def append_frame(frame):
        nonlocal sample_count
        samples = frame.to_ndarray().reshape(-1)
        sample_count += samples.size
        if sample_count > max_samples:
            raise AudioTooLongError("Audio exceeds the duration limit")
        chunks.append(samples)

    with av.open(str(path)) as container:
        for frame in container.decode(audio=0):
            for output_frame in resampler.resample(frame):
                append_frame(output_frame)
        # A rate conversion can hold its final samples until the flush.
        for output_frame in resampler.resample(None):
            append_frame(output_frame)

    if not chunks:
        return np.empty(0, dtype=np.float32)
    return np.concatenate(chunks).astype(np.float32, copy=False)


def _send_result(connection, result):
    try:
        connection.send(result)
    except (OSError, EOFError):
        # The parent can close the pipe when cancelling or reaching its deadline.
        pass


def _poll_result(connection):
    try:
        return connection.poll()
    except (EOFError, OSError):
        raise RuntimeError("Inference child exited without a result") from None


def _inference_child(path, settings, connection):
    try:
        audio = _decode_audio(path, settings.max_audio_duration)
        from faster_whisper import WhisperModel

        model = WhisperModel(
            settings.model_size,
            device=settings.device,
            compute_type=settings.compute_type,
            cpu_threads=settings.cpu_threads,
        )
        segments, _info = model.transcribe(
            audio,
            language=settings.language,
            vad_filter=True,
            beam_size=settings.beam_size,
            condition_on_previous_text=False,
        )
        text = " ".join(segment.text.strip() for segment in segments).strip()
        _send_result(connection, ("ok", text))
    except AudioTooLongError:
        _send_result(connection, ("too_long", None))
    except Exception as error:
        # Decoder errors can embed filenames and model errors can contain prompts.
        # Neither exception messages nor tracebacks cross this boundary.
        error_type = type(error).__name__
        log.error("Inference child failed (%s)", error_type)
        _send_result(connection, ("error", error_type))
    finally:
        connection.close()


def _stop_process(process, *, result_received=False):
    """Reap only the process owned by this call, including an uncooperative child."""
    try:
        if process.pid is not None:
            if result_received:
                # Sending the result precedes interpreter/library finalizers.
                # Allow bounded natural exit so e.g. tqdm can release its lock.
                # Timeouts/cancellation still terminate immediately; even a child
                # that sends a result and then hangs is forcibly reaped below.
                process.join(TERMINATE_GRACE)
            if process.is_alive():
                try:
                    process.terminate()
                except ProcessLookupError:
                    pass
            process.join(TERMINATE_GRACE)
            if process.is_alive():
                try:
                    process.kill()
                except ProcessLookupError:
                    pass
            process.join()
    finally:
        process.close()


async def _finish_process(process, receiver, sender, read_task, *, result_received=False):
    # asyncio cancellation must not leave the inference running after the caller
    # starts its next job. A second cancel during cleanup must also wait for reaping.
    stop_task = asyncio.create_task(asyncio.to_thread(
        _stop_process, process, result_received=result_received,
    ))
    cancelled = False
    try:
        while not stop_task.done():
            try:
                await asyncio.shield(stop_task)
            except asyncio.CancelledError:
                cancelled = True
        stop_task.result()
        if read_task is not None:
            # With our sender closed and the child reaped, a pending recv sees EOF.
            # Retrieve its outcome to avoid leaving an executor thread behind.
            while not read_task.done():
                try:
                    await asyncio.shield(read_task)
                except asyncio.CancelledError:
                    cancelled = True
                except (OSError, EOFError):
                    break
            if read_task.done() and not read_task.cancelled():
                try:
                    read_task.result()
                except (OSError, EOFError):
                    pass
    finally:
        receiver.close()
        sender.close()
    if cancelled:
        raise asyncio.CancelledError


async def run_inference(audio_path: Path, settings: InferenceSettings, timeout: float) -> str:
    """Transcribe with a total deadline; return only after the child has been reaped.

    The caller owns job admission/serialization. Each call owns exactly one spawn
    child and never leaves it working in the background after timeout/cancellation.
    """
    if not math.isfinite(timeout) or timeout <= 0:
        raise ValueError("Inference timeout must be positive and finite")
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout
    context = multiprocessing.get_context("spawn")
    receiver, sender = context.Pipe(duplex=False)
    process = context.Process(
        target=_inference_child,
        args=(Path(audio_path), settings, sender),
        name="audio-inference",
        daemon=True,
    )
    read_task = None
    result_received = False
    try:
        process.start()
        sender.close()
        while True:
            remaining = deadline - loop.time()
            if remaining <= 0:
                raise InferenceTimeoutError("Inference deadline exceeded")
            if _poll_result(receiver):
                # recv can block after poll when a result exceeds the OS pipe buffer.
                read_task = asyncio.create_task(asyncio.to_thread(receiver.recv))
                try:
                    result = await asyncio.wait_for(asyncio.shield(read_task), timeout=remaining)
                except asyncio.TimeoutError:
                    raise InferenceTimeoutError("Inference deadline exceeded") from None
                except (EOFError, OSError):
                    raise RuntimeError("Inference child exited without a result") from None
                result_received = True
                if not isinstance(result, tuple) or len(result) != 2:
                    raise RuntimeError("Inference child returned an invalid result")
                kind, payload = result
                if kind == "ok" and isinstance(payload, str):
                    return payload
                if kind == "too_long":
                    raise AudioTooLongError("Audio exceeds the duration limit")
                # Never include untrusted IPC contents in public errors or logs.
                raise RuntimeError("Inference child failed")
            if process.exitcode is not None:
                # The child can send its result and exit between poll() above and
                # exitcode. Recheck the pipe after observing the completed process.
                if _poll_result(receiver):
                    continue
                raise RuntimeError("Inference child exited without a result")
            await asyncio.sleep(min(POLL_INTERVAL, remaining))
    finally:
        await _finish_process(process, receiver, sender, read_task, result_received=result_received)
