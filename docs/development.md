# Разработка и проверка расширения

[Пользовательское руководство](../README.md) · [Упаковка VSIX](packaging.md)

## Разработка

Для сборки используется Bun 1.4.4. В `bun.lock` закреплены TypeScript 7.0.2,
типы VS Code 1.109.0 и Node 22.20.5 для поддерживаемого Extension Host.
esbuild 0.28.2 включает `yauzl` 3.4.0, `vscode-languageclient` 11.0.0 и их
зависимости в пакет расширения. Webview используют SolidJS 2.0.1 и `@solidjs/web`.
JSX компилирует `@solidjs/babel-plugin` с Babel 8.1.2. Для сборки под Node.js
Babel поддерживает версии `^22.18.0 || >=24.11.0`.

Для нового кода используйте TypeScript: `.ts` для логики, `.tsx` для
Solid-компонентов. При существенной переработке JS-модуля переносите его на TS
вместе с тестами. Для `.tsx` сборщик сохраняет JSX до прохода Solid; типы
новых компонентов проверяет отдельный `tsconfig.webview.json`.

При обновлении рабочей копии с прежним `node_modules` выполните
`bun install --frozen-lockfile --ignore-scripts --force`. Обычная установка
Bun 1.4.4 может оставить у `vscode-languageclient` старую вложенную копию
`semver`, которую сборщик выберет вместо версии из нового lockfile.

```bash
bun install --frozen-lockfile --ignore-scripts
bun run --bun check
bun run --bun compile
mkdir -p ../eska-playground
ESKA_TEST_ROOT="$(realpath ../eska-playground)" bun test
```

Для проверки именно Node runtime после компиляции:

```bash
node --test test/*.test.mjs
```

### Каталог диагностик и уровень находок BSL Analyzer

`node --test test/analyzer-settings-catalog.test.mjs` проверяет версионирование
правил 0.2.67 и 0.4.0–0.4.8, опубликованные значения включения правил и точечное
редактирование `diagnostics.metadataOverrides.<rule>.lspSeverity` без потери
параметров, неизвестных правил и дополнительных полей. Для 0.4.7 проверяются девять
новых диагностик (включая выключенную по умолчанию `TypeNameComparedAsText`),
флаг `features.map_key_types` и доступность этих настроек по версии анализатора.
Для 0.4.8 тест фиксирует три новых включённых правила и отсутствие изменений
исторического каталога 0.4.7 и общих настроек.

Настоящий webview и сохранение через ESKA с опубликованным Analyzer 0.4.6
проверяет `analyzer-settings-host.cjs`. Нужны собранный bundle расширения,
`eska-project`, `eska-check`, анализатор и VS Code с поддержкой CDP.
`QUERY_RULES_PROJECT` задаёт абсолютный путь к конфигурации Designer XML,
которая выдаёт `QueryOrderByDocumentDate` (минимальный пример —
[`query_rules.rs`](../../eska/crates/eska-analyzer/tests/check/query_rules.rs)).
Шаблон только читается: исходники копируются в собственный fixture runner внутри
playground до запуска редактора и автоматического подключения backend. Пути исполняемых файлов также задаются абсолютными:

```bash
ESKA_TEST_ROOT="$(realpath ../eska-playground)" \
ESKA_TEST_BINARY="$(realpath ../eska/target/debug/eska-project)" \
ESKA_TEST_ANALYZER_BINARY="$BSL_ANALYZER" \
ESKA_ANALYZER_UI_CHECK_BINARY="$(realpath ../eska/target/debug/eska-check)" \
ESKA_ANALYZER_UI_TEMPLATE="$QUERY_RULES_PROJECT" \
ESKA_ANALYZER_UI_ARTIFACTS="$(mktemp -d "$(realpath ../eska-playground)/analyzer-ui-XXXXXX")" \
ESKA_HOST_DEBUG_PORT=9437 \
ESKA_HOST_LOCALE=en node test/run-host.mjs test/analyzer-settings-host.cjs
```

Для русской формы повторите с `ESKA_HOST_LOCALE=ru` и установленным языковым
пакетом. `VSCODE_EXECUTABLE` позволяет выбрать отдельный исполняемый файл Code.

### Секция запуска и отладки до первого F5

Регрессия `test/run-debug-view-host.cjs` проверяет настоящее представление в
стандартной панели, автоматическую активацию, корневые маркеры, операции с
файлами, ошибочный TOML, добавление/удаление папок и выбор проекта. Все шесть
зарегистрированных обработчиков вызываются с перехватом конечной операции:
информационная база не запускается и не изменяется. Для изменений состава
папок runner создаёт сохранённый `.code-workspace`, поскольку переход из
single-folder в multi-root сам VS Code может сопровождать перезапуском host.

После настройки `VSCODE_EXECUTABLE`, `ESKA_TEST_BINARY` и `ESKA_TEST_ROOT`:

```bash
ESKA_HOST_DEBUG_PORT=9472 node test/run-host.mjs test/run-debug-view-host.cjs
ESKA_HOST_DEBUG_PORT=9472 ESKA_HOST_RUN_DEBUG_EMPTY=1 \
  node test/run-host.mjs test/run-debug-view-host.cjs
ESKA_HOST_DEBUG_PORT=9472 ESKA_HOST_RUN_DEBUG_EMPTY=1 ESKA_HOST_NORMAL=1 \
  node test/run-host.mjs test/run-debug-presence-normal-host.cjs
```

Последний сценарий проверяет внешние `writeFile`, `rename` и `unlink` в обычном
окне. С `ESKA_HOST_RUN_DEBUG_EARLY=1` он создаёт маркер сразу после открытия
панели, до ожидания штатного файлового наблюдателя.

На локальных папках точечный `fs.watch` дополняет `RelativePattern`: события
имени `eska.toml` сразу запускают ту же проверку через URI и `workspace.fs`.
Подписка использует только корень и прекращается при его удалении из workspace.
Для удалённых URI остаются наблюдатель файлового провайдера и события
проводника. Штатный ранний сценарий проверен в обычном VS Code 1.109 на Linux.

### Windows PowerShell

Проверки выполняются в Node Extension Host. Для интеграционных сценариев нужны
собранные `eska-project.exe`, `eska-fmt.exe` и, для языковых функций,
`bsl-analyzer-app.exe`. Каталог playground должен существовать рядом с репозиториями.

```powershell
bun install --frozen-lockfile --ignore-scripts
bun run --bun check
bun run --bun compile
$env:ESKA_TEST_ROOT = (Resolve-Path ../eska-playground).Path
$env:ESKA_TEST_BINARY = (Resolve-Path ../eska/target/debug/eska-project.exe).Path
$env:ESKA_TEST_FMT_BINARY = (Resolve-Path ../eska/target/debug/eska-fmt.exe).Path
node --test --test-concurrency=2 test/*.test.mjs
bun run --bun package
```

Для нативной проверки задайте `VSCODE_EXECUTABLE` абсолютным путём к `Code.exe`,
а `VSCODE_CLI_JS` — к его `resources/app/out/cli.js`. В поставках с каталогом
версии `resources` находится внутри этого каталога. Runner вызывает CLI через
Electron с `ELECTRON_RUN_AS_NODE=1`, а окно IDE запускает отдельно.

```powershell
$env:VSCODE_EXECUTABLE = 'C:/Tools/VSCode/Code.exe' # путь вашей установки
$env:VSCODE_CLI_JS = 'C:/Tools/VSCode/resources/app/out/cli.js' # путь вашей установки
$env:ESKA_TEST_VSIX = (Resolve-Path ./eska-explorer-0.1.5.vsix).Path
$env:ESKA_HOST_LOCALE = 'en'
node test/run-host.mjs test/extension-host.cjs
```

`VSCODE_EXECUTABLE` должен указывать на executable, а не на `code.cmd`.
Для `ru` нужен `ESKA_HOST_LANGUAGE_PACK_VSIX` с русским language pack:
runner установит его в приватный профиль и проверит фактическую локаль IDE.
Можно также задать абсолютный `ESKA_HOST_LANGUAGE_PACK_DIRECTORY` уже
распакованного официального language pack: runner копирует его в свой профиль.
Для webview-сценариев задайте свободный локальный `ESKA_HOST_DEBUG_PORT`.
Файловые алиасы проверяются через directory junction без прав на создание symlink.
Освобождение backend предшествует удалению его временных каталогов.
`test/inlay-alignment-host.cjs` проверяет реальные позиции текста, копирование,
Undo/Redo, split, прокрутку, закрытие и перезапуск LSP. В Linux для клавиатурных
сценариев окно должно получать настоящий native-фокус; при проверке VS Code
1.144 использован XWayland (`--ozone-platform=x11`).
Для форм доступен [пакетный runner](form-batch.md): одна сборка VSIX, каталог
эталонов, последовательная очередь ru/en и хэши установленных runtime-ресурсов.

Нативные UI-профили запускайте последовательно: окна разделяют OS focus,
поэтому параллельный запуск нарушает проверки QuickPick и dirty-close.
Регистрация language pack подтверждается отдельным read-only startup probe;
тестовый сценарий начинается только в требуемой фактической локали.

Клиент query RPC находится в `src/query/`: планы исходников используют API 1.13,
общее восстановление — API 1.14, устойчивые сессии — API 1.16. Рабочий адаптер
запрашивает 1.55. Если сервер явно сообщает более раннюю версию в диапазоне
1.12–1.54, подключение согласует доступные capabilities. Пакетная индикация
поддержки использует `supportObjects` из 1.25; без неё сохраняется прежняя
адресная проверка. Обратная навигация и
поиск BSL-владельца требуют `sourceNavigation` из 1.24; клиентского обхода
Designer XML или файлового fallback нет.
Предварительная проверка executable требует минимальный контракт дерева 1.12.
`query/open` всегда получает точный текст и версию редактора: дисковый BOM
не добавляется к `TextDocument.getText()`. Снимок приложения и снимок generated
analyzer config — разные контракты.

`QueryDocument` хранит неизменяемую привязку владельца. Query RPC не повторяются
автоматически после смены поколения метаданных. Большие owner/draft передаются
последовательными UTF-8 chunks по 128 KiB с SHA-256; handles освобождаются также
после отмены и ошибок. План проверяется по диапазонам UTF-8/UTF-16 и хэшу полного
результата до передачи редактору. С API 1.55 и `querySessions.saveCleanOwner`
Explorer сверяет чистый исходник с диском, записывает результат и подтверждает
его после обновления буфера VS Code. В уже изменённом исходнике Save запроса
применяет правку к буферу. Запись на диск происходит при сохранении самого
исходника. Доступ к отдельному запросу определяют файловая система и поддержка
1С. Правила `files.readonlyInclude` и `files.readonlyExclude` задают режим
обычного редактора исходника.
До выделения документа адаптер обрабатывает накопленные файловые события
и ограниченно повторяет только чтение владельца, если между запросами
сменились generation/eventSequence. Создание документа, сессии и изменения
исходников этот retry не охватывает.

Форматирование использует API 1.33 и отдельный `eska-fmt`. Text-only соединение
проходит только initialize, без workspace/open; query-черновик использует процесс
своей source-сессии и подтверждённый checkpoint. Провайдеры анализатора
document/range/on-type не регистрируются. `test/formatting*.test.mjs` проверяют
контракт, Unicode, ограничения, native version/cancellation и реальный процесс;
`test/formatting-host.cjs` — VSCodium, Undo/Redo, сохранение, BOM/CRLF и защиту.

`QueryRecovery` передаёт четыре компонента checkpoint в общий backend:
metadata, полный owner, исходный запрос и черновик. Неизменённые owner/base
переиспользуются по подтверждённым длинам и hashes. Запросы сериализованы в один
upload; быстрая серия правок заменяет pending-текст, сохраняя последний.
Формат файла, квоты, atomic replace, сравнение revision и проверка private
каталога принадлежат Rust. `create` отделён от `save`: запоздалое обновление
закрытой сессии не создаёт checkpoint заново.

Recovery endpoint привязан к экземпляру процесса, без `sessionId` и generation.
Он появляется после initialize и остаётся доступным при ошибке открытия manifest.
Перед остановкой процесса `Connection.beforeStop` дожидается записей. Замена
backend сохраняет прежние подтверждённые revisions: новое окно не выдаёт себе
право перезаписать чужой checkpoint. Закрытия чистых вкладок при отключении
удаляются после подключения с той же проверкой revision. Доменная модель сессии,
временная защита, проверка конфликтов и разрешение Apply принадлежат ESKA.
Адаптер управляет нативными вкладками и применяет проверенный план через Undo/Redo.
BSL Apply включён; он возвращает изменённый несохранённый модуль.

```sh
ESKA_TEST_BINARY="$(realpath ../eska/target/debug/eska-project)" \
ESKA_TEST_ROOT="$(realpath ../eska/../eska-playground)" \
node --test test/query-client.test.mjs test/query-integration.test.mjs test/query-recovery.test.mjs
```

Процессные проверки включают совместимость 1.12, отмену после выделения handle,
обрыв загрузки и смену поколения. Настоящий backend проверяет обе локали,
dirty XML больше лимита inline, наборы СКД и union, несколько ручных списков,
отсутствие фиктивного автоматического запроса, карты, no-op, планы и внешний
конфликт; файлы создаются только в собственном каталоге playground.
[Результаты клиентской части T101 и нативного save-прототипа](measurements/t101-query-client.json).

Для физического стиля новых строк `QueryDocument.plan` принимает четвёртым
аргументом `{lineEnding: "lf" | "crlf", signal?}`; перед отправкой проверяется
`queryEditing.editorLineEndings`. Стиль берётся из `TextDocument.eol` владельца.
Чистый XML-запрос остаётся LF; CRLF не добавляется к SDBL для управления XML.
Нативная проверка в development host сопоставляет хэш и projected map с реально
изменённым буфером для LF, CRLF и первого перевода строки, затем проверяет BOM:

```sh
ESKA_TEST_BINARY="$(realpath ../eska/target/debug/eska-project)" \
ESKA_TEST_ROOT="$(realpath ../eska/../eska-playground)" \
ESKA_HOST_SUPPORT_DISABLED=1 VSCODE_EXECUTABLE=codium \
node test/run-host.mjs test/query-eol-host.cjs
```

Этот тест использует скомпилированный клиент из checkout; готовые вкладки
и установленный VSIX им не принимаются. Для VS Code замените `codium` на `code`.

`src/query/tabs.ts` предоставляет `eska-query:` и одну сессию на XML-владельца.
`query/recovery.ts` атомарно хранит снимок владельца и обе ревизии SDBL вне
проекта; очередь объединяет ожидающие записи. Открытие и сохранение используют
короткоживущие backend documents, свежие policy/контекст и отдельный хэш
дескриптора. Ошибка не запускает перезапись владельца дисковой копией.

```sh
explorer_version=$(node -p "require('./package.json').version")
ESKA_TEST_BINARY="$(realpath ../eska/target/debug/eska-project)" \
ESKA_TEST_ROOT="$(realpath ../eska/../eska-playground)" \
ESKA_TEST_VSIX="$(realpath "eska-explorer-$explorer_version.vsix")" \
ESKA_HOST_SUPPORT_DISABLED=1 ESKA_HOST_RESTART=1 \
ESKA_HOST_LOCALE=en VSCODE_EXECUTABLE=codium \
node test/run-host.mjs test/query-modal-restore-host.cjs
```

Два обычных запуска установленного VSIX используют один приватный профиль.
Первый оставляет несохранённый запрос под правилами только для чтения для BSL
и SDBL. Во втором ввод продолжается в восстановленной вкладке. Сценарий
сверяет байты BSL после Save и права исходной вкладки после закрытия запроса.
С `ESKA_HOST_QUERY_AUTOSAVE=1` проверяется также автосохранение очередной правки.
Исторический `query-tabs-host.cjs` относится к контракту до модальной замены
родителя: его ожидание одновременного dirty XML и дочернего запроса не является
текущей UI-приёмкой. Сохранение XML, внешние конфликты и сравнение снимков
проверяет `query-modal-host.cjs`, реальные решения Save/Discard/Cancel —
`query-modal-normal-host.cjs` с `ESKA_HOST_NORMAL=1`.
`ESKA_HOST_LOCALE=ru` проверяет фактическую русскую UI-локаль. Для нового профиля
передайте `ESKA_HOST_LANGUAGE_PACK_VSIX` с абсолютным путём к совместимому
русскому языковому пакету. Runner установит его только в приватный профиль
и выполнит отдельный обычный запуск для регистрации переводов. Этот запуск
не считается проверкой ru; оба последующих сценария требуют фактический `ru`.
`ESKA_TEST_VSIX` включает тот же сценарий на установленном пакете;
скрытые модули checkout ему не нужны.

Исторический прототип T102 проверяет публичные команды session-readonly на clean/dirty,
split и повторно открытом native-документе. Это наблюдение API, а не приёмка
готового BSL-редактора:

```sh
ESKA_TEST_BINARY="$(realpath ../eska/target/debug/eska-project)" \
ESKA_HOST_GLOBAL_BINARY="$(realpath ../eska/target/debug/eska-project)" \
ESKA_HOST_SUPPORT_DISABLED=1 VSCODE_EXECUTABLE=codium \
node test/run-host.mjs test/query-lock-host.cjs
```

`query-lock-restart-host.cjs` с `ESKA_HOST_RESTART=1` запускается в обычном
development host, внутри первого запуска перезапускает настоящий Extension Host,
затем наблюдает отдельный запуск окна. `passed` означает завершённое наблюдение;
значения `builtinWritableBypassesSessionLock`, `resetClearsPreexistingSessionReadonly`
и `nativeHotExitRetainedOwner` нужно оценивать отдельно. Проверенные способы
ещё не обеспечивают снятие только собственной блокировки с сохранением прежнего
session override пользователя. Пустой `TextEditor.edit`, native `FileStat`
и `isWritableFileSystem` прежний режим не определяют. После перезапуска host
session-readonly сохраняется; автоматическая очистка не является свойством
самой команды. В быстром закрытии development host native hot exit не сохранил
dirty-буфер. Эти прототипы описывают прежние ограничения API, а не текущее
состояние T102. В действующей реализации ESKA хранит проверенный снимок,
а адаптер заменяет вкладки родителя дочерним редактором после нативного решения
Save / Don't Save / Cancel.

`query-lock-overrides-host.cjs` проверяет ещё два исходно редактируемых режима:
наследование пользовательских настроек и явный native Writeable. Проверенные
getter-поля в них совпадают. После временной блокировки Reset теряет прежний
Writeable, а принудительный Writeable теряет наследование будущего read-only
настройки. Это контрпримеры двух вариантов очистки, а не доказательство
невозможности любого публичного механизма. Тест временно меняет только
`files.readonlyInclude` собственного workspace в приватном профиле и в конце
восстанавливает исходные bytes settings; исходник и права ОС остаются прежними.
Запуск аналогичен первому прототипу с заменой имени сценария.

Текущая приёмка модальности — `query-modal-host.cjs`; настоящие решения
Save / Don't Save / Cancel и сохранность native read-only проверяет
`query-modal-normal-host.cjs` с `ESKA_HOST_NORMAL=1` и свободным
`ESKA_HOST_DEBUG_PORT`. Для установленного пакета задайте `ESKA_TEST_VSIX`.
`query-bsl-host.cjs` проверяет повторные сохранения в модуль с несохранёнными
правками, Undo/Redo, сохранность режима исходника и конфликт после подготовки
изменений. В `query-user-readonly-host.cjs` проверяются пользовательские правила
для BSL и SDBL, ограничения текущего сеанса и исключение BSL из файлового
наблюдения. При заданном `ESKA_HOST_DEBUG_PORT` эти сценарии посылают Ctrl+S
в окно VS Code.

Интеграционная проверка использует существующий бинарник CLI и создаёт только
собственный временный каталог внутри соседнего `eska-playground`:

```bash
ESKA_TEST_BINARY="$(realpath ../eska/target/debug/eska-project)" \
ESKA_TEST_ROOT="$(realpath ../eska-playground)" \
node --test test/integration.test.mjs test/tree.test.mjs test/search.test.mjs
```

Дополнительный `ESKA_LEGACY_TEST_BINARY` указывает на прежнюю полную CLI
для проверки явного legacy и отсутствия автоматического fallback.
Для native legacy-профиля задайте также `ESKA_TEST_BACKEND=legacy`.
Без `ESKA_TEST_BINARY` тесты реального backend пропускаются; unit/process tests остаются
обязательными. Сборка/выгрузка 1С не запускается. Для ручного запуска после
компиляции: `code --extensionDevelopmentPath="$PWD" <папка-проекта>`.

Для автоматической проверки нативного дерева в установленном VS Code/VSCodium
нужен рабочий графический сеанс. Тест создаёт отдельный профиль и проект в
playground, проверяет XML/BSL, клавиатурное сворачивание, сохранение выделения,
внешние изменения, повреждение/восстановление XML и смену manifest:

```bash
ESKA_TEST_BINARY="$(realpath ../eska/target/debug/eska-project)" \
VSCODE_EXECUTABLE=codium bun run test:host
```

Отдельный нативный сценарий фильтра (без команд клавиатурного фокуса):

```bash
ESKA_TEST_BINARY="$(realpath ../eska/target/debug/eska-project)" \
VSCODE_EXECUTABLE=codium node test/run-host.mjs test/filter-host.cjs
```

Сценарий иконок проверяет четыре темы, вложенные элементы и уровни масштаба:

```bash
ESKA_TEST_BINARY="$(realpath ../eska/target/debug/eska-project)" \
VSCODE_EXECUTABLE=codium node test/run-host.mjs test/icons-host.cjs
```

Для VS Code используйте `VSCODE_EXECUTABLE=code`. Electron не скачивается.

`test/form-icon-themes-host.cjs` проверяет декодирование иконок дерева формы во всех четырёх темах. Для хостов, не предоставляющих переключение тем через API (RSCode), `test/icons-current-theme-host.cjs` проверяет реальные URI и ресурсы текущей темы отдельно; это не замена четырёхтемной проверке.
В обычном CI этот графический тест не запускается; нужен установленный editor
и совместимый backend. Доступ к контроллеру дерева экспортируется только в
режиме тестового Extension Host и не является API расширения.

Проверки T76/T77: Linux, Bun 1.4.2 и Node 22.23.1; реальные stdio-запросы к eska
проверяют четыре типа проектов, workspace из двух участников, ошибки manifest,
перезапуск и отсутствие оставшихся процессов. Smoke-test в Extension Host
VSCodium 1.109.5 (Node 22.21.1) подтвердил активацию, подключение, перезапуск
и отключение с проверкой дочерних процессов. Дополнительная
[серия Windows 11 / Microsoft VS Code](windows-validation.md) выполнена
2026-10-29–31. macOS и Remote требуют отдельной проверки;
полная матрица приёмки относится к T81.

## Релизы

Версии, changelog и GitHub Release готовятся автоматически через release PR
с помощью Knope и Bun. Схема, разрешения GitHub и ограничения описаны
в [инструкции релизов](releases.md).

## Устройство

- `protocol.ts`, `framing.ts`: валидация wire-ответов и Content-Length framing.
- `process.ts`: bounded queues, таймауты, stdout/stderr и завершение своего child.
- `connection.ts`: handshake, один discovery context, защита от устаревших ответов.
- `tree.ts`: ленивые ветви, стабильные идентификаторы и проверка поколений/событий.
- `reveal.ts`: один `metadata/revealSource` и выбор UI-строки из готового пути ESKA.
- `icons.ts`, `resources/icons`: таблица видов/ролей и локальные SVG для четырёх тем (три физических набора).
- `filter.ts`: фильтрация по состояниям backend и сохранение выбора каждого проекта.
- `search.ts`, `search-view.ts`: отменяемый поиск, прогресс индекса, проверяемый reveal и Quick Pick.
- `forms.ts`: ленивые узлы источников формы и кеш до изменения ветки.
- `source.ts`: source mapping, проверка существования/границ пути, UTF-8 → UTF-16 координаты.
- `watch.ts`: ограниченные пакеты файловых событий и наблюдение за manifest.
- `extension.ts`: нативное представление, выбор папки, команды и сообщения RU/EN.

Контракт находится в соседнем репозитории `eska`: `docs/ide-protocol.md`.
Решения API опираются на официальные [Extension Host](https://code.visualstudio.com/api/advanced-topics/extension-host),
[Remote Development](https://code.visualstudio.com/api/advanced-topics/remote-extensions)
и [Workspace Trust](https://code.visualstudio.com/api/extension-guides/workspace-trust).

Для замера обратной навигации используйте оптимизированный backend:

```sh
ESKA_TEST_BINARY="$(realpath ../eska/target/dist/eska-project)" \
ESKA_TEST_ROOT="$(realpath ../eska-playground)" node test/reveal-performance.mjs
```

Стенд создаёт только собственные проекты на 100, 2 000 и 10 000 объявлений,
делает пять подключений и по 31 переходу. Первый переход измеряется с пустым
деревом адаптера; запуск процесса и `workspace/open` уже завершены. Вывод JSONL
содержит время, число RPC и удерживаемых узлов; отрисовка VS Code не измеряется.
Нативную команду и сохранность dirty-буфера проверяет `source-navigation-host.cjs`:

```sh
ESKA_TEST_BINARY="$(realpath ../eska/target/dist/eska-project)" \
ESKA_TEST_ROOT="$(realpath ../eska-playground)" VSCODE_EXECUTABLE=codium \
node test/run-host.mjs test/source-navigation-host.cjs
```

`ESKA_HOST_PROJECT_TYPE` выбирает configuration, extension, processing или report;
`ESKA_TEST_VSIX` запускает тот же сценарий из установленного пакета.

Проверка прямого открытия модулей, вложенности сервисов и источников формы
в нативном Extension Host:

```sh
ESKA_TEST_BINARY="$(realpath ../eska/target/debug/eska-project)" \
ESKA_TEST_ROOT="$(realpath ../eska-playground)" \
VSCODE_EXECUTABLE=codium node test/run-host.mjs test/presentation-host.cjs
```

На Linux/VSCodium проверены семь объектов с прямым открытием BSL, шесть видов
вложенных элементов, подписи источников формы RU/EN и удаление модуля через
файловый watcher. Дополнительная Windows-проверка описана в
[отчёте](windows-validation.md); macOS и Remote требуют отдельной приёмки.

Нативная проверка предопределённых данных:

```sh
ESKA_TEST_BINARY="$(realpath ../eska/target/debug/eska-project)" \
ESKA_TEST_ROOT="$(realpath ../eska-playground)" \
VSCODE_EXECUTABLE=codium node test/run-host.mjs test/predefined-host.cjs
```

## Проверка файлов рабочей области

`test/workspace-files.test.mjs` проверяет разделение общих/проектных файлов,
исключение исходников, ленивое чтение, инвалидацию снимков и циклы ссылок.
Нативный сценарий использует собственный workspace с двумя проектами:

```sh
ESKA_TEST_BINARY="$(realpath ../eska/target/debug/eska-project)" \
VSCODE_EXECUTABLE=codium node test/run-host.mjs test/workspace-host.cjs
```

Он проверяет открытие файлов, переход по горячей клавише, появление/удаление
README, язык групп, ancestry метаданных, шесть переключений Git-веток и
переподключение. Ветки создаются только внутри собственного fixture; второй
проект должен сохранить кеш. Сборка 1С не нужна.

## Управление глобальной CLI

`installation.ts` отвечает за поиск, handshake и проверку официальных релизов,
`backend-setup.ts` — за UI согласия, задачи установки и переподключение.
Нативный runner добавляет тестовую ESKA в начало отдельного PATH и отключает
фоновые обновления; пользовательская ESKA не меняется. `installation.test.mjs`
проверяет приоритет PATH, stable-only релизы, JSON update и capabilities.
`backend-setup.test.mjs` загружает скомпилированный UI-адаптер с фасадом VS Code
и проверяет согласие/отказ, быстрое завершение задачи, ошибку и переподключение.
Одинаковый набор из 57 тестов проверен в Node и Bun 1.4.2.

После ревью 2026-09-19: 68 Node-тестов с реальным backend; отдельно проверены
native shutdown и освобождение объектов за 20 подключений.
Новые сценарии и ограничения замеров описаны в [отчёте MVP](mvp-review-linux.md).


## Вкладки свойств и вложенные значения

`properties.test.mjs` проверяет DTO, обе локали, исходные токены и точные
диапазоны XML. `property-layout.test.mjs` проверяет выбор раскладки без потери
дополнительных полей, поиск и независимость состояния от перевода подписей.
`properties-view.test.mjs` проверяет запоздавшие ответы и клики по старым
снимкам, обновление скрытых вкладок, восстановление после ошибки и число
запросов при переключении фокуса. Действие XML содержит ревизию показанного
снимка; перерисовка дерева без изменения backend-токенов не перечитывает данные.
Модуль `resources/properties/model.mjs` входит в VSIX; архив проверяется
`scripts/check-vsix.py`.

```sh
ESKA_TEST_BINARY="$(realpath ../eska/target/debug/eska-project)" \
ESKA_TEST_ROOT="$(realpath ../eska-playground)" \
VSCODE_EXECUTABLE=codium node test/run-host.mjs test/properties-host.cjs

ESKA_TEST_BINARY="$(realpath ../eska/target/debug/eska-project)" \
ESKA_TEST_ROOT="$(realpath ../eska-playground)" \
VSCODE_EXECUTABLE=codium node test/run-host.mjs test/properties-layout-host.cjs
```

Приёмка 2026-09-29: 96 Node-тестов с backend, native VSCodium 1.109.5.
Через CDP в изолированном host проверены список 38 возможностей, RU/EN,
поиск по подписи и токену, раскрытие после refresh/смены языка и отсутствие
горизонтального переполнения узкой вкладки. XML-действие выделяет исходный
токен после отображения перевода. Проверка ограничена Linux.

### Открытие свойств по клику

`tree.test.mjs` проверяет выбор свойств у объекта с группой «Модули» при
нуле, одном и нескольких BSL-файлах. Общие модули открывают свой BSL;
объекты без доступного кода открывают свойства. `event-handler.test.mjs`
проверяет сохранение перехода к процедуре подписки на событие.

`extension-host.cjs` проверяет команды реальных узлов: корень, справочники,
реквизит, общий модуль и объект только с двоичным модулем. Проверяются повторное
использование вкладки, свойства общего модуля через контекстное меню и точный
переход к XML. `presentation-host.cjs` покрывает прямое открытие кода сервисов,
команд и перерасчётов, открытие свойств общих форм и форм объектов по названию,
а также их XML/BSL через дочерние узлы. Для справочника и регистра проверяется,
что объект с видимой группой «Модули» открывает свойства. `predefined-host.cjs`
проверяет свойства предопределённых элементов и их XML.

Повторная приёмка форм на Linux/VSCodium 1.109.5: 97 Node-тестов и полный
`presentation-host.cjs` из рабочей копии прошли. При запуске из VSIX проверки
свойств двух видов форм, групп модулей и прямого открытия кода прошли, но затем
сценарий остановился на ожидании события файлового наблюдателя. События внешних
изменений в этом стенде доставляются нестабильно; полный прогон установленного
пакета для данного уточнения поведения форм не подтверждён.

### Проверка после ревью свойств

В ревью 2026-09-29 прошли TypeScript и 103 Node-теста. В установленном VSIX
прошли `properties-host.cjs` и `properties-layout-host.cjs`: отдельные вкладки,
заголовки и язык, переводы вложенных значений, булевы флаги, строковая маска `false`,
явный `xsi:type` с другим XML-префиксом и точный переход к исходнику.
Булевы подсказки поступают из backend; неизвестные и пользовательские строки
не превращаются во флажки по одному совпадению текста.

Повтор `presentation-host.cjs` из VSIX остановился на `native source watcher
is ready` после успешных проверок открытия форм и модулей. Нестабильность
нативных файловых событий остаётся неподтверждённой частью приёмки; её причина
не установлена. Детерминированные проверки обновления вкладок выполняются
в `properties-view.test.mjs`, независимо от файлового наблюдателя VSCodium.


## Установщик компонентов T85

`src/tooling/` содержит контракты, bounded probes/downloads, ZIP и транзакции
T97, независимые состояния двух компонентов и UI. `test/tool-inspection.test.mjs`,
`test/tool-installation.test.mjs` проверяют настоящие бинарники, совместные
receipt и lock с Python CLI, malformed ZIP, rollback и отмену.
`test/tool-setup.test.mjs` проверяет отдельные интервалы/настройки, ручную отмену,
выбранный компонент, custom paths и сохранение приостановки клиента.

```sh
ESKA_TEST_ROOT="$(realpath ../eska-playground)" \
ESKA_TEST_BINARY="$(realpath ../eska/target/debug/eska-project)" \
ESKA_TEST_ANALYZER_BINARY=/absolute/path/bsl-analyzer-app \
node --test test/tool-*.test.mjs
```

`test/native-tooling-install.mjs` требует также `ESKA_TEST_PROJECT_ARCHIVE`
(абсолютный путь к component ZIP T97), скачивает официальный Analyzer и оставляет
собственный изолированный стенд с `report.json`. Установка и native probes
выполняются при пустом PATH. Полный монолит не вызывается.
Для двух нативных индикаторов запустите `test/run-host.mjs test/tool-status-host.cjs`
с теми же binary variables и `VSCODE_EXECUTABLE=codium`; `ESKA_TEST_VSIX`
переводит проверку на код установленного пакета.

## Языковой клиент T86

`src/language/` владеет контекстом из Metadata API, config lease, LSP-клиентом
и единственным дочерним процессом. Остановка и отмена проверяются настоящими
процессами; [описание и команды](language-service.md#проверка).
Обычные tree-профили runner отключают свой LSP. Для языковых профилей задайте
`ESKA_TEST_LANGUAGE=1` и абсолютный `ESKA_TEST_ANALYZER_BINARY`.
`ESKA_TEST_PYTHON` нужен только сценарию отмены с управляемым тестовым wrapper,
он не является зависимостью расширения.

## Конфликт расширений T87

С binary variables из T86, `ESKA_TEST_LANGUAGE=1`, `ESKA_HOST_SUPPORT_DISABLED=1`
и `VSCODE_EXECUTABLE=codium`:

```sh
ESKA_HOST_ENABLE_EXTENSIONS=1 ESKA_HOST_CONFLICT_FIXTURE=initial \
  node test/run-host.mjs test/language-conflict-host.cjs
ESKA_HOST_ENABLE_EXTENSIONS=1 ESKA_HOST_CONFLICT_FIXTURE=initial \
  ESKA_HOST_CONFLICT_RELOAD=1 \
  node test/run-host.mjs test/language-conflict-reload-host.cjs
ESKA_BSL_EXTENSION=/absolute/path/to/bsl-analyzer-extension \
  ESKA_BSL_BINARY="$ESKA_TEST_ANALYZER_BINARY" \
  node test/run-host.mjs test/language-foreign-host.cjs
```

Первому сценарию нужен также `ESKA_TEST_PYTHON`: он задерживает настоящий config
validator тестовым wrapper. `conflict-fixture.mjs` создаёт и локально упаковывает
собственное неактивное расширение с известным ID в каталоге runner. Fixture
проверяет публичные install/uninstall и реестр, не содержит чужого движка.
Три запуска reload-профиля используют один extensions-dir и startup-флаг
`--disable-extension` только во втором запуске. Внутренние disable-команды
и хранилище редактора не используются. Последний профиль отдельно проверяет
реальное стороннее расширение и его процесс; учёт PID использует Linux `/proc`.
`ESKA_TEST_VSIX` включает проверку установленного пакета.

## Проверка глобальной библиотеки

`test/language-library-host.cjs` использует собственный глобальный каталог и две
Designer XML-выгрузки вне проекта. Проверяет переход в библиотечный модуль,
диагностику dirty BSL, смену пути без перезапуска метаданных, сохранение
`LineLength=false`, исправление ошибочной записи и завершение процессов.
Настройки пользователя не меняются. Нужен реальный совместимый analyzer app:

```bash
ESKA_TEST_ROOT="$(realpath ../eska-playground)" \
ESKA_TEST_BINARY="$(realpath ../eska/target/debug/eska-project)" \
ESKA_TEST_ANALYZER_BINARY=/path/to/bsl-analyzer-app \
ESKA_TEST_LANGUAGE=1 ESKA_HOST_SUPPORT_DISABLED=1 VSCODE_EXECUTABLE=codium \
node test/run-host.mjs test/language-library-host.cjs
```

`ESKA_HOST_LIBRARY_MISSING=1` проверяет восстановление после отсутствующего
глобального файла при первом подключении; `directory` также удаляет его каталог. Автоматические тесты
`language-conflict.test.mjs` проверяют coalescing событий, смену пути во время
старта и освобождение recovery-наблюдателя при отключении.


Проверка T145 от 2026-10-31: Linux ARM64, VS Code 1.144.0, реальный
bsl-analyzer 0.4.2 из одноимённого upstream tag. Для локальной ARM-сборки
отключены LTO и неподдерживаемые SME-варианты numkong его штатными переменными;
исходники не менялись. Сценарий глобальной библиотеки прошёл со сменой пути,
dirty-диагностикой, definition, восстановлением без файла и без каталога.
Windows native в этой проверке не запускалась; пути дисков и UNC покрыты тестами.

Историческая проверка T145 выявила сбой `language-reference-host.cjs`:
немедленная запись `eska.toml` не обновляла config, включая исходный `b4a1512`.
В T148 добавлено наблюдение точных manifest и родителей: native-сценарий
прямой reference-ссылки и подключение БСП через `eska add` повторно прошли
на Linux ARM64. Отчёт T145 фиксирует прежний сбой, а не текущее ограничение.

`project-groups.test.mjs` проверяет независимые пороги, видимый состав и
стабильные идентификаторы виртуальных групп. `project-groups-host.cjs` создаёт
собственный workspace с семью подготовленными проектами; проверяет переходы
1↔2, native labels, поиск, переход от файла, выбор и раскрытие после refresh
и изменения manifest, включая workspace, в котором сгруппированы все корни.

## Проверка активности workspace

`activity.test.mjs` и `language-documents.test.mjs` проверяют отмену запросов
отдельного проекта, запоздалые ответы и wire-документы при сохранении native-буфера.
`language-conflict.test.mjs` проверяет отмену подготовки до команды активности,
возврат диагностик при отказе сохранения, включение после отключённого reconnect
и освобождение глобального наблюдателя последнего потребителя.

Native-набор `project-activity-host.cjs` создаёт семь проектов в двух приложениях,
свой каталог настроек и изолированный профиль. Проверяет общие definition,
освобождение VFS/наблюдателей, dirty BSL и Undo/Redo, зависимости, фильтр и пороги
T150, последнего потребителя, перезапуск backend и отдельный запуск IDE:

```bash
ESKA_TEST_ROOT="$(realpath ../eska-playground)" \
ESKA_TEST_BINARY="$(realpath ../eska/target/debug/eska-project)" \
ESKA_TEST_ANALYZER_BINARY=/path/to/bsl-analyzer-app \
ESKA_TEST_LANGUAGE=1 ESKA_HOST_ACTIVITY_RESTART=1 ESKA_HOST_ACTIVITY_CANCEL=1 \
ESKA_HOST_LOCALE=en VSCODE_EXECUTABLE=code \
node test/run-host.mjs test/project-activity-host.cjs
```

На Unix приватный `activity-analyzer.py` только задерживает собственный
`check-config` для проверки отмены, включает штатный `BSL_LOG_FILE` и затем
заменяет себя настоящим бинарником с тем же PID. Нужен Python 3 только на
тестовом стенде. Исходники анализатора не меняются. На Windows эта instrumentation
не применяется. `ESKA_HOST_ACTIVITY_RESTART` выполняет два запуска test host
с теми же настройками; test host не восстанавливает native hot-exit backups,
поэтому dirty-буфер проверяется при отключении, включении и перезапуске backend.
`ESKA_HOST_LOCALE=ru` и обычные параметры language pack runner повторяют приёмку
на русском. Для нативного ввода на проверенном Linux использован XWayland.


## Общие элементы webview

`resources/shared/ui.css` подключается первым в свойствах, preview переименования
и конструкторе запросов. Он владеет шрифтами и цветами темы, кнопками, полями,
checkbox, таблицами, состояниями выбора, disabled и keyboard focus. Локальные
CSS задают компоновку конкретного экрана. Новые элементы используют общий слой,
а не копируют базовые правила. Основное действие — `primary`, компактная кнопка
с иконкой — `eska-icon-button`, ссылка — `eska-link-button`, редактируемая ячейка —
`eska-cell-button`, панель команд — `eska-toolbar`. Текст кода использует шрифт
редактора; подписи и controls — интерфейсный шрифт VS Code. Общий каталог входит
в разрешённые ресурсы каждого webview и в VSIX; внешние stylesheet/CDN не нужны.


Оболочка конструктора находится в `webview/query/App.jsx`, общие Solid-компоненты —
в `webview/ui/controls.jsx`. `scripts/bundle.mjs` компилирует JSX официальным
`@solidjs/babel-plugin` и собирает браузерный `out/query-designer.js` через esbuild.
Solid включён в этот файл; CDN и runtime-доступ к `node_modules` не нужны.
Его лицензия входит в `out/THIRD-PARTY-NOTICES.txt` вместе с лицензиями остальных
встроенных зависимостей. Расширение по-прежнему собирается отдельным Node bundle.

`resources/query/controller.mjs` адаптирует проверенный снимок Rust к UI.
Существующие редакторы выражений, условий, СКД и таблиц остаются листовыми
DOM-компонентами. Оболочка, навигация и публикации состояния управляются Solid;
публикация busy сохраняет DOM текущей панели. Идентификаторы, допустимость
операций, разбор, построение текста и preview остаются в Rust.
`metadataRevision` — внутренний счётчик webview, не поле публичного Rust API.
В хранилище webview находятся только ограниченные настройки компоновки.

Для просмотра форм `scripts/form-font-metrics.py` вручную пересчитывает
`resources/forms/fonts/advances.json` из неизменённых комплектных шрифтов.
Его запускают в эталонном Linux-окружении с FreeType 2.13.2; фиксируются
интерпретатор TrueType 40, `FT_LOAD_DEFAULT`, SHA-256 шрифтов и диапазон 1–128 px.
Скрипт использует Python standard library и системный FreeType. Обычная сборка
VSIX использует готовый JSON и не запускает Python/FreeType. Общий измеритель
`webview/forms/text-metrics.js` применяет эти данные для подписей кнопок,
вкладок и табличных команд; вне покрытия остаётся прежнее измерение Canvas.
Галерея `test/form-button-metrics-host.cjs` принимает `ESKA_FORM_FIXTURES`
с абсолютным путём к `tests/fixtures/forms/native-button-metrics` репозитория
ESKA. Она сверяет все 16 форм с native-размерами и проверяет dirty-переход
16 → 20 → 16 pt без замены DOM-кнопки и записи исходника.

`buttonBackground` в общей модели рендерера формирует фон обычной Linux-кнопки
полосами постоянного цвета: Chromium не должен вносить dithering между
соседними пикселями. Градиент квантуется по 1024 шагам, затем до целого RGB.
`backgrounds.json` той же native-галереи хранит независимо измеренные строки
девяти высот, проверенные у всех 48 кнопок. Основные, недоступные, плоские,
кнопки с картинкой и явным `BackColor` эту заливку не используют.
`form-button-metrics-host.cjs` дополнительно проверяет снятие и возврат
заливки при dirty-переключении `DefaultButton`. Растеризация текста и рамок
этой правкой не заменяется.

Обычные подписи кнопок Linux дополнительно используют комплектный
`resources/forms/native-text/font-raster.wasm` с FreeType 2.13.2.
Он загружается из ресурсов установленного VSIX вместе с Liberation Sans;
установленная платформа и нативные библиотеки не требуются.
Сборка проверяет хеши WASM и C-моста, включает ресурс в пакет и добавляет
уведомления лицензий в `out/THIRD-PARTY-NOTICES.txt`.
Это ПО использует FreeType Project (https://freetype.org).
Ручная воспроизводимая сборка, единственная правка выбора DDA-алгоритма
и границы покрытия описаны в
[`resources/forms/native-text/README.md`](../resources/forms/native-text/README.md).
`test/form-font-raster.test.mjs` сверяет 275 213 пикселей с независимыми
native-хешами 48 прямоугольников, проверяет рост памяти и освобождение шрифтов.
Installed-host галерея ждёт готовности WASM, проверяет dirty-кегль и отключение/
возврат растеризации при смене типа кнопки, а также доступный браузерный fallback
для комбинируемого написания. Ошибка/неподдержанный шрифт показывают сообщение
в ru/en; это не выдаётся за точное совпадение. Профиль Windows не меняется.

Метрики включают кернинг комплектных шрифтов: SFNT `kern` проверяется через
FreeType, сохраняются классы расстояний и поправки округления 1–128 px.
`UNFITTED` с последующим округлением каждой пары воспроизводит native-просмотр;
`DEFAULT` ослабляет кернинг на малых размерах. Растеризатор применяет тот же
режим и сохраняет пиксели диакритики выше ascent/ниже descent.
`test/form-button-captions-host.cjs` использует ту же фабрику галереи и
`ESKA_FORM_FIXTURES` с каталогом `native-button-captions`: шесть native-форм,
18 кнопок с кириллицей, кернингом и явным `TextColor`. Проверяется dirty-смена
синего на зелёный и обратно без замены DOM/записи файла. Native-хеши всех
внутренних областей содержат 119 723 пикселя; вместе с прежними эталонами —
394 936 пикселей 66 кнопок. Windows-геометрия этими Linux-ожиданиями не принимается.
После браузерной сборки из `out/form-fonts` удаляются прежние хешированные TTF/
WASM, отсутствующие в новом esbuild manifest: повторная упаковка не включает
старый движок рядом с текущим.

Для боковых подписей доступных `InputField` `NativeLabel` использует тот же
WASM и режим `lcd`, сохраняющий все три канала покрытия. `lcdCaptionPixels`
смешивает каждый глиф отдельно с округлением RGB; объединение alpha-масок
меняет перекрывающиеся пиксели. Размеры по-прежнему задаёт исходный текст DOM,
а canvas позиционируется отдельно: округление кегля не должно менять layout.
Наблюдатели размеров/оформления обновляют растр и отключаются вместе с узлом.
`label-pixels.json` в native-галерее групп и `form-lcd-labels.test.mjs` хранят
независимые хеши двух полных прямоугольников (1734 пикселя) `Name:`/`Amount:`.
Галерея групп проверяет загрузку LCD из установленного VSIX и сохранение
координат полей. Градиентный/полупрозрачный фон и неподдержанное начертание
оставляют доступный браузерный текст с сообщением о неполном совпадении.

`form-style-host.cjs` с `ESKA_FORM_FIXTURES=…/native-style-values` проверяет
реальный Designer payload `Styles/<Name>/Ext/Style.xml`: выбранный цвет/шрифт,
частичный `TitleFont`, dirty-обновление в основном и отдельном окнах,
восстановление после неправильного XML и отсутствие записи исходников.
Это потребитель общего backend-resolver; клиент не разбирает стиль повторно.

`form-style-palette-host.cjs` с `ESKA_FORM_FIXTURES=…/native-style-palette`
проверяет явные ссылки на пять цветов Такси, заголовки группы/вкладок и
отключение/возврат выбранного стиля из dirty XML конфигурации. Изменённый
несохранённый payload повторно обнаруживается и в отдельном окне. Для Linux
`caption-interiors.json` содержит десять native-областей подписи `WW`: сравнение
включает сглаживание и фон, без масок. Основная кнопка и остальные потребители
палитры остаются отдельными проверками.

`form-button-colors-host.cjs` использует `ESKA_FORM_FIXTURES=…/native-button-colors`:
28 native-случаев, 18 цветов и дополнительные шрифты 12/16/20/24/32 pt.
`buttonBackground` и `buttonCaptionPixels` принимают optional RGB фона; по
умолчанию он белый. CSS и bitmap используют одну функцию интерполяции с
раздельным округлением верхней/нижней половины. Проверка dirty BackColor
сравнивает независимый native-хеш bitmap в основном и отдельном окнах.
Первая основная кнопка сохранена во входах для следующего этапа и в эту
приёмку не входит; проверяется вторая обычная кнопка с явным фоном.

`form-style-color-roles-host.cjs` с `ESKA_FORM_FIXTURES=…/native-style-color-roles`
проверяет пользовательский `StyleItem.TextColor`: выбранное значение, fallback
на определение, dirty payload/определение и отдельное окно без замены DOM.
Набор из 30 native-проверок отличает 19 допустимых системных имён от внутренних
ролей профиля. Наличие имени в CSS не делает его системным Color в XML 1С.

`form-primary-appearance-host.cjs` с `ESKA_FORM_FIXTURES=…/native-primary-appearance`
проверяет пять кнопок с явным BackColor в трёх native-формах: RGB, ссылки на
стиль и собственный TextColor. В профиле Linux явный фон отключает оформление
основной кнопки, сохраняя исходный DefaultButton. Dirty-переключение флага
сравнивается по native-хешу bitmap в основном и отдельном окнах.
Автоматические основные кнопки остаются в отдельной матрице.

`form-tab-titles-host.cjs` использует `ESKA_FORM_FIXTURES=…/native-tab-appearance`:
15 native-форм, 30 заголовков, отдельные шрифты/цвета страниц, общая высота и
отступы по наибольшему заголовку. `tab-metrics.mjs` хранит измеренные размеры
8/10/12/14/16/18/20/24/28/32 pt при 96 DPI; другие размеры не объявляются
откалиброванными. `NativeLabel` сохраняет раскладку DOM, рисует вкладку по центру
логического advance с учётом bitmap overhang и обновляет фон при смене класса.
Ширина вкладки исключает canvas/замещённый текст из дополнительных adornments.
Unit-тест сравнивает все RGB-пиксели с независимыми native-хешами; host проверяет
геометрию/canvas из установленного VSIX и dirty-переход 16 → 12 → 16 pt.

`form-window-titles-host.cjs` использует `…/native-form-titles`: восемь native-форм
с заголовками Sans Bold 11 px. Для этого текста `designTextAdvances` округляет
advance в единицах шрифта вместе с поправкой следующей пары; прежний режим
кнопок/полей/вкладок сохраняется. `font-raster.raster` принимает дополнительный
ограниченный массив целых advances; ABI и байты WASM не меняются. Размер,
плотность массива и предел общей ширины проверяются перед использованием.
`NativeLabel` сохраняет доступное имя заголовка и обрезание контейнером.
Unit/host проверяют кириллицу, диакритику, пары и длинную подпись; dirty-переход
латиница → кириллица → латиница сохраняет DOM и файлы. Измеренные галереи кнопок,
вкладок и заголовков используют одну фабрику `createMeasuredFormGallery`.

Кнопки полей рисуют собственные SVG с размером, заданным для каждой роли.
Числовая кнопка использует область шириной 20 px, белый фон и унаследованный
`BorderColor` разделителя. Тесты проверяют геометрию значка при изменении
размера и состояния поля. Правая граница числовой кнопки рисуется на 1 px
дальше логического размера. Псевдоэлемент закрывает прежнюю линию и добавляет
новую. Цвет и выход за границы учитываются в Linux-профиле.

Для доступного числового InputField, выровненного вправо, `NativeLabel`
получает исходный input как target. Canvas размещается по его размерам с
native-правым отступом 3 px и baseline от внутренней высоты; значение поля
не меняется. Только готовый canvas скрывает браузерную краску через
`-webkit-text-fill-color`, сохраняя computed color и доступное значение.
Скрытый placeholder не участвует во flex-layout. ReadOnly модели и
неподдержанное оформление сохраняют прежний браузерный текст.
`number-value-pixels.json` содержит четыре независимых native-хеша и отдельные
начала координат старых снимков. `form-number-values.test.mjs` проверяет LCD;
states-host ждёт готовность raster и проверяет dirty Blue → Red → Blue
без замены input или записи файлов. Проверка bitmap отделена от остающегося
расхождения горизонтального размещения отдельных старых форм.

## Создание метаданных

`test/metadata-creation.test.mjs` проверяет согласование API 1.48, схему и
побайтовый preview, отсутствие повторной записи, отмену и несохранённый XML.
С `ESKA_TEST_BINARY` выполняются настоящие RPC discovery → preview → create
→ reveal для обеих локалей.

```bash
ESKA_TEST_ROOT="$(realpath ../eska-playground)" \
ESKA_TEST_BINARY="$(realpath ../eska/target/debug/eska-project)" \
node --test test/metadata-creation.test.mjs

ESKA_TEST_ROOT="$(realpath ../eska-playground)" \
ESKA_TEST_BINARY="$(realpath ../eska/target/debug/eska-project)" \
node test/run-host.mjs test/metadata-creation-host.cjs
```

Native suite использует настоящий extension host и backend; ответы мастеру
подаются через test facade. Проверяются реквизит, табличная часть и вложенный
реквизит, native diff, автоматический reveal, RU/EN, BOM и смешанные окончания
строк, отмена и сохранность несохранённого XML во время review. Runner создаёт
собственные проект и профиль в playground. `VSCODE_EXECUTABLE` при необходимости
указывает на установленный VS Code/VSCodium.


### Целые объекты и формы

`src/metadata-objects.ts` оркестрирует нативные выборы, review и готовый план
Rust API 1.49; в TypeScript нет генератора Designer XML. Типы операций и проверки
wire-ответов находятся в `metadata-object-protocol.ts`, containment, потоковая
проверка snapshots и обзор изменений — в `metadata-object-review.ts`.
Используются существующие `ApplyReview`, выбор проекта, source protections и
мастер `MetadataCreation` для реквизитов/табличных частей. Backend schema задаёт
виды, обязательные свойства и локализованные подписи. После выбора вида запрос
`metadata/objectSchema` с `kind` возвращает `initialFields`: типы, ссылки и
стандартные значения для native QuickPick. Выбранные значения сохраняются при
повторной проверке. Конфликт уникального свойства исправляется по структурированным
`property`/`value` из backend, без специальных веток для HTTP- или Web-сервисов.

`test/metadata-objects.test.mjs` покрывает согласование capability, ошибки wire,
containment, dirty-буферы до review и во время асинхронной проверки, read-only,
отмену, замену соединения, подтверждение удаления со ссылками, сохранение ввода
и отсутствие повторных мутаций. С реальным backend проверяются create → reveal
→ form schema → copy → delete, новая идентичность и сохранение payload в RU/EN.
Через тот же controller и реальный backend проверяются обязательные свойства
Method/Operation/Column и значение XDTOValueType параметра Web-сервиса.
Индикатор прогресса охватывает только preview/write; late dirty/scope-проверки
повторяются после входа в write phase.
Отдельно проверяются конфликты `RootURL` и `DescriptorFileName` при копировании
и создании по образцу, начальные списки выбора и запись составных типов и ссылок:

```bash
ESKA_TEST_ROOT="$(realpath ../eska-playground)" \
ESKA_TEST_BINARY="$(realpath ../eska/target/debug/eska-project)" \
node --test test/metadata-objects.test.mjs test/metadata-creation.test.mjs

ESKA_TEST_ROOT="$(realpath ../eska-playground)" \
ESKA_TEST_BINARY="$(realpath ../eska/target/debug/eska-project)" \
ESKA_HOST_DEBUG_PORT=9476 \
node test/run-host.mjs test/metadata-objects-host.cjs
```

Native suite использует публичные команды и настоящий review webview: DOM
подтверждается через штатные кнопки. Ответы мастеру подаются через test facade.
Проверяются обе локали дерева, reveal формы, новые UUID, побайтовая сохранность
содержимого, отмена удаления и несохранённая форма при копировании.
Платформа 1С и информационная база этим UI-тестом не запускаются.

Списки `types` и `references` API 1.49 используют существующую панель свойств и
нативный множественный выбор. Варианты и текущие значения даёт backend; webview
не может прислать произвольную структурную запись. Для обязательного типа до
создания владельца мастер принимает расширенное имя `{URI}Имя` и передаёт
`propertyTypes`; проверка домена и ссылок остаётся в Rust.

### Проверка обозначений изменений 1С

Панель `WebviewView` сохраняет идентификатор `eska.explorer.scm` в контейнере
контроля версий. Контекстное меню регистрируется через `webview/context`.
Контроллер проверяет актуальность ключей строк и снимка перед выполнением действий.
Для каждой папки с `eska.toml` режим `eska.explorer.scm.mode` определяет
источник обеих панелей ESKA: по умолчанию публичный API Git VS Code, в
режимах `eska` и `both` один монитор `eska-vcs` на Git-репозиторий и история
`eska-vcs`. В `both` штатный Git работает параллельно; его состояние не
подменяет данные панелей ESKA. Провайдер `eska-scm` читает байты ревизий из
`eska-vcs`.
Кнопка коммита в панели ESKA вызывает
`eska save` для выбранного репозитория.

После сборки запустите проверки SCM.

```sh
node --test test/decorations.test.mjs test/git-api.test.mjs test/scm*.test.mjs
```

- `scm-monitor.test.mjs` проверяет stdin NDJSON, общий строковый glob `**/*`,
  сохранения исключённых файлов, оба конца переименования, coalescing 75 мс,
  ограничение очереди (1024 пути / 64 KiB, затем `refresh`), backpressure,
  независимую сверку каждые 30 секунд и освобождение подписок. При backpressure
  сверка ожидает `drain`, очередь остаётся ограниченной. Пути передаются относительно Git root с `/`;
  `schema_version: 1`, `paths: [...]` либо `refresh: true`. Ответы — прежние снимки.
- `scm.test.mjs` проверяет снимки панели, пути и обозначения, выбор репозитория,
  общий черновик Git, отмену, ошибки и повторные запросы коммита.
- `scm-file-actions.test.mjs` проверяет сравнения, конфликты и защиту при отмене
  изменений, включая изменения на диске, пока открыт диалог подтверждения.
- `scm-menu.test.mjs` проверяет состав и порядок меню файлов и групп, состояния
  контекста и подписи. Для прямого сравнения со встроенным Git VS Code 1.109
  задайте `ESKA_VSCODE_GIT_DIR` с путём к каталогу `extensions/git`. Для сравнения
  русских подписей задайте `ESKA_VSCODE_GIT_RU_TRANSLATIONS` с путём к
  `translations/extensions/vscode.git.i18n.json`.
- `scm-view-model.test.mjs` проверяет множественный выбор, черновики и применение
  подтверждений от контроллера.

Host-тесты используют настоящий встроенный Git во временных репозиториях.
`scm-modes-host.cjs` переключает режимы отдельной папки в окне с двумя
репозиториями и проверяет diff, индекс, коммит, создание и удаление манифеста,
выбор ветки в строке состояния и количество активных мониторов.
С `ESKA_HOST_RESTART=1` тест `scm-diff-restore-host.cjs` дважды запускает
VS Code с одним профилем и установленным VSIX. После перезапуска он проверяет
URI обеих вкладок и содержимое HEAD, индекса и рабочей копии в открытых редакторах.
С `ESKA_HOST_SCM_GROUP_DIFF=1` он открывает групповые сравнения. Значение
`ESKA_HOST_RESTORED_SCM_MODE` задаёт режим SCM при повторном запуске.
`scm-view-host.cjs` дополнительно сохраняет локальный модуль под
`files.watcherExclude` при `git.autorefresh=false`. В группе из 260 файлов
этот тест проверяет счётчик, число строк в DOM, выделение через границу
страниц и URI файла, открытого после перехода клавишей `End`. Для медленной проверки
восстановления пропущенного события задайте
`ESKA_HOST_SCM_MISSED_EVENT=1`: сценарий меняет заранее отслеживаемый,
неоткрытый файл выше workspace и ждёт очередной полной сверки без ручного
обновления Git (до 40 секунд).

```sh
node test/run-host.mjs test/scm-host.cjs
ESKA_HOST_MULTI_ROOT=1 node test/run-host.mjs test/scm-host.cjs
```

Предварительно задайте `VSCODE_EXECUTABLE`, `ESKA_TEST_BINARY` и `ESKA_TEST_ROOT`,
как для остальных host-тестов. Проверяются обозначения от backend, сравнения
HEAD и индекса, индекса и рабочего файла, индексирование и его отмена, оба пути
переименования, удалённые и неотслеживаемые файлы и работа со вторым
репозиторием.

Для проверки интерфейса в настоящем окне VS Code запустите следующий тест.
Замените `9476` свободным локальным портом, если он занят.

```sh
ESKA_HOST_ENABLE_EXTENSIONS=1 ESKA_HOST_DEBUG_PORT=9476 \
node test/run-host.mjs test/scm-view-host.cjs
```

Обёртки `Repository` могут быть новыми при каждом чтении API. Наблюдатель
использует корень репозитория для управления подписками.
[Публичный Git API VS Code](https://github.com/microsoft/vscode/blob/1.109.0/extensions/git/src/api/git.d.ts)


### Длительные операции CLI

`OperationProgress` показывает текущую фазу и известный нативный шаг в уведомлении
обновления базы и сборки. Общий `projectProgress` также показывает время ожидания
для проверки проекта. Запущенный сеанс 1С отображается в строке состояния без
новой возможности отмены. Таймер обновляет только прошедшее время и тишину;
он не означает продвижение реструктуризации. `quiet_ms` heartbeat отражает
реальные сообщения платформы, включая агрегированные; `native_lines` показывает
их количество. Отдельно показывается возраст фактически замеченного изменения
файла базы (`db_change_age_ms`); оно не сбрасывает таймер тишины нативного вывода
и не меняет текущий внутренний шаг. Время текущего этапа учитывает
`stage_elapsed_ms`. Последние 300 смен этапов и событий изменения файла базы доступны в Output → ESKA Operations.

Поток stderr NDJSON `schema_version: 1` поддерживает прежние
`apply_progress`/`extension_progress` и `operation_progress`. UI переводит только
известные `phase`/`step`, проверяет имя `component` и игнорирует произвольные
диагностики, details, пути и неизвестные сообщения. История не содержит stdout,
сырой stderr или JSON. Поток stderr не расходует лимит результата stdout;
неполная строка ограничена 16 KiB. Для обычных вызовов `runtimeOutput` без
подписчика прогресса полный stderr сохраняется в прежнем лимите вывода.

`node --test test/operation-progress.test.mjs test/runtime-tools.test.mjs test/project-runtime.test.mjs test/project-onboarding.test.mjs` проверяет
RU/EN, неизвестные коды, границы строк, длительный поток, отмену, heartbeat,
смену фазы и совместимость процессов запуска.

Нативные `object_added`, `object_modified`, `object_restructuring` показывают
проверенное квалифицированное имя справочника, документа или регистра.
`objects_seen` — число сообщений об объектах текущей фазы, включая повторные
сообщения об одном объекте, без оценки общего объёма. Последний объект и вид
работы сохраняются в heartbeat при длительной тишине. Смена компонента или
фазы очищает предыдущий шаг, счётчики и наблюдения активности.

Мастер создания проекта после единственного подтверждения использует тот же
потоковый индикатор и отмену без десятиминутного таймаута. Все вызовы с подписчиком прогресса
устанавливают `ESKA_OPERATION_PROGRESS=1`: поддерживающие компоненты
могут выдавать NDJSON, старые сохраняют своё поведение. Вызовы без подписчика этот
opt-in не получают. `check` показывает фазы проверки структуры, подготовки
анализатора и анализа модулей. Для создания из артефакта не передаётся
неподдерживаемый текущим CLI флаг `--format`.

Для `analyze_modules` поля `processed_modules`/`total_modules` показывают
фактически проверенные модули. Активность анализатора учитывается отдельно от
сообщений 1С; повторный heartbeat с прежним счётчиком не сбрасывает тишину.

Нативную отрисовку самого индикатора проверяет существующий Extension Host runner:
`node test/run-host.mjs test/operation-progress-host.cjs` с обычными
`ESKA_TEST_BINARY`, `ESKA_TEST_ROOT`, `VSCODE_EXECUTABLE` и
`ESKA_HOST_DEBUG_PORT`. Приёмка проверяет сообщение о реструктуризации объекта,
час тишины в формате `h:mm:ss`, переход на фактические счётчики анализатора и
завершение уведомления. Для RU задайте `ESKA_HOST_LOCALE=ru` и установленный
языковой пакет, как в остальных host-проверках.


## Совместимость редакторов

Поставляем один VSIX для VS Code, VSCodium и RSCode. В отдельной проверке
**Editor compatibility** один собранный пакет и один Project проверяются в
изолированных профилях всех трёх редакторов. Начальный общий сценарий открывает
запрос из BSL, запускает конструктор, отменяет изменения и сверяет исходные
байты модуля. Используем общий API редактора; ограничения конкретного хоста
фиксируем отдельно, не подменяя упавший сценарий успешным.

Для расширения проверки добавляем общий набор: дерево и переходы,
черновики конструктора и формы, роли, макеты и оба представления SCM в режимах
`vscode`, `eska` и `both`. Для новой версии RSCode проверяем WebView с реальным
вводом, просмотр и изменение размера панелей. Отдельно проверяем запуск без
временного обхода WebKitGTK и не включаем его для других редакторов.

Для локального замера задайте `ESKA_EDITOR_PERF=1` при запуске
`test/run-host.mjs test/query-compat-host.cjs`. Замер сравнивает время от запуска
процесса до готовности Project, открытие чистого запроса, вход и выход из
конструктора. Редакторы запускаем по очереди с одним VSIX и бинарником Project,
пустыми профилями и одинаковой тестовой конфигурацией. Отдельно держим первый
и прогретые прогоны; RSS относится только к процессу расширений. Эти числа
нельзя считать замером всего окна, LSP или большой базы.
