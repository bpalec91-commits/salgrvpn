import { loadState, saveState } from './store.js';

let state = loadState();
let backendOnline = false;
const app = document.querySelector('#app');
const icon = name => ({ power: '⏻', settings: '⚙', refresh: '↻', test: '◉', logs: '≡', back: '‹' }[name]);
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]));
const number = (value, digits = 1) => Number.isFinite(Number(value)) ? Number(value).toFixed(digits) : '—';
const signed = value => Number.isFinite(Number(value)) ? `${Number(value) >= 0 ? '+' : ''}${Number(value).toFixed(1)}` : '—';
const activeConfig = () => state.configs.find(item => item.id === state.selectedId) || state.configs[0];
const log = message => state.logs.unshift(`${new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}  ${message}`);

function render() {
  app.innerHTML = state.view === 'settings' ? settingsView() : `${shell()}${state.addingSubscription ? subscriptionDialog() : ''}`;
  bindEvents();
  saveState(state);
}

async function api(path, options = {}) {
  if (window.SalgrAndroid?.request) {
    const raw = await Promise.resolve(window.SalgrAndroid.request(path, options.method || 'GET', options.body || ''));
    const envelope = JSON.parse(raw);
    if (!envelope.ok) throw new Error(envelope.error || 'Android backend error');
    return envelope.data;
  }
  const response = await fetch(path, { headers: { 'content-type': 'application/json' }, ...options });
  const data = await response.json(); if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`); return data;
}

async function syncBackend() {
  try { const remote = await api('/api/state'); state = { ...state, ...remote, view: state.view, selectedSubscription: state.selectedSubscription, configsCollapsed: state.configsCollapsed }; if (remote.connectedConfigId) state.selectedId = remote.connectedConfigId; backendOnline = true; } catch { backendOnline = false; }
}

function shell() {
  return `<main class="shell ${state.view}">
    <header><div class="brand"><span class="brand-mark">S</span><strong>SalgrVPN</strong><span class="core-status">${backendOnline ? 'backend online' : 'offline preview'}</span></div>
      <nav><button class="seg ${state.view === 'simple' ? 'active' : ''}" data-view="simple">Просто</button><button class="seg ${state.view === 'detailed' ? 'active' : ''}" data-view="detailed">Детально</button></nav>
      <button class="icon-button" data-view="settings" title="Настройки">${icon('settings')}</button></header>
    ${state.view === 'simple' ? simpleView() : detailedView()}
  </main>`;
}

function simpleView() {
  const config = activeConfig();
  if (!config) return emptyView();
  return `<section class="simple-screen">
    <div class="connection-copy"><span class="eyebrow">${state.connected ? 'Защищено' : 'Не подключено'}</span><h1>${state.connected ? 'Вы в безопасности' : 'Один клик до защиты'}</h1><p>${config.name} · ${config.ping} мс</p></div>
    <button class="power ${state.connected ? 'on' : ''}" data-action="toggle"><span>${icon('power')}</span><b>${state.connected ? 'Отключить' : 'Подключить'}</b></button>
    <div class="quick-stats"><div><small>Маршрут</small><strong>${config.country || config.host} · ${config.protocol.toUpperCase()}</strong></div><div><small>Рейтинг</small><strong>${Math.round(config.rating || 50)} / 100</strong></div><button data-action="best">Выбрать лучший</button></div>
  </section>`;
}

function detailedView() {
  const configs = state.configs.filter(item => item.subscriptionId === state.selectedSubscription);
  const active = activeConfig();
  return `<section class="workspace">
    <aside class="subscriptions"><div class="section-head"><b>Подписки</b><button class="icon-button" data-action="refresh" title="Обновить">${icon('refresh')}</button></div>${state.subscriptions.map(sub => `<button class="subscription ${sub.id === state.selectedSubscription ? 'active' : ''}" data-sub="${sub.id}"><span>${sub.name}</span><small>${sub.count || state.configs.filter(c => c.subscriptionId === sub.id).length}</small></button>`).join('')}<button type="button" class="add-button" data-action="add-sub">+ Добавить URL подписки</button></aside>
    <section class="config-area">
      <div class="section-head"><div><b class="config-toggle" data-action="toggle-configs" style="cursor:pointer">Конфигурации <span class="toggle-arrow">${state.configsCollapsed ? '▸' : '▾'}</span></b><small>${state.testProgress ? `${state.testProgress.type === 'slow' ? `${escapeHtml(state.testProgress.phase || 'Пакетный тест')} · ${state.testProgress.currentSeconds}/${state.testProgress.durationSeconds} с · ${(Number(state.testProgress.downloadedBytes || 0) / 1_000_000).toFixed(0)}/${(Number(state.testProgress.trafficLimitBytes || 0) / 1_000_000).toFixed(0)} МБ ·` : 'Быстрый тест:'} ${state.testProgress.completed}/${state.testProgress.total}` : 'Отсортированы по рейтингу'}</small></div><div class="test-actions"><button class="test-button" data-action="fast-test" ${state.testProgress ? 'disabled' : ''}>⚡ Быстрый</button><button class="test-button slow" data-action="slow-test" ${state.testProgress ? 'disabled' : ''}>◴ Пакетный</button></div></div>
      ${state.configsCollapsed ? '' : `<div class="config-list"><div class="config-row labels"><span>Сервер</span><span>Рейтинг</span><span>Пинг</span><span>Трафик</span></div>${configs.sort((a,b) => b.rating-a.rating).map(configRow).join('')}</div>`}
    </section>
    <aside class="activity"><div class="section-head"><b>Диагностика</b><span class="live-dot"></span></div><div class="logs">${(state.testReports || []).map(testReport).join('') || state.logs.map(item => `<p>${escapeHtml(item)}</p>`).join('')}</div></aside>
    <footer class="connect-bar"><div><span class="flag">${active?.country || '—'}</span><div><b>${active?.name || 'Добавьте подписку'}</b><small>${active ? `${active.host}:${active.port}` : 'Нет конфигураций'}</small></div></div><button class="connect-small ${state.connected ? 'on' : ''}" data-action="toggle" ${active ? '' : 'disabled'}>${icon('power')} ${state.connected ? 'Отключить' : 'Подключить'}</button></footer>
  </section>`;
}

function subscriptionDialog() {
  return `<div class="dialog-backdrop" data-action="close-dialog"><form class="dialog" data-action="import-form" data-mode="subscription"><button type="button" class="dialog-close" data-action="close-dialog">×</button><h2>Добавить источник</h2><div class="source-cards"><button type="button" class="source-card active" data-import-mode="subscription"><span>↗</span><b>Подписку</b><small>URL, который обновляется автоматически</small></button><button type="button" class="source-card" data-import-mode="config"><span>◇</span><b>Конфигурацию</b><small>Одну VLESS, VMess, Trojan или SS-ссылку</small></button></div><p data-import-hint>Вставьте URL подписки — можно через Ctrl+V.</p><label>Название <span class="optional">необязательно</span><input name="name" placeholder="Моя подписка" autocomplete="off"></label><label>Ссылка<input name="value" type="text" placeholder="https://example.com/sub" required autocomplete="off" spellcheck="false"><button type="button" class="paste-button" data-action="paste">▣ Вставить из буфера</button></label><div class="dialog-error" data-dialog-error></div><div class="dialog-actions"><button type="button" class="secondary-button" data-action="close-dialog">Отмена</button><button type="submit" class="primary-button">Добавить</button></div></form></div>`;
}

function emptyView() {
  return `<section class="simple-screen"><div class="connection-copy"><span class="eyebrow">Начало работы</span><h1>Добавьте подписку</h1><p>Откройте детальный режим и вставьте реальный HTTP(S) URL</p></div><button class="power" data-view="detailed"><span>+</span><b>Добавить</b></button><div class="quick-stats"><div><small>Backend</small><strong>${backendOnline ? 'Готов' : 'Не запущен'}</strong></div><div><small>Конфигурации</small><strong>0</strong></div></div></section>`;
}

function configRow(config) {
  return `<button class="config-row ${config.id === state.selectedId ? 'selected' : ''}" data-config="${config.id}"><span class="server"><i>${config.country || '??'}</i><span><b>${config.name || config.host}</b><small>${config.protocol.toUpperCase()} · ${config.port}</small></span></span><span><meter min="0" max="100" value="${config.rating || 50}"></meter><b>${Math.round(config.rating || 50)}</b></span><span class="ping">${config.ping ? `${config.ping} мс` : '—'}</span><span>${config.traffic || '—'}</span></button>`;
}

function testReport(report, index) {
  const status = { passed: 'Пройден', 'vpn-failed': 'VPN не работает', 'fast-failed': 'Ping провален', error: 'Ошибка' }[report.status] || report.status;
  const speed = report.speed || {}; const ping = report.ping || {}; const geo = report.geo || {}; const baseline = report.baseline || {}; const rating = report.rating || {};
  return `<details class="test-report" ${index === 0 ? 'open' : ''}><summary><span><b>${escapeHtml(report.configName)}</b><small>${escapeHtml(new Date(report.createdAt).toLocaleString('ru-RU'))} · ${status}</small></span><strong class="${report.appliedDelta >= 0 ? 'positive' : 'negative'}">${number(report.ratingAfter)} <i>(${signed(report.appliedDelta)})</i></strong></summary><div class="report-body">
    <div class="report-rating"><b>Рейтинг</b><span>${number(report.ratingBefore)} → ${number(report.ratingAfter)}</span><small>Сырая сумма: ${signed(report.rawDelta)} · применено после clamp: ${signed(report.appliedDelta)}${report.deleted ? ` · удалён ниже ${report.deletionThreshold}` : ''}</small></div>
    ${report.status !== 'passed' ? `<div class="report-error">${escapeHtml(report.error || (report.status === 'vpn-failed' ? 'Ни один независимый endpoint не подтвердил прохождение трафика через VPN' : 'Соединение не установлено'))}</div>${report.fastPingMs != null ? `<h4>Быстрая фаза</h4><p>TCP delay: ${number(report.fastPingMs)} мс · пройдена</p>` : ''}` : `
    <dl><div><dt>Успех VPN</dt><dd>${signed(rating.successDelta)}</dd></div><div><dt>Geo</dt><dd>${signed(rating.geoDelta)}</dd></div><div><dt>Скорость</dt><dd>${signed(rating.speedDelta)}</dd></div><div><dt>Стаб. ping</dt><dd>${signed(rating.pingStabilityDelta)}</dd></div><div><dt>Стаб. скорости</dt><dd>${signed(rating.speedStabilityDelta)}</dd></div></dl>
    <h4>Быстрая фаза</h4><p>TCP delay: ${number(report.fastPingMs)} мс · пройдена</p>
    <h4>Скорость</h4><p>${number(speed.averageMbps)} Мбит/с средняя · ${number(speed.minimumMbps)}–${number(speed.maximumMbps)} · ${speed.samples || 0} сэмплов · ${(Number(speed.downloadedBytes || 0) / 1_000_000).toFixed(0)} МБ</p><p class="muted">USB ${number(baseline.usbMbps)} · baseline формулы ${number(baseline.speedTargetMbps)} · СХС ${number(speed.goodSpeedMbps)}</p>
    <h4>Ping за ${report.durationSeconds || 0} секунд</h4><p>${number(ping.averageMs)} мс средний · ${number(ping.minimumMs)}–${number(ping.maximumMs)} · ${ping.successful || 0}/${ping.samples || 0} успешно · таймаутов ${ping.timeouts || 0}</p><p class="muted">ППБ ${number(baseline.pingMs)} · КАПЗ5 ${number(ping.thresholdMs)} · max амплитуда ${number(ping.maxAmplitudeMs)} · превышающих секунд ${ping.exceedingSeconds || 0}/30</p>
    <h4>Геолокация</h4><p>${escapeHtml(geo.country || 'не определена')}${geo.anycast ? ' · Anycast' : ''} · расстояние ${geo.distanceKm == null ? '—' : `${geo.distanceKm} км`} · бонус ${signed(geo.bonus)}${geo.appliedPreviously ? ' (уже был начислен)' : ''}</p>`}
    <p class="report-endpoint">${escapeHtml(report.protocol?.toUpperCase())} · ${escapeHtml(report.host)}${report.port ? `:${report.port}` : ''}</p></div></details>`;
}

function settingsView() {
  const s = state.settings;
  return `<main class="shell settings"><header><button class="icon-button" data-view="${state.previousView || 'simple'}">${icon('back')}</button><div class="brand"><strong>Настройки</strong></div><span></span></header><section class="settings-page">
    <h1>Автоматизация</h1><div class="setting-row"><div><b>Обновлять подписки</b><small>Единый интервал для всех источников</small></div><label><input type="number" data-setting="updateMinutes" value="${s.updateMinutes}" min="5"> минут</label></div>
    <div class="setting-row"><div><b>Быстрый тест после обновления</b><small>Delay-проверка без передачи трафика</small></div><input type="checkbox" data-setting="autoFastTest" ${s.autoFastTest ? 'checked' : ''}></div>
    <div class="setting-row"><div><b>Пакетный тест в простое</b><small>Все конфиги одним sing-box, ограниченные время и трафик</small></div><input type="checkbox" data-setting="autoSlowTest" ${s.autoSlowTest ? 'checked' : ''}></div>
    <div class="setting-row"><div><b>Автопереключение на лучший</b><small>Когда VPN включён, после тестов выбирается лучший реально работающий конфиг</small></div><input type="checkbox" data-setting="autoSwitchBest" ${s.autoSwitchBest ? 'checked' : ''}></div>
    <div class="setting-row"><div><b>Параллельные проверки</b><small>Максимум одновременных delay-запросов</small></div><input type="number" data-setting="maxConcurrent" value="${s.maxConcurrent}" min="1" max="64"></div>
    <div class="setting-row"><div><b>Лимит пакетного теста</b><small>Жёсткий SLA по времени, максимум 285 секунд</small></div><label><input type="number" data-setting="quickTestDeadlineSeconds" value="${s.quickTestDeadlineSeconds}" min="120" max="285"> секунд</label></div>
    <div class="setting-row"><div><b>Окно ping</b><small>10–30 коротких HTTP-delay сэмплов на конфиг</small></div><label><input type="number" data-setting="quickPingSeconds" value="${s.quickPingSeconds}" min="10" max="30"> секунд</label></div>
    <div class="setting-row"><div><b>Лимит трафика теста</b><small>Ядро резервирует 15% на протокольные расходы</small></div><label><input type="number" data-setting="testTrafficLimitMb" value="${s.testTrafficLimitMb}" min="100" max="1000"> МБ</label></div>
    <div class="setting-row"><div><b>Порог удаления</b><small>Конфиги с меньшим рейтингом удаляются</small></div><input type="number" data-setting="deletionThreshold" value="${s.deletionThreshold}" min="0" max="49"></div>
    <h2>Подписки</h2>${state.subscriptions.map(sub => `<div class="setting-row"><div><b>${sub.name}</b><small>${sub.count} конфигурации</small></div><label>Не обновлять <input type="checkbox" data-skip="${sub.id}" ${sub.skipAutoUpdate ? 'checked' : ''}></label></div>`).join('')}
  </section></main>`;
}

function bindEvents() {
  document.querySelectorAll('[data-view]').forEach(button => button.onclick = () => { if (button.dataset.view === 'settings') state.previousView = state.view; state.view = button.dataset.view; render(); });
  document.querySelectorAll('[data-config]').forEach(button => button.onclick = () => { state.selectedId = button.dataset.config; render(); });
  document.querySelectorAll('[data-sub]').forEach(button => button.onclick = () => { state.selectedSubscription = button.dataset.sub; const first = state.configs.find(c => c.subscriptionId === state.selectedSubscription); if (first) state.selectedId = first.id; render(); });
  document.querySelectorAll('[data-setting]').forEach(input => input.onchange = async () => { const value = input.type === 'checkbox' ? input.checked : Number(input.value); state.settings[input.dataset.setting] = value; try { if (backendOnline) state.settings = await api('/api/settings', { method: 'POST', body: JSON.stringify({ [input.dataset.setting]: value }) }); } catch (error) { alert(error.message); } render(); });
  document.querySelectorAll('[data-skip]').forEach(input => input.onchange = async () => { const subscription = state.subscriptions.find(s => s.id === input.dataset.skip); subscription.skipAutoUpdate = input.checked; try { if (backendOnline) await api(`/api/subscriptions/${subscription.id}`, { method: 'PATCH', body: JSON.stringify({ skipAutoUpdate: input.checked }) }); } catch (error) { alert(error.message); } render(); });
  document.querySelector('[data-action="toggle"]')?.addEventListener('click', toggleConnection);
  document.querySelector('[data-action="add-sub"]')?.addEventListener('click', addSubscription);
  document.querySelector('[data-action="close-dialog"]')?.addEventListener('click', event => { if (event.target === event.currentTarget || event.target.closest('.dialog-close') || event.target.closest('.secondary-button')) { state.addingSubscription = false; render(); } });
  document.querySelector('[data-action="subscription-form"]')?.addEventListener('submit', submitSubscription);
  document.querySelector('[data-action="import-form"]')?.addEventListener('submit', submitImport);
  document.querySelectorAll('[data-import-mode]').forEach(button => button.onclick = () => setImportMode(button.dataset.importMode));
  document.querySelector('[data-action="paste"]')?.addEventListener('click', pasteFromClipboard);
  document.querySelector('[name="value"]')?.addEventListener('paste', handlePaste);
  document.querySelector('[data-action="best"]')?.addEventListener('click', () => { state.selectedId = [...state.configs].sort((a,b) => b.rating-a.rating)[0].id; log('Выбран лучший доступный маршрут'); render(); });
  document.querySelector('[data-action="refresh"]')?.addEventListener('click', refreshSelected);
  document.querySelector('[data-action="fast-test"]')?.addEventListener('click', () => startBatchTest('fast'));
  document.querySelector('[data-action="slow-test"]')?.addEventListener('click', () => startBatchTest('slow'));
  document.querySelector('[data-action="toggle-configs"]')?.addEventListener('click', () => { state.configsCollapsed = !state.configsCollapsed; render(); });
}

async function toggleConnection() {
  const next = !state.connected;
  const config = activeConfig();
  if (!config) return;
  try { await api(next ? '/api/vpn/start' : '/api/vpn/stop', { method: 'POST', body: JSON.stringify(next ? { configId: config.id } : {}) }); state.connected = next; log(next ? `VPN запущен: ${config.name}` : 'Соединение остановлено'); }
  catch (error) { log(`Ошибка VPN: ${error.message}`); alert(error.message); }
  render();
}

function addSubscription() { state.addingSubscription = true; render(); requestAnimationFrame(() => document.querySelector('.dialog input[name="value"]')?.focus()); }
function setImportMode(mode) { const form = document.querySelector('[data-action="import-form"]'); if (!form) return; form.dataset.mode = mode; form.querySelectorAll('[data-import-mode]').forEach(button => button.classList.toggle('active', button.dataset.importMode === mode)); const input = form.querySelector('[name="value"]'); input.placeholder = mode === 'config' ? 'vless://uuid@server:443?...' : 'https://example.com/sub'; form.querySelector('[data-import-hint]').textContent = mode === 'config' ? 'Вставьте одну ссылку на конфигурацию.' : 'Вставьте URL подписки — можно через Ctrl+V.'; input.focus(); }
async function pasteFromClipboard() { const input = document.querySelector('[name="value"]'); try { input.value = await navigator.clipboard.readText(); input.focus(); } catch { input.focus(); document.execCommand('paste'); } }
function handlePaste(event) { const text = event.clipboardData?.getData('text'); if (text == null) return; event.preventDefault(); const input = event.currentTarget; input.setRangeText(text, input.selectionStart ?? input.value.length, input.selectionEnd ?? input.value.length, 'end'); input.dispatchEvent(new Event('input', { bubbles: true })); }
async function submitSubscription(event) {
  event.preventDefault(); const form = event.currentTarget; const data = new FormData(form); const url = String(data.get('url') || '').trim(); const name = String(data.get('name') || '').trim() || 'Подписка';
  const errorBox = form.querySelector('[data-dialog-error]'); const submit = form.querySelector('button[type="submit"]');
  if (!/^https?:\/\//i.test(url)) { errorBox.textContent = 'URL должен начинаться с http:// или https://'; return; }
  submit.disabled = true; submit.textContent = 'Загрузка…'; errorBox.textContent = '';
  try { await api('/api/subscriptions', { method: 'POST', body: JSON.stringify({ name, url }) }); await syncBackend(); state.addingSubscription = false; state.view = 'detailed'; if (state.subscriptions.at(-1)) state.selectedSubscription = state.subscriptions.at(-1).id; const first = state.configs.find(config => config.subscriptionId === state.selectedSubscription); if (first) state.selectedId = first.id; render(); }
  catch (error) { submit.disabled = false; submit.textContent = 'Добавить'; errorBox.textContent = error.message; }
}
async function submitImport(event) {
  event.preventDefault(); const form = event.currentTarget; const mode = form.dataset.mode || 'subscription'; const data = new FormData(form); const errorBox = form.querySelector('[data-dialog-error]'); const submit = form.querySelector('button[type="submit"]'); const name = String(data.get('name') || '').trim(); const value = String(data.get('value') || '').trim();
  if (mode === 'subscription') { if (!/^https?:\/\//i.test(value)) { errorBox.textContent = 'URL должен начинаться с http:// или https://'; return; } submit.disabled = true; submit.textContent = 'Загрузка…'; errorBox.textContent = ''; try { await api('/api/subscriptions', { method: 'POST', body: JSON.stringify({ name, url: value }) }); await syncBackend(); state.addingSubscription = false; state.view = 'detailed'; if (state.subscriptions.at(-1)) state.selectedSubscription = state.subscriptions.at(-1).id; render(); } catch (error) { submit.disabled = false; submit.textContent = 'Добавить'; errorBox.textContent = error.message; } return; }
  if (!/^(vless|vmess|trojan|ss):\/\//i.test(value)) { errorBox.textContent = 'Вставьте ссылку vless://, vmess://, trojan:// или ss://'; return; }
  submit.disabled = true; submit.textContent = 'Добавление…'; errorBox.textContent = '';
  try { const config = await api('/api/configs', { method: 'POST', body: JSON.stringify({ name, line: value }) }); await syncBackend(); state.addingSubscription = false; state.view = 'detailed'; state.selectedSubscription = config.subscriptionId; state.selectedId = config.id; render(); } catch (error) { submit.disabled = false; submit.textContent = 'Добавить'; errorBox.textContent = error.message; }
}
async function refreshSelected() { const sub = state.subscriptions.find(item => item.id === state.selectedSubscription); if (!sub) return addSubscription(); try { await api(`/api/subscriptions/${sub.id}/refresh`, { method: 'POST' }); await syncBackend(); render(); } catch (error) { alert(error.message); } }
async function testSelected() { const config = activeConfig(); if (!config) return; try { await api(`/api/configs/${config.id}/fast-test`, { method: 'POST' }); await syncBackend(); render(); } catch (error) { alert(error.message); } }
async function startBatchTest(type) { if (!state.selectedSubscription) return; try { await api(`/api/tests/${type}`, { method: 'POST', body: JSON.stringify({ subscriptionId: state.selectedSubscription }) }); await syncBackend(); render(); pollTestProgress(); } catch (error) { alert(error.message); } }
async function pollTestProgress() { while (true) { await new Promise(resolve => setTimeout(resolve, 1000)); await syncBackend(); render(); if (!state.testProgress) break; } }

await syncBackend();
render();