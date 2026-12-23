(() => {
  'use strict';

  const PLAYLIST_URL = 'https://himelop.short.gy/playlist.m3u';
  const AUTO_REFRESH_MS = 30000;
  const STALL_THRESHOLD_SEC = 8;
  const RECONNECT_DELAY_MS = 2500;
  const HIDDEN_CATEGORIES = new Set(["hop's premium playlist"]);

  const els = {
    video: document.getElementById('video'),
    playerOverlay: document.getElementById('playerOverlay'),
    overlayMessage: document.getElementById('overlayMessage'),
    activeLogo: document.getElementById('activeLogo'),
    activeTitle: document.getElementById('activeTitle'),
    activeLivePill: document.getElementById('activeLivePill'),
    activeGroup: document.getElementById('activeGroup'),
    activeFormat: document.getElementById('activeFormat'),
    activeDrm: document.getElementById('activeDrm'),
    proxyToggle: document.getElementById('proxyToggle'),
    qualityWrap: document.getElementById('qualityWrap'),
    qualitySelect: document.getElementById('qualitySelect'),
    audioWrap: document.getElementById('audioWrap'),
    audioSelect: document.getElementById('audioSelect'),
    retryBtn: document.getElementById('retryBtn'),
    openVlcBtn: document.getElementById('openVlcBtn'),
    overlayVlcBtn: document.getElementById('overlayVlcBtn'),
    shareBtn: document.getElementById('shareBtn'),
    shareBtnLabel: document.getElementById('shareBtnLabel'),
    backToCategoriesBtn: document.getElementById('backToCategoriesBtn'),
    homeBrandLink: document.getElementById('homeBrandLink'),
    topBackBtn: document.getElementById('topBackBtn'),
    browseView: document.getElementById('browseView'),
    browseLead: document.getElementById('browseLead'),
    browseSearch: document.getElementById('browseSearch'),
    categoryChips: document.getElementById('categoryChips'),
    featuredSlot: document.getElementById('featuredSlot'),
    matchGrid: document.getElementById('matchGrid'),
    tuneFx: document.getElementById('tuneFx'),
    sourceSwitch: document.getElementById('sourceSwitch'),
    sourceButtons: document.getElementById('sourceButtons'),
    playerView: document.getElementById('playerView'),
    sidebarHeading: document.getElementById('sidebarHeading'),
    sidebarBackBtn: document.getElementById('sidebarBackBtn'),
    channelList: document.getElementById('channelList'),
    channelCount: document.getElementById('channelCount'),
    searchInput: document.getElementById('searchInput'),
    syncDot: document.getElementById('syncDot'),
    toast: document.getElementById('toast'),
  };

  function parseProxyUrlList(raw) {
    if (Array.isArray(raw)) {
      return raw.map((s) => String(s || '').trim().replace(/\/+$/, '')).filter(Boolean);
    }
    return String(raw || '')
      .split(',')
      .map((s) => s.trim().replace(/\/+$/, ''))
      .filter(Boolean);
  }

  const state = {
    channels: [],
    matches: [],
    browseScrollY: 0,
    loadId: 0,
    teardownQueue: Promise.resolve(),
    rawPlaylist: '',
    workerProxyUrl: (localStorage.getItem('showmo_worker_proxy_url') || '').replace(/\/+$/, ''),
    fallbackProxyUrls: parseProxyUrlList(localStorage.getItem('showmo_fallback_proxy_url') || ''),
    serverProxyDisabled: false,
    lastSyncedAt: null,
    activeChannel: null,
    selectedCategory: null,
    useProxy: false,
    proxyOverrides: new Map(),
    channelProxyTier: new Map(),
    fallbackIndexByChannel: new Map(),
    warmedProxyUrls: new Set(),
    fallbackStage: 'initial',
    pendingShareKey: new URLSearchParams(location.search).get('ch')?.trim() || '',
    shareFeedbackTimer: null,
    toastTimer: null,
    isFetching: false,
    isRecovering: false,
    hasPlayed: false,
    lastPlaybackTime: -1,
    stalledSeconds: 0,
    watchdogTimer: null,
    reconnectTimer: null,
    hls: null,
    shaka: null,
    shakaLockedHeight: null,
  };

  function resolveProxyForChannel(channel) {
    if (state.proxyOverrides.has(channel.url)) {
      return state.proxyOverrides.get(channel.url);
    }
    return channel.format !== 'DASH' && !channel.clearKeys;
  }

  function encodeHeadersParam(headers) {
    if (!headers || Object.keys(headers).length === 0) return '';
    const bytes = new TextEncoder().encode(JSON.stringify(headers));
    let binary = '';
    for (const b of bytes) binary += String.fromCharCode(b);
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  }

  function isIpHost(targetUrl) {
    try {
      const host = new URL(targetUrl).hostname.replace(/^\[|\]$/g, '');
      return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':');
    } catch {
      return false;
    }
  }

  // Hosts known to block CORS on direct browser fetch — always need a proxy.
  // Direct connection will always fail for these; skip that fallback stage entirely.
  const CORS_BLOCKED_HOSTS = [
    'akamaized.net',
    'akamaihd.net',
    'akamaistream.net',
    'level3.net',
    'llnwd.net',
    'edgecastcdn.net',
  ];

  // Hosts blocked by Cloudflare Worker egress (Akamai 403) or wrapping Akamai variants.
  const WORKER_BLOCKED_HOSTS = [
    'akamaized.net',
    'akamaihd.net',
    'akamaistream.net',
    'sonymtmnew-akamaized.pages.dev',
  ];

  function hostMatchesList(targetUrl, hostList) {
    try {
      const host = new URL(targetUrl).hostname.toLowerCase();
      return hostList.some((entry) => host === entry || host.endsWith('.' + entry));
    } catch {
      return false;
    }
  }

  function isCorsBlockedHost(targetUrl) {
    return hostMatchesList(targetUrl, CORS_BLOCKED_HOSTS);
  }

  function isWorkerBlockedHost(targetUrl) {
    return hostMatchesList(targetUrl, WORKER_BLOCKED_HOSTS);
  }

  function getFallbackProxyBase(channelUrl) {
    if (!state.fallbackProxyUrls.length) return '';
    const idx = state.fallbackIndexByChannel.get(channelUrl) || 0;
    return state.fallbackProxyUrls[Math.min(idx, state.fallbackProxyUrls.length - 1)] || '';
  }

  function getEffectiveProxyTier(channelUrl, targetUrl = channelUrl) {
    const explicit = state.channelProxyTier.get(channelUrl);
    const workerBlocked = isIpHost(targetUrl) || isWorkerBlockedHost(targetUrl);

    if (explicit === 'server') return 'server';
    if (explicit === 'fallback') {
      return state.fallbackProxyUrls.length > 0 ? 'fallback' : 'server';
    }
    if (explicit === 'worker') {
      if (workerBlocked) {
        return state.fallbackProxyUrls.length > 0 ? 'fallback' : 'server';
      }
      if (state.workerProxyUrl) return 'worker';
      return state.fallbackProxyUrls.length > 0 ? 'fallback' : 'server';
    }

    if (workerBlocked) {
      if (state.fallbackProxyUrls.length > 0) return 'fallback';
      if (!isIpHost(targetUrl) && state.workerProxyUrl) return 'worker';
      return 'server';
    }

    if (state.workerProxyUrl) return 'worker';
    if (state.fallbackProxyUrls.length > 0) return 'fallback';
    return 'server';
  }

  function buildStreamUrl(targetUrl, headers, rewrite = false) {
    if (!state.useProxy) return targetUrl;
    if (targetUrl.startsWith(`${location.origin}/api/proxy`)) return targetUrl;
    if (state.workerProxyUrl && targetUrl.startsWith(state.workerProxyUrl)) return targetUrl;
    if (state.fallbackProxyUrls.some((base) => targetUrl.startsWith(base))) return targetUrl;

    const params = new URLSearchParams({ url: targetUrl });
    const encoded = encodeHeadersParam(headers);
    if (encoded) params.set('h', encoded);
    if (rewrite) params.set('rewrite', '1');

    const activeUrl = state.activeChannel?.url || targetUrl;
    const tier = getEffectiveProxyTier(activeUrl, targetUrl);

    if (tier === 'worker' && state.workerProxyUrl) {
      return `${state.workerProxyUrl}/?${params.toString()}`;
    }
    if (tier === 'fallback') {
      const base = getFallbackProxyBase(activeUrl);
      if (base) return `${base}/?${params.toString()}`;
    }
    if (state.serverProxyDisabled) {
      return targetUrl;
    }
    return `/api/proxy?${params.toString()}`;
  }

  function unwrapProxyUrl(maybeProxyUrl) {
    try {
      const parsed = new URL(maybeProxyUrl, location.origin);
      const proxyOrigins = [];
      if (state.workerProxyUrl) proxyOrigins.push(new URL(state.workerProxyUrl).origin);
      for (const base of state.fallbackProxyUrls) {
        proxyOrigins.push(new URL(base).origin);
      }
      if (parsed.pathname === '/api/proxy' || proxyOrigins.includes(parsed.origin)) {
        return parsed.searchParams.get('url') || maybeProxyUrl;
      }
    } catch {
      // Ignore invalid URL
    }
    return maybeProxyUrl;
  }

  function parseExtInfAttributes(attrText) {
    const attrs = {};
    const regex = /([a-zA-Z0-9_-]+)="([^"]*)"/g;
    let match;
    while ((match = regex.exec(attrText)) !== null) {
      attrs[match[1].toLowerCase()] = match[2];
    }
    return attrs;
  }

  function parseClearKey(rawValue) {
    const clearKeys = {};
    const trimmed = rawValue.trim();
    if (!trimmed) return clearKeys;

    if (trimmed.startsWith('{')) {
      try {
        const data = JSON.parse(trimmed);
        if (Array.isArray(data.keys)) {
          for (const item of data.keys) {
            if (item.kid && item.k) {
              clearKeys[base64UrlToHex(item.kid)] = base64UrlToHex(item.k);
            }
          }
        }
        return clearKeys;
      } catch {
        return clearKeys;
      }
    }

    for (const pair of trimmed.split(',')) {
      const [kid, key] = pair.split(':').map((s) => s.trim());
      if (kid && key) {
        clearKeys[kid.toLowerCase()] = key.toLowerCase();
      }
    }
    return clearKeys;
  }

  function base64UrlToHex(input) {
    const base64 = input.replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    const bin = atob(padded);
    return Array.from(bin, (c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('');
  }

  function slugifyChannelName(name) {
    const clean = (name || '')
      .replace(/&amp;/gi, 'and')
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
    return clean || 'channel';
  }

  function findChannelByShareKey(rawKey) {
    const key = (rawKey || '').trim();
    if (!key) return null;
    const lower = key.toLowerCase();
    return (
      state.channels.find((ch) => ch.shareKey === lower) ||
      state.channels.find((ch) => ch.name.toLowerCase() === lower) ||
      state.channels.find((ch) => ch.chno === key) ||
      state.channels.find((ch) => ch.url === key) ||
      null
    );
  }

  function getChannelShareUrl(channel) {
    const key = channel?.shareKey || '';
    return `${location.origin}${location.pathname}?ch=${encodeURIComponent(key)}`;
  }

  function parseM3U(content) {
    const lines = content.split(/\r?\n/);
    const channels = [];
    const usedSlugs = new Map();
    let pending = createEmptyMeta();

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;

      if (line.startsWith('#CHNO:')) {
        pending.chno = line.slice(6).trim();
        continue;
      }

      if (line.startsWith('#EXTINF:')) {
        const body = line.slice(8);
        const commaIndex = findExtInfTitleComma(body);
        const attrPart = commaIndex >= 0 ? body.slice(0, commaIndex) : body;
        const titlePart = commaIndex >= 0 ? body.slice(commaIndex + 1).trim() : '';
        const attrs = parseExtInfAttributes(attrPart);

        pending.name = titlePart || attrs['tvg-name'] || 'Untitled Channel';
        pending.logo = attrs['tvg-logo'] || '';
        pending.group = attrs['group-title'] || 'General';
        continue;
      }

      if (line.startsWith('#KODIPROP:')) {
        const prop = line.slice(10);
        const eqIdx = prop.indexOf('=');
        if (eqIdx > 0) {
          const key = prop.slice(0, eqIdx).trim();
          const val = prop.slice(eqIdx + 1).trim();
          if (key === 'inputstream.adaptive.manifest_type') {
            pending.manifestType = val.toLowerCase();
          } else if (key === 'inputstream.adaptive.license_type') {
            pending.licenseType = val.toLowerCase();
          } else if (key === 'inputstream.adaptive.license_key') {
            Object.assign(pending.clearKeys, parseClearKey(val));
          }
        }
        continue;
      }

      if (line.startsWith('#EXTHTTP:')) {
        try {
          const parsed = JSON.parse(line.slice(9));
          for (const [k, v] of Object.entries(parsed)) {
            if (typeof v === 'string') pending.headers[k] = v;
          }
        } catch {
          // Ignore malformed #EXTHTTP
        }
        continue;
      }

      if (line.startsWith('#EXTVLCOPT:')) {
        const opt = line.slice(11);
        const eqIdx = opt.indexOf('=');
        if (eqIdx > 0) {
          const k = opt.slice(0, eqIdx).trim().toLowerCase();
          const v = opt.slice(eqIdx + 1).trim();
          if (k === 'http-user-agent') pending.headers['User-Agent'] = v;
          if (k === 'http-referrer') pending.headers['Referer'] = v;
          if (k === 'http-origin') pending.headers['Origin'] = v;
        }
        continue;
      }

      if (line.startsWith('#')) {
        continue;
      }

      if (/^https?:\/\//i.test(line)) {
        const pipeIdx = line.indexOf('|');
        const cleanUrl = pipeIdx >= 0 ? line.slice(0, pipeIdx).trim() : line;
        if (pipeIdx >= 0) {
          const rawParams = line.slice(pipeIdx + 1).trim();
          for (const pair of rawParams.split('&')) {
            const eqIdx = pair.indexOf('=');
            if (eqIdx > 0) {
              const hk = decodeURIComponent(pair.slice(0, eqIdx).trim());
              const hv = decodeURIComponent(pair.slice(eqIdx + 1).trim());
              if (hk && hv) pending.headers[hk] = hv;
            }
          }
        }

        const group = (pending.group || 'General').trim();
        if (!HIDDEN_CATEGORIES.has(group.toLowerCase())) {
          const isMpd = pending.manifestType === 'mpd' || /\.mpd(\?|$)/i.test(cleanUrl);
          const format = isMpd ? 'DASH' : /\.m3u8(\?|$)/i.test(cleanUrl) ? 'HLS' : 'STREAM';
          const channelName = pending.name || `Channel ${channels.length + 1}`;
          const baseSlug = slugifyChannelName(channelName);
          const seenCount = (usedSlugs.get(baseSlug) || 0) + 1;
          usedSlugs.set(baseSlug, seenCount);
          const shareKey = seenCount === 1 ? baseSlug : `${baseSlug}-${seenCount}`;
          channels.push({
            id: `${channels.length + 1}`,
            chno: pending.chno || String(channels.length + 1),
            name: channelName,
            shareKey,
            logo: pending.logo,
            group,
            url: cleanUrl,
            format,
            clearKeys: Object.keys(pending.clearKeys).length ? pending.clearKeys : null,
            headers: pending.headers,
          });
        }
        pending = createEmptyMeta();
      }
    }

    return channels;
  }

  // "Al-Ahli vs Al-Nassr - FOX SPORTS" -> two teams plus a source label.
  function parseMatchName(name) {
    const versus = name.match(/^(.+?)\s+(?:vs?\.?)\s+(.+)$/i);
    if (versus) {
      const [away, ...rest] = versus[2].split(/\s+[-–|]\s+/);
      return { teams: [versus[1].trim(), away.trim()], title: '', source: rest.join(' - ').trim() };
    }
    // Other events are only grouped when the suffix is clearly a mirror number (S1, S2…).
    const mirror = name.match(/^(.+?)\s+[-–|]\s+(.*\bS\d+)$/i);
    if (mirror) return { teams: null, title: mirror[1].trim(), source: mirror[2].trim() };
    return { teams: null, title: name.trim(), source: '' };
  }

  function normalizeTeam(name) {
    const slug = slugifyChannelName(name);
    return slug.replace(/-(?:fc|sc|fk|cf|afc)$/, '') || slug;
  }

  function buildMatches(channels) {
    const byKey = new Map();
    for (const channel of channels) {
      const { teams, title, source } = parseMatchName(channel.name);
      const isMirror = Boolean(teams || source);
      const key = teams
        ? `match:${teams.map(normalizeTeam).join(':')}`
        : isMirror
          ? `event:${title.toLowerCase()}`
          : `channel:${channel.shareKey}`;
      let match = byKey.get(key);
      if (!match) {
        match = { teams, title: teams ? `${teams[0]} vs ${teams[1]}` : title, logo: '', sources: [] };
        byKey.set(key, match);
      }
      if (!match.logo) match.logo = channel.logo;
      match.sources.push({ channel, label: source });
    }
    const matches = [...byKey.values()];
    for (const match of matches) {
      match.sources.forEach((source, idx) => {
        if (!source.label && match.sources.length > 1) source.label = `Source ${idx + 1}`;
      });
    }
    return matches;
  }

  function findMatchForChannel(channel) {
    if (!channel) return null;
    return state.matches.find((m) => m.sources.some((s) => s.channel.url === channel.url)) || null;
  }

  function getPrimaryChannel(match) {
    const playable = isIosDevice()
      ? match.sources.find((s) => s.channel.format !== 'DASH' && !s.channel.clearKeys)
      : null;
    return (playable || match.sources[0]).channel;
  }

  function createEmptyMeta() {
    return {
      chno: '',
      name: '',
      logo: '',
      group: 'General',
      manifestType: '',
      licenseType: '',
      clearKeys: {},
      headers: {},
    };
  }

  function findExtInfTitleComma(body) {
    let inQuotes = false;
    for (let i = 0; i < body.length; i++) {
      const ch = body[i];
      if (ch === '"') inQuotes = !inQuotes;
      else if (ch === ',' && !inQuotes) return i;
    }
    return -1;
  }

  function setOverlay(message, showRetry = false) {
    if (!message) {
      els.playerOverlay.classList.add('hidden');
      els.retryBtn.classList.add('hidden');
      return;
    }
    els.overlayMessage.textContent = message;
    els.playerOverlay.classList.remove('hidden');
    els.retryBtn.classList.toggle('hidden', !showRetry);
  }

  function clearReconnectTimer() {
    if (state.reconnectTimer) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
    }
  }

  function stopPlaybackWatchdog() {
    if (state.watchdogTimer) {
      clearInterval(state.watchdogTimer);
      state.watchdogTimer = null;
    }
    state.stalledSeconds = 0;
    state.lastPlaybackTime = -1;
  }

  function startPlaybackWatchdog() {
    stopPlaybackWatchdog();
    state.watchdogTimer = setInterval(() => {
      if (!state.activeChannel || state.isRecovering || !navigator.onLine) return;
      if (els.video.paused) {
        state.stalledSeconds = 0;
        state.lastPlaybackTime = els.video.currentTime;
        return;
      }

      const currentTime = els.video.currentTime;
      const isAdvancing = state.lastPlaybackTime >= 0 && Math.abs(currentTime - state.lastPlaybackTime) >= 0.05;
      const isBuffering = els.video.readyState <= 2 || els.video.playbackRate === 0;

      if (!isAdvancing || isBuffering) {
        state.stalledSeconds += 1;
        if (state.stalledSeconds >= STALL_THRESHOLD_SEC) {
          recoverActiveChannel('Stream stalled. Refreshing live feed…');
        }
      } else {
        state.stalledSeconds = 0;
        state.hasPlayed = true;
      }

      state.lastPlaybackTime = currentTime;
    }, 1000);
  }

  function scheduleReconnect(reason = 'Connection interrupted. Reconnecting…') {
    if (!state.activeChannel || state.reconnectTimer) return;
    setOverlay(reason, true);
    state.reconnectTimer = setTimeout(() => {
      state.reconnectTimer = null;
      recoverActiveChannel('Reconnecting to live feed…');
    }, RECONNECT_DELAY_MS);
  }

  function showToast(message, { accent = false, duration = 2200 } = {}) {
    if (!els.toast || !message) return;
    if (state.toastTimer) {
      clearTimeout(state.toastTimer);
      state.toastTimer = null;
    }
    els.toast.textContent = message;
    els.toast.classList.toggle('accent', Boolean(accent));
    els.toast.classList.add('show');
    state.toastTimer = setTimeout(() => {
      els.toast.classList.remove('show');
      state.toastTimer = null;
    }, duration);
  }

  async function recoverActiveChannel(reason = 'Reconnecting to live feed…') {
    if (!state.activeChannel || state.isRecovering) return;
    if (!navigator.onLine) {
      setOverlay('Offline. Waiting for internet connection…', true);
      return;
    }
    showToast(reason === 'Reconnecting to live feed…' ? 'Refreshing live stream…' : reason);
    state.isRecovering = true;
    state.stalledSeconds = 0;
    clearReconnectTimer();
    try {
      await playChannel(state.activeChannel, { overlayText: reason, syncHistory: false });
    } finally {
      state.isRecovering = false;
    }
  }

  // Teardowns run one after another so a new player never attaches mid-destroy.
  function teardownPlayers() {
    state.teardownQueue = state.teardownQueue.then(destroyPlayers).catch(() => {});
    return state.teardownQueue;
  }

  async function destroyPlayers() {
    if (!state.hls && !state.shaka && !els.video.getAttribute('src')) return;
    clearReconnectTimer();
    resetTrackSelectors();
    state.shakaLockedHeight = null;
    const { hls, shaka } = state;
    state.hls = null;
    state.shaka = null;
    if (hls) hls.destroy();
    if (shaka) await shaka.destroy();
    els.video.removeAttribute('src');
    els.video.load();
  }

  let languageDisplayNames = null;
  try {
    if (typeof Intl !== 'undefined' && typeof Intl.DisplayNames === 'function') {
      languageDisplayNames = new Intl.DisplayNames(['en'], { type: 'language' });
    }
  } catch {
    languageDisplayNames = null;
  }

  function formatLanguageLabel(code, label, role, index) {
    const cleanLabel = (label || '').trim();
    let base = cleanLabel;
    if (!base && code && code !== 'und') {
      try {
        base = languageDisplayNames ? languageDisplayNames.of(code) : code.toUpperCase();
      } catch {
        base = code.toUpperCase();
      }
    }
    if (!base) base = `Audio ${index + 1}`;
    if (role && !base.toLowerCase().includes(role.toLowerCase())) {
      return `${base} (${role})`;
    }
    return base;
  }

  function resetTrackSelectors() {
    if (els.qualityWrap && els.qualitySelect) {
      els.qualitySelect.innerHTML = '';
      els.qualityWrap.classList.add('hidden');
    }
    if (els.audioWrap && els.audioSelect) {
      els.audioSelect.innerHTML = '';
      els.audioWrap.classList.add('hidden');
    }
  }

  function syncShakaTracks() {
    const player = state.shaka;
    if (!player || !els.qualitySelect || !els.audioSelect) return;

    const tracks = player.getVariantTracks();
    const activeTrack = tracks.find((t) => t.active) || null;
    const isAbr = Boolean(player.getConfiguration()?.abr?.enabled);

    // 1. Video quality options (deduplicated by height, highest bandwidth per height)
    const activeLang = activeTrack?.language || '';
    const langFiltered = activeLang ? tracks.filter((t) => t.language === activeLang) : tracks;
    const pool = langFiltered.length > 0 ? langFiltered : tracks;

    const byHeight = new Map();
    for (const t of pool) {
      if (!t.height) continue;
      const prev = byHeight.get(t.height);
      if (!prev || (t.bandwidth || 0) > (prev.bandwidth || 0)) {
        byHeight.set(t.height, t);
      }
    }

    const heights = [...byHeight.keys()].sort((a, b) => b - a);
    if (heights.length > 1) {
      const autoLabel = activeTrack?.height ? `Auto (${activeTrack.height}p)` : 'Auto';
      els.qualitySelect.innerHTML = '';

      const autoOpt = document.createElement('option');
      autoOpt.value = 'auto';
      autoOpt.textContent = autoLabel;
      els.qualitySelect.appendChild(autoOpt);

      for (const h of heights) {
        const opt = document.createElement('option');
        opt.value = String(h);
        opt.textContent = `${h}p`;
        els.qualitySelect.appendChild(opt);
      }

      els.qualitySelect.value =
        !isAbr && state.shakaLockedHeight && byHeight.has(state.shakaLockedHeight)
          ? String(state.shakaLockedHeight)
          : 'auto';
      els.qualityWrap.classList.remove('hidden');
    } else {
      els.qualityWrap.classList.add('hidden');
    }

    // 2. Audio track options (deduplicated by language + role + label)
    const audioMap = new Map();
    for (const t of tracks) {
      const lang = t.language || 'und';
      const role = Array.isArray(t.audioRoles) && t.audioRoles.length ? t.audioRoles[0] : '';
      const label = t.label || '';
      const key = `${lang}::${role}::${label}`;
      if (!audioMap.has(key)) {
        audioMap.set(key, { key, lang, role, label, active: Boolean(t.active) });
      } else if (t.active) {
        audioMap.get(key).active = true;
      }
    }

    const audioChoices = [...audioMap.values()];
    if (audioChoices.length > 1) {
      els.audioSelect.innerHTML = '';
      let activeKey = audioChoices[0].key;
      audioChoices.forEach((choice, idx) => {
        const opt = document.createElement('option');
        opt.value = choice.key;
        opt.textContent = formatLanguageLabel(choice.lang, choice.label, choice.role, idx);
        if (choice.active) activeKey = choice.key;
        els.audioSelect.appendChild(opt);
      });
      els.audioSelect.value = activeKey;
      els.audioWrap.classList.remove('hidden');
    } else {
      els.audioWrap.classList.add('hidden');
    }
  }

  function syncHlsTracks() {
    const hls = state.hls;
    if (!hls || !els.qualitySelect || !els.audioSelect) return;

    // 1. Video quality levels
    const levels = hls.levels || [];
    if (levels.length > 1) {
      const indexed = levels
        .map((lvl, idx) => ({ idx, height: lvl.height || 0, bitrate: lvl.bitrate || 0 }))
        .sort((a, b) => (b.height - a.height) || (b.bitrate - a.bitrate));

      const heightCounts = new Map();
      for (const item of indexed) {
        if (item.height) heightCounts.set(item.height, (heightCounts.get(item.height) || 0) + 1);
      }

      const activeLevel = hls.currentLevel >= 0 ? levels[hls.currentLevel] : null;
      const autoLabel = activeLevel?.height ? `Auto (${activeLevel.height}p)` : 'Auto';

      els.qualitySelect.innerHTML = '';
      const autoOpt = document.createElement('option');
      autoOpt.value = 'auto';
      autoOpt.textContent = autoLabel;
      els.qualitySelect.appendChild(autoOpt);

      for (const item of indexed) {
        const opt = document.createElement('option');
        opt.value = String(item.idx);
        if (item.height) {
          const dup = (heightCounts.get(item.height) || 0) > 1;
          const mbps = item.bitrate ? ` (${(item.bitrate / 1e6).toFixed(1)}M)` : '';
          opt.textContent = dup ? `${item.height}p${mbps}` : `${item.height}p`;
        } else if (item.bitrate) {
          opt.textContent = `${Math.round(item.bitrate / 1000)} kbps`;
        } else {
          opt.textContent = `Level ${item.idx + 1}`;
        }
        els.qualitySelect.appendChild(opt);
      }

      els.qualitySelect.value = hls.autoLevelEnabled ? 'auto' : String(hls.nextLevel >= 0 ? hls.nextLevel : hls.currentLevel);
      els.qualityWrap.classList.remove('hidden');
    } else {
      els.qualityWrap.classList.add('hidden');
    }

    // 2. Audio tracks
    const audioTracks = hls.audioTracks || [];
    if (audioTracks.length > 1) {
      els.audioSelect.innerHTML = '';
      audioTracks.forEach((track, idx) => {
        const opt = document.createElement('option');
        opt.value = String(idx);
        opt.textContent = formatLanguageLabel(track.lang, track.name, '', idx);
        els.audioSelect.appendChild(opt);
      });
      if (hls.audioTrack >= 0) {
        els.audioSelect.value = String(hls.audioTrack);
      }
      els.audioWrap.classList.remove('hidden');
    } else {
      els.audioWrap.classList.add('hidden');
    }
  }

  function handleQualityChange() {
    const val = els.qualitySelect.value;
    if (state.shaka) {
      if (val === 'auto') {
        state.shakaLockedHeight = null;
        state.shaka.configure({ abr: { enabled: true } });
        showToast('Quality set to Auto');
      } else {
        const targetHeight = Number(val);
        state.shakaLockedHeight = targetHeight;
        state.shaka.configure({ abr: { enabled: false } });
        const tracks = state.shaka.getVariantTracks();
        const activeTrack = tracks.find((t) => t.active);
        const sameLang = activeTrack?.language
          ? tracks.filter((t) => t.height === targetHeight && t.language === activeTrack.language)
          : [];
        const candidates = sameLang.length ? sameLang : tracks.filter((t) => t.height === targetHeight);
        candidates.sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0));
        if (candidates[0]) {
          state.shaka.selectVariantTrack(candidates[0], true);
          showToast(`Quality locked to ${targetHeight}p`);
        }
      }
      syncShakaTracks();
      return;
    }

    if (state.hls) {
      if (val === 'auto') {
        state.hls.currentLevel = -1;
        showToast('Quality set to Auto');
      } else {
        const idx = Number(val);
        state.hls.currentLevel = idx;
        const lvl = state.hls.levels?.[idx];
        showToast(lvl?.height ? `Quality locked to ${lvl.height}p` : 'Quality updated');
      }
      syncHlsTracks();
    }
  }

  function handleAudioChange() {
    const val = els.audioSelect.value;
    if (state.shaka) {
      const [lang, role] = val.split('::');
      if (role) {
        state.shaka.selectAudioLanguage(lang, role);
      } else {
        state.shaka.selectAudioLanguage(lang);
      }
      if (state.shakaLockedHeight) {
        const tracks = state.shaka.getVariantTracks().filter(
          (t) => t.language === lang && t.height === state.shakaLockedHeight
        );
        tracks.sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0));
        if (tracks[0]) {
          state.shaka.selectVariantTrack(tracks[0], true);
        }
      }
      const selectedText = els.audioSelect.selectedOptions[0]?.textContent || lang;
      showToast(`Audio: ${selectedText}`);
      syncShakaTracks();
      return;
    }

    if (state.hls) {
      const idx = Number(val);
      if (!Number.isNaN(idx)) {
        state.hls.audioTrack = idx;
        const selectedText = els.audioSelect.selectedOptions[0]?.textContent || `Audio ${idx + 1}`;
        showToast(`Audio: ${selectedText}`);
        syncHlsTracks();
      }
    }
  }

  function createProxiedHlsLoader(headers) {
    const BaseLoader = window.Hls.DefaultConfig.loader;
    return class ProxiedLoader extends BaseLoader {
      load(context, config, callbacks) {
        const originalUrl = context.url;
        context.url = buildStreamUrl(originalUrl, headers);

        const wrappedCallbacks = {
          ...callbacks,
          onSuccess: (response, stats, ctx, networkDetails) => {
            response.url = originalUrl;
            ctx.url = originalUrl;
            callbacks.onSuccess(response, stats, ctx, networkDetails);
          },
        };

        super.load(context, config, wrappedCallbacks);
      }
    };
  }

  function handleInitialStreamFailure(channel, errorMessage) {
    if (!state.activeChannel || state.activeChannel.url !== channel.url || state.hasPlayed) {
      return false;
    }

    const tier = getEffectiveProxyTier(channel.url, channel.url);
    const mustProxy = isCorsBlockedHost(channel.url);

    // 1. If Cloudflare Worker failed on an HTTPS stream that isn't known CORS-blocked, try direct first.
    if (
      state.fallbackStage === 'initial' &&
      state.useProxy &&
      tier === 'worker' &&
      /^https:\/\//i.test(channel.url) &&
      !mustProxy
    ) {
      state.proxyOverrides.set(channel.url, false);
      showToast('Switched to direct connection');
      playChannel(channel, { overlayText: 'Trying direct connection…', fallbackStage: 'direct', syncHistory: false });
      return true;
    }

    // 2. If another external fallback proxy (e.g. Hugging Face Space) is available, try it before Render.
    const currentFallbackIdx = state.fallbackIndexByChannel.get(channel.url) || 0;
    const nextFallbackIdx =
      tier === 'fallback' && state.fallbackStage !== 'direct' ? currentFallbackIdx + 1 : 0;
    if (
      state.fallbackProxyUrls.length > 0 &&
      nextFallbackIdx < state.fallbackProxyUrls.length &&
      state.fallbackStage !== 'server'
    ) {
      state.proxyOverrides.set(channel.url, true);
      state.channelProxyTier.set(channel.url, 'fallback');
      state.fallbackIndexByChannel.set(channel.url, nextFallbackIdx);
      showToast('Switched to external proxy');
      playChannel(channel, { overlayText: 'Trying external proxy…', fallbackStage: 'fallback', syncHistory: false });
      return true;
    }

    // 3. Last resort: Render server proxy (unless explicitly disabled to preserve Render bandwidth).
    if (!state.serverProxyDisabled && state.fallbackStage !== 'server' && tier !== 'server') {
      state.proxyOverrides.set(channel.url, true);
      state.channelProxyTier.set(channel.url, 'server');
      showToast('Switched to server proxy');
      playChannel(channel, { overlayText: 'Trying server proxy…', fallbackStage: 'server', syncHistory: false });
      return true;
    }

    setOverlay(`Playback failed: ${errorMessage || 'Unable to load stream'}`, true);
    return false;
  }

  function pushNavState(view, category = null, channelUrl = null, replace = false, shareKey = null) {
    const nextState = { view, category, channelUrl, shareKey };
    const targetUrl = view === 'player' && shareKey
      ? `${location.pathname}?ch=${encodeURIComponent(shareKey)}`
      : location.pathname;
    if (replace) {
      history.replaceState(nextState, '', targetUrl);
    } else {
      history.pushState(nextState, '', targetUrl);
    }
  }

  function resetShareButtonLabel() {
    if (state.shareFeedbackTimer) {
      clearTimeout(state.shareFeedbackTimer);
      state.shareFeedbackTimer = null;
    }
    els.shareBtn.classList.remove('copied');
    els.shareBtnLabel.textContent = 'Copy link';
  }

  async function copyTextToClipboard(text) {
    if (!text) return false;
    if (navigator.clipboard && window.isSecureContext) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        // Fallback to textarea copy below
      }
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try {
      return document.execCommand('copy');
    } catch {
      return false;
    } finally {
      document.body.removeChild(ta);
    }
  }

  function isSonyLivChannel(channel) {
    if (!channel) return false;
    if (channel.format === 'DASH' || channel.clearKeys) return false;
    if (/sonyliv/i.test(channel.group || '')) return true;
    return hostMatchesList(channel.url, WORKER_BLOCKED_HOSTS);
  }

  function getChannelHeader(headers, targetKey) {
    if (!headers) return '';
    const lower = targetKey.toLowerCase();
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === lower && v) return v;
    }
    return '';
  }

  function buildVlcM3uContent(channel) {
    const lines = ['#EXTM3U', `#EXTINF:-1,${channel.name || 'SonyLIV Stream'}`];
    const ua = getChannelHeader(channel.headers, 'user-agent');
    const ref = getChannelHeader(channel.headers, 'referer');
    if (ua) lines.push(`#EXTVLCOPT:http-user-agent=${ua}`);
    if (ref) lines.push(`#EXTVLCOPT:http-referrer=${ref}`);
    lines.push(channel.url);
    return `${lines.join('\n')}\n`;
  }

  function downloadVlcPlaylist(channel) {
    const m3uText = buildVlcM3uContent(channel);
    const blob = new Blob([m3uText], { type: 'audio/x-mpegurl;charset=utf-8' });
    const blobUrl = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = blobUrl;
    link.download = `${channel.shareKey || 'sonyliv'}.m3u`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(blobUrl), 2500);
  }

  function getVlcPlaylistUrl(channel) {
    const slug = encodeURIComponent(channel.shareKey || 'stream');
    return `${location.origin}/api/vlc/${slug}.m3u`;
  }

  async function openChannelInVlc(channel) {
    if (!channel) return;
    stopPlaybackWatchdog();
    state.isRecovering = false;
    await teardownPlayers();
    setOverlay('Handed off to VLC. Browser playback paused.', true);

    const hasRequiredHeaders = Boolean(
      getChannelHeader(channel.headers, 'user-agent') || getChannelHeader(channel.headers, 'referer')
    );
    const hasHttpOrigin = /^https?:$/i.test(location.protocol);
    const vlcM3uUrl = hasHttpOrigin ? getVlcPlaylistUrl(channel) : '';

    // Copy stream URL (or server .m3u URL when custom headers are required) for quick paste into VLC.
    await copyTextToClipboard(hasRequiredHeaders && vlcM3uUrl ? vlcM3uUrl : channel.url);

    if (/android/i.test(navigator.userAgent)) {
      const targetUrl = hasRequiredHeaders && vlcM3uUrl ? vlcM3uUrl : channel.url;
      const scheme = /^http:\/\//i.test(targetUrl) ? 'http' : 'https';
      const stripped = targetUrl.replace(/^https?:\/\//i, '');
      const typePart = hasRequiredHeaders && vlcM3uUrl ? 'type=audio/x-mpegurl;' : '';
      showToast('Launching VLC…', { accent: true });
      window.location.href = `intent://${stripped}#Intent;scheme=${scheme};${typePart}package=org.videolan.vlc;action=android.intent.action.VIEW;S.title=${encodeURIComponent(channel.name)};end`;
      return;
    }

    if (isIosDevice()) {
      const targetUrl = hasRequiredHeaders && vlcM3uUrl ? vlcM3uUrl : channel.url;
      showToast('Launching VLC…', { accent: true });
      window.location.href = `vlc-x-callback://x-callback-url/stream?url=${encodeURIComponent(targetUrl)}`;
      return;
    }

    downloadVlcPlaylist(channel);
    showToast('Opened .m3u (enable "Always open" in Chrome to auto-launch VLC)', { accent: true, duration: 3600 });
  }

  async function copyCurrentChannelLink() {
    if (!state.activeChannel) return;
    const shareUrl = getChannelShareUrl(state.activeChannel);
    const copied = await copyTextToClipboard(shareUrl);

    resetShareButtonLabel();
    if (copied) {
      els.shareBtn.classList.add('copied');
      els.shareBtnLabel.textContent = 'Copied';
      showToast('Channel link copied', { accent: true });
    } else {
      els.shareBtnLabel.textContent = 'Copy failed';
      showToast('Could not copy link');
    }
    state.shareFeedbackTimer = setTimeout(() => {
      resetShareButtonLabel();
    }, 1800);
  }

  async function playChannel(channel, { overlayText, fallbackStage = 'initial', syncHistory = true } = {}) {
    if (!channel) return;
    const wasPlaying = Boolean(state.activeChannel);
    const isSameChannel = state.activeChannel?.url === channel.url;
    const loadId = ++state.loadId;
    if (!wasPlaying) state.browseScrollY = window.scrollY;
    state.activeChannel = channel;
    state.fallbackStage = fallbackStage;
    state.useProxy = resolveProxyForChannel(channel);
    els.proxyToggle.checked = state.useProxy;
    if (!isSameChannel) {
      state.hasPlayed = false;
      state.isRecovering = false;
      clearReconnectTimer();
      resetShareButtonLabel();
    }
    if (syncHistory && fallbackStage === 'initial') {
      if (!wasPlaying) {
        pushNavState('player', state.selectedCategory, channel.url, false, channel.shareKey);
      } else if (!isSameChannel) {
        pushNavState('player', state.selectedCategory, channel.url, true, channel.shareKey);
      }
    }
    els.browseView.classList.add('hidden');
    els.playerView.classList.remove('hidden');
    updateNowPlayingUI(channel);
    render();
    if (!wasPlaying) window.scrollTo(0, 0);
    if (!isSameChannel) playTuneEffect();

    setOverlay(overlayText || `Loading ${channel.name}…`);
    stopPlaybackWatchdog();
    await teardownPlayers();
    if (loadId !== state.loadId) return;

    try {
      if (channel.format === 'DASH' || channel.clearKeys) {
        await playWithShaka(channel);
      } else {
        await playWithHlsOrNative(channel);
      }
      if (loadId !== state.loadId) return;
      setOverlay('');
      startPlaybackWatchdog();
      els.video.play().catch(() => {
        // Autoplay with sound may be blocked by browser policy; controls are visible
      });
    } catch (err) {
      if (loadId !== state.loadId) return;
      if (state.hasPlayed && navigator.onLine) {
        scheduleReconnect(`Playback interrupted (${err.message || 'retrying'})…`);
      } else {
        handleInitialStreamFailure(channel, err.message);
      }
    }
  }

  function playTuneEffect() {
    els.tuneFx.classList.remove('run');
    void els.tuneFx.offsetWidth; // restart the animation
    els.tuneFx.classList.add('run');
  }

  async function returnToCategoriesView({ keepCategory = false, syncHistory = true } = {}) {
    const wasPlaying = Boolean(state.activeChannel);
    state.loadId += 1;
    clearReconnectTimer();
    state.activeChannel = null;
    if (!keepCategory) {
      state.selectedCategory = null;
    }
    state.hasPlayed = false;
    state.isRecovering = false;
    stopPlaybackWatchdog();
    els.browseSearch.value = '';
    els.searchInput.value = '';
    setOverlay('');
    els.playerView.classList.add('hidden');
    els.browseView.classList.remove('hidden');
    if (syncHistory) {
      if (keepCategory && state.selectedCategory) {
        pushNavState('category', state.selectedCategory, null, false);
      } else if (history.state?.view !== 'home') {
        pushNavState('home', null, null, false);
      }
    }
    render();
    if (wasPlaying) window.scrollTo(0, state.browseScrollY);
    await teardownPlayers();
  }

  function handleBackNavigation() {
    if (history.state?.view === 'player') {
      history.back();
      return;
    }
    if (state.activeChannel) returnToCategoriesView({ keepCategory: true });
  }

  function isIosDevice() {
    return /iPad|iPhone|iPod/.test(navigator.userAgent) ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  }

  async function playWithShaka(channel) {
    if (isIosDevice() && channel.clearKeys) {
      throw new Error('iPhone Safari does not support ClearKey DASH (.mpd) streams. Try an HLS channel instead.');
    }
    if (!window.shaka) {
      throw new Error('Shaka Player library failed to load');
    }
    window.shaka.polyfill.installAll();
    if (!window.shaka.Player.isBrowserSupported()) {
      throw new Error(isIosDevice()
        ? 'iPhone Safari does not support DASH (.mpd) streams. Try an HLS channel instead.'
        : 'Browser does not support DASH playback');
    }

    const player = new window.shaka.Player();
    state.shaka = player;
    await player.attach(els.video);

    player.addEventListener('error', (event) => {
      const detail = event.detail;
      if (state.hasPlayed) {
        scheduleReconnect(`Stream interrupted (${detail?.code || 'retrying'})…`);
      } else {
        setOverlay(`Stream error (${detail?.code || 'unknown'})`, true);
      }
    });

    player.configure({
      manifest: {
        defaultPresentationDelay: 10,
        dash: {
          ignoreMinBufferTime: true,
          ignoreSuggestedPresentationDelay: true,
        },
      },
      streaming: {
        rebufferingGoal: 2,
        bufferingGoal: 12,
        bufferBehind: 30,
        ignoreTextStreamFailures: true,
      },
      ...(channel.clearKeys ? { drm: { clearKeys: channel.clearKeys } } : {}),
    });

    const networking = player.getNetworkingEngine();
    networking.registerRequestFilter((_type, request) => {
      request.uris = request.uris.map((uri) =>
        /^https?:\/\//i.test(uri) ? buildStreamUrl(uri, channel.headers) : uri
      );
    });
    networking.registerResponseFilter((_type, response) => {
      response.uri = unwrapProxyUrl(response.uri);
    });

    await player.load(channel.url);
    player.addEventListener('trackschanged', syncShakaTracks);
    player.addEventListener('adaptation', syncShakaTracks);
    player.addEventListener('variantchanged', syncShakaTracks);
    syncShakaTracks();
  }

  function playWithHlsOrNative(channel) {
    return new Promise((resolve, reject) => {
      if (window.Hls && window.Hls.isSupported() && (channel.format === 'HLS' || !els.video.canPlayType('application/vnd.apple.mpegurl'))) {
        const hls = new window.Hls({
          enableWorker: true,
          lowLatencyMode: true,
          liveSyncDurationCount: 3,
          liveMaxLatencyDurationCount: 6,
          maxLiveSyncPlaybackRate: 1, // never speed up to catch the live edge
          loader: state.useProxy ? createProxiedHlsLoader(channel.headers) : window.Hls.DefaultConfig.loader,
        });
        state.hls = hls;

        let settled = false;
        hls.on(window.Hls.Events.MANIFEST_PARSED, () => {
          syncHlsTracks();
          if (!settled) {
            settled = true;
            resolve();
          }
        });
        hls.on(window.Hls.Events.LEVEL_SWITCHED, syncHlsTracks);
        hls.on(window.Hls.Events.AUDIO_TRACKS_UPDATED, syncHlsTracks);
        hls.on(window.Hls.Events.AUDIO_TRACK_SWITCHED, syncHlsTracks);

        hls.on(window.Hls.Events.ERROR, (_event, data) => {
          if (data.fatal) {
            if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR && !settled) {
              settled = true;
              reject(new Error('Stream unreachable or blocked'));
            } else if (data.type === window.Hls.ErrorTypes.MEDIA_ERROR) {
              hls.recoverMediaError();
            } else if (state.hasPlayed) {
              scheduleReconnect('Stream interrupted. Reconnecting…');
            } else {
              handleInitialStreamFailure(channel, `Stream error (${data.details || 'fatal'})`);
            }
          }
        });

        hls.loadSource(channel.url);
        hls.attachMedia(els.video);
        return;
      }

      els.video.src = buildStreamUrl(channel.url, channel.headers, true);
      els.video.onloadedmetadata = () => resolve();
      els.video.onerror = () => reject(new Error('Stream could not be played'));
    });
  }

  function updateNowPlayingUI(channel) {
    els.activeTitle.textContent = findMatchForChannel(channel)?.title || channel.name;
    els.activeGroup.textContent = channel.group;
    els.activeLivePill.classList.remove('hidden');
    els.activeFormat.textContent = channel.format;
    els.activeFormat.classList.remove('hidden');
    els.activeDrm.classList.toggle('hidden', !channel.clearKeys);
    const isSonyLiv = isSonyLivChannel(channel);
    els.openVlcBtn.classList.toggle('hidden', !isSonyLiv);
    els.overlayVlcBtn.classList.toggle('hidden', !isSonyLiv);

    if (channel.logo) {
      els.activeLogo.src = channel.logo;
      els.activeLogo.classList.remove('hidden');
      els.activeLogo.onerror = () => els.activeLogo.classList.add('hidden');
    } else {
      els.activeLogo.classList.add('hidden');
    }
  }

  function pluralize(count, one, many) {
    return `${count} ${count === 1 ? one : many}`;
  }

  function matchInCategory(match, category) {
    return !category || match.sources.some((s) => s.channel.group === category);
  }

  function getCategories() {
    const names = new Set(state.channels.map((ch) => ch.group));
    return [...names].map((name) => ({
      name,
      count: state.matches.filter((m) => matchInCategory(m, name)).length,
    }));
  }

  function getFilteredMatches(query) {
    return state.matches.filter((match) => {
      if (!matchInCategory(match, state.selectedCategory)) return false;
      if (!query || match.title.toLowerCase().includes(query)) return true;
      return match.sources.some(
        ({ channel }) => channel.name.toLowerCase().includes(query) || channel.group.toLowerCase().includes(query)
      );
    });
  }

  function dropMissingCategory() {
    if (state.selectedCategory && !state.channels.some((ch) => ch.group === state.selectedCategory)) {
      state.selectedCategory = null;
    }
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function createButton(className, onClick) {
    const btn = el('button', className);
    btn.type = 'button';
    btn.addEventListener('click', onClick);
    return btn;
  }

  function createThumb(match) {
    const fallback = () => el('span', 'channel-thumb-fallback', (match.title || '?').slice(0, 2).toUpperCase());
    if (!match.logo) return fallback();
    const img = el('img', 'channel-thumb');
    img.loading = 'lazy';
    img.decoding = 'async';
    img.alt = '';
    img.src = match.logo;
    img.onerror = () => img.replaceWith(fallback());
    return img;
  }

  function createTeams(match) {
    const wrap = el('span', match.teams ? 'teams' : 'teams teams-single');
    if (match.teams) {
      wrap.append(el('span', 'team', match.teams[0]), el('span', 'versus', 'vs'), el('span', 'team', match.teams[1]));
    } else {
      wrap.append(el('span', 'team', match.title));
    }
    return wrap;
  }

  function createSourceButton(match, source, text = source.label) {
    const btn = createButton('source-btn', () => playChannel(source.channel));
    btn.textContent = text;
    btn.setAttribute('aria-label', `${match.title}, ${source.label}`);
    return btn;
  }

  function createSourceRow(match) {
    const row = el('div', 'source-row');
    row.append(...match.sources.map((source) => createSourceButton(match, source)));
    return row;
  }

  // "HOP S1" / "HOP S2" -> "S1" / "S2". Returns null when the names don't fit a list row.
  function getShortLabels(match) {
    if (match.sources.length > 3) return null;
    const labels = match.sources.map((s) => s.label.match(/\bS\d+$/i)?.[0].toUpperCase());
    return labels.every(Boolean) && new Set(labels).size === labels.length ? labels : null;
  }

  function createMatchCard(match) {
    const card = el('article', 'match-card');
    const main = createButton('match-main', () => playChannel(getPrimaryChannel(match)));
    main.setAttribute('aria-label', `Watch ${match.title}`);
    main.append(createThumb(match), createTeams(match));
    card.append(main);

    if (match.sources.length > 1) {
      const shortLabels = getShortLabels(match);
      if (shortLabels) {
        const row = el('div', 'source-row');
        row.append(...match.sources.map((s, i) => createSourceButton(match, s, shortLabels[i])));
        card.append(row);
      } else {
        main.append(el('span', 'match-note', `${match.sources.length} sources`));
      }
    }
    return card;
  }

  function createFeaturedBoard(match) {
    const board = el('article', 'board');
    const main = createButton('board-main', () => playChannel(getPrimaryChannel(match)));
    main.setAttribute('aria-label', `Watch ${match.title}`);
    main.append(createTeams(match), el('span', 'watch-cue', 'Watch now'));
    board.append(main);
    if (match.sources.length > 1) board.append(createSourceRow(match));
    return board;
  }

  function createEmptyState(tag, message, input, onClear) {
    const empty = el(tag, 'channel-empty');
    empty.append(el('p', '', message));
    if (input.value.trim()) {
      const clearBtn = createButton('btn-outline', () => {
        input.value = '';
        onClear();
        input.focus();
      });
      clearBtn.textContent = 'Clear search';
      empty.append(clearBtn);
    }
    return empty;
  }

  function selectCategory(name) {
    state.selectedCategory = name;
    pushNavState(name ? 'category' : 'home', name, null, true);
    render();
  }

  function renderCategoryChips() {
    const chips = [{ name: '', count: state.matches.length }, ...getCategories()];
    const signature = JSON.stringify(chips);
    // Rebuild only when the list changes, so keyboard focus survives a click.
    if (els.categoryChips.dataset.signature !== signature) {
      els.categoryChips.dataset.signature = signature;
      els.categoryChips.replaceChildren(
        ...chips.map(({ name, count }) => {
          const chip = createButton('chip', () => selectCategory(name || null));
          chip.dataset.category = name;
          chip.append(el('span', '', name || 'All'), el('span', 'chip-count', String(count)));
          return chip;
        })
      );
    }
    for (const chip of els.categoryChips.children) {
      chip.setAttribute('aria-pressed', String(chip.dataset.category === (state.selectedCategory || '')));
    }
  }

  function renderBrowseView() {
    if (state.channels.length === 0) return; // keep the loading placeholders
    dropMissingCategory();
    renderCategoryChips();

    const rawQuery = els.browseSearch.value.trim();
    const matches = getFilteredMatches(rawQuery.toLowerCase());
    const streamCount = matches.reduce((sum, m) => sum + m.sources.length, 0);
    els.browseLead.textContent = rawQuery
      ? `${pluralize(matches.length, 'result', 'results')} for "${rawQuery}"`
      : `${pluralize(matches.length, 'event', 'events')}, ${pluralize(streamCount, 'stream', 'streams')}`;

    if (matches.length === 0) {
      els.featuredSlot.replaceChildren();
      els.matchGrid.replaceChildren(
        createEmptyState('div', rawQuery ? `Nothing matches "${rawQuery}".` : 'Nothing is on in this category right now.', els.browseSearch, renderBrowseView)
      );
      return;
    }

    // The event with the most sources gets the big board.
    const featured = rawQuery
      ? null
      : matches.reduce((best, m) => (m.sources.length > best.sources.length ? m : best));
    els.featuredSlot.replaceChildren(...(featured ? [createFeaturedBoard(featured)] : []));
    els.matchGrid.replaceChildren(...matches.filter((m) => m !== featured).map(createMatchCard));
  }

  function createGuideItem(match, isActive) {
    const li = el('li');
    const btn = createButton(isActive ? 'channel-item active' : 'channel-item', () => {
      if (!isActive) playChannel(getPrimaryChannel(match));
    });
    if (isActive) btn.setAttribute('aria-current', 'true');
    const meta = el('span', 'channel-meta');
    const detail = match.sources.length > 1
      ? pluralize(match.sources.length, 'source', 'sources')
      : match.sources[0].label || match.sources[0].channel.group;
    meta.append(el('span', 'channel-name', match.title), el('span', 'channel-group-label', detail));
    btn.append(createThumb(match), meta);
    li.append(btn);
    return li;
  }

  function renderSidebar() {
    dropMissingCategory();
    const rawQuery = els.searchInput.value.trim();
    const matches = getFilteredMatches(rawQuery.toLowerCase());
    const activeMatch = findMatchForChannel(state.activeChannel);
    els.sidebarBackBtn.classList.toggle('hidden', !state.selectedCategory);
    els.sidebarHeading.textContent = rawQuery ? 'Search results' : state.selectedCategory || 'Also on now';

    if (matches.length === 0) {
      els.channelList.replaceChildren(
        createEmptyState('li', rawQuery ? `Nothing matches "${rawQuery}".` : 'Nothing else is on right now.', els.searchInput, renderSidebar)
      );
      return;
    }
    const hadFocus = els.channelList.contains(document.activeElement);
    els.channelList.replaceChildren(...matches.map((m) => createGuideItem(m, m === activeMatch)));
    if (hadFocus) els.channelList.querySelector('.active')?.focus({ preventScroll: true });
  }

  function renderSourceSwitch() {
    const match = findMatchForChannel(state.activeChannel);
    const sources = match && match.sources.length > 1 ? match.sources : [];
    els.sourceSwitch.classList.toggle('hidden', sources.length === 0);
    const signature = JSON.stringify(sources.map((s) => [s.label, s.channel.url]));
    if (els.sourceButtons.dataset.signature !== signature) {
      els.sourceButtons.dataset.signature = signature;
      els.sourceButtons.replaceChildren(
        ...sources.map((s) => {
          const btn = createSourceButton(match, s);
          btn.dataset.url = s.channel.url;
          return btn;
        })
      );
    }
    for (const btn of els.sourceButtons.children) {
      btn.setAttribute('aria-pressed', String(btn.dataset.url === state.activeChannel?.url));
    }
  }

  function render() {
    els.channelCount.textContent = state.channels.length
      ? pluralize(state.channels.length, 'stream', 'streams')
      : 'Loading…';
    els.topBackBtn.classList.toggle('hidden', !state.activeChannel);

    if (state.activeChannel) {
      renderSourceSwitch();
      renderSidebar();
    } else {
      renderBrowseView();
    }
  }

  function warmFallbackProxies() {
    for (const base of state.fallbackProxyUrls) {
      if (state.warmedProxyUrls.has(base)) continue;
      state.warmedProxyUrls.add(base);
      fetch(`${base}/health`, { mode: 'cors', cache: 'no-store' }).catch(() => {});
    }
  }

  async function fetchPlaylistText() {
    try {
      const res = await fetch(`/api/playlist?t=${Date.now()}`, { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        if (typeof data.workerProxyUrl === 'string' && data.workerProxyUrl) {
          state.workerProxyUrl = data.workerProxyUrl.replace(/\/+$/, '');
        }
        const serverFallbacks = parseProxyUrlList(data.fallbackProxyUrls || data.fallbackProxyUrl || '');
        if (serverFallbacks.length > 0) {
          state.fallbackProxyUrls = serverFallbacks;
        }
        state.serverProxyDisabled = Boolean(data.serverProxyDisabled);
        warmFallbackProxies();
        if (typeof data.playlist === 'string') return data.playlist;
      }
    } catch {
      // Fallback for static hosting without local server
    }

    warmFallbackProxies();
    const direct = await fetch(`${PLAYLIST_URL}?t=${Date.now()}`, { cache: 'no-store' });
    if (!direct.ok) {
      throw new Error(`HTTP ${direct.status}`);
    }
    return direct.text();
  }

  async function syncPlaylist() {
    if (state.isFetching) return;
    state.isFetching = true;

    try {
      const text = await fetchPlaylistText();
      state.lastSyncedAt = new Date();
      els.syncDot.className = 'live-dot ok';

      if (text !== state.rawPlaylist) {
        state.rawPlaylist = text;
        state.channels = parseM3U(text);
        state.matches = buildMatches(state.channels);

        if (state.pendingShareKey) {
          const targetKey = state.pendingShareKey;
          state.pendingShareKey = '';
          const sharedChannel = findChannelByShareKey(targetKey);
          if (sharedChannel) {
            pushNavState('home', null, null, true);
            playChannel(sharedChannel);
            return;
          }
          pushNavState('home', null, null, true);
          showToast('Shared channel is currently unavailable');
        }

        if (state.activeChannel) {
          const updatedMatch = state.channels.find(
            (c) => c.url === state.activeChannel.url || c.shareKey === state.activeChannel.shareKey
          );
          if (updatedMatch) {
            state.activeChannel = updatedMatch;
            updateNowPlayingUI(updatedMatch);
          }
        }

        render();
      }
    } catch (err) {
      if (state.channels.length === 0) {
        els.syncDot.className = 'live-dot err';
        els.channelCount.textContent = 'Load failed';
        const errEl = document.createElement('div');
        errEl.className = 'channel-empty';
        errEl.textContent = `Could not load playlist: ${err.message}`;
        els.matchGrid.replaceChildren(errEl);
      }
    } finally {
      state.isFetching = false;
    }
  }

  function startRefreshTimer() {
    setInterval(() => {
      syncPlaylist();
    }, AUTO_REFRESH_MS);
  }

  function bindEvents() {
    if (!state.pendingShareKey) {
      pushNavState('home', null, null, true);
    }
    els.proxyToggle.checked = state.useProxy;

    els.proxyToggle.addEventListener('change', () => {
      state.useProxy = els.proxyToggle.checked;
      showToast(state.useProxy ? 'Proxy enabled' : 'Proxy disabled');
      if (state.activeChannel) {
        state.proxyOverrides.set(state.activeChannel.url, state.useProxy);
        playChannel(state.activeChannel, { syncHistory: false });
      }
    });

    if (els.qualitySelect) {
      els.qualitySelect.addEventListener('change', handleQualityChange);
    }

    if (els.audioSelect) {
      els.audioSelect.addEventListener('change', handleAudioChange);
    }

    els.retryBtn.addEventListener('click', () => {
      if (state.activeChannel) playChannel(state.activeChannel, { syncHistory: false });
    });

    els.openVlcBtn.addEventListener('click', () => {
      if (state.activeChannel) openChannelInVlc(state.activeChannel);
    });

    els.overlayVlcBtn.addEventListener('click', () => {
      if (state.activeChannel) openChannelInVlc(state.activeChannel);
    });

    els.shareBtn.addEventListener('click', () => {
      copyCurrentChannelLink();
    });

    els.sidebarBackBtn.addEventListener('click', () => {
      state.selectedCategory = null;
      els.searchInput.value = '';
      renderSidebar();
    });

    els.homeBrandLink.addEventListener('click', (e) => {
      e.preventDefault();
      returnToCategoriesView();
    });

    els.topBackBtn.addEventListener('click', () => {
      handleBackNavigation();
    });

    els.backToCategoriesBtn.addEventListener('click', () => {
      returnToCategoriesView();
    });

    window.addEventListener('popstate', (event) => {
      const nav = event.state || { view: 'home', category: null, channelUrl: null };
      if (nav.view === 'home') {
        returnToCategoriesView({ keepCategory: false, syncHistory: false });
        return;
      }
      if (nav.view === 'category') {
        state.selectedCategory = nav.category;
        if (state.activeChannel) {
          returnToCategoriesView({ keepCategory: true, syncHistory: false });
        } else {
          els.browseSearch.value = '';
          render();
        }
        return;
      }
      if (nav.view === 'player' && (nav.channelUrl || nav.shareKey)) {
        const ch =
          state.channels.find((c) => c.url === nav.channelUrl) ||
          findChannelByShareKey(nav.shareKey);
        if (ch) {
          state.selectedCategory = nav.category || null;
          playChannel(ch, { syncHistory: false });
        } else {
          returnToCategoriesView({ keepCategory: true, syncHistory: false });
        }
      }
    });

    els.browseSearch.addEventListener('input', renderBrowseView);
    els.searchInput.addEventListener('input', renderSidebar);

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && state.lastSyncedAt) {
        if (Date.now() - state.lastSyncedAt.getTime() >= AUTO_REFRESH_MS) {
          syncPlaylist();
        }
      }
    });

    window.addEventListener('online', () => {
      if (state.activeChannel) {
        recoverActiveChannel('Back online. Reconnecting to live feed…');
      }
    });

    els.video.addEventListener('playing', () => {
      state.hasPlayed = true;
      state.stalledSeconds = 0;
    });

    document.addEventListener('keydown', (e) => {
      const targetInput = state.activeChannel ? els.searchInput : els.browseSearch;
      if (e.key === '/' && document.activeElement !== targetInput) {
        e.preventDefault();
        targetInput.focus();
      }
    });
  }

  bindEvents();
  startRefreshTimer();
  syncPlaylist();
})();
