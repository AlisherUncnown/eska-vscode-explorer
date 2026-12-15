# ESKA: 1C Explorer

[![OpenYellow](https://openyellow.openintegrations.dev/data/badges/1375666861.svg)](https://openyellow.org/grid?filter=top&repo=1375666861)
[![Open VSX](https://img.shields.io/open-vsx/v/1c-tooling/eska-explorer?label=Open%20VSX)](https://open-vsx.org/extension/1c-tooling/eska-explorer)

Расширение для работы с конфигурациями, расширениями, обработками и отчётами 1С в VS Code, VSCodium и [RSCode (экспериментально)](#rscode-экспериментально). Откройте выгрузку Designer XML в виде дерева метаданных. Из карточки объекта можно перейти к модулю, из формы открыть обработчик события, а из строки BSL вынести запрос в отдельную вкладку.

Проект в активной разработке. [Установить из Open VSX](https://open-vsx.org/extension/1c-tooling/eska-explorer) · [Скачать VSIX](https://github.com/odineska/eska-vscode-explorer/releases) · [Пошаговое руководство](https://odineska.tech/eska/docs/explorer/)

## RSCode (экспериментально)

Поддержка RSCode экспериментальна на всех платформах — Windows, macOS и Linux.
Чтобы установить Explorer без открытия карточки расширения, запустите команду в терминале.

```sh
rscode --install-extension 1c-tooling.eska-explorer
```

Если Explorer просит бэкенд, установите компонент Project через
**ESKA → Управление компонентами** или укажите существующий `eska-project`.

В [RSCode 1.150.0.1](https://github.com/rokartur/rscode/releases/tag/v1.150.0.1) на Linux ARM64 проверены редактор ролей, добавление HTML-страницы,
правка текста ячеек EPF и ERF и открытие конструктора из чистой вкладки запроса.
Для работы с деревом, вкладками конструктора с несохранёнными изменениями и SCM
пока рекомендуем VS Code. Полная совместимость этих функций с RSCode не подтверждена.

### Linux — обход сбоя WebKitGTK

Если при открытии карточки расширения или формы RSCode завершается с ошибкой
`GDK is not able to create a GL context`, полностью закройте редактор и запустите его заново из терминала.

```sh
env -u WEBKIT_DISABLE_DMABUF_RENDERER WEBKIT_DMABUF_RENDERER_FORCE_SHM=1 rscode
```

Параметр `-u` убирает ранее заданную переменную `WEBKIT_DISABLE_DMABUF_RENDERER` только для этого запуска.
WebKitGTK передаёт кадры через общую память. Такой режим помогает избежать
[сбоя WebView](https://github.com/rokartur/rscode/issues/369) и артефактов при отрисовке форм.
Менять настройки ESKA не требуется.

Если вы распаковали RSCode из архива и не добавили его в `PATH`, перейдите
в каталог редактора. Для установки используйте `./bin/rscode`, а для запуска — следующую команду.

```sh
env -u WEBKIT_DISABLE_DMABUF_RENDERER WEBKIT_DMABUF_RENDERER_FORCE_SHM=1 ./rscode
```

## Скринкасты

На демоконфигурациях 1С показаны действия в VS Code. В новых роликах видны курсор и клики. Нажмите на превью, чтобы открыть видео с паузой и перемоткой.

### Подключить проект в Explorer

Откройте папку с eska.toml, подключите проект ESKA из палитры команд и сверните обычное дерево файлов, чтобы освободить место для дерева 1С.

[![Подключить проект в Explorer. Скринкаст без звука](https://raw.githubusercontent.com/odineska/odineska.github.io/main/assets/demos/2026-12-11/explorer-setup.gif)](https://odineska.tech/eska/docs/#demo-setup)

### Открыть модуль объекта из дерева

Раскройте «Справочники», затем «Товары» и «Модули». Откройте модуль объекта по имени, не разыскивая ObjectModule.bsl в файловом дереве.

[![Открыть модуль объекта из дерева. Скринкаст без звука](https://raw.githubusercontent.com/odineska/odineska.github.io/main/assets/demos/2026-12-11/explorer-tree.gif)](https://odineska.tech/eska/docs/#demo-tree)

### Посмотреть тип стандартного реквизита

Раскройте стандартные реквизиты справочника «Товары». В свойствах «Пометка удаления» виден тип «Булево».

[![Посмотреть тип стандартного реквизита. Скринкаст без звука](https://raw.githubusercontent.com/odineska/odineska.github.io/main/assets/demos/2026-12-11/explorer-standard-attributes.gif)](https://odineska.tech/eska/docs/#demo-standard-attributes)

### Перейти от свойства к XML

Откройте свойства справочника «Товары» и перейдите от «Синоним» к соответствующему блоку XML.

[![Перейти от свойства к XML. Скринкаст без звука](https://raw.githubusercontent.com/odineska/odineska.github.io/main/assets/demos/2026-12-11/explorer-properties.gif)](https://odineska.tech/eska/docs/#demo-properties)

### Сравнить «Такси» и интерфейс 1С 8.5

В редакторе формы «Заказ покупателя» на демоконфигурации «Демо торговля» нажмите «Сравнить интерфейсы». Слева — «Такси», справа — интерфейс 1С 8.5. Переключите тему 1С 8.5 на тёмную и вернитесь к форме.

[![Сравнить «Такси» и интерфейс 1С 8.5. Скринкаст без звука](https://raw.githubusercontent.com/odineska/odineska.github.io/main/assets/demos/2026-12-11/explorer-forms.gif)](https://odineska.tech/eska/docs/#demo-forms)

### Изменить заголовок поля формы

В форме «Заказ покупателя» измените заголовок поля «Склад» на «Склад отгрузки». Новый заголовок сразу виден в предпросмотре и автоматически сохраняется в XML.

[![Изменить заголовок поля формы. Скринкаст без звука](https://raw.githubusercontent.com/odineska/odineska.github.io/main/assets/demos/2026-12-11/explorer-form-edit.gif)](https://odineska.tech/eska/docs/#demo-form-edit)

### Добавить сортировку и сохранить запрос

В конструкторе запроса из общего модуля «РаботаСЗаказами» добавьте сортировку по наименованию товаров, примените правку и сохраните её в BSL через Ctrl+S.

[![Добавить сортировку и сохранить запрос. Скринкаст без звука](https://raw.githubusercontent.com/odineska/odineska.github.io/main/assets/demos/2026-12-11/explorer-query.gif)](https://odineska.tech/eska/docs/#demo-query)

### Открыть изменения и граф коммитов

Предрелизная сборка Explorer в режиме vscode. Откройте изменения модулей «Контрагенты» и «Товары» по именам объектов 1С, затем откройте коммит в графе ESKA.

[![Открыть изменения и граф коммитов. Скринкаст без звука](https://raw.githubusercontent.com/odineska/odineska.github.io/main/assets/demos/2026-12-11/explorer-scm.gif)](https://odineska.tech/eska/docs/#demo-scm)

### Сравнить версии формы в Explorer

Предрелизная сборка Explorer. На демоконфигурации «Демо торговля» откройте сравнение формы из «Изменений 1С». Посмотрите исходную и новую версии рядом, выберите изменение поля «Склад», отключите и включите метки. Откройте сравнение в отдельном окне и верните во вкладку.

[![Сравнить версии формы в Explorer. Скринкаст без звука](https://raw.githubusercontent.com/odineska/odineska.github.io/main/assets/demos/2026-12-11/explorer-form-diff.gif)](https://odineska.tech/eska/docs/#demo-form-diff)

### Следить за реструктуризацией тестовой базы

Отдельная демонстрация CLI ESKA: `eska-build apply` показывает этапы обновления тестовой базы 1С и реструктуризацию объекта.

[![Следить за реструктуризацией тестовой базы. Скринкаст без звука](https://raw.githubusercontent.com/odineska/odineska.github.io/main/assets/demos/2026-11-26/eska-apply.gif)](https://odineska.tech/eska/docs/#demo-apply)

## Содержимое макетов

В дереве конфигурации команда **Содержимое макета** показывает действия для
выбранного типа. Можно править буквальный текст ячейки табличного макета или
загрузить его XML целиком. Стили, формулы и заполнители через правку текста
не редактируются. Для общего HTML-макета XML 2.20 можно заменить существующую
страницу или добавить страницу на другом языке этой конфигурации.

В распакованных EPF и ERF редактор работает с зарегистрированными текстовыми,
двоичными и табличными макетами XML 2.20–2.22. Для HTML отдельной внешней
обработки поддерживается XML 2.20. Изменяются файлы выгрузки, а не готовый
EPF или ERF. HTML в предпросмотре виден как исходный текст.

## Роли и права

Щёлкните по роли в дереве конфигурации. Для справочника или документа
выберите **Роли и права** в контекстном меню. Откроется отдельная вкладка
с навигатором, таблицей разрешений и черновиком. Переключайтесь между
видами **По объектам** и **По ролям**. Отметьте нужные права одной строки,
нажмите **Проверить правки** и подтвердите запись. Для больших списков
используйте поиск и страницы. Ограничения доступа (RLS) отмечаются
в таблице и не меняются. Эффективные права пользователя здесь не вычисляются.

Если пункт не появился после обновления, наведите курсор на **ESKA**
в строке состояния: подсказка показывает версию и путь именно того
`eska-project`, который использует Explorer. Обновите компонент Project
через **ESKA → Управление компонентами** либо исправьте явный путь
`eska.explorer.executable` в настройках папки.

## Первый проект

1. Установите расширение в VS Code или VSCodium версии 1.109.0 или новее. Для RSCode см. [инструкцию по установке](#rscode-экспериментально). Если скачали VSIX, выберите **Extensions → Install from VSIX…**.
2. Выполните **Подготовить project, форматтер и языковой компонент** в палитре команд. Для просмотра дерева достаточно `eska-project`.
3. Откройте папку с `eska.toml` в доверенной рабочей области. Для готовой выгрузки без манифеста вызовите **Начать проект 1С** и выберите подключение исходников Designer XML.

[Дерево и свойства](https://odineska.tech/eska/docs/explorer/#tree) · [Запросы](https://odineska.tech/eska/docs/explorer/#queries) · [Запуск и отладка](https://odineska.tech/eska/docs/explorer/#runtime) · [Соответствующие команды CLI](https://odineska.tech/eska/docs/cli/)

При длительном обновлении базы Explorer показывает текущий этап, сообщения платформы и время ожидания. История этапов доступна в **Output → ESKA Operations**. Прошедшее время не означает продвижение реструктуризации.

Спасибо команде [bsl-analyzer](https://github.com/itrous/bsl-analyzer) за открытый анализатор BSL. Его языковой сервер даёт Explorer переходы к определениям, подсказки и диагностику. Тот же анализатор проверяет код при запуске `eska check`. [Выпуски bsl-analyzer](https://github.com/itrous/bsl-analyzer/releases)

В предпросмотре форм используются два значка БСП из 1C:Jet, © 2024 ООО «1С-Софт», CC BY 4.0. [Источники и лицензии](https://github.com/odineska/eska-vscode-explorer/blob/main/resources/forms/jet/NOTICE.md)

[English setup](https://github.com/odineska/eska-vscode-explorer/blob/main/docs/setup.md) · [Код ESKA](https://github.com/odineska/eska) · [Разработка расширения](https://github.com/odineska/eska-vscode-explorer/blob/main/docs/development.md) · [Apache-2.0](https://github.com/odineska/eska-vscode-explorer/blob/main/LICENSE)
