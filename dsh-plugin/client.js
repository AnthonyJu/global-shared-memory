window.__ModuleLoader__.load({
  id: 'dsh-plugin-shared-memory',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback, useRef } = React

    const NS = 'shared-memory-panel'
    const PANEL_ID = 'shared-memory'
    const TYPES = ['user', 'feedback', 'project', 'reference']

    // 面板文案。宿主 locale 服务若可用会覆盖，这里作兜底（中文优先）。
    const DICT = {
      zh: {
        button: '共享记忆', title: '共享记忆', search: '搜索…', refresh: '刷新',
        pin: '钉住', unpin: '取消钉住', archive: '归档', unarchive: '取消归档',
        pinnedTag: '常驻', archivedTag: '已归档', showArchived: '含归档',
        global: '全局', projects: '项目', loading: '加载中…',
        empty: '还没有记忆', emptyHint: '对话里值得留下的事实会自动提取到这里。',
        noMatch: '没有匹配的条目。', pick: '选一条记忆查看正文。',
        edit: '编辑', del: '删除', save: '保存', saving: '保存中…', cancel: '取消',
        confirmDel: '确认删除', deleting: '删除中…', delHint: '正文会移入 trash，可恢复',
        saved: '已保存', deleted: '已删除，正文在 trash 里',
        desc: '描述', type: '类型', body: '正文', unlabeled: '（未命名项目）',
        scopes: '作用域', entries: '条目', purge: '删除项目', purgeConfirm: '将删除',
        brokenTag: '断链', orphanTag: '孤儿', onlyIssues: '只看问题',
      },
      en: {
        button: 'Shared memory', title: 'Shared memory', search: 'Search…', refresh: 'Refresh',
        pin: 'Pin', unpin: 'Unpin', archive: 'Archive', unarchive: 'Unarchive',
        pinnedTag: 'pinned', archivedTag: 'archived', showArchived: 'Archived',
        global: 'Global', projects: 'Projects', loading: 'Loading…',
        empty: 'No memory yet', emptyHint: 'Facts worth keeping are extracted automatically.',
        noMatch: 'No matching entry.', pick: 'Pick an entry to read it.',
        edit: 'Edit', del: 'Delete', save: 'Save', saving: 'Saving…', cancel: 'Cancel',
        confirmDel: 'Delete', deleting: 'Deleting…', delHint: 'The body moves to trash and can be restored',
        saved: 'Saved', deleted: 'Deleted; body is in trash',
        desc: 'Description', type: 'Type', body: 'Body', unlabeled: '(unnamed project)',
        scopes: 'Scopes', entries: 'Entries', purge: 'Delete project', purgeConfirm: 'Will delete',
        brokenTag: 'broken', orphanTag: 'orphan', onlyIssues: 'Issues only',
      },
    }
    const t = DICT.zh

    /** 样式表：宿主主题 token + sm- 前缀，只注入一次。 */
    const CSS = `
/* 强调色用 --dsw-alias-state-business-primary（DeepSeek 蓝 #4176e6）；
   --dsw-alias-brand-primary 在本主题里是中性色（近黑/近白），拿它当蓝色会显示成灰。 */
.sm-page{display:flex;height:100%;min-height:0;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-size:14px}
/* 行元素是 width:100% 又带左右内边距，不设 border-box 会溢出容器：计数被滚动条盖住、类型标签被裁掉 */
.sm-page,.sm-page *{box-sizing:border-box}
.sm-rail{flex:0 0 280px;display:flex;flex-direction:column;min-height:0;background:color-mix(in srgb,var(--dsw-alias-state-business-primary, #4176e6) 4%,var(--dsw-alias-bg-base));border-right:1px solid var(--dsw-alias-border-l1)}
.sm-rail-head{flex:none;display:flex;align-items:center;justify-content:space-between;gap:10px;padding:18px 16px 12px}
.sm-rail-title{font-size:11.5px;font-weight:600;letter-spacing:.6px;text-transform:uppercase;color:var(--dsw-alias-label-tertiary)}
.sm-rail-scroll{flex:1;overflow-y:auto;scrollbar-gutter:stable;padding:4px 10px 20px}
.sm-group{padding:16px 8px 8px;font-size:11.5px;letter-spacing:.4px;color:var(--dsw-alias-label-tertiary)}
.sm-row{position:relative;display:flex;align-items:center;gap:8px;width:100%;padding:10px 14px 10px 12px;margin-bottom:3px;border:none;border-radius:8px;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer;transition:background .15s ease}
.sm-row:hover{background:color-mix(in srgb,var(--dsw-alias-state-business-primary, #4176e6) 9%,transparent)}
.sm-row[data-active="true"]{background:color-mix(in srgb,var(--dsw-alias-state-business-primary, #4176e6) 16%,transparent);box-shadow:inset 2px 0 0 var(--dsw-alias-state-business-primary, #4176e6)}
.sm-row[data-active="true"] .sm-row-name{font-weight:600;color:var(--dsw-alias-state-business-primary, #4176e6)}
.sm-row-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:14px}
.sm-row-count{font-size:12.5px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}
.sm-row-tail{flex:none;display:flex;align-items:center;justify-content:flex-end;width:44px;min-height:26px}
.sm-icon-btn{display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;padding:0;border:1px solid transparent;border-radius:6px;background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer}
.sm-icon-btn:hover{color:var(--dsw-alias-state-error-primary);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 12%,transparent)}
.sm-right{flex:1;display:flex;flex-direction:column;min-width:0;min-height:0}
.sm-list{flex:0 0 auto;display:flex;flex-direction:column;max-height:46%;min-height:176px;border-bottom:1px solid var(--dsw-alias-border-l1)}
.sm-list-head{flex:none;display:flex;align-items:center;gap:10px;padding:14px 16px 12px;border-bottom:1px solid var(--dsw-alias-border-l1)}
.sm-list-title{flex:none;font-size:11.5px;letter-spacing:.4px;color:var(--dsw-alias-label-tertiary);white-space:nowrap}
.sm-search{flex:1;min-width:110px;padding:8px 11px;border:1px solid var(--dsw-alias-border-l1);border-radius:7px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:13.5px;outline:none}
.sm-search:focus{border-color:var(--dsw-alias-state-business-primary, #4176e6);box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-state-business-primary, #4176e6) 22%,transparent)}
.sm-list-scroll{flex:1;overflow-y:auto;scrollbar-gutter:stable;padding:8px 10px 12px}
.sm-item{display:block;width:100%;padding:11px 13px;margin-bottom:3px;border:none;border-radius:8px;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer;transition:background .15s ease}
.sm-item:hover{background:color-mix(in srgb,var(--dsw-alias-state-business-primary, #4176e6) 8%,transparent)}
.sm-item[data-active="true"]{background:color-mix(in srgb,var(--dsw-alias-state-business-primary, #4176e6) 14%,transparent);box-shadow:inset 2px 0 0 var(--dsw-alias-state-business-primary, #4176e6)}
.sm-item-top{display:flex;align-items:center;gap:8px;min-width:0}
.sm-item-slug{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:14px;font-weight:500}
.sm-item[data-active="true"] .sm-item-slug{color:var(--dsw-alias-state-business-primary, #4176e6)}
.sm-item[data-archived="true"]{opacity:.55}
.sm-item-flag{flex:none;padding:0 6px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);font-size:10px;line-height:1.6;color:var(--dsw-alias-label-tertiary)}
.sm-item-issue{flex:none;padding:0 6px;border-radius:999px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary) 40%,transparent);font-size:10px;line-height:1.6;color:var(--dsw-alias-state-error-primary)}
.sm-btn[data-active="true"]{border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-state-business-primary)}
.sm-item-type{flex:none;padding:1px 8px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-business-primary, #4176e6) 32%,transparent);border-radius:999px;background:transparent;color:var(--dsw-alias-state-business-primary, #4176e6);font-size:10.5px;line-height:1.7;letter-spacing:0;text-transform:none}
.sm-item-desc{margin-top:4px;font-size:12.5px;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sm-detail{flex:1;display:flex;flex-direction:column;min-height:0}
.sm-dhead{flex:none;display:flex;align-items:flex-start;gap:12px;padding:20px 26px 14px;border-bottom:1px solid var(--dsw-alias-border-l1)}
.sm-dtitle{flex:1;min-width:0;font-size:17px;font-weight:600;line-height:1.4;overflow-wrap:anywhere}
.sm-dmeta{display:flex;align-items:center;gap:8px;margin-top:6px;font-size:12.5px;color:var(--dsw-alias-label-tertiary);white-space:nowrap}
.sm-dot{flex:none;width:3px;height:3px;border-radius:50%;background:color-mix(in srgb,var(--dsw-alias-state-business-primary, #4176e6) 55%,transparent)}
.sm-dmeta-time{flex:none;white-space:nowrap}
.sm-ddesc{margin-top:5px;font-size:12.5px;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:72ch}
.sm-actions{flex:none;display:flex;align-items:center;gap:8px;margin-left:auto}
.sm-dbody{flex:1;overflow-y:auto;scrollbar-gutter:stable;padding:22px 26px 48px}
.sm-text{margin:0;white-space:pre-wrap;word-break:break-word;font-size:14.5px;line-height:1.85;max-width:72ch}
.sm-link{display:inline;padding:0 1px;border:none;background:none;color:var(--dsw-alias-state-business-primary, #4176e6);font:inherit;cursor:pointer;text-decoration:underline dotted}
.sm-link:hover{text-decoration:underline}
.sm-hint{padding:26px 18px;font-size:13.5px;color:var(--dsw-alias-label-tertiary)}
.sm-ov-title{font-size:15px;font-weight:600}
.sm-ov-sub{margin-top:5px;font-size:12.5px;color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere}
.sm-stats{display:flex;flex-wrap:wrap;gap:30px;margin-top:20px}
.sm-stat-v{font-size:20px;font-weight:600;font-variant-numeric:tabular-nums;color:var(--dsw-alias-state-business-primary, #4176e6)}
.sm-stat-l{margin-top:2px;font-size:11.5px;color:var(--dsw-alias-label-tertiary)}
.sm-recent{margin-top:22px}
.sm-recent-t{margin-bottom:6px;font-size:11.5px;color:var(--dsw-alias-label-tertiary);letter-spacing:.4px}
.sm-recent-item{display:block;width:100%;padding:7px 9px;margin-bottom:2px;border:none;border-radius:7px;background:transparent;color:inherit;font:inherit;font-size:13.5px;text-align:left;cursor:pointer;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sm-recent-item:hover{background:color-mix(in srgb,var(--dsw-alias-state-business-primary, #4176e6) 9%,transparent);color:var(--dsw-alias-state-business-primary, #4176e6)}
.sm-btn{padding:6px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:7px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12.5px;white-space:nowrap;cursor:pointer;transition:background .15s ease,border-color .15s ease}
.sm-btn:hover{border-color:var(--dsw-alias-state-business-primary, #4176e6);color:var(--dsw-alias-state-business-primary, #4176e6)}
.sm-btn-primary{border-color:transparent;background:var(--dsw-alias-state-business-primary, #4176e6);color:var(--dsw-alias-label-primary-foreground)}
.sm-btn-primary:hover{background:color-mix(in srgb,var(--dsw-alias-state-business-primary, #4176e6) 82%,black);color:var(--dsw-alias-label-primary-foreground)}
.sm-btn-danger{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 45%,transparent);color:var(--dsw-alias-state-error-primary)}
.sm-btn-danger:hover{border-color:var(--dsw-alias-state-error-primary);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 12%,transparent);color:var(--dsw-alias-state-error-primary)}
.sm-btn:disabled{opacity:.55;cursor:default}
.sm-field{margin-bottom:14px}
.sm-label{display:block;margin-bottom:5px;font-size:11.5px;color:var(--dsw-alias-label-tertiary)}
.sm-input,.sm-textarea{width:100%;box-sizing:border-box;padding:8px 11px;border:1px solid var(--dsw-alias-border-l1);border-radius:7px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:13.5px;outline:none}
.sm-input:focus,.sm-textarea:focus{border-color:var(--dsw-alias-state-business-primary, #4176e6);box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-state-business-primary, #4176e6) 20%,transparent)}
.sm-textarea{min-height:240px;resize:vertical;line-height:1.75}
.sm-types{display:flex;gap:8px;flex-wrap:wrap}
.sm-type{padding:5px 11px;border:1px solid var(--dsw-alias-border-l1);border-radius:999px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12.5px;cursor:pointer}
.sm-type[data-active="true"]{border-color:var(--dsw-alias-state-business-primary, #4176e6);background:color-mix(in srgb,var(--dsw-alias-state-business-primary, #4176e6) 14%,transparent);color:var(--dsw-alias-state-business-primary, #4176e6)}
.sm-banner{flex:none;display:flex;align-items:center;gap:10px;padding:9px 16px;font-size:12.5px;border-bottom:1px solid var(--dsw-alias-border-l1)}
.sm-banner span{flex:1;min-width:0}
.sm-banner[data-kind="error"]{color:var(--dsw-alias-state-error-primary)}
.sm-banner[data-kind="notice"]{color:var(--dsw-alias-state-success-primary)}
.sm-banner[data-kind="warn"]{color:var(--dsw-alias-state-warn-primary)}
.sm-rail-scroll::-webkit-scrollbar,.sm-list-scroll::-webkit-scrollbar,.sm-dbody::-webkit-scrollbar{width:10px}
.sm-rail-scroll::-webkit-scrollbar-thumb,.sm-list-scroll::-webkit-scrollbar-thumb,.sm-dbody::-webkit-scrollbar-thumb{background:color-mix(in srgb,var(--dsw-alias-state-business-primary, #4176e6) 22%,transparent);border-radius:5px;border:3px solid transparent;background-clip:content-box}
`
    /** 只注入一次样式表；类名带前缀，重复注入也无害。 */
    function ensureStyles() {
      if (typeof document === 'undefined') return
      // 样式表要跟着模块走：客户端插件热更新只换模块、不重载页面，
      // 早先「已存在就 return」会让新 CSS 永远上不去（旧样式一直生效）。
      let style = document.getElementById('sm-panel-style')
      if (style === null) {
        style = document.createElement('style')
        style.id = 'sm-panel-style'
        document.head.appendChild(style)
      }
      if (style.textContent !== CSS) style.textContent = CSS
    }

    /** 目录名去掉末尾的 -<16位hex>，再退化成最后两段，读起来像项目名。 */
    function projectName(label) {
      if (!label) return t.unlabeled
      const parts = String(label).replace(/\/+$/, '').split('/')
      return parts[parts.length - 1] || String(label)
    }

    /** 时间戳 → 本地 yyyy-MM-dd HH:mm，面板里比裸秒数可读。 */
    /** 把正文里的 [[slug]] 拆成可点击片段：点了直接跳到那条记忆。 */
    function splitLinks(text) {
      const parts = []
      const pattern = /\[\[([a-z0-9][a-z0-9._-]{0,59})\]\]/g
      let last = 0
      let match
      while ((match = pattern.exec(text)) !== null) {
        if (match.index > last) parts.push(text.slice(last, match.index))
        parts.push({ link: match[1] })
        last = match.index + match[0].length
      }
      if (last < text.length) parts.push(text.slice(last))
      return parts
    }

    function formatTime(seconds) {
      if (typeof seconds !== 'number' || seconds <= 0) return ''
      const date = new Date(seconds * 1000)
      const pad = (n) => String(n).padStart(2, '0')
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
    }

    // ── 主区页面：顶栏（作用域选择 + 搜索）+ 两栏（列表 / 正文）───────────
    function MemoryPanel({ call }) {
      const [scopes, setScopes] = useState(null)
      const [error, setError] = useState('')
      const [scopeId, setScopeId] = useState(null)
      const [entries, setEntries] = useState([])
      const [issues, setIssues] = useState(null)
      const [onlyIssues, setOnlyIssues] = useState(false)
      const lintSeq = useRef(0)
      const [entriesLoading, setEntriesLoading] = useState(false)
      const [slug, setSlug] = useState(null)
      const [detail, setDetail] = useState(null)
      const [query, setQuery] = useState('')
      const [editing, setEditing] = useState(null)
      const [confirming, setConfirming] = useState(false)
      const [showArchived, setShowArchived] = useState(false)
      const [busy, setBusy] = useState(false)
      const [purge, setPurge] = useState(null)
      const [hoverId, setHoverId] = useState(null)
      const [notice, setNotice] = useState('')
      const alive = useRef(true)

      useEffect(() => {
        ensureStyles()
        alive.current = true
        return () => { alive.current = false }
      }, [])

      const loadScopes = useCallback(async () => {
        setError('')
        try {
          const data = await call('scopes')
          if (!alive.current) return
          const list = data.scopes || []
          setScopes(list)
          // 首次进面板默认落在全局作用域，省掉一次空白点击
          if (scopeId === null && list.length > 0) loadEntries(list[0].id)
        } catch (e) {
          if (alive.current) setError(String(e && e.message ? e.message : e))
        }
      }, [call, scopeId])

      const loadEntries = useCallback(async (id) => {
        setScopeId(id); setSlug(null); setDetail(null); setEntries([])
        setEditing(null); setConfirming(false); setNotice(''); setEntriesLoading(true); setError('')
        try {
          const data = await call('entries', id)
          const list = data.entries || []
          if (!alive.current) return
          setEntries(list)
          const seq = ++lintSeq.current
          call('lint', id)
            .then((report) => { if (alive.current && seq === lintSeq.current) setIssues((report || {})[id] || {}) })
            .catch(() => { if (alive.current && seq === lintSeq.current) setIssues({}) })
          // 索引末尾是最新一条：直接选中它，右下角一进来就有内容，不留一块空白
          if (list.length > 0) {
            const newest = list[list.length - 1].slug
            setSlug(newest)
            const body = await call('read', id, newest)
            if (alive.current) setDetail(body)
          }
        } catch (e) {
          if (alive.current) setError(String(e && e.message ? e.message : e))
        } finally {
          if (alive.current) setEntriesLoading(false)
        }
      }, [call])

      useEffect(() => { loadScopes() }, []) // eslint-disable-line react-hooks/exhaustive-deps

      const loadDetail = useCallback(async (id, pick) => {
        setSlug(pick); setDetail(null); setEditing(null); setConfirming(false); setNotice(''); setError('')
        try {
          const data = await call('read', id, pick)
          if (alive.current) setDetail(data)
        } catch (e) {
          if (alive.current) setError(String(e && e.message ? e.message : e))
        }
      }, [call])

      const saveEdit = useCallback(async () => {
        if (editing === null || busy) return
        setBusy(true); setError('')
        try {
          await call('save', scopeId, slug, editing.desc, editing.type, editing.body)
          setEditing(null); setNotice(t.saved)
          const [fresh, list] = await Promise.all([call('read', scopeId, slug), call('entries', scopeId)])
          if (!alive.current) return
          setDetail(fresh); setEntries(list.entries || [])
        } catch (e) {
          if (alive.current) setError(String(e && e.message ? e.message : e))
        } finally {
          if (alive.current) setBusy(false)
        }
      }, [call, editing, busy, scopeId, slug])

      /** 钉住 / 归档：改完刷新列表与正文，标记本身由 mem 写进 frontmatter。 */
      const openLink = useCallback(async (target) => {
      if (busy) return
      setBusy(true)
      setError('')
      try {
        const body = await call('read', scopeId, target)
        setSlug(target)
        setDetail(body)
        setEditing(null)
        setConfirming(false)
      } catch (error) {
        // 链接目标可能在全局：切到全局再读一次，别让链接点了没反应
        try {
          const body = await call('read', 'global', target)
          const list = await call('entries', 'global')
          setScopeId('global')
          setEntries(list.entries || [])
          setSlug(target)
          setDetail(body)
          setEditing(null)
          setConfirming(false)
        } catch {
          setError(String(error && error.message ? error.message : error))
        }
      } finally {
        setBusy(false)
      }
    }, [busy, call, scopeId])

    const markEntry = useCallback(async (kind, on) => {
        if (busy || slug === null) return
        setBusy(true); setError('')
        try {
          await call('mark', scopeId, slug, kind, on)
          if (!alive.current) return
          const [body, list] = await Promise.all([call('read', scopeId, slug), call('entries', scopeId)])
          if (!alive.current) return
          setDetail(body)
          setEntries(list.entries || [])
        } catch (e) {
          if (alive.current) setError(String(e && e.message ? e.message : e))
        } finally {
          if (alive.current) setBusy(false)
        }
      }, [busy, call, scopeId, slug])

      const forgetEntry = useCallback(async () => {
        if (busy) return
        setBusy(true); setError('')
        try {
          await call('forget', scopeId, slug)
          if (!alive.current) return
          setConfirming(false); setEditing(null); setSlug(null); setDetail(null); setNotice(t.deleted)
          const list = await call('entries', scopeId)
          if (alive.current) setEntries(list.entries || [])
        } catch (e) {
          if (alive.current) setError(String(e && e.message ? e.message : e))
        } finally {
          if (alive.current) setBusy(false)
        }
      }, [call, busy, scopeId, slug])

      const startPurge = useCallback(async (id) => {
        setError(''); setNotice('')
        try {
          const data = await call('purgePreview', id)
          if (alive.current) setPurge(data)
        } catch (e) {
          if (alive.current) setError(String(e && e.message ? e.message : e))
        }
      }, [call])

      const confirmPurge = useCallback(async () => {
        setBusy(true); setError('')
        try {
          const data = await call('purge', purge.scope)
          if (!alive.current) return
          setPurge(null)
          setScopeId(null); setEntries([]); setSlug(null); setDetail(null)
          setNotice(`${t.deleted}（项目 ${data.projectCount} 条、全局 ${data.globalCount} 条）`)
          await loadScopes()
        } catch (e) {
          if (alive.current) setError(String(e && e.message ? e.message : e))
        } finally {
          if (alive.current) setBusy(false)
        }
      }, [call, purge, loadScopes])

      const issueScope = issues || {}
      const brokenSlugs = new Set((issueScope.broken || []).map((line) => String(line).split('→')[0].trim()))
      const orphanSlugs = new Set(issueScope.orphan || [])
      const hasIssue = (slug) => brokenSlugs.has(slug) || orphanSlugs.has(slug)

      const filtered = entries.filter((item) => {
        if (item.archived && !showArchived) return false
        if (onlyIssues && !hasIssue(item.slug)) return false
        if (query.trim() === '') return true
        const needle = query.toLowerCase()
        return item.slug.toLowerCase().includes(needle) || (item.desc || '').toLowerCase().includes(needle)
      })
      const globalScopes = (scopes || []).filter((item) => item.kind === 'global')
      // 空项目没有内容可看，列出来只是噪声；重名项目补上级目录区分
      const projectScopes = (scopes || []).filter((item) => item.kind !== 'global' && item.count > 0)
      const nameCount = {}
      for (const item of projectScopes) {
        const base = projectName(item.label)
        nameCount[base] = (nameCount[base] || 0) + 1
      }
      const railName = (item) => {
        const base = projectName(item.label)
        if ((nameCount[base] || 0) < 2) return base
        const parts = String(item.label || '').split('/').filter(Boolean)
        const parent = parts.length > 1 ? parts[parts.length - 2] : ''
        return parent ? `${base} · ${parent}` : base
      }

      const railRow = (scope) => h('div', {
        key: scope.id, className: 'sm-row', role: 'button', tabIndex: 0,
        'data-active': String(scope.id === scopeId),
        onClick: () => loadEntries(scope.id),
        onMouseEnter: () => setHoverId(scope.id),
        onMouseLeave: () => setHoverId((current) => (current === scope.id ? null : current)),
        onKeyDown: (event) => {
          if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); loadEntries(scope.id) }
        },
        title: scope.path || scope.label,
      },
        h('span', { className: 'sm-row-name' },
          scope.kind === 'global' ? t.global : railName(scope)),
        h('span', { className: 'sm-row-tail' },
          scope.kind !== 'global' && hoverId === scope.id
            ? h('button', {
                className: 'sm-icon-btn', title: t.purge, 'aria-label': t.purge,
                onClick: (event) => { event.stopPropagation(); startPurge(scope.id) },
              }, h('svg', { viewBox: '0 0 16 16', width: 15, height: 15, 'aria-hidden': true },
                h('path', {
                  d: 'M3 5h10M6.5 5V3.6h3V5M4.6 5l.6 8.2h5.6L11.4 5M6.8 7.4v3.6M9.2 7.4v3.6',
                  fill: 'none', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round', strokeLinejoin: 'round',
                })))
            : h('span', { className: 'sm-row-count' }, String(scope.count)),
        ),
      )

      // 列表按「最近更新在上」展示，和自动选中的那条一致
      const ordered = filtered.slice().reverse()
      const scope = (scopes || []).find((item) => item.id === scopeId)
      const counts = {}
      for (const item of entries) counts[item.type] = (counts[item.type] || 0) + 1
      const recent = entries.slice(-3).reverse()
      const scopeLabel = scope === undefined ? '' : (scope.kind === 'global' ? t.global : projectName(scope.label))
      const purgeScope = purge === null ? undefined : (scopes || []).find((item) => item.id === purge.scope)
      const purgeLabel = purge === null
        ? ''
        : (purgeScope === undefined ? purge.scope : (purgeScope.kind === 'global' ? t.global : railName(purgeScope)))

      const rail = h('div', { className: 'sm-rail' },
        h('div', { className: 'sm-rail-head' },
          h('div', { className: 'sm-rail-title' }, `${t.scopes} · ${scopes === null ? '—' : scopes.length}`),
        ),
        h('div', { className: 'sm-rail-scroll' },
          scopes === null
            ? h('div', { className: 'sm-group' }, t.loading)
            : scopes.length === 0
              ? h('div', { className: 'sm-hint' }, t.empty)
              : [
                  ...globalScopes.map(railRow),
                  projectScopes.length > 0
                    ? h('div', { key: 'p', className: 'sm-group' }, `${t.projects} · ${projectScopes.length}`)
                    : null,
                  ...projectScopes.map(railRow),
                ],
        ),
      )

      const list = h('div', { className: 'sm-list' },
        h('div', { className: 'sm-list-head' },
          h('span', { className: 'sm-list-title' }, `${t.entries} · ${entries.length}`),
          h('input', {
            className: 'sm-search', value: query, placeholder: t.search,
            onChange: (event) => setQuery(event.target.value), 'aria-label': t.search,
          }),
          h('button', {
            className: 'sm-btn', title: t.showArchived, 'data-active': String(showArchived),
            onClick: () => setShowArchived((current) => !current),
          }, t.showArchived),
          h('button', {
            className: 'sm-btn', title: t.onlyIssues, 'data-active': String(onlyIssues),
            onClick: () => setOnlyIssues((current) => !current),
          }, t.onlyIssues),
          h('button', { className: 'sm-btn', onClick: loadScopes, title: t.refresh }, t.refresh),
        ),
        h('div', { className: 'sm-list-scroll' },
          scopeId === null
            ? h('div', { className: 'sm-hint' }, t.pick)
            : entriesLoading
              ? h('div', { className: 'sm-hint' }, t.loading)
              : ordered.length === 0
                ? h('div', { className: 'sm-hint' }, entries.length === 0 ? t.empty : t.noMatch)
                : ordered.map((item) => h('button', {
                    key: item.slug, className: 'sm-item',
                    'data-active': String(item.slug === slug),
                    'data-archived': String(item.archived),
                    onClick: () => loadDetail(scopeId, item.slug),
                  },
                    h('div', { className: 'sm-item-top' },
                      h('span', { className: 'sm-item-slug' }, item.slug),
                      brokenSlugs.has(item.slug) ? h('span', { className: 'sm-item-issue' }, t.brokenTag) : null,
                      !brokenSlugs.has(item.slug) && orphanSlugs.has(item.slug)
                        ? h('span', { className: 'sm-item-issue' }, t.orphanTag) : null,
                      item.pinned ? h('span', { className: 'sm-item-flag' }, t.pinnedTag) : null,
                      item.archived ? h('span', { className: 'sm-item-flag' }, t.archivedTag) : null,
                      item.type === 'project' ? null : h('span', { className: 'sm-item-type' }, item.type),
                    ),
                    h('div', { className: 'sm-item-desc' }, item.desc),
                  )),
        ),
      )

      // 没选中条目时给作用域概览，而不是留一块空白
      const overview = h('div', { className: 'sm-dbody' },
        h('div', { className: 'sm-ov-title' }, scopeLabel || t.title),
        h('div', { className: 'sm-ov-sub' },
          [scope && scope.path ? scope.path : '', `${entries.length} 条`].filter(Boolean).join(' · ')),
        h('div', { className: 'sm-stats' },
          TYPES.filter((type) => (counts[type] || 0) > 0).map((type) => h('div', { key: type },
            h('div', { className: 'sm-stat-v' }, String(counts[type])),
            h('div', { className: 'sm-stat-l' }, type),
          )),
        ),
        recent.length === 0 ? null : h('div', { className: 'sm-recent' },
          h('div', { className: 'sm-recent-t' }, '最近更新'),
          recent.map((item) => h('button', {
            key: item.slug, className: 'sm-recent-item', onClick: () => loadDetail(scopeId, item.slug),
          },
            h('div', { className: 'sm-item-top' },
              h('span', { className: 'sm-item-slug' }, item.slug),
              h('span', { className: 'sm-item-type' }, item.type),
            ),
            h('div', { className: 'sm-item-desc' }, item.desc),
          )),
        ),
      )

      let detailHead = null
      let detailBody = null
      if (editing !== null) {
        detailHead = h('div', { className: 'sm-dhead' },
          h('div', { style: { minWidth: 0 } }, h('div', { className: 'sm-dtitle' }, slug)),
        )
        detailBody = h('div', { className: 'sm-dbody' },
          h('div', { className: 'sm-field' },
            h('label', { className: 'sm-label' }, t.desc),
            h('input', {
              className: 'sm-input', value: editing.desc,
              onChange: (event) => setEditing({ ...editing, desc: event.target.value }),
            }),
          ),
          h('div', { className: 'sm-field' },
            h('label', { className: 'sm-label' }, t.type),
            h('div', { className: 'sm-types' }, TYPES.map((type) => h('button', {
              key: type, className: 'sm-type', 'data-active': String(type === editing.type),
              onClick: () => setEditing({ ...editing, type }),
            }, type))),
          ),
          h('div', { className: 'sm-field' },
            h('label', { className: 'sm-label' }, t.body),
            h('textarea', {
              className: 'sm-textarea', value: editing.body,
              onChange: (event) => setEditing({ ...editing, body: event.target.value }),
            }),
          ),
          h('div', { style: { display: 'flex', gap: 8 } },
            h('button', { className: 'sm-btn sm-btn-primary', disabled: busy, onClick: saveEdit },
              busy ? t.saving : t.save),
            h('button', { className: 'sm-btn', disabled: busy, onClick: () => { setEditing(null); setError('') } }, t.cancel),
          ),
        )
      } else if (detail === null) {
        detailHead = null
        detailBody = scopeId === null ? h('div', { className: 'sm-hint' }, t.pick) : overview
      } else {
        detailHead = h('div', { className: 'sm-dhead' },
          h('div', { style: { minWidth: 0 } },
            h('div', { className: 'sm-dtitle' }, detail.slug),
            h('div', { className: 'sm-dmeta' },
              h('span', null, detail.type),
              formatTime(detail.updatedAt) !== '' ? h('span', { className: 'sm-dot' }) : null,
              formatTime(detail.updatedAt) !== '' ? h('span', { className: 'sm-dmeta-time' }, formatTime(detail.updatedAt)) : null,
            ),
            detail.desc ? h('div', { className: 'sm-ddesc' }, detail.desc) : null,
          ),
          h('div', { className: 'sm-actions' },
            confirming
              ? [
                  h('span', { key: 'hint', style: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary)' } }, t.delHint),
                  h('button', { key: 'ok', className: 'sm-btn sm-btn-danger', disabled: busy, onClick: forgetEntry },
                    busy ? t.deleting : t.confirmDel),
                  h('button', { key: 'no', className: 'sm-btn', disabled: busy, onClick: () => setConfirming(false) }, t.cancel),
                ]
              : [
                  h('button', {
                    key: 'pin', className: 'sm-btn', disabled: busy,
                    onClick: () => markEntry('pinned', !detail.pinned),
                  }, detail.pinned ? t.unpin : t.pin),
                  h('button', {
                    key: 'archive', className: 'sm-btn', disabled: busy,
                    onClick: () => markEntry('archived', !detail.archived),
                  }, detail.archived ? t.unarchive : t.archive),
                  h('button', { key: 'edit', className: 'sm-btn', onClick: () => setEditing({
                    desc: detail.desc || '', type: detail.type || 'project', body: detail.body || '',
                  }) }, t.edit),
                  h('button', { key: 'del', className: 'sm-btn sm-btn-danger', onClick: () => setConfirming(true) }, t.del),
                ],
          ),
        )
        detailBody = h('div', { className: 'sm-dbody' },
          h('div', { className: 'sm-text' }, splitLinks(detail.body || '').map((part, index) => (
            typeof part === 'string'
              ? part
              : h('button', { key: `link-${index}`, className: 'sm-link', onClick: () => openLink(part.link) }, part.link)
          ))),
        )
      }

      return h('div', { className: 'sm-page' },
        rail,
        h('div', { className: 'sm-right' },
          purge !== null
            ? h('div', { className: 'sm-banner', 'data-kind': 'warn' },
                h('span', null, `${t.purgeConfirm}「${purgeLabel}」${purge.projectCount} 条项目记忆 + ${purge.globalCount} 条归属全局记忆`
                  + (purge.unattributed > 0 ? `（另有 ${purge.unattributed} 条无归属标记的全局记忆不会动）` : '')
                  + '，正文进 trash'),
                h('button', { className: 'sm-btn sm-btn-danger', disabled: busy, onClick: confirmPurge },
                  busy ? t.deleting : t.confirmDel),
                h('button', { className: 'sm-btn', disabled: busy, onClick: () => setPurge(null) }, t.cancel),
              )
            : null,
          error !== '' ? h('div', { className: 'sm-banner', 'data-kind': 'error' }, error) : null,
          notice !== '' ? h('div', { className: 'sm-banner', 'data-kind': 'notice' }, notice) : null,
          list,
          h('div', { className: 'sm-detail' }, detailHead, detailBody),
        ),
      )
    }

    // ── 侧栏面板图标（sidebar.panellist 行）───────────────────────────────
    function PanelIcon({ size, active }) {
      const edge = typeof size === 'number' && size > 0 ? size : 20
      return h('svg', {
        viewBox: '0 0 16 16', width: edge, height: edge, 'aria-hidden': true,
        style: { display: 'block', color: active ? 'var(--dsw-alias-state-business-primary, #4176e6)' : 'currentColor' },
      }, h('path', {
        d: 'M4 2h8a1 1 0 0 1 1 1v11l-5-2.6L3 14V3a1 1 0 0 1 1-1z',
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinejoin: 'round',
      }))
    }

    // ── 远程贡献（客户端描述符必须与宿主 manifest 同形）───────────────────
    const identity = (value) => value
    const codec = (symbol) => ({ mode: 'strict', typeSymbol: symbol, create: () => ({ parse: identity }) })
    const CONTRIBUTION = {
      package: 'dsh-plugin-shared-memory',
      descriptors: [
        {
          id: 'dsh-plugin-shared-memory#sharedMemory/scopes',
          service: 'sharedMemory', namespace: 'sharedMemory', method: 'scopes',
          invocation: { kind: 'direct' }, parameters: [],
          result: codec('dsh-plugin-shared-memory#ScopesResult'),
        },
        {
          id: 'dsh-plugin-shared-memory#sharedMemory/entries',
          service: 'sharedMemory', namespace: 'sharedMemory', method: 'entries',
          invocation: { kind: 'direct' },
          parameters: [{ name: 'scope', wire: 'scope', source: 'json', codec: codec('dsh-plugin-shared-memory#ScopeId') }],
          result: codec('dsh-plugin-shared-memory#EntriesResult'),
        },
        {
          id: 'dsh-plugin-shared-memory#sharedMemory/purgePreview',
          service: 'sharedMemory', namespace: 'sharedMemory', method: 'purgePreview',
          invocation: { kind: 'direct' },
          parameters: [{ name: 'scope', wire: 'scope', source: 'json', codec: codec('dsh-plugin-shared-memory#ScopeId') }],
          result: codec('dsh-plugin-shared-memory#PurgeResult'),
        },
        {
          id: 'dsh-plugin-shared-memory#sharedMemory/purge',
          service: 'sharedMemory', namespace: 'sharedMemory', method: 'purge',
          invocation: { kind: 'direct' },
          parameters: [{ name: 'scope', wire: 'scope', source: 'json', codec: codec('dsh-plugin-shared-memory#ScopeId') }],
          result: codec('dsh-plugin-shared-memory#PurgeResult'),
        },
        {
          id: 'dsh-plugin-shared-memory#sharedMemory/read',
          service: 'sharedMemory', namespace: 'sharedMemory', method: 'read',
          invocation: { kind: 'direct' },
          parameters: [
            { name: 'scope', wire: 'scope', source: 'json', codec: codec('dsh-plugin-shared-memory#ScopeId') },
            { name: 'slug', wire: 'slug', source: 'json', codec: codec('dsh-plugin-shared-memory#Slug') },
          ],
          result: codec('dsh-plugin-shared-memory#ReadResult'),
        },
        {
          id: 'dsh-plugin-shared-memory#sharedMemory/save',
          service: 'sharedMemory', namespace: 'sharedMemory', method: 'save',
          invocation: { kind: 'direct' },
          parameters: [
            { name: 'scope', wire: 'scope', source: 'json', codec: codec('dsh-plugin-shared-memory#ScopeId') },
            { name: 'slug', wire: 'slug', source: 'json', codec: codec('dsh-plugin-shared-memory#Slug') },
            { name: 'desc', wire: 'desc', source: 'json', codec: codec('dsh-plugin-shared-memory#Desc') },
            { name: 'type', wire: 'type', source: 'json', codec: codec('dsh-plugin-shared-memory#Type') },
            { name: 'body', wire: 'body', source: 'json', codec: codec('dsh-plugin-shared-memory#Body') },
          ],
          result: codec('dsh-plugin-shared-memory#WriteResult'),
        },
        {
          id: 'dsh-plugin-shared-memory#sharedMemory/lint',
          service: 'sharedMemory', namespace: 'sharedMemory', method: 'lint',
          invocation: { kind: 'direct' },
          parameters: [{ name: 'scope', wire: 'scope', source: 'json', codec: codec('dsh-plugin-shared-memory#ScopeId') }],
          result: codec('dsh-plugin-shared-memory#LintResult'),
        },
        {
          id: 'dsh-plugin-shared-memory#sharedMemory/mark',
          service: 'sharedMemory', namespace: 'sharedMemory', method: 'mark',
          invocation: { kind: 'direct' },
          parameters: [
            { name: 'scope', wire: 'scope', source: 'json', codec: codec('dsh-plugin-shared-memory#ScopeId') },
            { name: 'slug', wire: 'slug', source: 'json', codec: codec('dsh-plugin-shared-memory#Slug') },
            { name: 'kind', wire: 'kind', source: 'json', codec: codec('dsh-plugin-shared-memory#MarkKind') },
            { name: 'on', wire: 'on', source: 'json', codec: codec('dsh-plugin-shared-memory#Bool') },
          ],
          result: codec('dsh-plugin-shared-memory#WriteResult'),
        },
        {
          id: 'dsh-plugin-shared-memory#sharedMemory/forget',
          service: 'sharedMemory', namespace: 'sharedMemory', method: 'forget',
          invocation: { kind: 'direct' },
          parameters: [
            { name: 'scope', wire: 'scope', source: 'json', codec: codec('dsh-plugin-shared-memory#ScopeId') },
            { name: 'slug', wire: 'slug', source: 'json', codec: codec('dsh-plugin-shared-memory#Slug') },
          ],
          result: codec('dsh-plugin-shared-memory#WriteResult'),
        },
      ],
    }

    return {
      inject: ['slots', 'locale', 'remote'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh: DICT.zh, en: DICT.en }), 'shared-memory-panel: dictionaries')
        const mount = ctx.remote.$mount(CONTRIBUTION)
        const call = async (method, ...args) => {
          await mount
          const remote = ctx.get('remote.sharedMemory')
          const result = await remote[method](...args)
          if (!result || result.ok !== true) {
            const detail = result && result.error ? `${result.error.code}: ${result.error.message}` : 'unknown error'
            throw new Error('sharedMemory.' + method + ' failed — ' + detail)
          }
          return result.value
        }
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: PANEL_ID, order: 2, label: () => t.button, locale: NS,
        }, PanelIcon))
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main', key: PANEL_ID, locale: NS,
        }, () => h(MemoryPanel, { call })))
      },
    }
  },
})
