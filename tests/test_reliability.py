import asyncio
import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

os.environ.setdefault('BOT_TOKEN', '123456789:AAExampleTokenForLocalTestsOnly')
import bot as app
from aiogram.exceptions import TelegramBadRequest


def voice_message():
    return SimpleNamespace(
        from_user=SimpleNamespace(id=1), chat=SimpleNamespace(id=1, type="private"),
        voice=SimpleNamespace(file_id='synthetic', file_size=100, duration=1),
        audio=None, document=None, reply=AsyncMock(return_value=AsyncMock()),
    )


class DeliveryTests(unittest.IsolatedAsyncioTestCase):
    async def test_long_result_keeps_all_chunks_when_status_was_deleted(self):
        message, status = AsyncMock(), AsyncMock()
        status.edit_text.side_effect = TelegramBadRequest(method=None, message='message to edit not found')
        text = 'договор ' * 1200
        await app.send_long_text(message, status, text)
        chunks = [call.args[0] for call in message.reply.await_args_list]
        self.assertGreater(len(chunks), 1)
        self.assertTrue(all(len(chunk) <= 4000 for chunk in chunks))
        self.assertEqual(' '.join(chunks).split(), text.split())

    async def test_unchanged_status_does_not_duplicate_first_chunk(self):
        message, status = AsyncMock(), AsyncMock()
        status.edit_text.side_effect = TelegramBadRequest(method=None, message='Bad Request: message is not modified')
        text = 'запись ' * 1000
        await app.send_long_text(message, status, text)
        self.assertEqual([call.args[0] for call in message.reply.await_args_list], app.split_text(text)[1:])

    async def test_result_is_sent_when_status_was_deleted(self):
        message, status = AsyncMock(), AsyncMock()
        status.edit_text.side_effect = TelegramBadRequest(method=None, message='message to edit not found')
        await app.send_long_text(message, status, 'Клиент не согласовал договор.')
        message.reply.assert_awaited_once_with('Клиент не согласовал договор.')

    async def test_empty_result_is_sent_when_status_was_deleted(self):
        message, status = AsyncMock(), AsyncMock()
        status.edit_text.side_effect = TelegramBadRequest(method=None, message='message to edit not found')
        await app.send_long_text(message, status, '')
        self.assertIn('Не удалось распознать', message.reply.await_args.args[0])


class ReliabilityTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        allowed = patch.object(app, 'ALLOWED_USER_IDS', frozenset({1}))
        allowed.start()
        self.addCleanup(allowed.stop)
        self.original_limit = app.MAX_QUEUE_SIZE
        app.MAX_QUEUE_SIZE = 1
        self.original_queue = app.transcription_queue
        self.original_busy = app.worker_busy
        self.original_count = getattr(app, 'admitted_jobs', 0)
        app.transcription_queue = asyncio.Queue(maxsize=1)
        app.worker_busy = False
        app.admitted_jobs = 0
        self.tmp = tempfile.TemporaryDirectory()
        self.addAsyncCleanup(self.cleanup)
        self.worker_task = None

    async def cleanup(self):
        if self.worker_task:
            self.worker_task.cancel()
            await asyncio.gather(self.worker_task, return_exceptions=True)
        while not app.transcription_queue.empty():
            job = app.transcription_queue.get_nowait()
            job.audio_path.unlink(missing_ok=True)
            app.transcription_queue.task_done()
        app.MAX_QUEUE_SIZE = self.original_limit
        app.transcription_queue = self.original_queue
        app.worker_busy = self.original_busy
        app.admitted_jobs = self.original_count
        self.tmp.cleanup()

    def enqueue(self, name='input', position=1):
        path = Path(self.tmp.name) / (name + '.wav')
        path.write_bytes(b'fake audio handled by inference fixture')
        message, status = AsyncMock(), AsyncMock()
        app.transcription_queue.put_nowait(app.TranscriptionJob(message, status, path, position))
        app.admitted_jobs += 1
        return message, status, path

    async def test_progress_edit_error_does_not_discard_audio(self):
        message, status, path = self.enqueue(position=2)
        status.edit_text.side_effect = TelegramBadRequest(method=None, message='message to edit not found')
        with patch.object(app, 'run_inference', AsyncMock(return_value='Точный результат')):
            self.worker_task = asyncio.create_task(app.worker())
            await asyncio.wait_for(app.transcription_queue.join(), 1)
        message.reply.assert_awaited_once_with('Точный результат')
        self.assertFalse(path.exists())

    async def test_cleanup_error_does_not_kill_worker(self):
        self.enqueue('first')
        original_unlink = Path.unlink
        first_cleanup = asyncio.Event()
        calls = 0
        def flaky_unlink(path, **kwargs):
            nonlocal calls
            calls += 1
            if calls == 1:
                first_cleanup.set()
                raise PermissionError('synthetic cleanup failure')
            return original_unlink(path, **kwargs)
        with patch.object(app, 'run_inference', AsyncMock(return_value='Первый ответ')), \
             patch.object(Path, 'unlink', flaky_unlink):
            self.worker_task = asyncio.create_task(app.worker())
            await asyncio.wait_for(first_cleanup.wait(), 1)
            self.assertFalse(self.worker_task.done(), 'cleanup must not stop queue worker')
            await asyncio.wait_for(app.transcription_queue.join(), 1)
            message, status, _ = self.enqueue('second')
            await asyncio.wait_for(app.transcription_queue.join(), 1)
            status.edit_text.assert_any_await('Первый ответ')

    async def test_first_job_announces_recognition_after_download(self):
        _, status, _ = self.enqueue()
        prior_status = []
        async def recognize(*args):
            prior_status.append(status.edit_text.await_args.args[0] if status.edit_text.await_args else '')
            return 'Результат'
        with patch.object(app, 'run_inference', AsyncMock(side_effect=recognize)):
            self.worker_task = asyncio.create_task(app.worker())
            await asyncio.wait_for(app.transcription_queue.join(), 1)
        self.assertIn('распознаю', prior_status[0])
        status.edit_text.assert_any_await('Результат')

    async def test_active_webhook_prevents_polling(self):
        info = SimpleNamespace(url='https://example.org/telegram')
        with patch.object(app.bot, 'get_webhook_info', AsyncMock(return_value=info)), \
             patch.object(app.bot, 'delete_webhook', AsyncMock()) as delete, \
             patch.object(app.dp, 'start_polling', AsyncMock()) as poll, \
             patch.object(app.bot.session, 'close', AsyncMock()) as close:
            with self.assertRaisesRegex(RuntimeError, 'webhook'):
                await app.main()
            delete.assert_not_awaited()
            poll.assert_not_awaited()
            close.assert_awaited_once()

    async def test_only_allowed_private_chat_can_download(self):
        for ids, chat, user in [(set(), 1, 1), ({1}, -2, 1), ({1}, 2, 2)]:
            msg = voice_message()
            msg.chat = SimpleNamespace(id=chat, type='group' if chat < 0 else 'private')
            msg.from_user.id = user
            with patch.object(app, 'ALLOWED_USER_IDS', ids), \
                 patch.object(app, 'download_audio', AsyncMock()) as download:
                await app.on_voice(msg)
                download.assert_not_awaited()
                msg.reply.assert_not_awaited()

    async def test_shutdown_drains_queue_and_releases_admission(self):
        _, _, path = self.enqueue()
        with patch.object(app, 'pyro_client', None), \
             patch.object(app.bot, 'get_webhook_info', AsyncMock(return_value=SimpleNamespace(url=''))), \
             patch.object(app.dp, 'start_polling', AsyncMock()), \
             patch.object(app.bot.session, 'close', AsyncMock()):
            await app.main()
        self.assertFalse(path.exists())
        self.assertEqual(app.admitted_jobs, 0)
        await asyncio.wait_for(app.transcription_queue.join(), 1)

    async def test_typed_inference_errors_leave_worker_available(self):
        for error, expected in ((app.InferenceTimeoutError(), 'Время распознавания'),
                                (app.AudioTooLongError(), 'слишком длинное'),
                                (RuntimeError('synthetic'), 'Не удалось обработать')):
            with self.subTest(error=type(error).__name__):
                _, first_status, first_path = self.enqueue()
                with patch.object(app, 'run_inference', AsyncMock(side_effect=[error, 'Следующий ответ'])):
                    self.worker_task = asyncio.create_task(app.worker())
                    await asyncio.wait_for(app.transcription_queue.join(), 1)
                    self.assertIn(expected, first_status.edit_text.await_args.args[0])
                    self.assertFalse(first_path.exists())
                    _, next_status, _ = self.enqueue('next')
                    await asyncio.wait_for(app.transcription_queue.join(), 1)
                    next_status.edit_text.assert_any_await('Следующий ответ')
                    self.assertEqual(app.admitted_jobs, 0)
                    self.worker_task.cancel()
                    await asyncio.gather(self.worker_task, return_exceptions=True)

    async def test_download_timeout_removes_partial_file_and_releases_slot(self):
        message = voice_message()
        paths = []
        async def hang(media, path):
            paths.append(path)
            path.write_bytes(b'partial')
            await asyncio.Future()
        with patch.object(app, 'download_audio', AsyncMock(side_effect=hang)), \
             patch.object(app, 'AUDIO_DOWNLOAD_TIMEOUT', .01):
            await asyncio.wait_for(app.on_voice(message), 1)
        self.assertEqual(len(paths), 1)
        self.assertFalse(paths[0].exists())
        self.assertEqual(app.admitted_jobs, 0)
        self.assertTrue(app.transcription_queue.empty())
        self.assertIn('Скачивание заняло', message.reply.return_value.edit_text.await_args.args[0])

    async def test_download_cancellation_removes_file_and_releases_slot(self):
        entered = asyncio.Event()
        paths = []
        async def hang(media, path):
            paths.append(path)
            path.write_bytes(b'partial')
            entered.set()
            await asyncio.Future()
        with patch.object(app, 'download_audio', AsyncMock(side_effect=hang)):
            task = asyncio.create_task(app.on_voice(voice_message()))
            try:
                await asyncio.wait_for(entered.wait(), 1)
            finally:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
        self.assertTrue(task.cancelled())
        self.assertFalse(paths[0].exists())
        self.assertEqual(app.admitted_jobs, 0)
        self.assertTrue(app.transcription_queue.empty())

    async def test_queue_slot_is_reserved_before_download(self):
        first, second = voice_message(), voice_message()
        entered, release = asyncio.Event(), asyncio.Event()
        async def blocked_download(media, path):
            entered.set()
            await release.wait()
        first_task = None
        with patch.object(app, 'download_audio', AsyncMock(side_effect=blocked_download)) as download:
            try:
                first_task = asyncio.create_task(app.on_voice(first))
                await asyncio.wait_for(entered.wait(), 1)
                await asyncio.wait_for(app.on_voice(second), .2)
                self.assertEqual(download.await_count, 1, 'rejected audio must not be downloaded')
                second.reply.assert_awaited_once()
                self.assertIn('переполнена', second.reply.await_args.args[0])
            finally:
                release.set()
                if first_task:
                    await asyncio.gather(first_task, return_exceptions=True)
