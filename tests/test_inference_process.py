import asyncio
import logging
import multiprocessing
from multiprocessing.util import Finalize
import os
import signal
import tempfile
import time
import unittest
import wave
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

import inference_process as inference


SETTINGS = inference.InferenceSettings("tiny", "cpu", "int8", 4, 3, "ru", 1)


def _record_pid(path):
    Path(path).write_text(str(os.getpid()))


def _success_child(path, settings, connection):
    _record_pid(path)
    connection.send(("ok", "Проверенная расшифровка"))
    connection.close()


def _record_finalizer(path):
    Path(path).with_suffix('.cleaned').write_text('cleaned')


def _finalizing_child(path, settings, connection):
    _record_pid(path)
    Finalize(None, _record_finalizer, args=(path,), exitpriority=0)
    connection.send(('ok', 'Проверенная расшифровка'))
    connection.close()
    # Receiving a result does not mean interpreter/library cleanup has finished.
    time.sleep(.1)


def _result_then_hang_child(path, settings, connection):
    _record_pid(path)
    connection.send(('ok', 'Проверенная расшифровка'))
    connection.close()
    while True:
        time.sleep(10)


def _large_success_child(path, settings, connection):
    _record_pid(path)
    connection.send(("ok", "я" * 200_000))
    connection.close()


def _hanging_child(path, settings, connection):
    _record_pid(path)
    while True:
        time.sleep(10)


def _ignores_term_child(path, settings, connection):
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    _hanging_child(path, settings, connection)


def _crash_child(path, settings, connection):
    _record_pid(path)
    os._exit(7)


def _error_child(path, settings, connection):
    _record_pid(path)
    connection.send(("error", "private transcript /private/audio.wav secret"))
    connection.close()


def _too_long_child(path, settings, connection):
    _record_pid(path)
    connection.send(("too_long", None))
    connection.close()


def _malformed_child(path, settings, connection):
    _record_pid(path)
    connection.send({"private transcript": "secret"})
    connection.close()


def _write_wav(path, samples, sample_rate=16000, channels=1, value=8192):
    with wave.open(str(path), "wb") as audio:
        audio.setnchannels(channels)
        audio.setsampwidth(2)
        audio.setframerate(sample_rate)
        audio.writeframes(value.to_bytes(2, "little", signed=True) * samples * channels)


class ProcessLifecycleTests(unittest.IsolatedAsyncioTestCase):
    async def test_poll_failure_is_sanitized_before_and_after_child_exit(self):
        for polls in ([BrokenPipeError('private IPC secret')],
                      [False, BrokenPipeError('private IPC secret')]):
            with self.subTest(polls=len(polls)):
                receiver, sender = Mock(), Mock()
                receiver.poll.side_effect = polls
                process = Mock(exitcode=7)
                context = Mock()
                context.Pipe.return_value = (receiver, sender)
                context.Process.return_value = process
                finish = AsyncMock()
                with patch.object(inference.multiprocessing, 'get_context', return_value=context), \
                     patch.object(inference, '_finish_process', finish):
                    with self.assertRaises(RuntimeError) as error:
                        await inference.run_inference(self.path, SETTINGS, timeout=1)
                self.assertEqual(str(error.exception), 'Inference child exited without a result')
                self.assertTrue(error.exception.__suppress_context__)
                receiver.recv.assert_not_called()
                finish.assert_awaited_once_with(
                    process, receiver, sender, None, result_received=False,
                )

    async def test_result_arriving_between_poll_and_exit_check_is_preserved(self):
        receiver = Mock()
        receiver.poll.side_effect = [False, True, True]
        receiver.recv.return_value = ('ok', 'Ответ до завершения процесса')
        process = Mock(exitcode=0)
        context = Mock()
        context.Pipe.return_value = (receiver, Mock())
        context.Process.return_value = process
        with patch.object(inference.multiprocessing, 'get_context', return_value=context), \
             patch.object(inference, '_finish_process', AsyncMock()):
            text = await inference.run_inference(self.path, SETTINGS, timeout=1)
        self.assertEqual(text, 'Ответ до завершения процесса')

    async def asyncSetUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.path = Path(self.directory.name) / "child.pid"

    async def asyncTearDown(self):
        # A failing cleanup mutation must not leak its fixture into another test.
        if self.path.exists():
            own_pid = int(self.path.read_text())
            for child in multiprocessing.active_children():
                if child.pid == own_pid:
                    child.kill()
                    child.join(2)
                    child.close()
        self.directory.cleanup()

    def assert_child_reaped(self):
        pid = int(self.path.read_text())
        if os.name == 'nt':
            import _winapi

            # os.kill(pid, 0) terminates a live process on Windows.
            try:
                handle = _winapi.OpenProcess(_winapi.SYNCHRONIZE, False, pid)
            except OSError as error:
                if error.winerror != 87:  # ERROR_INVALID_PARAMETER: PID is absent.
                    raise
            else:
                try:
                    self.assertEqual(
                        _winapi.WaitForSingleObject(handle, 0), _winapi.WAIT_OBJECT_0,
                        f"child {pid} is still running",
                    )
                finally:
                    _winapi.CloseHandle(handle)
            return
        with self.assertRaises(ProcessLookupError, msg=f"child {pid} is still present"):
            os.kill(pid, 0)

    async def wait_for_child(self, task):
        async with asyncio.timeout(5):
            while not self.path.exists():
                if task.done():
                    self.fail("inference returned before starting its child")
                await asyncio.sleep(0.01)

    async def test_success_returns_text_after_reaping_child(self):
        with patch.object(inference, "_inference_child", _success_child):
            result = await inference.run_inference(self.path, SETTINGS, timeout=5)
        self.assertEqual(result, "Проверенная расшифровка")
        self.assert_child_reaped()

    async def test_reaped_assertion_rejects_a_running_child(self):
        with patch.object(inference, '_inference_child', _hanging_child):
            task = asyncio.create_task(inference.run_inference(self.path, SETTINGS, timeout=10))
            try:
                await self.wait_for_child(task)
                with self.assertRaises(AssertionError):
                    self.assert_child_reaped()
                self.assertFalse(task.done())
            finally:
                task.cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await task
        self.assert_child_reaped()

    async def test_completed_child_runs_finalizers_before_reaping(self):
        with patch.object(inference, '_inference_child', _finalizing_child):
            result = await inference.run_inference(self.path, SETTINGS, timeout=5)
        self.assertEqual(result, 'Проверенная расшифровка')
        self.assert_child_reaped()
        self.assertTrue(self.path.with_suffix('.cleaned').exists(), 'child finalizer was interrupted')
        self.assertEqual(self.path.with_suffix('.cleaned').read_text(), 'cleaned')

    async def test_cleanup_of_child_that_sent_result_but_hangs_is_bounded(self):
        started = time.monotonic()
        with patch.object(inference, '_inference_child', _result_then_hang_child):
            result = await inference.run_inference(self.path, SETTINGS, timeout=5)
        self.assertEqual(result, 'Проверенная расшифровка')
        self.assertLess(time.monotonic() - started, 2)
        self.assert_child_reaped()

    async def test_large_pipe_result_does_not_deadlock(self):
        with patch.object(inference, "_inference_child", _large_success_child):
            result = await inference.run_inference(self.path, SETTINGS, timeout=5)
        self.assertEqual(result, "я" * 200_000)
        self.assert_child_reaped()

    async def test_deadline_kills_child_and_next_job_can_succeed(self):
        with patch.object(inference, "_inference_child", _hanging_child):
            with self.assertRaises(inference.InferenceTimeoutError):
                await inference.run_inference(self.path, SETTINGS, timeout=0.6)
        self.assert_child_reaped()
        with patch.object(inference, "_inference_child", _success_child):
            result = await inference.run_inference(self.path, SETTINGS, timeout=5)
        self.assertEqual(result, "Проверенная расшифровка")
        self.assert_child_reaped()

    async def test_timeout_remains_asynchronous_while_waiting(self):
        with patch.object(inference, "_inference_child", _hanging_child):
            task = asyncio.create_task(inference.run_inference(self.path, SETTINGS, timeout=0.6))
            ticks = 0
            while not task.done():
                ticks += 1
                await asyncio.sleep(0.02)
            with self.assertRaises(inference.InferenceTimeoutError):
                await task
        self.assertGreater(ticks, 3)
        self.assert_child_reaped()

    async def test_cancellation_reaps_child_before_propagating(self):
        with patch.object(inference, "_inference_child", _hanging_child):
            task = asyncio.create_task(inference.run_inference(self.path, SETTINGS, timeout=10))
            await self.wait_for_child(task)
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
        self.assert_child_reaped()

    @unittest.skipUnless(os.name == "posix", "SIGTERM fixture requires POSIX")
    async def test_repeated_cancellation_still_kills_child_ignoring_terminate(self):
        with patch.object(inference, "_inference_child", _ignores_term_child):
            task = asyncio.create_task(inference.run_inference(self.path, SETTINGS, timeout=10))
            await self.wait_for_child(task)
            task.cancel()
            await asyncio.sleep(0.05)
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
        self.assert_child_reaped()

    async def test_crashed_child_is_reported_without_waiting_for_full_deadline(self):
        started = time.monotonic()
        with patch.object(inference, "_inference_child", _crash_child):
            with self.assertRaisesRegex(RuntimeError, "Inference"):
                await inference.run_inference(self.path, SETTINGS, timeout=10)
        self.assertLess(time.monotonic() - started, 5)
        self.assert_child_reaped()

    async def test_child_error_does_not_disclose_received_private_text(self):
        with patch.object(inference, "_inference_child", _error_child):
            with self.assertRaises(RuntimeError) as error:
                await inference.run_inference(self.path, SETTINGS, timeout=5)
        self.assertNotIn("private", str(error.exception))
        self.assertNotIn("secret", str(error.exception))
        self.assert_child_reaped()

    async def test_duration_error_preserves_its_public_exception_type(self):
        with patch.object(inference, "_inference_child", _too_long_child):
            with self.assertRaises(inference.AudioTooLongError):
                await inference.run_inference(self.path, SETTINGS, timeout=5)
        self.assert_child_reaped()

    async def test_malformed_ipc_is_rejected_without_disclosing_payload(self):
        with patch.object(inference, "_inference_child", _malformed_child):
            with self.assertRaises(RuntimeError) as error:
                await inference.run_inference(self.path, SETTINGS, timeout=5)
        self.assertNotIn("private", str(error.exception))
        self.assert_child_reaped()

    async def test_invalid_deadline_is_rejected_before_starting_child(self):
        for timeout in (0, -1, float("nan"), float("inf")):
            with self.subTest(timeout=timeout):
                with self.assertRaises(ValueError):
                    await inference.run_inference(self.path, SETTINGS, timeout=timeout)
        self.assertFalse(self.path.exists())


class BoundedDecodeTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.path = Path(self.directory.name) / "audio.wav"

    def tearDown(self):
        self.directory.cleanup()

    def test_exact_duration_boundary_decodes_to_mono_float32(self):
        _write_wav(self.path, 16000)
        decoded = inference._decode_audio(self.path, max_duration=1)
        self.assertIsNotNone(decoded, "bounded decoder must return audio samples")
        self.assertEqual(decoded.shape, (16000,))
        self.assertEqual(str(decoded.dtype), "float32")
        self.assertAlmostEqual(float(decoded[0]), 0.25)

    def test_one_sample_over_duration_is_rejected(self):
        _write_wav(self.path, 16001)
        with self.assertRaises(inference.AudioTooLongError):
            inference._decode_audio(self.path, max_duration=1)

    def test_resamples_stereo_audio_before_returning_it(self):
        _write_wav(self.path, 8000, sample_rate=8000, channels=2)
        decoded = inference._decode_audio(self.path, max_duration=1)
        self.assertIsNotNone(decoded, "bounded decoder must return audio samples")
        self.assertEqual(decoded.shape, (16000,))
        self.assertEqual(str(decoded.dtype), "float32")
        self.assertGreater(float(decoded[100]), 0.2)

    def test_silence_is_valid_bounded_audio(self):
        _write_wav(self.path, 16000, value=0)
        decoded = inference._decode_audio(self.path, max_duration=1)
        self.assertIsNotNone(decoded, "bounded decoder must return audio samples")
        self.assertEqual(decoded.shape, (16000,))
        self.assertFalse(decoded.any())

    def test_corrupt_audio_is_rejected(self):
        self.path.write_bytes(b"not an audio stream")
        with self.assertRaises(Exception):
            inference._decode_audio(self.path, max_duration=1)


class ChildInferenceTests(unittest.TestCase):
    def test_child_decodes_audio_and_uses_configured_recognition_options(self):
        # Only the external model is replaced; decoding, child protocol and joining are real.
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "audio.wav"
            _write_wav(path, 16000)
            received = []

            class FixtureModel:
                def __init__(self, size, **kwargs):
                    if (size, kwargs) != ("tiny", {"device": "cpu", "compute_type": "int8", "cpu_threads": 4}):
                        raise AssertionError("wrong model configuration")

                def transcribe(self, audio, **kwargs):
                    if audio.shape != (16000,) or str(audio.dtype) != "float32":
                        raise AssertionError("unbounded or wrong audio input")
                    if kwargs != {"language": "ru", "vad_filter": True, "beam_size": 3, "condition_on_previous_text": False}:
                        raise AssertionError("wrong recognition configuration")
                    return iter([SimpleNamespace(text=" Привет "), SimpleNamespace(text=" мир ")]), None

            connection = SimpleNamespace(send=received.append, close=lambda: None)
            with patch.dict("sys.modules", {"faster_whisper": SimpleNamespace(WhisperModel=FixtureModel)}):
                inference._inference_child(path, SETTINGS, connection)
            self.assertEqual(received, [("ok", "Привет мир")])

    def test_child_errors_send_and_log_only_exception_type(self):
        received = []
        connection = SimpleNamespace(send=received.append, close=lambda: None)
        with patch.object(inference, "_decode_audio", side_effect=ValueError("private transcript secret")):
            with self.assertLogs(inference.__name__, level=logging.ERROR) as logs:
                inference._inference_child(Path("/private/audio.wav"), SETTINGS, connection)
        self.assertEqual(received, [("error", "ValueError")])
        self.assertNotIn("private", " ".join(logs.output))
        self.assertNotIn("secret", " ".join(logs.output))

    def test_child_does_not_raise_when_parent_has_closed_the_pipe(self):
        def closed_send(payload):
            raise BrokenPipeError("private transcript secret")

        connection = SimpleNamespace(send=closed_send, close=lambda: None)
        with patch.object(inference, "_decode_audio", side_effect=ValueError("private transcript")):
            with self.assertLogs(inference.__name__, level=logging.ERROR) as logs:
                inference._inference_child(Path("/private/audio.wav"), SETTINGS, connection)
        self.assertNotIn("private", " ".join(logs.output))


if __name__ == "__main__":
    unittest.main()
