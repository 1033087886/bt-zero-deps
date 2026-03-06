(function () {
  'use strict';

  const state = {
    tasks: [],
    selectedId: null,
    selectedTask: null,
    refreshInFlight: false,
    deleteInFlight: false,
  };

  const els = {
    createForm: document.getElementById('createForm'),
    magnetBlock: document.getElementById('magnetBlock'),
    torrentBlock: document.getElementById('torrentBlock'),
    magnetInput: document.getElementById('magnetInput'),
    torrentInput: document.getElementById('torrentInput'),
    outDirInput: document.getElementById('outDirInput'),
    autoStartInput: document.getElementById('autoStartInput'),
    preferIpv6Input: document.getElementById('preferIpv6Input'),
    createError: document.getElementById('createError'),
    createBtn: document.getElementById('createBtn'),

    refreshBtn: document.getElementById('refreshBtn'),
    taskList: document.getElementById('taskList'),

    emptyDetail: document.getElementById('emptyDetail'),
    detailContent: document.getElementById('detailContent'),
    metricCards: document.getElementById('metricCards'),
    fileList: document.getElementById('fileList'),
    outputDir: document.getElementById('outputDir'),
    logBox: document.getElementById('logBox'),
    detailError: document.getElementById('detailError'),

    startBtn: document.getElementById('startBtn'),
    stopBtn: document.getElementById('stopBtn'),
    resumeBtn: document.getElementById('resumeBtn'),
    deleteBtn: document.getElementById('deleteBtn'),

    deleteModal: document.getElementById('deleteModal'),
    deleteModalText: document.getElementById('deleteModalText'),
    deleteCancelBtn: document.getElementById('deleteCancelBtn'),
    deleteTaskOnlyBtn: document.getElementById('deleteTaskOnlyBtn'),
    deleteTaskAndFilesBtn: document.getElementById('deleteTaskAndFilesBtn'),
  };

  function formatBytes(bytes) {
    const n = Number(bytes || 0);
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let value = n;
    let unit = 0;

    while (value >= 1024 && unit < units.length - 1) {
      value /= 1024;
      unit += 1;
    }

    const text = value < 10 && unit > 0 ? value.toFixed(1) : Math.round(value).toString();
    return `${text}${units[unit]}`;
  }

  function formatPercent(value) {
    const n = Number(value || 0);
    return `${Math.max(0, Math.min(100, n)).toFixed(2)}%`;
  }

  function formatState(stateText) {
    return String(stateText || 'idle');
  }

  function formatCounts(input) {
    if (!input || typeof input !== 'object') return '-';
    const entries = Object.entries(input)
      .filter((entry) => Number(entry[1]) > 0)
      .sort((a, b) => Number(b[1]) - Number(a[1]));
    if (entries.length === 0) return '-';
    return entries.map((entry) => `${entry[0]}:${entry[1]}`).join(', ');
  }

  function formatPeer(peer) {
    if (!peer || typeof peer !== 'object') return '-';
    const ip = String(peer.ip || '');
    const port = Number(peer.port || 0);
    if (!ip || !port) return '-';

    const address = ip.includes(':') ? `[${ip}]:${port}` : `${ip}:${port}`;
    const source = peer.source ? ` src=${peer.source}` : '';
    const family = peer.family ? ` fam=${peer.family}` : '';
    const transport = peer.transport ? ` tr=${peer.transport}` : '';
    return `${address}${source}${family}${transport}`;
  }

  async function apiFetch(path, options) {
    const response = await fetch(path, options);
    let payload = {};
    try {
      payload = await response.json();
    } catch (_) {
      payload = {};
    }

    if (!response.ok) {
      throw new Error(payload.error || `HTTP ${response.status}`);
    }

    return payload;
  }

  function arrayBufferToBase64(arrayBuffer) {
    const bytes = new Uint8Array(arrayBuffer);
    const chunkSize = 0x8000;
    let binary = '';

    for (let i = 0; i < bytes.length; i += chunkSize) {
      const slice = bytes.subarray(i, i + chunkSize);
      binary += String.fromCharCode.apply(null, slice);
    }

    return btoa(binary);
  }

  function getSelectedInputMode() {
    const checked = document.querySelector('input[name="inputMode"]:checked');
    return checked ? checked.value : 'magnet';
  }

  function syncMode() {
    const mode = getSelectedInputMode();
    if (mode === 'magnet') {
      els.magnetBlock.classList.remove('hidden');
      els.torrentBlock.classList.add('hidden');
    } else {
      els.magnetBlock.classList.add('hidden');
      els.torrentBlock.classList.remove('hidden');
    }
  }

  function renderTaskList() {
    const tasks = state.tasks;
    els.taskList.innerHTML = '';

    if (!tasks || tasks.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'muted';
      empty.textContent = 'No tasks yet.';
      els.taskList.appendChild(empty);
      return;
    }

    for (const task of tasks) {
      const item = document.createElement('div');
      item.className = 'task';
      if (task.id === state.selectedId) {
        item.classList.add('active');
      }

      const progress = task.progress || {};
      const percent = Number(progress.percent || 0);
      const speed = Number(progress.speedBytes || 0);
      const title = task.torrentName || task.infoHashHex || task.id;

      item.innerHTML = `
        <div class="title">${escapeHtml(title)}</div>
        <div class="row">
          <span class="state-${escapeHtml(task.state)}">${escapeHtml(formatState(task.state))}</span>
          <span>${escapeHtml(formatPercent(percent))}</span>
        </div>
        <div class="row">
          <span>${escapeHtml(formatBytes(progress.visibleDone || 0))} / ${escapeHtml(formatBytes(progress.totalLength || 0))}</span>
          <span>${escapeHtml(formatBytes(speed))}/s</span>
        </div>
        <div class="progress"><div style="width:${Math.max(0, Math.min(100, percent))}%"></div></div>
      `;

      item.addEventListener('click', () => {
        state.selectedId = task.id;
        refreshAll(false).catch(showGlobalError);
      });

      els.taskList.appendChild(item);
    }
  }

  function metricCard(key, value) {
    return `<div class="metric"><div class="k">${escapeHtml(key)}</div><div class="v">${escapeHtml(value)}</div></div>`;
  }

  function renderDetail() {
    const task = state.selectedTask;
    if (!task) {
      els.emptyDetail.classList.remove('hidden');
      els.detailContent.classList.add('hidden');
      els.startBtn.disabled = true;
      els.stopBtn.disabled = true;
      els.resumeBtn.disabled = true;
      els.deleteBtn.disabled = true;
      closeDeleteModal();
      return;
    }

    els.emptyDetail.classList.add('hidden');
    els.detailContent.classList.remove('hidden');

    const status = task.status || {};
    const metrics = [
      metricCard('State', formatState(task.state)),
      metricCard('Progress', formatPercent(status.percent || 0)),
      metricCard('Speed', `${formatBytes(status.speedBytes || 0)}/s`),
      metricCard('Peers', `${status.peersSucceeded || 0} / ${status.peersTried || 0}`),
      metricCard('Active Peers', `${status.activeDownloadPeers || 0}`),
      metricCard('Effective Peers', `${status.effectivePeers || 0}`),
      metricCard('Penalized Peers', `${status.penalizedPeers || 0}`),
      metricCard('Known Peers', `${status.peersKnown || 0}`),
      metricCard('Pieces', `${status.completedPieces || 0} / ${status.pieceCount || 0}`),
      metricCard('Downloaded', `${formatBytes(status.visibleDone || 0)} / ${formatBytes(status.totalLength || 0)}`),
      metricCard('Verified/Inflight', `${formatBytes(status.verifiedBytes || 0)} / ${formatBytes(status.inflightBytes || 0)}`),
      metricCard('Inflight Req', `${status.inflightRequests || 0} (max ${status.maxInflightRequests || 0})`),
      metricCard('Pipeline Depth', `${status.pipelineDepth || 0}`),
      metricCard('uTP Reachable', `${status.utpReachable || 0} / ${status.utpProbed || 0}`),
      metricCard('Mode', status.transportMode || '-'),
      metricCard('Prefer IPv6', status.runtimePreferIpv6 ? 'yes' : 'no'),
      metricCard('Task Prefer IPv6', task.preferIpv6 ? 'yes' : 'no'),
      metricCard('Metadata Stage', status.metadataStage || '-'),
      metricCard('Metadata Strategy', status.metadataStrategy || '-'),
      metricCard('Metadata Tried', `${status.metadataPeersTried || 0} / ${status.peersKnown || 0}`),
      metricCard('Current Transport', status.currentTransport || '-'),
      metricCard('Current Peer', formatPeer(status.currentPeer)),
      metricCard('Last Success', formatPeer(status.lastSuccessfulPeer)),
      metricCard('Known Sources', formatCounts(status.peerInventoryBySource)),
      metricCard('Known Families', formatCounts(status.peerInventoryByFamily)),
      metricCard('Attempt Families', formatCounts(status.peerAttemptsByFamily)),
      metricCard('Success Families', formatCounts(status.peerSuccessByFamily)),
      metricCard('Active Families', formatCounts(status.peerActiveByFamily)),
      metricCard('Connected Families', formatCounts(status.peerConnectedByFamily)),
      metricCard('Transport Attempts', formatCounts(status.transportAttempts)),
      metricCard('Transport Success', formatCounts(status.transportSuccess)),
      metricCard('Peer Pipelines', formatCounts(status.activePeerPipelines)),
    ];

    els.metricCards.innerHTML = metrics.join('');

    const files = task.meta && Array.isArray(task.meta.files) ? task.meta.files : [];
    if (files.length === 0) {
      els.fileList.innerHTML = '<div class="muted">No file list yet.</div>';
    } else {
      els.fileList.innerHTML = files.map((entry) => {
        const filePath = Array.isArray(entry.pathParts) ? entry.pathParts.join('/') : '(unknown)';
        return `<div class="file-row"><span>${escapeHtml(filePath)}</span><span>${escapeHtml(formatBytes(entry.length || 0))}</span></div>`;
      }).join('');
    }

    els.outputDir.textContent = task.outDir || '';

    const logs = Array.isArray(task.logs) ? task.logs : [];
    els.logBox.textContent = logs.map((entry) => `[${entry.at}] ${entry.line}`).join('\n');

    const errorText = task.error || (status ? status.error : '') || '';
    els.detailError.textContent = errorText;

    els.startBtn.disabled = !task.canStart;
    els.stopBtn.disabled = !task.canStop;
    els.resumeBtn.disabled = !task.canResume;
    els.deleteBtn.disabled = !task.canDelete;
    if (!task.canDelete && !els.deleteModal.classList.contains('hidden')) {
      closeDeleteModal();
    }
  }

  function escapeHtml(input) {
    return String(input || '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[c]));
  }

  function showCreateError(message) {
    els.createError.textContent = message || '';
  }

  function showGlobalError(err) {
    const message = err && err.message ? err.message : String(err || 'Unknown error');
    els.detailError.textContent = message;
  }

  function setDeleteButtonsDisabled(disabled) {
    const value = Boolean(disabled);
    els.deleteCancelBtn.disabled = value;
    els.deleteTaskOnlyBtn.disabled = value;
    els.deleteTaskAndFilesBtn.disabled = value;
  }

  function closeDeleteModal() {
    els.deleteModal.classList.add('hidden');
    state.deleteInFlight = false;
    setDeleteButtonsDisabled(false);
  }

  function openDeleteModal() {
    const task = state.selectedTask;
    if (!task || !task.canDelete) return;

    const title = task.torrentName || task.infoHashHex || task.id;
    const stateText = formatState(task.state);
    const stopThenDelete = task.state === 'running' || task.state === 'stopping';
    els.deleteModalText.textContent = stopThenDelete
      ? `Delete "${title}" (state: ${stateText}). This will stop the task first, then continue delete automatically. Choose whether local files should be removed.`
      : `Delete "${title}" (state: ${stateText}). Choose whether local files should be removed.`;
    els.deleteModal.classList.remove('hidden');
    setDeleteButtonsDisabled(false);
  }

  async function refreshAll(includeLoading) {
    if (state.refreshInFlight) return;
    state.refreshInFlight = true;

    if (includeLoading) {
      els.refreshBtn.disabled = true;
      els.refreshBtn.textContent = 'Refreshing...';
    }

    try {
      const listPayload = await apiFetch('/api/tasks', {
        method: 'GET',
      });
      state.tasks = Array.isArray(listPayload.tasks) ? listPayload.tasks : [];

      if (state.selectedId && !state.tasks.some((task) => task.id === state.selectedId)) {
        state.selectedId = null;
      }
      if (!state.selectedId && state.tasks.length > 0) {
        state.selectedId = state.tasks[0].id;
      }

      renderTaskList();

      if (state.selectedId) {
        const detailPayload = await apiFetch(`/api/tasks/${encodeURIComponent(state.selectedId)}`, {
          method: 'GET',
        });
        state.selectedTask = detailPayload.task || null;
      } else {
        state.selectedTask = null;
      }

      renderDetail();
    } finally {
      state.refreshInFlight = false;
      if (includeLoading) {
        els.refreshBtn.disabled = false;
        els.refreshBtn.textContent = 'Refresh';
      }
    }
  }

  async function handleCreateSubmit(event) {
    event.preventDefault();
    showCreateError('');

    const mode = getSelectedInputMode();
    const outDir = els.outDirInput.value.trim();
    const autoStart = Boolean(els.autoStartInput.checked);
    const preferIpv6 = Boolean(els.preferIpv6Input && els.preferIpv6Input.checked);

    els.createBtn.disabled = true;
    els.createBtn.textContent = 'Creating...';

    try {
      let payload;

      if (mode === 'magnet') {
        const magnet = els.magnetInput.value.trim();
        if (!magnet) {
          throw new Error('Magnet URI is required');
        }

        payload = {
          magnet,
          outDir,
          autoStart,
          preferIpv6,
        };
      } else {
        const file = els.torrentInput.files && els.torrentInput.files[0];
        if (!file) {
          throw new Error('Please choose a .torrent file');
        }

        const arrayBuffer = await file.arrayBuffer();
        payload = {
          torrentName: file.name,
          torrentBase64: arrayBufferToBase64(arrayBuffer),
          outDir,
          autoStart,
          preferIpv6,
        };
      }

      const created = await apiFetch('/api/tasks', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });

      if (created.task && created.task.id) {
        state.selectedId = created.task.id;
      }

      if (mode === 'torrent') {
        els.torrentInput.value = '';
      }

      await refreshAll(true);
    } catch (err) {
      showCreateError(err.message || String(err));
    } finally {
      els.createBtn.disabled = false;
      els.createBtn.textContent = 'Create Task';
    }
  }

  async function handleTaskAction(action) {
    if (!state.selectedId) return;

    try {
      await apiFetch(`/api/tasks/${encodeURIComponent(state.selectedId)}/${action}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: '{}',
      });
      await refreshAll(true);
    } catch (err) {
      showGlobalError(err);
    }
  }

  async function handleDeleteTask(deleteFiles) {
    if (!state.selectedId || state.deleteInFlight) return;
    state.deleteInFlight = true;
    setDeleteButtonsDisabled(true);

    const deletingTaskId = state.selectedId;
    try {
      await apiFetch(`/api/tasks/${encodeURIComponent(deletingTaskId)}`, {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          deleteFiles: Boolean(deleteFiles),
        }),
      });

      closeDeleteModal();
      if (state.selectedId === deletingTaskId) {
        state.selectedId = null;
      }
      await refreshAll(true);
    } catch (err) {
      state.deleteInFlight = false;
      setDeleteButtonsDisabled(false);
      showGlobalError(err);
    }
  }

  function wireEvents() {
    document.querySelectorAll('input[name="inputMode"]').forEach((el) => {
      el.addEventListener('change', syncMode);
    });

    els.createForm.addEventListener('submit', handleCreateSubmit);
    els.refreshBtn.addEventListener('click', () => {
      refreshAll(true).catch(showGlobalError);
    });

    els.startBtn.addEventListener('click', () => {
      handleTaskAction('start');
    });
    els.stopBtn.addEventListener('click', () => {
      handleTaskAction('stop');
    });
    els.resumeBtn.addEventListener('click', () => {
      handleTaskAction('resume');
    });
    els.deleteBtn.addEventListener('click', () => {
      openDeleteModal();
    });

    els.deleteCancelBtn.addEventListener('click', () => {
      closeDeleteModal();
    });
    els.deleteTaskOnlyBtn.addEventListener('click', () => {
      handleDeleteTask(false);
    });
    els.deleteTaskAndFilesBtn.addEventListener('click', () => {
      handleDeleteTask(true);
    });
    els.deleteModal.addEventListener('click', (event) => {
      if (event.target === els.deleteModal && !state.deleteInFlight) {
        closeDeleteModal();
      }
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !els.deleteModal.classList.contains('hidden') && !state.deleteInFlight) {
        closeDeleteModal();
      }
    });
  }

  function main() {
    wireEvents();
    syncMode();

    refreshAll(true).catch(showGlobalError);
    setInterval(() => {
      refreshAll(false).catch(showGlobalError);
    }, 2000);
  }

  main();
})();
