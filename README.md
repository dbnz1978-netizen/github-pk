# GitHub PK

Переносимое Windows-приложение для двусторонней зеркальной синхронизации локальных папок с GitHub.

## Технологии

- Electron + TypeScript
- npm workspaces (monorepo)
- Vite для интерфейса
- Vitest для модульных тестов
- GitHub Git Database API без необходимости устанавливать Git

## Разработка

Требуется Node.js 22.12+ и npm 10.8+ **только на компьютере разработчика**.

```bash
npm install
npm run dev
```

Проверки и сборка:

```bash
npm run typecheck
npm test
npm run build
```

Сборка Windows portable-папки:

```bash
npm run package:win
```

Результат упаковки находится в `release/win-unpacked/`. На этапе публикации CI упакует эту папку в ZIP и создаст SHA-256.

## Структура

- `apps/desktop` — Electron main/preload/renderer и Windows-адаптеры.
- `packages/shared` — общие типы и контракты.
- `packages/core` — независимая от Electron логика синхронизации.
- `packages/providers` — адаптеры удалённых сервисов, включая GitHub.
- `packages/storage` — portable-хранилище и миграции.
- `docs` — архитектура и технические заметки.

Главный источник согласованных требований: [TZ.md](./TZ.md).
