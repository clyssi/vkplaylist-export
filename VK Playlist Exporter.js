/*
 * VK Playlist Exporter 
 * Экспорт плейлистов и музыки пользователя VK в TXT.
 * Формат строк: Название - Исполнитель
 *
 * Важно:
 * - Работает в контексте открытого VK (нужна активная авторизация).
 * - Использует внутренний VK API wrapper window.vkApi.api.
 * - Не отправляет данные на сторонние серверы.
 * - Внутренние методы VK могут измениться без предупреждения.
 */

(async () => {
  'use strict';

  const VERSION = '2.1';
  const PANEL_ID = 'vk-playlist-exporter-panel';
  const INSTANCE_KEY = '__vkPlaylistExporterInstance';
  const PAGE_SIZE = 200;
  const CHUNK_SIZE = 100;

  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const clean = value => String(value ?? '').replace(/\s+/g, ' ').trim();

  // Stop an older run before starting a new one.
  const previous = window[INSTANCE_KEY];
  if (previous && typeof previous.cancel === 'function') {
    previous.cancel(true);
  }
  document.getElementById(PANEL_ID)?.remove();

  function unwrap(response) {
    return response?.response ?? response;
  }

  function parsePlaylistRef(rawValue) {
    let raw = String(rawValue || '').trim();
    raw = raw.replace(/^audio_playlist/, '');
    raw = raw.replace(/^playlist_?/, '');

    const parts = raw.split('_').filter(Boolean);
    if (parts.length < 2) return null;

    const ownerId = Number(parts.shift());
    const playlistId = Number(parts.shift());
    const accessKey = parts.join('_');

    if (!Number.isFinite(ownerId) || !Number.isFinite(playlistId)) {
      return null;
    }

    return { type: 'playlist', ownerId, playlistId, accessKey };
  }

  function detectTarget() {
    const url = new URL(window.location.href);

    const pathPlaylist = url.pathname.match(/\/music\/playlist\/([^/?]+)/);
    if (pathPlaylist) {
      const target = parsePlaylistRef(pathPlaylist[1]);
      if (target) return target;
    }

    const z = url.searchParams.get('z') || '';
    if (z.startsWith('audio_playlist') || z.startsWith('playlist_')) {
      const target = parsePlaylistRef(z);
      if (target) return target;
    }

    const userMatch = url.pathname.match(/\/audios(-?\d+)/);
    if (userMatch) {
      return { type: 'user', userId: Number(userMatch[1]) };
    }

    return null;
  }

  let target = detectTarget();

  if (!target) {
    const manual = window.prompt(
      'Не удалось определить список автоматически.\n' +
      'Вставь ID плейлиста VK (например: -123456_789012 или audio_playlist-123456_789012_key):'
    );
    if (!manual) return;

    target = parsePlaylistRef(manual);
    if (!target) {
      window.alert('Не удалось распознать ID плейлиста.');
      return;
    }
  }

  if (!window.vkApi || typeof window.vkApi.api !== 'function') {
    window.alert(
      'Внутренний VK API не найден (window.vkApi.api).\n' +
      'Открой VK в обычной версии сайта на компьютере, обнови страницу и попробуй снова.'
    );
    return;
  }

  // ---------- Small control panel ----------

  const panel = document.createElement('div');
  panel.id = PANEL_ID;

  Object.assign(panel.style, {
    position: 'fixed',
    right: '18px',
    bottom: '18px',
    zIndex: '2147483647',
    width: '310px',
    maxWidth: 'calc(100vw - 36px)',
    boxSizing: 'border-box',
    padding: '16px',
    borderRadius: '12px',
    background: '#20242c',
    color: '#fff',
    boxShadow: '0 6px 24px rgba(0,0,0,.35)',
    font: '14px/1.45 Arial,sans-serif'
  });

  const heading = document.createElement('div');
  heading.textContent = `VK Playlist Exporter ${VERSION}`;
  heading.style.cssText = 'font-weight:700;margin-bottom:7px';

  const status = document.createElement('div');
  status.textContent = 'Подготовка...';
  status.style.cssText = 'color:#d5dbea;margin-bottom:9px;overflow-wrap:anywhere';

  // Visual progress bar mirrors the current loading stage and item count.
  const progressTrack = document.createElement('div');
  Object.assign(progressTrack.style, {
    width: '100%',
    height: '7px',
    marginBottom: '12px',
    overflow: 'hidden',
    borderRadius: '999px',
    background: '#3a414d'
  });
  progressTrack.setAttribute('role', 'progressbar');
  progressTrack.setAttribute('aria-label', 'Прогресс экспорта');
  progressTrack.setAttribute('aria-valuemin', '0');
  progressTrack.setAttribute('aria-valuemax', '100');
  progressTrack.setAttribute('aria-valuenow', '0');

  const progressFill = document.createElement('div');
  Object.assign(progressFill.style, {
    width: '0%',
    height: '100%',
    borderRadius: 'inherit',
    background: '#447bff',
    transition: 'width .2s ease'
  });
  progressTrack.appendChild(progressFill);

  let progressValue = 0;

  function setProgress(value) {
    progressValue = Math.max(0, Math.min(100, Number(value) || 0));
    progressFill.style.width = `${progressValue}%`;
    progressTrack.setAttribute('aria-valuenow', String(Math.round(progressValue)));
  }

  function makeButton(label, primary = false) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    Object.assign(button.style, {
      display: 'block',
      width: '100%',
      boxSizing: 'border-box',
      padding: '10px 12px',
      marginTop: '8px',
      border: primary ? '0' : '1px solid #667085',
      borderRadius: '8px',
      background: primary ? '#447bff' : 'transparent',
      color: '#fff',
      cursor: 'pointer',
      fontWeight: primary ? '700' : '400'
    });
    return button;
  }

  const openButton = makeButton('Открыть текст в браузере', true);
  const downloadButton = makeButton('Скачать TXT');
  const copyButton = makeButton('Скопировать список');
  const stopButton = makeButton('Остановить сбор');
  const closeButton = makeButton('Закрыть');

  for (const button of [openButton, downloadButton, copyButton]) {
    button.disabled = true;
    button.style.opacity = '.5';
  }

  panel.append(
    heading, status, progressTrack, openButton, downloadButton, copyButton,
    stopButton, closeButton
  );
  document.body.appendChild(panel);

  let cancelled = false;
  let disposed = false;
  let completed = false;
  let resultText = '';
  let blobUrl = null;
  let scanPromise = Promise.resolve();

  const instance = {
    cancel(removePanel = false) {
      cancelled = true;
      if (removePanel) {
        disposed = true;
        if (blobUrl) {
          URL.revokeObjectURL(blobUrl);
          blobUrl = null;
        }
        panel.remove();
      }
    }
  };
  window[INSTANCE_KEY] = instance;

  function setStatus(message) {
    if (!disposed && panel.isConnected) status.textContent = message;
  }

  function setResultAvailable(enabled) {
    for (const button of [openButton, downloadButton, copyButton]) {
      button.disabled = !enabled;
      button.style.opacity = enabled ? '1' : '.5';
    }
  }

  async function callVkApi(method, params) {
    const response = await window.vkApi.api(method, params);
    const value = unwrap(response);

    if (value?.error) {
      const message = value.error.error_msg || value.error.message || 'Неизвестная ошибка VK API';
      throw new Error(`${method}: ${message}`);
    }

    return value;
  }

  function normalizeAudioId(item) {
    if (typeof item === 'string' || typeof item === 'number') {
      return String(item);
    }

    if (item && typeof item === 'object') {
      const audioId = item.audio_id ?? item.id;
      const ownerId = item.owner_id;

      if (audioId == null) return '';
      if (ownerId != null && !String(audioId).includes('_')) {
        return `${ownerId}_${audioId}`;
      }
      return String(audioId);
    }

    return '';
  }

  function normalizeTracks(response) {
    if (Array.isArray(response)) return response;
    if (Array.isArray(response?.items)) return response.items;
    if (Array.isArray(response?.audios)) return response.audios;
    return [];
  }

  async function fetchTracksByIds(audioIds) {
    const tracks = [];
    const failedChunks = [];

    for (let index = 0; index < audioIds.length; index += CHUNK_SIZE) {
      if (cancelled || disposed) break;

      const chunk = audioIds.slice(index, index + CHUNK_SIZE);
      const ids = chunk.map(normalizeAudioId).filter(Boolean).join(',');

      if (!ids) {
        failedChunks.push(index / CHUNK_SIZE + 1);
        continue;
      }

      try {
        const response = await callVkApi('audio.getById', { audios: ids });
        tracks.push(...normalizeTracks(response));
      } catch (error) {
        failedChunks.push(index / CHUNK_SIZE + 1);
        console.error('[VK Playlist Exporter] Ошибка загрузки группы треков:', error);
      }

      const processed = Math.min(index + chunk.length, audioIds.length);
      setProgress(16 + (processed / audioIds.length) * 80);
      setStatus(
        `Получение аудиозаписей: ${processed} / ${audioIds.length}\n` +
        `Успешно получено: ${tracks.length}`
      );
    }

    return { tracks, failedChunks };
  }

  async function getPlaylistTracks() {
    const { ownerId, playlistId, accessKey } = target;
    const entityId = `${ownerId}_${playlistId}${accessKey ? '_' + accessKey : ''}`;

    setProgress(3);
    setStatus('Получение информации о плейлисте...');

    const metaResponse = await callVkApi('audio.getPlaylistById', {
      playlist_id: playlistId,
      owner_id: ownerId,
      access_key: accessKey,
      extra_fields: 'owner,duration'
    });

    const playlist = metaResponse?.playlist;
    if (!playlist) {
      throw new Error('VK не вернул информацию о плейлисте. Проверь ссылку и доступ.');
    }

    const playlistTitle = clean(playlist.title) || 'VK Playlist';

    setProgress(10);
    setStatus('Получение полного списка ID треков...');

    const sourceResponse = await callVkApi('audio.getAudioIdsBySource', {
      source: 'playlist',
      entity_id: entityId
    });

    const audioIds = Array.isArray(sourceResponse?.audios)
      ? sourceResponse.audios
      : [];

    if (!audioIds.length) {
      throw new Error('VK вернул пустой список треков или у аккаунта нет доступа.');
    }

    setProgress(16);
    setStatus(`В плейлисте найдено ${audioIds.length} ID. Загружаю данные треков...`);

    const result = await fetchTracksByIds(audioIds);

    return {
      title: playlistTitle,
      expected: audioIds.length,
      tracks: result.tracks,
      failedChunks: result.failedChunks
    };
  }

  async function getUserMusicTracks() {
    const userId = target.userId;
    const tracks = [];
    let offset = 0;
    let total = null;

    setProgress(3);
    setStatus('Получение музыки пользователя...');

    try {
      do {
        if (cancelled || disposed) break;

        const response = await callVkApi('audio.get', {
          owner_id: userId,
          count: PAGE_SIZE,
          offset
        });

        const items = Array.isArray(response?.items) ? response.items : [];
        if (total === null) total = Number(response?.count) || null;
        if (!items.length) break;

        tracks.push(...items);
        offset += items.length;

        if (total) {
          setProgress(10 + Math.min(1, tracks.length / total) * 85);
        }
        setStatus(
          `Загружено треков пользователя: ${tracks.length}` +
          (total ? ` / ${total}` : '')
        );

        if (items.length < PAGE_SIZE) break;
      } while (total === null || offset < total);

      setProgress(96);
      return {
        title: clean(document.querySelector('.ProfileHeader__name, .profile_name, h1')?.innerText) || `audios${userId}`,
        expected: total ?? tracks.length,
        tracks,
        failedChunks: []
      };
    } catch (apiError) {
      console.warn('[VK Playlist Exporter] audio.get недоступен, пробую AJAX fallback:', apiError);
      return await getUserMusicViaAjax(userId);
    }
  }

  // Fallback из исходного скрипта для страницы всей музыки пользователя.
  async function getUserMusicViaAjax(userId) {
    const tracks = [];
    const pageSize = PAGE_SIZE;
    let offset = 0;
    let total = null;

    setProgress(3);
    do {
      if (cancelled || disposed) break;

      const response = await fetch('/al_audio.php', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          act: 'load_section',
          owner_id: String(userId),
          playlist_id: '-1',
          offset: String(offset),
          type: 'playlist',
          al: '1'
        })
      });

      if (!response.ok) {
        throw new Error(`AJAX fallback: HTTP ${response.status}`);
      }

      const body = await response.text();
      const match = body.match(/<!--([\s\S]+?)-->/);

      if (!match) break;

      const data = JSON.parse(match[1]);
      const payload = data?.payload?.[1]?.[0];
      if (!payload) break;

      const parsed = typeof payload === 'string' ? JSON.parse(payload) : payload;
      if (!Array.isArray(parsed?.list)) break;

      if (total === null) total = Number(parsed.totalCount) || parsed.list.length;

      for (const item of parsed.list) {
        // VK list item format: [id, owner_id, url, artist, title, ...]
        if (Array.isArray(item) && item.length >= 5) {
          tracks.push({
            artist: item[3] || '',
            title: item[4] || ''
          });
        }
      }

      if (!parsed.list.length) break;
      offset += parsed.list.length;

      if (total) {
        setProgress(10 + Math.min(1, tracks.length / total) * 85);
      }
      setStatus(`Загрузка через резервный метод: ${tracks.length} / ${total}`);
    } while (total === null || offset < total);

    if (!tracks.length) {
      throw new Error('Не удалось получить музыку через VK API или AJAX fallback.');
    }

    return {
      title: clean(document.querySelector('.ProfileHeader__name, .profile_name, h1')?.innerText) || `audios${userId}`,
      expected: total ?? tracks.length,
      tracks,
      failedChunks: []
    };
  }

  function formatTrackLine(track) {
    const title = clean(track?.title ?? track?.name ?? '');
    const artist = clean(track?.artist ?? track?.performer ?? '');

    if (!title && !artist) return '';
    return `${title || '[название не указано]'} - ${artist || '[исполнитель не указан]'}`;
  }

  function escapeHtml(value) {
    return value.replace(/[&<>]/g, character => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;'
    })[character]);
  }

  function prepareOutput(data) {
    const lines = data.tracks.map(formatTrackLine).filter(Boolean);
    resultText = lines.join('\r\n');

    if (!resultText) {
      throw new Error('VK вернул данные, но названия треков извлечь не удалось.');
    }

    if (blobUrl) URL.revokeObjectURL(blobUrl);

    const blob = new Blob(['\uFEFF', resultText], {
      type: 'text/plain;charset=utf-8'
    });
    blobUrl = URL.createObjectURL(blob);

    downloadButton.onclick = () => {
      if (!blobUrl) return;
      const link = document.createElement('a');
      link.href = blobUrl;
      link.download = `${(data.title || 'vk-playlist').replace(/[\\/:*?"<>|]/g, '_')}.txt`;
      document.body.appendChild(link);
      link.click();
      link.remove();
    };

    openButton.onclick = () => {
      if (!resultText) return;

      // Окно открывается непосредственно по клику пользователя,
      // чтобы браузер не заблокировал popup после асинхронной загрузки.
      const win = window.open('', '_blank');

      if (!win) {
        setStatus('Браузер заблокировал новую вкладку. Разреши всплывающие окна для VK.');
        return;
      }

      win.document.open();
      win.document.write(
        '<!doctype html><html><head><meta charset="utf-8">' +
        `<title>${escapeHtml(data.title || 'VK Playlist')}</title>` +
        '</head><body style="font:14px/1.55 monospace;padding:20px;white-space:pre-wrap;overflow-wrap:anywhere">' +
        `<pre style="white-space:pre-wrap;font:inherit">${escapeHtml(resultText)}</pre>` +
        '</body></html>'
      );
      win.document.close();
      setStatus('Текст открыт в новой вкладке.');
    };

    copyButton.onclick = async () => {
      try {
        await navigator.clipboard.writeText(resultText);
        setStatus('Список скопирован в буфер обмена.');
      } catch (error) {
        setStatus('Копирование недоступно в этом браузере. Используй «Открыть текст».');
      }
    };

    setProgress(100);
    setResultAvailable(true);

    const missing = data.tracks.filter(track =>
      !clean(track?.title ?? track?.name) ||
      !clean(track?.artist ?? track?.performer)
    ).length;

    const partial = data.expected != null && lines.length < data.expected;
    const failed = data.failedChunks?.length || 0;

    let message = `Готово: ${lines.length}`;
    if (data.expected != null) message += ` / ${data.expected}`;
    message += ' треков.';

    if (partial) message += ` Не получено: ${Math.max(0, data.expected - lines.length)}.`;
    if (missing) message += ` Пустые поля: ${missing}.`;
    if (failed) message += ` Ошибок групп: ${failed}.`;

    setStatus(message);
    console.log(`[VK Playlist Exporter ${VERSION}] ${message}`);
  }

  stopButton.addEventListener('click', () => {
    cancelled = true;
    stopButton.disabled = true;
    setStatus('Останавливаю после текущего запроса...');
  });

  closeButton.addEventListener('click', () => {
    instance.cancel(true);
  });

  async function run() {
    try {
      setProgress(2);
      setStatus(target.type === 'playlist'
        ? 'Загружаю плейлист через VK API...'
        : 'Загружаю музыку пользователя через VK API...');

      const data = target.type === 'playlist'
        ? await getPlaylistTracks()
        : await getUserMusicTracks();

      if (disposed) return;

      if (cancelled && !data.tracks.length) {
        setStatus('Сбор остановлен. Данных нет.');
        return;
      }

      prepareOutput(data);
      completed = true;

      if (cancelled) {
        status.textContent = `Сбор остановлен. Доступно ${data.tracks.length} треков.`;
      }
    } catch (error) {
      console.error('[VK Playlist Exporter]', error);
      if (!disposed) {
        setStatus(`Ошибка: ${error.message}`);
        stopButton.disabled = true;
      }
    } finally {
      if (window[INSTANCE_KEY] === instance) {
        delete window[INSTANCE_KEY];
      }
    }
  }

  scanPromise = run();
})();
