/* Общий список моделей для «Просто» и «Эксперимента».
 *
 * Список живой: его отдаёт HydraAI по ключу (/api/models). Если ключ ещё не
 * введён или сервис недоступен — показываем knownModels и то, что человек уже
 * вписывал руками. В любом случае можно вписать любое имя: providerForModel не
 * проверяет его по списку.
 */
'use strict';

const HarnessModels = (() => {
  const KNOWN = [
    { id: 'hydra-gpt-mini', hint: 'дешёвая' },
    { id: 'gidra-code-auto', hint: 'для кода' },
  ];
  const STORE = 'harness.models.known';
  const CUSTOM = 'harness.models.custom';

  function readJson(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }

  function cached() {
    const list = readJson(STORE, null);
    return Array.isArray(list) && list.length ? list.filter((x) => typeof x === 'string') : [];
  }

  function remember(ids) {
    if (!Array.isArray(ids) || !ids.length) return;
    const clean = [...new Set(ids.filter((id) => typeof id === 'string' && id.trim()))].slice(0, 300);
    if (clean.length) localStorage.setItem(STORE, JSON.stringify(clean));
  }

  function custom() {
    const list = readJson(CUSTOM, []);
    return Array.isArray(list) ? list.filter((x) => typeof x === 'string' && x.trim()) : [];
  }

  function rememberCustom(id) {
    const value = String(id || '').trim();
    if (!value) return;
    const list = custom();
    if (!list.includes(value)) {
      localStorage.setItem(CUSTOM, JSON.stringify([value, ...list].slice(0, 12)));
    }
  }

  /** Все известные имена: кэш HydraAI, встроенные, ручные. Первые — важнее. */
  function known() {
    return [...new Set([...cached(), ...KNOWN.map((m) => m.id), ...custom()])];
  }

  function hintFor(id) {
    return KNOWN.find((m) => m.id === id)?.hint || '';
  }

  /**
   * Скачивает список с сервера. Никогда не бросает: страница должна работать
   * и в офлайне, и с ключом, у которого нет доступа к /models.
   */
  async function refresh(apiKey) {
    if (!apiKey || !String(apiKey).trim()) return { models: known(), live: false };
    try {
      const response = await fetch('/api/models', {
        headers: { 'x-api-key': String(apiKey).trim() },
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !Array.isArray(data.models)) {
        // Ошибочный статус — это и есть проверка ключа в большом чате, поэтому
        // его не подменяем; но если сервер прислал имена, запоминаем их.
        if (Array.isArray(data.models)) remember(data.models);
        return { models: known(), live: false, error: data.error || `Сервер ответил ${response.status}` };
      }
      if (data.source === 'builtin') {
        // Сервер не ходил к провайдеру (нет доступа к /models) — это не «живой» список.
        return { models: known(), live: false };
      }
      remember(data.models);
      return { models: known(), live: data.source !== 'builtin' };
    } catch (error) {
      return { models: known(), live: false, error: error.message };
    }
  }

  return { known, refresh, rememberCustom, hintFor, baked: KNOWN };
})();

// `const` в классическом скрипте не попадает в window, а страницы обращаются
// к объекту как к глобальному — закрепляем явно.
if (typeof window !== 'undefined') window.HarnessModels = HarnessModels;
