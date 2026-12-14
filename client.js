/**
 * dsh-download —— 浏览器半侧（下载任务管理器）。
 *
 * 挂的界面：
 *  - conversation.composer.dock：当前对话输入框下方的实时下载条（本会话直属任务 + 外部渠道任务）；
 *  - sidebar.panellist + main：完整「下载」面板（全部任务、所属对话/子代理、外部渠道、暂停/继续/取消/重试/删除/清历史）；
 *  - tool.call.toolview（key = subagent / subagent_fork）：子代理任务条，下面直接挂着这个子代理的下载任务。
 *
 * 数据走 Host 那半侧的 /api/dsh-download/* 轮询，样式只用宿主主题 token。
 */
window.__ModuleLoader__.load({
  id: 'dsh-download',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useState } = React

    const PANEL_ID = 'download'
    const NS = 'dsh-download'
    /** 与 index.js 的 ROUTE_PREFIX 保持一致。 */
    const API = '/api/dsh-download'

    const zh = {
      'entry.label': '下载',
      title: '下载任务',
      subtitle: '模型与文件的下载进度实时显示在这里；子代理的任务挂在对应子代理任务条下面',
      emptyTitle: '还没有下载任务',
      emptyHint: '用 download_file 下载模型或文件时，这里会出现进度条和任务管理按钮',
      loading: '正在读下载任务…',
      active: '下载中',
      paused: '已暂停',
      done: '已完成',
      failed: '失败',
      cancelled: '已取消',
      pause: '暂停',
      resume: '继续',
      retry: '重试',
      cancel: '取消',
      remove: '删除',
      clearFinished: '清除已结束',
      count: '个任务',
      activeSummary: '个下载中',
      totalSpeed: '合计',
      remaining: '剩余',
      doneShort: '完成',
      failedShort: '失败',
      errPrefix: '读取进度失败',
      actionErrPrefix: '操作失败',
      resumedFrom: '续传自',
      conversation: '对话',
      mainAgent: '主会话',
      subagent: '子代理',
      delegateSubagent: '派发子代理',
      forkSubagent: '派生代理',
      dispatched: '已派',
      preparing: '准备中',
      dispatching: '派发中',
      subagentName: '子代理',
      subagentResult: '执行结果',
      subagentPrompt: '任务说明',
      panelCrash: '下载面板加载失败了',
      external: '外部渠道',
      externalNote: '由外部命令（Ollama / HuggingFace / pip 等）直接下载，只读观察；暂停或取消请到原命令操作，这里只能删除记录',
    }

    const en = {
      'entry.label': 'Downloads',
      title: 'Downloads',
      subtitle: 'Live download progress for models and files. Subagent downloads appear under their subagent task row',
      emptyTitle: 'No downloads yet',
      emptyHint: 'When a model or file is fetched with download_file, its progress and task controls show up here',
      loading: 'Reading downloads…',
      active: 'Downloading',
      paused: 'Paused',
      done: 'Done',
      failed: 'Failed',
      cancelled: 'Cancelled',
      pause: 'Pause',
      resume: 'Resume',
      retry: 'Retry',
      cancel: 'Cancel',
      remove: 'Delete',
      clearFinished: 'Clear finished',
      count: 'tasks',
      activeSummary: 'downloading',
      totalSpeed: 'total',
      remaining: 'left',
      doneShort: 'Done',
      failedShort: 'Failed',
      errPrefix: 'Could not read progress',
      actionErrPrefix: 'Action failed',
      resumedFrom: 'resumed from',
      conversation: 'Chat',
      mainAgent: 'Main',
      subagent: 'Subagent',
      delegateSubagent: 'Delegate subagent',
      forkSubagent: 'Fork subagent',
      dispatched: 'Started',
      preparing: 'Preparing',
      dispatching: 'Dispatching',
      subagentName: 'Subagent',
      subagentResult: 'Result',
      subagentPrompt: 'Task',
      panelCrash: 'The downloads panel failed to load',
      external: 'External',
      externalNote: 'Observed from an external command (Ollama / HuggingFace / pip). Pause or cancel in that command; here you can only remove the record',
    }

    const CSS = `
.dl-dock { width: min(100%, 640px); min-width: 0; box-sizing: border-box; display: flex; flex-direction: column;
  gap: 6px; padding: 7px 12px; border-radius: var(--dsw-radius-lg, 12px);
  background: var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-base)); color: var(--dsw-alias-label-primary);
  border: 1px solid var(--dsw-alias-border-l1); font-size: 12px; line-height: 18px; text-align: left; }
.dl-dock-list { display: flex; flex-direction: column; gap: 6px; max-height: 118px; overflow-y: auto; }
.dl-dock-row { display: flex; align-items: center; gap: 8px; min-width: 0; }
.dl-dock-icon { flex: none; width: 16px; height: 16px; display: grid; place-items: center; color: var(--dsw-alias-label-secondary); }
.dl-dock-icon[data-status="done"] { color: var(--dsw-alias-state-business-primary); }
.dl-dock-icon[data-status="failed"] { color: var(--dsw-alias-state-error-primary); }
.dl-dock-name { flex: 0 1 auto; max-width: 34%; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; }
.dl-dock-bar { flex: 1 1 120px; min-width: 56px; }
.dl-dock-pct { flex: none; width: 46px; text-align: right; font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-secondary); }
.dl-dock-info { flex: none; color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; white-space: nowrap; }
.dl-dock-note { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--dsw-alias-label-secondary); }
.dl-bar { position: relative; height: 4px; border-radius: 999px; background: var(--dsw-alias-border-l1); overflow: hidden; }
.dl-bar-fill { height: 100%; border-radius: 999px; background: var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary));
  transition: width .3s linear; }
.dl-bar[data-indeterminate="true"] .dl-bar-fill { width: 38%; position: absolute; left: 0;
  animation: dl-indeterminate 1.3s ease-in-out infinite alternate; transition: none; }
.dl-bar[data-status="failed"] .dl-bar-fill { background: var(--dsw-alias-state-error-primary); }
.dl-bar[data-status="cancelled"] .dl-bar-fill { background: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); }
.dl-bar[data-status="paused"] .dl-bar-fill { background: var(--dsw-alias-label-secondary); }
@keyframes dl-indeterminate { from { left: -10%; } to { left: 72%; } }
@media (prefers-reduced-motion: reduce) { .dl-bar[data-indeterminate="true"] .dl-bar-fill { animation: none; left: 31%; } }
.dl-spin { animation: dl-spin 1.2s linear infinite; transform-origin: 50% 50%; }
@keyframes dl-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .dl-spin { animation: none; } }

.dl-wrap { display: flex; flex-direction: column; height: 100%; min-height: 0;
  background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary);
  padding: 20px 24px 8px; gap: 14px; box-sizing: border-box; }
.dl-head { display: flex; align-items: baseline; gap: 12px; flex-wrap: wrap; }
.dl-title { font-size: 17px; font-weight: 600; margin: 0; }
.dl-sub { font-size: 12px; color: var(--dsw-alias-label-secondary); }
.dl-head-right { margin-left: auto; font-size: 12px; color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; }
.dl-tools { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.dl-hint { font-size: 11px; color: var(--dsw-alias-label-secondary); }
.dl-err { font-size: 12px; color: var(--dsw-alias-state-error-primary); }
.dl-btn { height: 28px; padding: 0 12px; font-size: 12px; border-radius: 8px; cursor: pointer;
  border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-2); color: inherit;
  white-space: nowrap; }
.dl-btn:hover { border-color: var(--dsw-alias-border-l2); }
.dl-btn:disabled { opacity: .45; cursor: default; }
.dl-btn--sm { height: 22px; padding: 0 8px; font-size: 11px; border-radius: 6px; }
.dl-list { flex: 1; min-height: 0; overflow: auto; display: flex; flex-direction: column; gap: 10px; padding: 2px 4px 24px; }
.dl-card { border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1);
  border-radius: 10px; padding: 12px 14px; display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.dl-card-top { display: flex; align-items: center; gap: 8px; min-width: 0; flex-wrap: wrap; }
.dl-card-icon { flex: none; width: 18px; height: 18px; display: grid; place-items: center; color: var(--dsw-alias-label-secondary); }
.dl-card-icon[data-status="done"] { color: var(--dsw-alias-state-business-primary); }
.dl-card-icon[data-status="failed"] { color: var(--dsw-alias-state-error-primary); }
.dl-name { font-size: 13px; font-weight: 600; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%; }
.dl-badge { flex: none; font-size: 11px; line-height: 16px; padding: 1px 8px; border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l1); color: var(--dsw-alias-label-secondary); }
.dl-badge[data-status="downloading"] { color: var(--dsw-alias-state-business-primary); border-color: var(--dsw-alias-state-business-primary); }
.dl-badge[data-status="done"] { color: var(--dsw-alias-state-business-primary); }
.dl-badge[data-status="failed"] { color: var(--dsw-alias-state-error-primary); border-color: var(--dsw-alias-state-error-primary); }
.dl-card-actions { margin-left: auto; flex: none; display: flex; gap: 6px; flex-wrap: wrap; justify-content: flex-end; }
.dl-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px; font-size: 12px;
  color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; }
.dl-meta strong { color: var(--dsw-alias-label-primary); font-weight: 600; }
.dl-card .dl-bar { height: 6px; }
.dl-subline { font-size: 11px; color: var(--dsw-alias-label-secondary); overflow: hidden; text-overflow: ellipsis;
  white-space: nowrap; font-variant-numeric: tabular-nums; }
.dl-owner { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; font-size: 11px; color: var(--dsw-alias-label-secondary); }
.dl-chip { display: inline-flex; align-items: center; gap: 4px; padding: 0 7px; line-height: 18px; border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); }
.dl-chip[data-subagent="true"] { color: var(--dsw-alias-label-primary); }
.dl-error { font-size: 12px; color: var(--dsw-alias-state-error-primary); overflow-wrap: anywhere; }
.dl-empty { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center;
  gap: 6px; padding: 64px 0; text-align: center; }
.dl-empty-title { font-size: 14px; font-weight: 600; }
.dl-empty-hint { font-size: 12px; color: var(--dsw-alias-label-secondary); max-width: 360px; line-height: 18px; }

.dl-subwrap { min-width: 0; padding: 2px 0; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-primary); }
.dl-subrow { display: flex; flex-direction: column; min-width: 0; }
.dl-subtoggle { display: flex; align-items: center; gap: 8px; width: 100%; min-width: 0; box-sizing: border-box;
  background: transparent; border: none; padding: 4px 0; margin: 0; color: inherit; cursor: pointer; text-align: left;
  font: inherit; font-size: 13px; line-height: 20px; border-radius: 6px; }
.dl-subtoggle:hover { background: var(--dsw-alias-interactive-bg-hover, transparent); }
.dl-sublead { flex: none; width: 16px; height: 16px; display: grid; place-items: center; color: var(--dsw-alias-label-secondary); }
.dl-subtitle { flex: none; color: var(--dsw-alias-label-secondary); }
.dl-subdesc { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; color: var(--dsw-alias-label-primary); }
.dl-substate { flex: none; margin-left: auto; font-size: 12px; color: var(--dsw-alias-label-secondary); white-space: nowrap; }
.dl-substate[data-error="true"] { color: var(--dsw-alias-state-error-primary); }
.dl-subchevron { flex: none; width: 16px; height: 16px; display: grid; place-items: center; color: var(--dsw-alias-label-secondary); }
.dl-subbody { margin: 2px 0 6px 24px; padding: 6px 10px; border-left: 2px solid var(--dsw-alias-border-l1);
  display: flex; flex-direction: column; gap: 4px; }
.dl-sublabel { font-size: 11px; color: var(--dsw-alias-label-secondary); }
.dl-subpre { margin: 0; white-space: pre-wrap; word-break: break-word; font-family: var(--dsw-font-family-code, ui-monospace, monospace);
  font-size: 12px; line-height: 18px; max-height: 220px; overflow: auto; color: var(--dsw-alias-label-secondary); }
.dl-subpre[data-error="true"] { color: var(--dsw-alias-state-error-primary); }
.dl-subdownloads { margin: 2px 0 8px 24px; display: flex; flex-direction: column; gap: 4px; }
.dl-subdl { display: flex; flex-direction: column; gap: 4px; padding: 6px 10px; border-radius: 8px;
  background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-border-l1); font-size: 12px; line-height: 18px; }
.dl-subdl-top { display: flex; align-items: center; gap: 6px; min-width: 0; flex-wrap: wrap; }
.dl-subdl-name { font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; flex: 0 1 auto; max-width: 46%; }
.dl-subdl-bar { flex: 1 1 80px; min-width: 40px; }
.dl-subdl-info { color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; white-space: nowrap; }
.dl-subdl-actions { margin-left: auto; display: flex; gap: 4px; flex: none; }
.dl-subdl-error { font-size: 11px; color: var(--dsw-alias-state-error-primary); overflow-wrap: anywhere; }
`

    const STYLE_ELEMENT_ID = 'dsh-download-styles'

    function ensureStyles() {
      if (typeof document === 'undefined') return () => {}
      if (document.getElementById(STYLE_ELEMENT_ID)) return () => {}
      const style = document.createElement('style')
      style.id = STYLE_ELEMENT_ID
      style.textContent = CSS
      document.head.appendChild(style)
      return () => {
        if (style.parentNode) style.parentNode.removeChild(style)
      }
    }

    // ------------------------------------------------------------ 格式化
    function formatBytes(n) {
      if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return '—'
      if (n < 1024) return `${n} B`
      const units = ['KB', 'MB', 'GB', 'TB']
      let value = n
      let unit = ''
      for (const u of units) {
        value /= 1024
        unit = u
        if (value < 1024) break
      }
      return `${value >= 100 ? value.toFixed(0) : value >= 10 ? value.toFixed(1) : value.toFixed(2)} ${unit}`
    }
    function formatSpeed(n) {
      if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return '—'
      return `${formatBytes(n)}/s`
    }
    function formatEta(seconds) {
      if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return '—'
      const s = Math.round(seconds)
      if (s < 60) return `${s}s`
      const m = Math.floor(s / 60)
      const rem = s % 60
      if (m < 60) return rem ? `${m}m ${rem}s` : `${m}m`
      return `${Math.floor(m / 60)}h ${m % 60}m`
    }
    function hostOf(url) {
      try {
        return new URL(url).host
      } catch {
        return ''
      }
    }
    function shortSession(id) {
      if (typeof id !== 'string' || !id) return '—'
      return id.replace(/^session-/, '').slice(0, 8)
    }
    function convLabel(task, tt) {
      if (typeof task.conversationTitle === 'string' && task.conversationTitle.trim()) return task.conversationTitle.trim()
      if (task.rootSessionId) return `${tt('conversation')} ${shortSession(task.rootSessionId)}`
      return `${tt('conversation')} ?`
    }
    function agentLabel(task, tt) {
      if (task.external) return `${tt('external')} · ${task.externalSource || 'watcher'}`
      if (task.isSubagent) return `${tt('subagent')} ${task.agentShortName || task.agentName || '?'}`
      return tt('mainAgent')
    }

    // ------------------------------------------------------------ 轮询 store
    const downloadStore = {
      tasks: [],
      error: null,
      actionError: null,
      loaded: false,
      listeners: new Set(),
      timer: null,
      inFlight: false,
      snapshot() {
        return { tasks: this.tasks, error: this.error, actionError: this.actionError, loaded: this.loaded }
      },
      emit() {
        const snap = this.snapshot()
        for (const listener of this.listeners) {
          try {
            listener(snap)
          } catch {
            /* ignore */
          }
        }
      },
      subscribe(listener) {
        this.listeners.add(listener)
        listener(this.snapshot())
        if (this.timer === null && !this.inFlight) this.schedule(0)
        return () => {
          this.listeners.delete(listener)
          if (this.listeners.size === 0) {
            if (this.timer !== null) clearTimeout(this.timer)
            this.timer = null
          }
        }
      },
      schedule(ms) {
        if (this.listeners.size === 0) return
        if (this.timer !== null) clearTimeout(this.timer)
        this.timer = setTimeout(() => {
          this.timer = null
          this.tick()
        }, ms)
      },
      async pull() {
        const response = await fetch(`${API}/tasks`, { cache: 'no-store' })
        const body = await response.json()
        if (!body || body.ok !== true) throw new Error((body && body.error) || `HTTP ${response.status}`)
        this.tasks = Array.isArray(body.tasks) ? body.tasks : []
        this.error = null
        this.loaded = true
      },
      async tick() {
        if (this.inFlight) return
        if (this.listeners.size === 0) return
        this.inFlight = true
        try {
          await this.pull()
        } catch (error) {
          this.error = error && error.message ? error.message : String(error)
        } finally {
          this.inFlight = false
          this.emit()
          const busy = this.tasks.some((t) => t.status === 'downloading')
          const hidden = typeof document !== 'undefined' && document.hidden
          this.schedule(busy ? 400 : hidden ? 3000 : 1500)
        }
      },
      async refresh() {
        try {
          await this.pull()
        } catch (error) {
          this.error = error && error.message ? error.message : String(error)
        }
        this.emit()
      },
      /** 任务管理动作：pause / resume / retry / cancel / remove / clear */
      async act(path, body) {
        let failure = null
        try {
          const response = await fetch(`${API}/${path}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body || {}),
          })
          const result = await response.json().catch(() => ({ ok: false, error: `HTTP ${response.status}` }))
          if (!result || result.ok !== true) failure = (result && result.error) || `HTTP ${response.status}`
        } catch (error) {
          failure = error && error.message ? error.message : String(error)
        }
        this.actionError = failure
        await this.refresh()
        return failure
      },
    }

    function useDownloads() {
      const [state, setState] = useState(() => downloadStore.snapshot())
      useEffect(() => downloadStore.subscribe(setState), [])
      return state
    }

    // ------------------------------------------------------------ 图标
    function DownloadIcon({ size = 20, active, status, className }) {
      if (status === 'done') {
        return h(
          'svg',
          { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, style: { display: 'block' } },
          h('circle', { cx: 12, cy: 12, r: 9, strokeWidth: 1.6 }),
          h('path', { d: 'M8 12.5l2.6 2.6L16 9.7' }),
        )
      }
      if (status === 'failed') {
        return h(
          'svg',
          { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', 'aria-hidden': true, style: { display: 'block' } },
          h('circle', { cx: 12, cy: 12, r: 9, strokeWidth: 1.6 }),
          h('path', { d: 'M9 9l6 6M15 9l-6 6' }),
        )
      }
      if (status === 'paused') {
        return h(
          'svg',
          { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', 'aria-hidden': true, style: { display: 'block' } },
          h('path', { d: 'M9 5.5v13M15 5.5v13' }),
        )
      }
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.7,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
          className: active ? className : undefined,
          style: { display: 'block', opacity: active ? 1 : 0.78 },
        },
        h('path', { d: 'M12 4v11' }),
        h('path', { d: 'M7.5 11l4.5 4.5 4.5-4.5' }),
        h('path', { d: 'M5 19.5h14' }),
      )
    }

    function AgentIcon({ size = 15 }) {
      return h(
        'svg',
        { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, style: { display: 'block' } },
        h('circle', { cx: 12, cy: 8, r: 3.2 }),
        h('path', { d: 'M5.5 19.5c.8-3.1 3.3-5 6.5-5s5.7 1.9 6.5 5' }),
      )
    }

    function ChevronIcon({ open, size = 14 }) {
      return h(
        'svg',
        { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, style: { display: 'block', transform: open ? 'rotate(180deg)' : 'none' } },
        h('path', { d: 'M6 9l6 6 6-6' }),
      )
    }

    function ProgressBar({ task }) {
      const indeterminate = task.percent == null && task.status === 'downloading'
      const pct = typeof task.percent === 'number' ? Math.max(0, Math.min(100, task.percent)) : null
      let width = 0
      if (task.status === 'done') width = 100
      else if (pct != null) width = pct
      return h(
        'div',
        {
          className: 'dl-bar',
          role: 'progressbar',
          'aria-label': task.fileName,
          'aria-valuemin': 0,
          'aria-valuemax': 100,
          'aria-valuenow': pct != null ? Math.round(pct) : undefined,
          'data-indeterminate': indeterminate ? 'true' : 'false',
          'data-status': task.status,
        },
        h('div', { className: 'dl-bar-fill', style: indeterminate ? undefined : { width: `${width}%` } }),
      )
    }

    function statusLabel(task, tt) {
      if (task.status === 'downloading') return tt('active')
      if (task.status === 'paused') return tt('paused')
      if (task.status === 'done') return tt('done')
      if (task.status === 'cancelled') return tt('cancelled')
      return tt('failed')
    }

    /** 每个任务在该状态下可用的管理动作。 */
    function actionsFor(task) {
      if (task.external) return ['remove']
      if (task.status === 'downloading') return ['pause', 'cancel']
      if (task.status === 'paused') return ['resume', 'cancel', 'remove']
      if (task.status === 'failed' || task.status === 'cancelled') return ['retry', 'remove']
      return ['remove']
    }
    function actionPath(action) {
      // resume 与 retry 底层同一个动作， Host 都认
      return action
    }

    function TaskButtons({ task, tt, small }) {
      const [busy, setBusy] = useState(null)
      const run = useCallback(
        (action) => {
          if (busy) return
          setBusy(action)
          downloadStore.act(actionPath(action), { id: task.id }).finally(() => setBusy(null))
        },
        [busy, task.id],
      )
      const cls = small ? 'dl-btn dl-btn--sm' : 'dl-btn'
      return h(
        React.Fragment,
        null,
        actionsFor(task).map((action) =>
          h(
            'button',
            {
              key: action,
              type: 'button',
              className: cls,
              disabled: Boolean(busy),
              onClick: () => run(action),
            },
            busy === action ? '…' : tt(action),
          ),
        ),
      )
    }

    // ------------------------------------------------------------ 输入框下方下载条（当前会话直属任务 + 外部渠道任务）
    function DownloadDock({ tt, sessionId }) {
      const { tasks } = useDownloads()
      const now = Date.now()
      const mine = tasks.filter((t) => t.external || (sessionId ? t.sessionId === sessionId : !t.isSubagent))
      const active = mine.filter((t) => t.status === 'downloading')
      const paused = mine.filter((t) => t.status === 'paused')
      const recent = mine.filter(
        (t) => (t.status === 'done' || t.status === 'failed') && t.finishedAt && now - Date.parse(t.finishedAt) < 6000,
      )
      const rows = [...active, ...paused, ...recent]
      if (rows.length === 0) return null
      return h(
        'div',
        { className: 'dl-dock', 'data-testid': 'download-dock', 'aria-label': tt('title') },
        h(
          'div',
          { className: 'dl-dock-list' },
          rows.map((task) => {
            const pct = task.status === 'done' ? '100%' : typeof task.percent === 'number' ? `${task.percent.toFixed(0)}%` : '—'
            return h(
              'div',
              { className: 'dl-dock-row', 'data-status': task.status, key: task.id },
              h(
                'span',
                { className: 'dl-dock-icon', 'data-status': task.status, 'aria-hidden': true },
                h(DownloadIcon, { size: 14, active: task.status === 'downloading', status: task.status, className: 'dl-spin' }),
              ),
              h('span', { className: 'dl-dock-name', title: task.dest || task.url }, task.fileName),
              task.status === 'downloading'
                ? h(
                    React.Fragment,
                    null,
                    h('div', { className: 'dl-dock-bar' }, h(ProgressBar, { task })),
                    h('span', { className: 'dl-dock-pct' }, pct),
                    h(
                      'span',
                      { className: 'dl-dock-info' },
                      task.total != null
                        ? `${formatSpeed(task.speed)}${task.eta != null ? ` · ${tt('remaining')} ${formatEta(task.eta)}` : ''}`
                        : `${formatBytes(task.downloaded)} · ${formatSpeed(task.speed)}${task.external ? ` · ${task.externalSource || tt('external')}` : ''}`,
                    ),
                  )
                : task.status === 'paused'
                  ? h(
                      React.Fragment,
                      null,
                      h('div', { className: 'dl-dock-bar' }, h(ProgressBar, { task })),
                      h('span', { className: 'dl-dock-pct' }, pct),
                      h(TaskButtons, { task, tt, small: true }),
                    )
                  : h(
                      'span',
                      { className: 'dl-dock-note', 'aria-live': 'polite' },
                      task.status === 'done'
                        ? `${tt('doneShort')} · ${formatBytes(task.downloaded)}`
                        : `${tt('failedShort')} · ${task.error || ''}`,
                    ),
            )
          }),
        ),
      )
    }

    // ------------------------------------------------------------ 下载面板（main）
    function TaskCard({ task, tt }) {
      const host = hostOf(task.url)
      const isActive = task.status === 'downloading'
      const isPaused = task.status === 'paused'
      const sizeText =
        task.total != null ? `${formatBytes(task.downloaded)} / ${formatBytes(task.total)}` : `${formatBytes(task.downloaded)}`
      return h(
        'div',
        { className: 'dl-card', 'data-status': task.status },
        h(
          'div',
          { className: 'dl-card-top' },
          h(
            'span',
            { className: 'dl-card-icon', 'data-status': task.status, 'aria-hidden': true },
            h(DownloadIcon, { size: 18, active: isActive, status: task.status, className: 'dl-spin' }),
          ),
          h('span', { className: 'dl-name', title: task.fileName }, task.fileName),
          h('span', { className: 'dl-badge', 'data-status': task.status }, statusLabel(task, tt)),
          h('span', { className: 'dl-card-actions' }, h(TaskButtons, { task, tt })),
        ),
        h(ProgressBar, { task }),
        isActive
          ? task.external
            ? h(
                'div',
                { className: 'dl-meta' },
                h('strong', null, `${tt('external')} · ${task.externalSource || ''}`),
                h('span', null, formatBytes(task.downloaded)),
                h('span', null, formatSpeed(task.speed)),
              )
            : h(
                'div',
                { className: 'dl-meta' },
                h('strong', null, typeof task.percent === 'number' ? `${task.percent.toFixed(1)}%` : '…'),
                h('span', null, sizeText),
                h('span', null, formatSpeed(task.speed)),
                task.eta != null ? h('span', null, `${tt('remaining')} ${formatEta(task.eta)}`) : null,
                task.resumedFrom > 0 ? h('span', null, `${tt('resumedFrom')} ${formatBytes(task.resumedFrom)}`) : null,
              )
          : isPaused
            ? h(
                'div',
                { className: 'dl-meta' },
                h('strong', null, typeof task.percent === 'number' ? `${task.percent.toFixed(1)}%` : tt('paused')),
                h('span', null, sizeText),
              )
            : task.status === 'done'
              ? h('div', { className: 'dl-meta' }, h('span', null, formatBytes(task.downloaded)))
              : task.error
                ? h('div', { className: 'dl-error' }, task.error)
                : null,
        h(
          'div',
          { className: 'dl-owner' },
          h(
            'span',
            { className: 'dl-chip', 'data-subagent': task.isSubagent ? 'true' : 'false', title: task.sessionId || '' },
            h(AgentIcon, { size: 12 }),
            h('span', null, agentLabel(task, tt)),
          ),
          task.external ? null : h('span', { title: task.rootSessionId || '' }, convLabel(task, tt)),
        ),
        task.external ? h('div', { className: 'dl-subline' }, tt('externalNote')) : null,
        host ? h('div', { className: 'dl-subline', title: task.url }, `${host} → ${task.dest || '…'}`) : null,
      )
    }

    function DownloadPanel({ tt }) {
      const { tasks, error, actionError, loaded } = useDownloads()
      const active = tasks.filter((t) => t.status === 'downloading')
      const clearable = tasks.filter((t) => t.status === 'done' || t.status === 'failed' || t.status === 'cancelled')
      const totalSpeed = active.reduce((sum, t) => sum + (t.speed || 0), 0)

      const onClear = useCallback(() => {
        downloadStore.act('clear', {})
      }, [])

      return h(
        'div',
        { className: 'dl-wrap' },
        h(
          'div',
          { className: 'dl-head' },
          h('h1', { className: 'dl-title' }, tt('title')),
          h('span', { className: 'dl-sub' }, tt('subtitle')),
          h(
            'span',
            { className: 'dl-head-right' },
            loaded ? `${tasks.length} ${tt('count')}${active.length ? ` · ${active.length} ${tt('activeSummary')}` : ''}` : '',
          ),
        ),
        h(
          'div',
          { className: 'dl-tools' },
          active.length ? h('span', { className: 'dl-hint' }, `${tt('totalSpeed')} ${formatSpeed(totalSpeed)}`) : h('span', { className: 'dl-hint' }, ''),
          clearable.length > 0
            ? h('button', { type: 'button', className: 'dl-btn', onClick: onClear }, `${tt('clearFinished')} (${clearable.length})`)
            : null,
          error ? h('span', { className: 'dl-err' }, `${tt('errPrefix')}：${error}`) : null,
          actionError ? h('span', { className: 'dl-err', role: 'alert' }, `${tt('actionErrPrefix')}：${actionError}`) : null,
        ),
        h(
          'div',
          { className: 'dl-list' },
          !loaded && tasks.length === 0 && !error
            ? h('div', { className: 'dl-empty' }, h('div', { className: 'dl-empty-title' }, tt('loading')))
            : tasks.length === 0
              ? h(
                  'div',
                  { className: 'dl-empty' },
                  h('div', { className: 'dl-empty-title' }, tt('emptyTitle')),
                  h('div', { className: 'dl-empty-hint' }, tt('emptyHint')),
                )
              : tasks.map((task) => h(TaskCard, { key: task.id, task, tt })),
        ),
      )
    }

    // ------------------------------------------------------------ 子代理任务条 + 它名下的下载
    function parseToolArgs(block, phase) {
      let raw = null
      if (phase === 'start') raw = block && block.argsRaw
      else if (block && block.call && typeof block.call.argsRaw === 'string') raw = block.call.argsRaw
      else if (block && typeof block.argsRaw === 'string') raw = block.argsRaw
      if (typeof raw !== 'string' || !raw.trim()) return {}
      try {
        const value = JSON.parse(raw)
        return value && typeof value === 'object' ? value : {}
      } catch {
        return {}
      }
    }

    function toolResultText(block) {
      if (!block || !Array.isArray(block.content)) return ''
      const parts = []
      for (const item of block.content) {
        if (item && item.type === 'text' && typeof item.text === 'string') parts.push(item.text)
      }
      return parts.join('\n').trim()
    }

    function SubagentDownloadRow({ task, tt }) {
      const isActive = task.status === 'downloading'
      const pct = task.status === 'done' ? '100%' : typeof task.percent === 'number' ? `${task.percent.toFixed(0)}%` : '—'
      const info = isActive
        ? `${pct} · ${task.total != null ? `${formatBytes(task.downloaded)} / ${formatBytes(task.total)}` : formatBytes(task.downloaded)} · ${formatSpeed(task.speed)}${task.eta != null ? ` · ${tt('remaining')} ${formatEta(task.eta)}` : ''}`
        : task.status === 'paused'
          ? `${tt('paused')} · ${pct} · ${formatBytes(task.downloaded)}${task.total != null ? ` / ${formatBytes(task.total)}` : ''}`
          : task.status === 'done'
            ? `${tt('done')} · ${formatBytes(task.downloaded)}`
            : `${statusLabel(task, tt)}${task.error ? ` · ${task.error}` : ''}`
      return h(
        'div',
        { className: 'dl-subdl', 'data-status': task.status, 'data-testid': 'subagent-download' },
        h(
          'div',
          { className: 'dl-subdl-top' },
          h(
            'span',
            { className: 'dl-card-icon', 'data-status': task.status, 'aria-hidden': true },
            h(DownloadIcon, { size: 14, active: isActive, status: task.status, className: 'dl-spin' }),
          ),
          h('span', { className: 'dl-subdl-name', title: task.fileName }, task.fileName),
          h('div', { className: 'dl-subdl-bar' }, h(ProgressBar, { task })),
          h('span', { className: 'dl-subdl-info' }, info),
          h('span', { className: 'dl-subdl-actions' }, h(TaskButtons, { task, tt, small: true })),
        ),
      )
    }

    function SubagentToolRow({ tt, toolName, phase, block, sessionId }) {
      const [open, setOpen] = useState(false)
      const { tasks } = useDownloads()
      const args = parseToolArgs(block, phase)
      const name = typeof args.name === 'string' ? args.name.trim() : ''
      const description =
        typeof args.description === 'string' && args.description.trim()
          ? args.description.trim().split(/\r?\n/)[0]
          : typeof args.prompt === 'string' && args.prompt.trim()
            ? args.prompt.trim().split(/\r?\n/)[0]
            : ''
      const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
      const result = phase === 'result' ? toolResultText(block) : ''
      const isError = phase === 'result' && Boolean(block && block.isError)
      const stateText = phase === 'result' ? (isError ? tt('failed') : tt('dispatched')) : phase === 'preparing' ? tt('preparing') : tt('dispatching')
      const title = toolName === 'subagent_fork' ? tt('forkSubagent') : tt('delegateSubagent')
      const mine = tasks.filter((t) => {
        if (!t.isSubagent) return false
        if (sessionId && t.rootSessionId && t.rootSessionId !== sessionId) return false
        if (!name) return false
        return t.agentShortName === name || t.agentName === name
      })
      return h(
        'div',
        { className: 'dl-subwrap', 'data-subagent-row': name || toolName },
        h(
          'div',
          { className: 'dl-subrow' },
          h(
            'button',
            {
              type: 'button',
              className: 'dl-subtoggle',
              'aria-expanded': open ? 'true' : 'false',
              onClick: () => setOpen((v) => !v),
            },
            h('span', { className: 'dl-sublead', 'aria-hidden': true }, h(AgentIcon, { size: 15 })),
            h('span', { className: 'dl-subtitle' }, title),
            description ? h('span', { className: 'dl-subdesc', title: description }, description) : null,
            h('span', { className: 'dl-substate', 'data-error': isError ? 'true' : undefined }, name ? `${name} · ${stateText}` : stateText),
            h('span', { className: 'dl-subchevron', 'aria-hidden': true }, h(ChevronIcon, { open, size: 14 })),
          ),
          open
            ? h(
                'div',
                { className: 'dl-subbody' },
                name ? h('div', { className: 'dl-subline' }, `${tt('subagentName')}：${name}`) : null,
                prompt
                  ? h(
                      React.Fragment,
                      null,
                      h('div', { className: 'dl-sublabel' }, tt('subagentPrompt')),
                      h('pre', { className: 'dl-subpre' }, prompt),
                    )
                  : null,
                result
                  ? h(
                      React.Fragment,
                      null,
                      h('div', { className: 'dl-sublabel' }, tt('subagentResult')),
                      h('pre', { className: 'dl-subpre', 'data-error': isError ? 'true' : undefined }, result),
                    )
                  : null,
                !prompt && !result ? h('div', { className: 'dl-sublabel' }, '—') : null,
              )
            : null,
        ),
        mine.length > 0
          ? h(
              'div',
              { className: 'dl-subdownloads', 'data-testid': 'subagent-downloads' },
              mine.map((task) => h(SubagentDownloadRow, { key: task.id, task, tt })),
            )
          : null,
      )
    }

    // ------------------------------------------------------------ download_file 工具行（当前对话里直接看到进度）
    function DownloadToolRow({ tt, phase, block, sessionId }) {
      const [open, setOpen] = useState(false)
      const { tasks } = useDownloads()
      const args = parseToolArgs(block, phase)
      const result = phase === 'result' ? toolResultText(block) : ''
      const isError = phase === 'result' && Boolean(block && block.isError)
      const idMatch = /任务 id[：:]\s*([0-9a-f-]{36})/i.exec(result)
      let task = idMatch ? tasks.find((t) => t.id === idMatch[1]) : null
      if (!task && typeof args.fileName === 'string') {
        task = tasks.find((t) => t.fileName === args.fileName && (!sessionId || t.sessionId === sessionId))
      }
      if (!task && typeof args.url === 'string') {
        task = tasks.find((t) => t.url === args.url && (!sessionId || t.sessionId === sessionId))
      }
      const displayName =
        typeof args.fileName === 'string' && args.fileName
          ? args.fileName
          : typeof args.url === 'string' && args.url
            ? args.url.split('/').filter(Boolean).pop() || args.url
            : 'download_file'
      const running = phase !== 'result'
      const stateText = running ? tt('active') : task ? statusLabel(task, tt) : isError ? tt('failed') : tt('done')
      return h(
        'div',
        { className: 'dl-subwrap', 'data-download-tool-row': 'download_file' },
        h(
          'div',
          { className: 'dl-subrow' },
          h(
            'button',
            {
              type: 'button',
              className: 'dl-subtoggle',
              'aria-expanded': open ? 'true' : 'false',
              onClick: () => setOpen((v) => !v),
            },
            h(
              'span',
              { className: 'dl-sublead', 'aria-hidden': true },
              h(DownloadIcon, { size: 15, status: running ? 'downloading' : task ? task.status : isError ? 'failed' : 'done', active: running, className: 'dl-spin' }),
            ),
            h('span', { className: 'dl-subtitle' }, 'download_file'),
            h('span', { className: 'dl-subdesc', title: typeof args.url === 'string' ? args.url : '' }, displayName),
            h('span', { className: 'dl-substate', 'data-error': isError ? 'true' : undefined }, stateText),
            h('span', { className: 'dl-subchevron', 'aria-hidden': true }, h(ChevronIcon, { open, size: 14 })),
          ),
          open
            ? h(
                'div',
                { className: 'dl-subbody' },
                typeof args.url === 'string' ? h('div', { className: 'dl-subline', title: args.url }, args.url) : null,
                result ? h('pre', { className: 'dl-subpre', 'data-error': isError ? 'true' : undefined }, result) : null,
                !args.url && !result ? h('div', { className: 'dl-sublabel' }, '—') : null,
              )
            : null,
        ),
        task ? h('div', { className: 'dl-subdownloads' }, h(SubagentDownloadRow, { task, tt })) : null,
      )
    }

    /** 组件万一炸了，别把整个面板拖成白屏。 */
    class Boundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { failed: false }
      }
      static getDerivedStateFromError() {
        return { failed: true }
      }
      render() {
        if (this.state.failed) {
          return h('div', { className: 'dl-wrap' }, h('div', { className: 'dl-empty' }, h('div', { className: 'dl-empty-title' }, this.props.title || '加载失败')))
        }
        return this.props.children
      }
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(ensureStyles, 'dsh-download: styles')

        ctx.effect(() => {
          try {
            return ctx.locale.register(NS, { zh, en })
          } catch {
            return () => {}
          }
        }, 'dsh-download: dictionaries')

        let tt
        try {
          tt = ctx.locale.bind(NS)
        } catch {
          tt = (key) => zh[key] ?? key
        }

        ctx.slots.inject('conversation.composer.dock', () =>
          ctx.slots.register(
            {
              name: 'conversation.composer.dock',
              id: 'dsh-download-dock',
              order: 20,
            },
            (props) => h(DownloadDock, { tt, sessionId: props && props.sessionId }),
          ),
        )

        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            {
              name: 'sidebar.panellist',
              id: PANEL_ID,
              order: 36,
              label: () => tt('entry.label'),
            },
            DownloadIcon,
          ),
        )

        ctx.slots.inject('main', () =>
          ctx.slots.register(
            {
              name: 'main',
              key: PANEL_ID,
            },
            () => h(Boundary, { title: zh.panelCrash }, h(DownloadPanel, { tt })),
          ),
        )

        // 子代理任务条：接管 subagent / subagent_fork 两个工具调用的显示，在条下面挂该子代理的下载任务。
        // priority 比聊天里现有的派发卡片（-10）更低，才能盖在它上面；不显示下载时条本身也保留标题/描述/可展开详情。
        for (const key of ['subagent', 'subagent_fork']) {
          ctx.slots.inject('tool.call.toolview', () =>
            ctx.slots.register(
              {
                name: 'tool.call.toolview',
                key,
                priority: -20,
              },
              (props) =>
                h(
                  Boundary,
                  { title: props && props.toolName ? props.toolName : key },
                  h(SubagentToolRow, {
                    tt,
                    toolName: (props && (props.toolName || (props.block && props.block.name))) || key,
                    phase: (props && props.phase) || 'preparing',
                    block: props && props.block,
                    sessionId: props && props.sessionId,
                  }),
                ),
            ),
          )
        }

        // 当前对话直接调 download_file 时，工具行本身也显示进度和管理按钮。
        ctx.slots.inject('tool.call.toolview', () =>
          ctx.slots.register(
            {
              name: 'tool.call.toolview',
              key: 'download_file',
            },
            (props) =>
              h(
                Boundary,
                { title: 'download_file' },
                h(DownloadToolRow, {
                  tt,
                  phase: (props && props.phase) || 'preparing',
                  block: props && props.block,
                  sessionId: props && props.sessionId,
                }),
              ),
          ),
        )
      },
    }
  },
})
