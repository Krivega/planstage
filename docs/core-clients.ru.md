# Клиенты PlanStage Core для OpenSpec

## Отдельная установка клиента реестров

Для `registry` нужен проверенный выпуск вне Git. Установка навыка в проект описана ниже и не даёт доверия для входа. Пример рассчитан на macOS и настольный Linux. Переход на конкретный выпуск допускается после его отдельной проверки на этой платформе.

### Что получить от владельца поставки

В независимом от ветки канале с подтверждённым авторством получите точную версию `VERSION`, адрес архива этой версии в npm и параметры проверенной установки для своей ОС и архитектуры. Если нет хотя бы одного значения или результат отличается, остановитесь до запуска клиента. Не подставляйте текущий тег npm, хеш коммита или значения, рассчитанные по непроверенным файлам.

| Вход | Что сверять |
| --- | --- |
| `NODE`, `NPM_CLI` | Абсолютные физические пути к доверенным Node.js (от 22.20.0) и `npm-cli.js`. Сверьте точные версии и подлинность обеих установок, а также системных Git и браузера |
| `planstage.tgz`, `ARCHIVE_SHA256` | Байты архива из закреплённого источника и их SHA-256 |
| `package-lock.json`, `LOCK_SHA256` | Полученный от владельца lock-файл отдельного префикса и его SHA-256. В корне единственная зависимость `planstage` из `file:planstage.tgz`. Владелец проверяет точные версии, разрешённые HTTPS-источники и `integrity` всех зависимостей. Не создавайте lock заново при установке |
| `TREE_SHA256` | SHA-256 описи `node_modules` эталонной установки с этими же архивом, lock, версиями инструментов и параметрами. Включает CLI, зависимости и скрытый lock npm |

### Проверка перед первым запуском

Работайте в доверенной оболочке вне Git, без настроек проекта, загрузчиков, подменённых системных программ и файлов `.npmrc`. Сохраните оба входных файла в текущий закрытый каталог. Задайте перечисленные переменные, `ACCOUNT` (абсолютный физический домашний каталог) и `PREFIX` (путь к **новому** пользовательскому каталогу). Все пути должны быть вне Git, без ссылок и записи для посторонних. Не запускайте под этим пользователем недоверенный код. Изолируйте его отдельной учётной записью или в ВМ без доступа к установке и каталогу ключей.

Выполните блок в отдельном `/bin/sh` с заданными выше значениями. Он проверит точные байты **до** передачи npm, затем сравнит дерево без запуска PlanStage. Значения хешей задаются 64 строчными шестнадцатеричными цифрами. При ошибке отложите префикс и начните заново в новом каталоге.

```sh
set -eu
umask 077
for client_path in "$NODE" "$NPM_CLI" "$PREFIX" "$ACCOUNT"; do
  case "$client_path" in /*) ;; *) exit 1 ;; esac
done
/usr/bin/env -i HOME="$ACCOUNT" PATH=/usr/bin:/bin \
  "$NODE" --input-type=module - "$NPM_CLI" "$PREFIX" "$VERSION" \
  "$ARCHIVE_SHA256" "$LOCK_SHA256" "$TREE_SHA256" <<'JS'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync} from 'node:fs'
import {dirname, isAbsolute, join} from 'node:path'

const [npm, prefix, version, archiveHash, lockHash, treeHash] = process.argv.slice(2)
const hash = data => createHash('sha256').update(data).digest('hex')
for (const path of [npm, process.env.HOME, dirname(prefix)]) {
  assert.ok(isAbsolute(path) && realpathSync(path) === path)
}
const archive = readFileSync('planstage.tgz')
const lock = readFileSync('package-lock.json')
assert.equal(hash(archive), archiveHash)
assert.equal(hash(lock), lockHash)
const entry = JSON.parse(lock).packages['node_modules/planstage']
assert.equal(entry.version, version)
assert.equal(entry.resolved, 'file:planstage.tgz')
assert.equal(entry.integrity, 'sha512-' + createHash('sha512').update(archive).digest('base64'))

mkdirSync(prefix, {mode:0o700})
process.chdir(prefix)
writeFileSync('planstage.tgz', archive)
writeFileSync('package-lock.json', lock)
writeFileSync('package.json', JSON.stringify({private:true, dependencies:{planstage:'file:planstage.tgz'}}))
writeFileSync('empty.npmrc', '')
execFileSync(process.execPath, [npm, 'ci', '--prefix', prefix, '--ignore-scripts', '--no-bin-links',
  '--omit=peer', '--no-audit', '--no-fund', '--registry=https://registry.npmjs.org/',
  '--userconfig=' + join(prefix, 'empty.npmrc'), '--globalconfig=/dev/null'], {stdio:'inherit'})

const rows = []
function inspect(path) {
  const full = join('node_modules', path)
  const info = lstatSync(full)
  assert.ok(info.uid === process.getuid() && !(info.mode & 0o022))
  if (info.isDirectory()) {
    if (path) rows.push([path, null])
    for (const name of readdirSync(full).sort()) inspect(join(path, name))
  } else {
    assert.ok(info.isFile() && info.nlink === 1)
    rows.push([path, hash(readFileSync(full))])
  }
}
inspect('')
assert.equal(hash(JSON.stringify(rows)), treeHash)
const pkg = JSON.parse(readFileSync('node_modules/planstage/package.json'))
assert.equal(pkg.name, 'planstage')
assert.equal(pkg.version, version)
assert.equal(pkg.bin.planstage, 'bin/planstage.mjs')
assert.ok(lstatSync('node_modules/planstage/bin/planstage.mjs').isFile())
JS
```

Владелец рассчитывает эталон тем же обходом после проверки состава поставки. Опись содержит относительные пути в порядке обхода в глубину с сортировкой имён JavaScript в каждом каталоге, `null` для каталогов и SHA-256 для файлов. Хешируется UTF-8 результата `JSON.stringify(rows)` без перевода строки. Любая замена архива, дерева или инструментов требует повторной проверки. Сохраните установку от изменений.

### Доверенный запуск

Задайте `ACCOUNT`, `NODE` и `PREFIX` заново из проверенной инструкции при смене оболочки. Используйте функцию ниже даже при вызове из клона. Она очищает окружение **до** запуска Node, исключая `NODE_OPTIONS`, `NODE_PATH`, настройки Git, TLS и `PATH` ветки. Не используйте `npx`, одноимённый файл проекта или импорт из клона. Внутренние проверки клиента уже не могут предотвратить запуск чужого бинарника.

```sh
registry() (
  for client_path in "$NODE" "$PREFIX" "$ACCOUNT"; do
    case "$client_path" in /*) ;; *) exit 1 ;; esac
  done
  /usr/bin/env -i HOME="$ACCOUNT" PATH=/usr/bin:/bin GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null \
    "$NODE" "$PREFIX/node_modules/planstage/bin/planstage.mjs" registry "$@"
)
```

Для интерактивного входа на Linux перед `"$NODE"` в вызове `env` явно добавьте нужные значения **из доверенного графического сеанса**. Допустимы `DISPLAY`, `WAYLAND_DISPLAY`, `XDG_RUNTIME_DIR`, `XDG_CURRENT_DESKTOP`, `DBUS_SESSION_BUS_ADDRESS`, `XAUTHORITY`, `LANG`. Проверьте запуск системного браузера на чистой учётной записи. Закрытое состояние хранится в `$ACCOUNT/.planstage-registry` отдельно от префикса и Git. Каталог принадлежит пользователю и имеет режим 0700, файлы 0600. Не печатайте реквизиты и не передавайте их агенту.

### Подключение и чтение

Получите от оператора по независимому доверенному каналу имя `PROFILE`, неизменяемый источник `SOURCE` и SHA-256 точных байтов JSON `DIGEST`. Для HTTPS нужна заранее доверенная цепочка без перенаправлений. Для автономной установки укажите абсолютный физический путь к файлу владельца вне Git. Сверьте показанные клиентом проект, адреса и ограничения до подтверждения. Агент не запускает вход автоматически.

| Цель | Вызов |
| --- | --- |
| Только локальные правила без учётной записи | `registry install-policy --from "$SOURCE" --sha256 "$DIGEST"` |
| Первый вход участника в терминале с системным браузером | `registry login --profile "$PROFILE" --from "$SOURCE" --sha256 "$DIGEST"` |
| Повторный вход по закреплённой копии | `registry login --profile "$PROFILE"`. Для явной замены после выхода укажите новый источник, хеш и `--replace-profile` |
| Сеанс на компьютере | `registry status --profile "$PROFILE" --json`. Поле `remote: "notChecked"` не подтверждает доступ. Добавьте `--check` для свежей проверки |
| Личные планы без сети | `registry list --scope local --root "$ROOT" --json`, где `ROOT` — физический корень рабочего дерева |
| Оба раздела | `registry list --scope all --root "$ROOT" --profile "$PROFILE" --json`. Проверьте `partial` и статусы обоих разделов |
| Выход | `registry logout --profile "$PROFILE" --json`. Повторите при `REVOCATION_UNCONFIRMED`. При `ISSUANCE_UNCONFIRMED` сверьте выдачу с оператором |

Только `revoked: true` подтверждает отзыв. Исход `READY` с `expired: true` и `revoked: false` означает истечение без подтверждения отзыва. Повторный выход покажет отсутствие сеанса.

Общее чтение доступно без клона после входа.

```sh
registry list --scope shared --profile "$PROFILE" --json
```

Коды возврата — `READY` (0), `BLOCKED` (1), `UNKNOWN` (2). При неполном или устаревшем ответе занятость неизвестна. Список не даёт разрешения менять файлы.

Если служба не подтвердила возможности общего реестра, проверьте все причины в `reasons`. В одном ответе их может быть несколько.

| Код | Что проверить |
| --- | --- |
| `LIST_COMPLETENESS_UNCONFIRMED` | Служба должна подтвердить полноту списка полем `complete: true`. Без него нельзя считать список пустым. |
| `OPERATION_READ_V2_REQUIRED` | Требуется подтверждение пассивного чтения результатов операций версии 2 (`operationReadVersion: 2`). Не переходите на прежний GET. |
| `SERVICE_REVISION_UNCONFIRMED` | Сверьте `serviceRevision` с владельцем профиля. Редакция службы отсутствует в ответе или отличается от закреплённой. |

Общий отказ `INVALID_RESPONSE` или `LIST_INVALID` сам по себе не доказывает, что служба устарела. При `REVOCATION_UNCONFIRMED` сначала подтвердите отзыв сеанса.

### Условия передачи команд

До просмотра `attach` установите независимое уведомление `attachNotice` о хранении (`storage`), читателях (`readers`) и публикации (`publication`). Для `recover` клиент использует сохранённое подтверждение исходного `finish`. Если его нет для этого участника и операции, заранее установите `originalFinish` по независимому свидетельству исходной операции.

CLI сам эти данные не устанавливает. Доверенная интеграция вне Git вызывает корневой экспорт `installRegistryOperationEvidence(evidence, {profile, confirm})` из `planstage` в том же хранилище, что и клиент. Передайте имя закреплённого профиля в `profile`, а в `evidence` — либо `{sha256, attachNotice}`, либо `{sha256, originalFinish}` по типу `RegistryClientOperationEvidence`. Поле `sha256` содержит SHA-256 точных байтов закреплённого профиля. Не берите эталон из проверяемого ответа. Функция `confirm` должна получить явное подтверждение участника. Дождитесь `READY` перед просмотром команды.

Для отдельно разрешённой передачи команд укажите `--scope shared --profile "$PROFILE" --json`. Область `all` доступна только для чтения.

- Для `preview` и `apply` вне корня рабочего дерева добавьте `--root "$ROOT"` с его абсолютным физическим путём. Передайте через стандартный ввод для `preview` запрос, для `apply` — только отдельно одобренный объект `value.approved` из ответа на просмотр.
- При потере ответа остановите зависимую запись. Для пассивной сверки через `operation` передайте на вход только объект с единственным полем `operationId`. Параметр `--root` здесь запрещён. Результат сверки не разрешает правки.

### API доверенного приложения

Импортируйте только корневой экспорт из программы вне Git, привязанной к проверенной установке. В `options` передайте доверенные часы `clock`, хранилище `storage`, поставщика `local` с методами `readLocal` и `checkLocalId`, а также интерактивное подтверждение `confirm`. Поставщик `local` обязателен по контракту клиента. Установка правил из файла не вызывает его методы и не требует сетевых поставщиков. Закрытие клиента освобождает ресурсы, сеанс пользователя сохраняется.

```js
import {createRegistryClient} from 'planstage'

/**
 * @param {import('planstage').RegistryClientOptions} options
 * @param {import('planstage').RegistryClientInstall} source
 */
export async function installLocalPolicy(options, source) {
  const client = createRegistryClient(options)
  try {
    return await client.installPolicy(source)
  } finally {
    client.close()
  }
}
```

Передайте `source` с полями `from` и `sha256`. Подтверждение `READY` относится только к установке локальных правил. Библиотека не выбирает транспорт по содержимому профиля.

## Установка в проект

Для планов формата 6 используйте [единый навык](../skills/planstage/SKILL.md). Прежняя установка `agent` обслуживает отдельные навыки v2–v4. Core v5 не поддерживается.

```js
import {coreClients} from 'planstage'

export function previewSkill(root) {
  return coreClients.preview(root, {clients: ['codex']})
}
```

Посмотрите `coreClients.list()`, проверьте пути и конфликты из просмотра. После разрешения на установку вызовите `coreClients.apply(root,{clients:['codex'],digest:view.digest})` с тем же каноническим корнем. При конфликте сохраните локальные изменения, согласуйте их отдельно и повторите просмотр. Выбор назначения явный. Экспорт файла не подтверждает обнаружение или выполнение навыка внешним клиентом. Схемы OpenSpec при экспорте не устанавливаются.

## Рабочий сеанс

```js
import {createCoreClient} from 'planstage'

export function openSession(options) {
  return createCoreClient(options)
}
```

Передайте абсолютный физический `root` и доверенные настройки приложения. Держите один экземпляр на сеанс. В конце вызовите `client.close()` в `finally`. Доступны те же `read`, `preview`, `apply` и `recover`, что у [базового API](core.ru.md). Для UI используйте `planstage ui --core`. Команда `core` выполняет один вызов и завершается.

Для работы по резерву подавайте признаки через `activity(step)` либо в цикле исполнителя через `client.maintain(step,{working:true})` или `{checking:true}`. Простое открытие окна не даёт оснований продлевать выдачу. При неизвестном ответе остановите правки и вызовите `client.resumeLease()`. Дождитесь сверки реестра, проверьте право на работу и `canEdit`. При конфликте запросите новую очередь. До подтверждения `release` проверьте занятость всего этапа. После освобождения запросите `next` снова.

Результат `client.read({action:'history',id})` может дополнительно содержать `continuation` и `continuations` — последнюю и все доступные точки продолжения. Они хранятся в служебном каталоге локальной рабочей копии с привязкой к её корню. В соседнем рабочем дереве их нет. Для сверки незавершённых попыток используйте также общий журнал.

Команда `planstage core release --apply` также сохраняет точку перед добровольным выходом, возвращает очередь в `queue` и завершает сеанс команды без таймера. Прочитать точку можно через `planstage core history --json` с тем же `id`. При потере ответа повторите исходный запрос в том же сеансе. Ошибка сохранения препятствует добровольному освобождению. Дождитесь окончания проверок занятой задачи. Если срок выдачи истёк во время проверки, после захвата преемник с доступом к истории и проверкам увидит в контексте ID в `attempts[].operations` и ключи для `client.recover(key)` в `attempts[].recoveries`. Для проверки между `claim` и `begin` ключ доступен прямо в `context.recoveries`, записи о попытке ещё нет. При пересечении путей из другого плана Core проверяет доступ к истории и проверкам исходной редакции. В подтверждение `begin` эти ключи не входят. До подтверждения исхода начать правки нельзя.

Если запуск `verify` уже разрешён, доверенное приложение может при восстановлении предоставить `resolveOutcome(operationId, "verify")`. Верните исходные поля ключа `expected`, `operationId`, `digest` и `sha256` свидетельства. Указывайте `final: true` только после сверки всей операции и исключения поздних эффектов. При доказанном отсутствии эффекта верните `status: "BLOCKED"`, `absent: true`. Для завершившейся операции укажите `status: "READY"`, `absent: false`. Тайм-аут сам по себе ничего не подтверждает.

При подтверждённом отсутствии эффекта Core возвращает `CHECK_NOT_STARTED`. Для завершённой операции без подтверждённого отчёта Core возвращает `CHECK_REVIEW_REQUIRED`. В обоих случаях прежняя проверка получает `BLOCKED`, освобождение допускается при соблюдении остальных условий. Преемник не получает исходные отчёты и выполняет обязательную итоговую проверку от своего имени. Для сверки отчёта в журнале расширения см. [порядок повтора](core-decisions.ru.md#проверки-и-область-зачёта).

В `context` до захвата вы увидите цель или путь к предложению, этап, критерий и следующий шаг. После захвата проверьте `continuation` и `verify`. В `changed` указаны отличия от доступной контрольной точки, в `gaps` и `repeat` — причины повторить проверки. Метки `restricted`, `not-requested`, `unavailable`, `empty` и `not-applicable` различают ограниченный доступ, отсутствие запроса, недоступность, пустой ответ и неприменимость. Подробности доступны по разрешённым запросам из `details`. Сводка не даёт разрешения изменять файлы. Сверьте попытки через `begin`.

После разделения задачи при `inspectAttempt` подтвердите передачу каждой части с `complete: true` и проверенным `proof`. Оставшиеся части сохраняются в `remaining`. Удаление задачи и отмена плана сами по себе не закрывают попытку. Если для отключения защиты или перехода на защиту файлов нужно подтвердить отсутствие эффектов, доверенное приложение может предоставить синхронный `confirmAttemptAbsent(attempt)`. Только при достоверной сверке всех действий верните `{status:"READY",value:{absent:true,operationsConfirmed:true,proof}}`, где `proof` — SHA-256 подтверждения. Без него прежняя защита сохраняется. Правки автоматически не удаляются.

## Desktop и повтор операции

Начните с `client.tools({tool:'desktop',mode:'inspect'})`. Проверьте `capabilities` нужного действия. Для внешней записи нужен устойчивый сеанс от доверенного приложения (`actor` с `session` и `workspace`, `identify` или поставщик `identity`) либо `PLANSTAGE_SESSION` в CLI или UI. Локальный случайный сеанс в памяти получает `SESSION_REQUIRED` до просмотра отправки. Личность от приложения имеет приоритет. Не передавайте секрет в JSON или тексте чата.

Отдельно проверьте открытие, обсуждение, исполнение и планирование. Сверьте профиль, права, рабочую копию, привязку чата, его режим, отсутствие активного хода и очередь. Для планирования сначала нужна привязка. Просмотр требует кандидата. Получите раздельные подтверждения дизайна и точного текста. Для режима `apply` используйте исходные `operationId` и `digest`, для передачи прав — явное `acceptDesktopPermissions`, для создания черновика — `acceptDesign` и `acceptText` из согласованных `designDigest` и `textDigest`. Открытие окна само по себе не даёт разрешения на отправку. Агент получает только выбранное поручение и работает в собственном сеансе.

Если ответ потерян, прочтите `client.tools({tool:'desktop',mode:'pending'})` и сверьте `client.recoverDesktop({operationId})`. Если восстановление требует отдельного подтверждения, проверьте просмотр и передайте его `digest` с тем же ID. Без подтверждённого исхода не дублируйте отправку. При недоступном адаптере сохраните контекст для ручной передачи.
