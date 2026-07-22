# SalgrVPN Android

Android использует официальный сервисный слой SFA (`VpnService`, command server и `libbox`), но имеет собственный launcher `SalgrActivity`, интерфейс и application id `org.salgr.vpn`.

## Сборка в GitHub Actions

1. Создайте GitHub-репозиторий и загрузите проект в ветку `main`.
2. Откройте **Actions → Android APK → Run workflow**.
3. После успешной сборки скачайте artifact **SalgrVPN-Android**.
4. Распакуйте ZIP и установите `SalgrVPN-android-universal.apk` на Android 6+.

Workflow собирает `libbox.aar` из pinned sing-box commit `e013b424…` и восстанавливает pinned termux commit `a2a0ff69…`. Чужие APK/keystore в сборке не используются.
Web-интерфейс берётся напрямую из корневых `index.html`, `src/app.js`, `src/store.js` и `src/styles.css`: Gradle-задача `syncSalgrAssets` добавляет их в APK перед `mergeAssets`, поэтому отдельные копии UI в Android-модуле не хранятся.

## Что работает

- импорт HTTP(S)-подписки и одиночных `vless://`, `vmess://`, `trojan://`, `ss://`;
- удаление дублей по `protocol+host+port+credential+SNI`;
- фильтрация loopback/private/link-local адресов;
- создание валидируемого sing-box профиля;
- системное разрешение Android VPN и запуск/остановка через `BoxService`;
- быстрый TCP delay-тест с `-10` за провал и clamp `[0,100]`;
- полный gate: быстрый тест → запуск реального VPN → HTTPS-трафик через VPN → измерение средней скорости → `+10`/`-20` и speed delta.

## Ограничение текущего Android MVP

Полный тест подтверждает реальный трафик и скорость, но пока не реализует пяти минутную выборку ping, СХС, GeoIP/Anycast и все слагаемые рейтинга из этапа 2. Эти формулы реализованы и протестированы в desktop domain-модуле; перенос на Android должен быть отдельным этапом с WorkManager и источником GeoIP. UI не маркирует эти отсутствующие метрики как измеренные.

APK из artifact — debug-вариант, автоматически подписанный стандартным debug key Android Gradle Plugin. Он устанавливается вручную, но не предназначен для публикации. Для публикации нужен отдельный release keystore, который нельзя коммитить в репозиторий.