# Разовая проверка цикла публикаций

На хосте Docker с Python 3.9+ и доступом к журналу укажите точное имя или ID контейнера Compose-сервиса worker. Применимо после установки версии с маркером LENTARO_PUBLICATION_RECONCILED.

```sh
python3 scripts/publication-worker-probe.py "$WORKER_CONTAINER" "$EXPECTED_COMPOSE_PROJECT" "$EXPECTED_WORKER_ID"
```

Migration: Pin the approved Compose project and full 64-character worker container ID from the independently verified deployment record on the intended local Docker host. Never derive the expected values from the same probe target. The Compose service must be worker. An old one-argument invocation, missing pin, or redeploy with a changed ID returns WORKER_UNKNOWN (exit 2). Update and verify all manual or external invocations with the new pins before rollout; after a container replacement independently verify and refresh the pin. Do not treat UNKNOWN as healthy.

Команда читает состояние контейнера, до 256 последних строк с момента его запуска и повторно сверяет ID и StartedAt. Используйте локальный Docker и часы хоста. Смена контейнера, недоступный Docker, неверный сервис, повреждённая или будущая метка дают WORKER_UNKNOWN (код 2). Ошибки и содержимое журнала не выводятся.

- WORKER_STOPPED (1) — контейнер остановлен, на паузе или перезапускается.
- WORKER_STARTING (1) — с запуска прошло меньше 150 секунд, сигнал текущего запуска ещё не найден.
- WORKER_MISSING (1) — сигнала нет в доступном окне. Проверьте версию и ротацию журналов.
- WORKER_STALE (1) — последнему сигналу не менее 150 секунд (два периода по минуте и 30 секунд запаса).
- WORKER_OK (0) — недавно завершилась периодическая сверка публикаций, BullMQ был запущен без паузы и клиент Redis имел статус ready.

При остановке самого цикла запаздывание возможно до 150 секунд. Проверка не доказывает продвижение конкретного задания, исправность почты или доставку провайдеру. Отдельно проверяйте [очередь](publication-queue-probe.md). До восстановления проверьте ожидающие задачи и неопределённые результаты. Команда не выполняет перезапуск, повторную отправку или оповещение.

Локальные тесты без сервисов и Docker

```sh
python3 -B tests/publication_worker_probe_test.py
node --test --experimental-strip-types tests/publication-worker-loop.test.ts
```
