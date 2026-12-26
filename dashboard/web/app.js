/* UX-audit dashboard — Vanilla JS, без зависимостей. */
(function () {
  'use strict';

  const CFG = window.AUDIT_CONFIG || {};
  const API = (CFG.apiBase || '').replace(/\/+$/, '');
  const STORAGE_KEY = 'ux-audit-current';
  const POLL_INTERVAL_MS = 4000;
  const MAX_POLLS = 300; // ~20 минут

  const form = document.getElementById('audit-form');
  const urlInput = document.getElementById('url');
  const submitBtn = document.getElementById('submit-btn');
  const priceCheckInput = document.getElementById('price-check');
  const formError = document.getElementById('form-error');
  const statusSection = document.getElementById('status');
  const statusText = document.getElementById('status-text');
  const statusMeta = document.getElementById('status-meta');
  const reportLinks = document.getElementById('report-links');
  const linkHtml = document.getElementById('link-html');
  const linkPdf = document.getElementById('link-pdf');
  const statusFailed = document.getElementById('status-failed');
  const recentList = document.getElementById('recent-list');

  let pollTimer = null;
  let polls = 0;

  // --- helpers -------------------------------------------------------------

  function setFormError(message) {
    if (message) {
      formError.textContent = message;
      formError.hidden = false;
    } else {
      formError.hidden = true;
      formError.textContent = '';
    }
  }

  function collectChecks() {
    return Array.from(form.querySelectorAll('input[name="check"]:checked')).map(
      (input) => input.value
    );
  }

  function collectDevices() {
    return Array.from(form.querySelectorAll('input[name="device"]:checked')).map(
      (input) => input.value
    );
  }

  function validUrl(value) {
    try {
      const url = new URL(value);
      return url.protocol === 'http:' || url.protocol === 'https:';
    } catch {
      return false;
    }
  }

  function updateSubmitState() {
    const urlOk = validUrl(urlInput.value.trim());
    const checksOk = collectChecks().length > 0;
    const devicesOk = collectDevices().length > 0;
    submitBtn.disabled = !(API && urlOk && checksOk && devicesOk);
  }

  function errorMessage(error) {
    const map = {
      url_required: 'Укажите адрес страницы.',
      url_invalid: 'Адрес не распознан. Пример: https://example.com',
      url_scheme: 'Поддерживаются только http и https.',
      url_credentials: 'Адрес не должен содержать логин и пароль.',
      url_port: 'Разрешены только стандартные порты (80, 443).',
      url_private: 'Этот адрес недоступен для проверки.',
      checks_required: 'Отметьте хотя бы одну проверку.',
      checks_invalid: 'Выбрана неизвестная проверка.',
      devices_required: 'Отметьте хотя бы одно устройство.',
      devices_invalid: 'Выбрано неизвестное устройство.',
      rate_limited: 'Слишком много запусков. Попробуйте позже.',
      already_running: 'У вас уже есть активный прогон. Дождитесь его завершения.',
      not_configured: 'Сервис не настроен: попросите администратора задать GITHUB_TOKEN.',
      dispatch_failed: 'Не удалось запустить прогон. Попробуйте позже.',
      github_unavailable: 'GitHub API временно недоступен. Попробуйте позже.',
    };
    return map[error.message] || `Ошибка: ${error.message}`;
  }

  async function api(path, options) {
    const response = await fetch(API + path, options);
    let data = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }
    if (!response.ok) {
      const error = new Error((data && data.error) || 'request_failed');
      error.status = response.status;
      error.data = data;
      throw error;
    }
    return data;
  }

  // --- status --------------------------------------------------------------

  const STAGE_TEXT = {
    queued: 'Прогон в очереди. Обычно стартует в течение минуты.',
    running: 'Идёт проверка. Обычно занимает 3–7 минут.',
    publishing: 'Проверка завершена, публикуем отчёт…',
    ready: 'Готово. Отчёт доступен.',
    failed: 'Прогон завершился с ошибкой.',
  };

  function showStatus(stage, data) {
    statusSection.hidden = false;
    statusText.textContent = STAGE_TEXT[stage] || 'Статус неизвестен';
    statusText.dataset.stage = stage;
    statusMeta.textContent =
      data && data.run_id ? `Идентификатор прогона: ${data.run_id}` : '';
    reportLinks.hidden = stage !== 'ready';
    statusFailed.hidden = stage !== 'failed';

    if (stage === 'ready' && data.report) {
      linkHtml.href = data.report.html;
      linkPdf.href = data.report.pdf;
    }
    if (stage === 'failed') {
      statusFailed.textContent =
        'Прогон завершился с ошибкой. Подробности — в Action на GitHub.' +
        (data.html_url ? ` ${data.html_url}` : '');
    }
  }

  function stopPolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function startPolling(runId) {
    stopPolling();
    polls = 0;
    pollTimer = setInterval(async () => {
      polls += 1;
      if (polls > MAX_POLLS) {
        stopPolling();
        showStatus('failed', { run_id: runId });
        statusText.textContent = 'Проверка затянулась. Обновите страницу позже.';
        return;
      }
      try {
        const data = await api('/api/audit/' + encodeURIComponent(runId));
        showStatus(data.stage, data);
        if (data.stage === 'ready' || data.stage === 'failed') {
          stopPolling();
          localStorage.removeItem(STORAGE_KEY);
        }
      } catch (error) {
        // Прогон мог ещё не появиться в API — ждём следующую итерацию.
        if (error.status === 404) return;
        stopPolling();
        showStatus('failed', { run_id: runId });
        statusText.textContent = 'Не удалось получить статус прогона.';
        statusFailed.hidden = false;
        statusFailed.textContent = errorMessage(error);
      }
    }, POLL_INTERVAL_MS);
  }

  // --- actions -------------------------------------------------------------

  async function startAudit(event) {
    event.preventDefault();
    setFormError('');

    const url = urlInput.value.trim();
    if (!validUrl(url)) {
      setFormError('Укажите корректный адрес: https://example.com');
      return;
    }
    const checks = collectChecks();
    if (!checks.length) {
      setFormError('Отметьте хотя бы одну проверку.');
      return;
    }
    const devices = collectDevices();
    if (!devices.length) {
      setFormError('Отметьте хотя бы одно устройство.');
      return;
    }

    submitBtn.disabled = true;
    submitBtn.textContent = 'Запускаем…';

    try {
      const data = await api('/api/audit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url,
          checks,
          devices,
          price_check: priceCheckInput.checked,
        }),
      });
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({ run_id: data.run_id, url, started_at: Date.now() })
      );
      showStatus('queued', { run_id: data.run_id });
      startPolling(data.run_id);
    } catch (error) {
      setFormError(errorMessage(error));
    } finally {
      submitBtn.textContent = 'Запустить аудит';
      updateSubmitState();
    }
  }

  function restoreRunning() {
    let saved = null;
    try {
      saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
    } catch {
      saved = null;
    }
    if (!saved || !saved.run_id) return;
    if (Date.now() - (saved.started_at || 0) > MAX_POLLS * POLL_INTERVAL_MS) {
      localStorage.removeItem(STORAGE_KEY);
      return;
    }
    urlInput.value = saved.url || '';
    showStatus('queued', { run_id: saved.run_id });
    startPolling(saved.run_id);
  }

  function formatDate(iso) {
    if (!iso) return '';
    try {
      return new Date(iso).toLocaleString('ru-RU', {
        day: '2-digit',
        month: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch {
      return iso;
    }
  }

  async function loadRecent() {
    try {
      const data = await api('/api/runs');
      const runs = data.runs || [];
      recentList.textContent = '';
      if (!runs.length) {
        const li = document.createElement('li');
        li.className = 'hint empty';
        li.textContent = 'Пока нет завершённых прогонов.';
        recentList.appendChild(li);
        return;
      }
      for (const run of runs) {
        const li = document.createElement('li');

        const idSpan = document.createElement('span');
        idSpan.className = 'run-id';
        idSpan.textContent = run.run_id;

        const dateSpan = document.createElement('span');
        dateSpan.className = 'date';
        dateSpan.textContent = formatDate(run.created_at);

        const htmlLink = document.createElement('a');
        htmlLink.className = 'link';
        htmlLink.href = run.report.html;
        htmlLink.target = '_blank';
        htmlLink.rel = 'noopener';
        htmlLink.textContent = 'Отчёт';

        const pdfLink = document.createElement('a');
        pdfLink.className = 'link';
        pdfLink.href = run.report.pdf;
        pdfLink.target = '_blank';
        pdfLink.rel = 'noopener';
        pdfLink.textContent = 'PDF';

        li.append(idSpan, dateSpan, htmlLink, pdfLink);
        recentList.appendChild(li);
      }
    } catch {
      recentList.textContent = '';
      const li = document.createElement('li');
      li.className = 'hint empty';
      li.textContent = 'Список прогонов недоступен.';
      recentList.appendChild(li);
    }
  }

  // --- init ----------------------------------------------------------------

  form.addEventListener('submit', startAudit);
  urlInput.addEventListener('input', updateSubmitState);
  form.addEventListener('change', updateSubmitState);

  if (!API) {
    setFormError(
      'Прокси не настроен: укажите apiBase в config.js (см. dashboard/README.md).'
    );
    const li = document.createElement('li');
    li.className = 'hint empty';
    li.textContent = 'Прокси не настроен.';
    recentList.appendChild(li);
  } else {
    updateSubmitState();
    loadRecent();
    restoreRunning();
  }
})();
